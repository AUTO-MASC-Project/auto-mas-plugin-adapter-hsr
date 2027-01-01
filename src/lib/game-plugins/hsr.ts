import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { textList, type AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import { gameDay, serverClock } from '@auto-mas/plugin-sdk/server/game-clock'
import { stopProcess, type Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Component, Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, closeRunningPrograms, existingPath, openNativeEditor, optionalText, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { profileOption } from '@auto-mas/plugin-sdk/server/profile-options'
import type { OptionSourceSpec } from '@auto-mas/plugin-sdk/server/option-sources'
import { errorText, runLogger } from '@auto-mas/plugin-sdk/server/logging'
import { echoOfWarCompletion, eowMention, failureSummary, unescapeBackslashU, weeklyCompletion, type WeeklyModule } from './hsr-log.ts'
import { progressKinds, type ProgressKind, type ProgressStore } from './hsr-progress.ts'
import { m7aKind, m7aLauncher, m7aProgram, m7aPrograms, sraKind, sraProgram, sraPrograms, type HsrInstallation } from './hsr-program.ts'
import { hsrGamePath, runSra, sraLaunch, sraModes, sraProfileSource, type SraMode } from './sra.ts'
import { applyM7aCdk, applyM7aInstance, m7aConfigFile, m7aIdle, m7aInstanceChoice, m7aInstanceFields, m7aInstanceOptionSources, m7aInstanceSection, m7aInstanceSources, type M7aInstanceChoice } from './m7a-instances.ts'

/** Game servers and their server time; every server changes the game day at 04:00. */
const hsrServers = [
  { value: 'cn', label: '国服 / B服', clock: serverClock('国服', 8, 4) },
  { value: 'asia', label: '亚服', clock: serverClock('亚服', 8, 4) },
  { value: 'twhkmo', label: '港澳台服', clock: serverClock('港澳台服', 8, 4) },
  { value: 'us', label: '美服', clock: serverClock('美服', -5, 4) },
  { value: 'eu', label: '欧服', clock: serverClock('欧服', 1, 4) },
]
/** The account's server decides its game day; an account without one follows the CN server. */
export const hsrClock = (account: Readonly<Input> = {}) => (hsrServers.find(server => server.value === account.server) ?? hsrServers[0]).clock

const tasks = [
  { value: 'daily', label: '每日实训与奖励' }, { value: 'main', label: '完整运行' },
  { value: 'power', label: '清体力' }, { value: 'routine', label: '日常' },
  { value: 'divergent', label: '差分宇宙' }, { value: 'currencywars', label: '货币战争' },
  { value: 'universe', label: '模拟宇宙' },
]
const m7aModules = tasks.map(item => ({ value: `m7a:${item.value}`, label: `三月七 · ${item.label}` }))
const sraModules = [
  { value: 'sra:start', label: 'SRA · 启动游戏与原生切号' },
  { value: 'sra:power', label: 'SRA · 清体力' },
  { value: 'sra:reward', label: 'SRA · 领取奖励' },
  { value: 'sra:divergent', label: 'SRA · 差分宇宙' },
  { value: 'sra:currencywars', label: 'SRA · 货币战争' },
  { value: 'sra:full', label: 'SRA · 完整运行所选档案' },
]
const modules = [...m7aModules, ...sraModules]
const sraTasks = sraModules.map(({ value, label }) => ({ value: value.slice(4), label: label.slice(6) }))

export function hsrAccountChoices(config: Readonly<Input>, engine: 'm7a' | 'sra' | 'combined') {
  if ((config.engine || 'm7a') !== engine) return null
  if (engine === 'm7a') return tasks
  return engine === 'sra' ? sraTasks : modules
}
const runIdPattern = /^\d{8}-\d{6}-[0-9a-f]{4}$/u
const exitMessages: Record<number, string> = {
  1: '任务失败', 2: '启动参数无效', 3: '需先在三月七图形界面确认首次使用',
  4: '已有三月七任务运行', 5: '三月七未获得运行权限', 6: '任务已停止',
}

type CommandResult = { code: number | null; data?: Input; announcedRunId?: string }
export type M7aCommand = (args: string[], signal: AbortSignal, log?: (line: string) => void, started?: () => void) => Promise<CommandResult>
type WaitRecord = (id: string, directory: string, signal: AbortSignal) => Promise<void>

function jsonRecord(text: string): Input | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Input
  } catch { /* A task can write plain-text progress before the final JSON line. */ }
}

function commandAt(command: string, cwd: string): M7aCommand {
  return async (args, signal, log, started) => {
    signal.throwIfAborted()
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const abort = () => stopProcess(child)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    let output = ''
    let data: Input | undefined
    let announcedRunId: string | undefined
    createInterface({ input: child.stdout }).on('line', line => {
      output = (output + line + '\n').slice(-1_048_576)
      const candidate = jsonRecord(line)
      if (candidate) data = candidate
      else log?.(line)
      if (args.includes('--detach')) announcedRunId ??= /运行编号 (\d{8}-\d{6}-[0-9a-f]{4})/u.exec(line)?.[1]
    })
    createInterface({ input: child.stderr }).on('line', line => log?.(line))
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('spawn', () => {
          try { started?.() } catch (error) { abort(); reject(error) }
        })
        child.once('error', reject)
        child.once('close', resolve)
      })
      if (signal.aborted && (!args.includes('--detach') || !announcedRunId)) signal.throwIfAborted()
      return { code, data: args[0] === '--status' ? jsonRecord(output) : data, announcedRunId }
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
}

/** Runs tasks inside the desktop session. Status queries touch no window and stay outside. */
function sessionCommandAt(command: string, cwd: string, launchProcess: NonNullable<RunOptions['launchProcess']>): M7aCommand {
  const local = commandAt(command, cwd)
  return async (args, signal, log, started) => {
    if (args[0] === '--status') return local(args, signal, log, started)
    // A detached worker is started by M7A's own scheduled task, which always lands on the main desktop.
    if (args.includes('--detach')) throw new Error('在桌面分身中运行三月七需要以管理员身份启动 MASuzuran')
    let data: Input | undefined
    try {
      await launchProcess({ command, args, cwd }, {
        signal, started,
        log: line => {
          const candidate = jsonRecord(line)
          if (candidate) data = candidate
          else log?.(line)
        },
      })
      return { code: 0, data }
    } catch (error) {
      signal.throwIfAborted()
      const code = /进程退出 \((\d+)\)/u.exec(error instanceof Error ? error.message : '')?.[1]
      if (code === undefined) throw error
      return { code: Number(code), data }
    }
  }
}

function resultId(result?: Input) {
  return typeof result?.run_id === 'string' && runIdPattern.test(result.run_id) ? result.run_id : undefined
}

function isTerminal(result: CommandResult, expectedId?: string) {
  const id = resultId(result.data)
  const status = result.data?.effective_status ?? result.data?.status
  return Boolean(id && (!expectedId || id === expectedId) && typeof status === 'string' && status !== 'running' && status !== 'unknown')
}

function requireSuccess(result: CommandResult, expectedId?: string) {
  const status = result.data?.effective_status ?? result.data?.status
  if (result.code === 0 && status === 'success' && isTerminal(result, expectedId)) return
  const details = [result.data?.reason, result.data?.error].filter(value => typeof value === 'string' && value).join(' · ')
  const label = result.code && exitMessages[result.code] || '三月七未确认本次任务完成'
  throw new Error(details ? `${label}（${details.slice(0, 400)}）` : label)
}

async function waitRecord(id: string, directory: string, signal: AbortSignal) {
  const path = join(directory, `${id}.json`)
  while (true) {
    signal.throwIfAborted()
    const contents = await readFile(path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    if (resultId(jsonRecord(contents)) === id) return
    await delay(200, undefined, { signal })
  }
}

async function stopDetached(invoke: M7aCommand, waitForRecord: WaitRecord, id: string, directory: string, log: (line: string) => void) {
  const timeLimit = AbortSignal.timeout(45_000)
  try {
    await waitForRecord(id, directory, timeLimit)
    await invoke(['--control', id, 'stop', '--json'], timeLimit, log)
    const stopped = await invoke(['--follow', id, '--json'], timeLimit, log)
    if (!isTerminal(stopped, id)) throw new Error('三月七未返回结束状态')
  } catch (error) {
    throw new Error(`无法确认三月七已停止运行 ${id}，请在三月七中检查该任务`, { cause: error })
  }
}

async function readM7aStatus(invoke: M7aCommand, signal: AbortSignal) {
  const { code, data } = await invoke(['--status'], AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
  if (code !== 0 || !data || typeof data.first_run_completed !== 'boolean') throw new Error('无法读取三月七状态，请使用支持 --status 的 m7a.exe')
  return data
}

export function m7aAccounts(status: Input) {
  const accounts = status.accounts as Input | undefined
  if (accounts?.effective !== true || !Array.isArray(accounts.list)) return []
  const choices = new Map<string, { value: string; label: string }>()
  for (const entry of accounts.list) {
    if (typeof entry?.uid !== 'string' || !/^\d+$/u.test(entry.uid) || choices.has(entry.uid)) continue
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    choices.set(entry.uid, { value: entry.uid, label: name ? `${name} · ${entry.uid}` : entry.uid })
  }
  return [...choices.values()]
}

export async function configuredM7aStatus(config: Readonly<Input>, installation: HsrInstallation) {
  if (config.engine === 'sra') return null
  const unsupported = windowsOnly()
  if (unsupported) throw new Error(unsupported)
  const { command, installRoot } = await m7aProgram(installation)
  return readM7aStatus(commandAt(command, installRoot), AbortSignal.timeout(15_000))
}

export function m7aStatusMetrics(status: Input) {
  return [
    { label: '首次启动', value: status.first_run_completed ? '已完成' : '待在三月七中确认' },
    { label: '游戏设置', value: status.cloud_game_enable ? '云游戏' : status.game_path_exists ? '本地游戏' : '待配置' },
    { label: '无人值守权限', value: status.elevation === 'admin' || status.elevation === 'task' ? '可用' : '待配置' },
    { label: '当前运行状态', value: status.active_run ? '运行中' : '空闲' },
    { label: '可选原生账号', value: m7aAccounts(status).length },
  ]
}

export async function openM7aSettings(config: Input, installation: HsrInstallation, claim: (path: string) => () => void) {
  if (config.engine === 'sra') throw new Error('当前托管未配置三月七')
  const unsupported = windowsOnly()
  if (unsupported) throw new Error(unsupported)
  const { command, installRoot } = await m7aProgram(installation)
  const release = claim(installRoot)
  try {
    const status = await readM7aStatus(commandAt(command, installRoot), AbortSignal.timeout(15_000))
    if (status.active_run) throw new Error('请等待当前三月七任务结束')
    const launcher = await existingPath(join(installRoot, m7aLauncher), '三月七图形界面')
    await assertWindowsProgramIdle(launcher, AbortSignal.timeout(10_000))
    await openNativeEditor(launcher, installRoot, release)
  } catch (error) { release(); throw error }
}

export async function runM7a(invoke: M7aCommand, waitForRecord: WaitRecord, input: { task: string; uid?: string }, signal: AbortSignal, log: (line: string) => void,
  started?: (message?: string) => void) {
  if (!tasks.some(task => task.value === input.task)) throw new Error('请选择三月七支持的任务')
  const status = await readM7aStatus(invoke, signal)
  if (!status.first_run_completed) throw new Error('请先在三月七图形界面完成首次使用确认')
  if (!status.game_path_exists && !status.cloud_game_enable) throw new Error('请先在三月七中配置游戏路径或云游戏平台')
  if (status.active_run) throw new Error('已有三月七任务运行')
  if (status.elevation !== 'admin' && status.elevation !== 'task') throw new Error('三月七当前需要交互式 UAC，无法无人值守运行')

  const args = [input.task, '--after-finish', 'None', '--non-interactive', '--json']
  if (input.uid) {
    if (!m7aAccounts(status).some(account => account.value === input.uid)) throw new Error('当前三月七未启用此 UID 的原生账号配置')
    args.push('--account', input.uid)
  }
  signal.throwIfAborted()
  if (status.elevation === 'admin') {
    requireSuccess(await invoke(args, signal, log, () => started?.('三月七进程已启动')))
    return
  }

  const directory = typeof status.runs_dir === 'string' && isAbsolute(status.runs_dir) ? status.runs_dir : undefined
  if (!directory) throw new Error('三月七状态缺少运行记录目录')
  // The non-administrator CLI starts an independent worker. Keep the short
  // launch handshake alive so cancellation can use the worker's exact ID.
  const launched = await invoke([...args, '--detach'], AbortSignal.timeout(30_000), log)
  if (isTerminal(launched) || !resultId(launched.data) && !launched.announcedRunId) {
    signal.throwIfAborted()
    requireSuccess(launched)
    return
  }
  const id = resultId(launched.data) ?? launched.announcedRunId!
  let finished: CommandResult
  try {
    if (launched.code !== 0) throw new Error(`三月七未确认启动运行 ${id}`)
    await waitForRecord(id, directory, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
    started?.('三月七已确认运行编号')
    signal.throwIfAborted()
    finished = await invoke(['--follow', id, '--json'], signal, log)
    if (!isTerminal(finished, id)) throw new Error(`三月七未确认运行 ${id} 已结束`)
  } catch (error) {
    await stopDetached(invoke, waitForRecord, id, directory, log)
    signal.throwIfAborted()
    throw error
  }
  signal.throwIfAborted()
  requireSuccess(finished, id)
}

export function hsrCombinedSteps(value: unknown) {
  const steps = textList(value)
  if (!steps.every(key => modules.some(task => task.value === key)) || steps.length !== new Set(steps).size) {
    throw new Error('请选择有效且不重复的星穹铁道任务')
  }
  if (!steps.some(step => step.startsWith('m7a:')) || !steps.some(step => step.startsWith('sra:'))) {
    throw new Error('双引擎流程须分别选择两个引擎的任务')
  }
  return steps
}

function accountExecution(config: Input, account: Input) {
  const engine = config.engine || 'm7a'
  if (engine === 'combined') {
    const steps = hsrCombinedSteps(account.steps === undefined ? config.steps : account.steps)
    return { engine, steps } as const
  }
  if (engine === 'sra') {
    const sraTask = optionalText(account, 'sraTask') || 'full'
    if (!sraModes.includes(sraTask as SraMode)) throw new Error('请选择 SRA 支持的任务')
    return { engine, sraTask: sraTask as SraMode } as const
  }
  const task = optionalText(account, 'task') || optionalText(config, 'task') || 'daily'
  if (!tasks.some(entry => entry.value === task)) throw new Error('请选择三月七支持的任务')
  return { engine: 'm7a', task } as const
}

async function runMarch(script: Script, task: string, options: RunOptions) {
  const account = script.accountConfig as Input ?? {}
  const { command, installRoot: cwd } = await m7aProgram(script.installation)
  const invoke = options.launchProcess ? sessionCommandAt(command, cwd, options.launchProcess) : commandAt(command, cwd)
  await runM7a(invoke, waitRecord, { task, uid: optionalText(account, 'uid') }, options.signal, options.log, options.started)
}

/** Hands the selected game, today's instance choice and the Mirror酱 CDK to M7A through its own config.yaml, undone by the host when the run ends. */
async function configureM7a(script: Script, gamePath: string | undefined, choice: M7aInstanceChoice | undefined, options: RunOptions) {
  const cdk = await options.credentials?.cdk()
  if (!gamePath && !choice && !cdk) return
  if (!options.files) throw new Error('当前 MASuzuran 版本过旧，不支持托管三月七配置，请先更新 MASuzuran')
  const { command, installRoot: cwd } = await m7aProgram(script.installation)
  const status = await readM7aStatus(commandAt(command, cwd), options.signal)
  if (status.active_run) throw new Error('已有三月七任务运行')
  const file = m7aConfigFile(status)
  // An account in M7A with a game path of its own keeps it.
  if (gamePath) await options.files.patch(file, [[['game_path'], gamePath]], { format: 'yaml' })
  if (cdk && await applyM7aCdk(options.files, file, cdk)) runLogger(options).info('已把 Mirror酱 CDK 交给三月七，运行结束后还原')
  if (!choice) return
  const type = await applyM7aInstance(options.files, cwd, file, choice)
  runLogger(options).info(`三月七副本：${type}${choice.name ? ` · ${choice.name}` : ''}${choice.count ? `，每批 ${choice.count} 次` : ''}${choice.type ? '（运行期间暂停三月七的体力计划）' : '（沿用三月七的副本类型与体力计划）'}`)
}

// Weekly progress is kept by the plugin entry point; without it nothing is skipped or recorded.
let progress: ProgressStore | undefined
export function useProgressStore(store: ProgressStore | undefined) { progress = store }
export const progressStore = () => progress

const stepLabel = (step: string) => modules.find(item => item.value === step)?.label ?? step
const weeklyOf = (module: string): WeeklyModule | undefined => module === 'divergent' || module === 'currencywars' ? module : undefined
/** Modules that can spend stamina on Echo of War. */
const eowCapable = (engine: string, module: string) => module === 'power' || (engine === 'm7a' ? module === 'main' : module === 'full')
const limitDefaults = { dailyMinutes: 20, weeklyMinutes: 60 }

function minutes(config: Input, key: keyof typeof limitDefaults) {
  const value = config[key]
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof number === 'number' && Number.isInteger(number) && number >= 0 && number <= 9999 ? number : limitDefaults[key]
}

/** The original gave daily and weekly phases their own limits. Whole-run modules get both. 0 means no limit. */
export function stepLimitMinutes(config: Input, engine: string, module: string) {
  const daily = minutes(config, 'dailyMinutes')
  const weekly = minutes(config, 'weeklyMinutes')
  if (weeklyOf(module)) return weekly
  if (module === 'main' || module === 'full' || module === 'universe') return daily && weekly ? daily + weekly : 0
  return daily
}

type StepState = 'completed' | 'skipped' | 'failed' | 'cancelled'
const stateLabels: Record<StepState, string> = { completed: '已完成', skipped: '本周已完成，跳过', failed: '失败', cancelled: '已取消' }

async function runSteps(script: Script, config: Input, steps: string[], options: RunOptions) {
  let announced = false
  const accountId = script.accountId
  const logger = runLogger(options)
  const store = accountId ? progress : undefined
  const week = (script.day ?? gameDay(hsrClock(script.accountConfig as Input | undefined))).week
  const skipDone = config.skipCompleted !== false
  const rows: { label: string; value: string }[] = []
  const notes: { label: string; value: string }[] = []
  let completed = 0, skipped = 0
  let failed: unknown
  try {
    for (const step of steps) {
      options.signal.throwIfAborted()
      const [engine, module] = step.split(':') as ['m7a' | 'sra', string]
      const label = stepLabel(step)
      const weekly = weeklyOf(module)
      if (weekly && store && skipDone && await store.done(accountId!, weekly, week)) {
        skipped++
        rows.push({ label, value: stateLabels.skipped })
        options.task?.({ id: step, label, status: 'skipped', message: '本周已完成' })
        continue
      }
      logger.info(`开始模块：${label}`)
      options.task?.({ id: step, label, status: 'started' })
      const limit = stepLimitMinutes(config, engine, module)
      logger.debug(limit ? `本模块限时 ${limit} 分钟` : '本模块不限时')
      const timeout = limit ? AbortSignal.timeout(limit * 60_000) : undefined
      const lines: string[] = []
      const stepOptions: RunOptions = { ...options, signal: timeout ? AbortSignal.any([options.signal, timeout]) : options.signal,
        log(line) { options.log(line); if (lines.length < 4000) lines.push(unescapeBackslashU(line)) },
        started(message) { if (announced) return; announced = true; options.started?.(message) } }
      try {
        if (engine === 'sra') await runSra(script, stepOptions, module as SraMode)
        else await runMarch(script, module, stepOptions)
      } catch (error) {
        const cancelled = options.signal.aborted
        const reason = !cancelled && timeout?.aborted ? `超出本模块限时 ${limit} 分钟` : error instanceof Error ? error.message : String(error)
        const state: StepState = cancelled ? 'cancelled' : 'failed'
        rows.push({ label, value: `${stateLabels[state]}${cancelled ? '' : `：${reason.slice(0, 200)}`}` })
        options.task?.({ id: step, label, status: state, message: reason.slice(0, 500) })
        if (!cancelled && timeout?.aborted) throw new Error(reason, { cause: error })
        throw error
      }
      completed++
      rows.push({ label, value: stateLabels.completed })
      options.task?.({ id: step, label, status: 'completed' })
      if (!store) continue
      const text = lines.join('\n')
      if (weekly) {
        const marker = weeklyCompletion(text, engine, weekly)
        if (marker) {
          await store.mark(accountId!, weekly, true, week, marker)
          notes.push({ label: progressKinds.find(item => item.value === weekly)!.label, value: '本周已完成' })
          logger.info(`${label}：本周已完成，本周内不再运行`)
        }
      } else if (eowCapable(engine, module) && eowMention.test(text)) {
        const verdict = echoOfWarCompletion(text, engine)
        if (verdict.completed) await store.mark(accountId!, 'eow', true, week, verdict.reason)
        notes.push({ label: '历战余响', value: verdict.completed ? '本周已完成' : verdict.reason })
        logger.info(`历战余响：${verdict.completed ? '本周已完成' : verdict.reason}`)
      }
    }
  } catch (error) {
    failed = error
    throw error
  } finally {
    if (!options.signal.aborted || !failed) {
      const total = steps.length
      const sections = [{ title: '模块执行', rows: rows.length ? rows : [{ label: '无', value: '未执行任何模块' }] }]
      if (notes.length) sections.push({ title: '周常进度', rows: notes })
      const summary = failed ? `${completed}/${total} 个模块完成后失败` : `${completed}/${total} 个模块完成${skipped ? `，${skipped} 个本周已完成而跳过` : ''}`
      try { options.result?.({ outcome: failed ? 'failed' : 'completed', summary, sections }) } catch (error) { logger.warn(`模块执行结果无法上报：${errorText(error)}`) }
    }
  }
}

function stepsFor(config: Input, execution: ReturnType<typeof accountExecution>) {
  if (execution.engine === 'sra') return [`sra:${execution.sraTask}`]
  if (execution.engine === 'combined') return execution.steps
  return [`m7a:${execution.task}`]
}


function runSettings(input: Input) {
  const out: Input = { skipCompleted: input.skipCompleted !== false }
  for (const [key, label] of [['dailyMinutes', '日常模块限时'], ['weeklyMinutes', '周常模块限时']] as const) {
    const value = input[key]
    const number = value === undefined || value === '' ? limitDefaults[key] : Number(value)
    if (!Number.isInteger(number) || number < 0 || number > 9999) throw new Error(`${label}须为 0 到 9999 的整数分钟`)
    out[key] = number
  }
  return out
}

async function prepareEngine(input: Input, installation: HsrInstallation) {
  const engine = optionalText(input, 'engine') || 'm7a'
  if (engine === 'sra') {
    const launch = await sraLaunch({ ...input, engine }, {}, installation)
    return { engine, sraProfile: launch.sraProfile }
  }
  if (engine !== 'm7a' && engine !== 'combined') throw new Error('请选择支持的星穹铁道执行引擎')
  await m7aProgram(installation)
  if (engine === 'combined') {
    const steps = hsrCombinedSteps(input.steps)
    const second = await sraLaunch({ ...input, engine }, {}, installation)
    return { engine, steps, sraInstallationId: optionalText(input, 'sraInstallationId'), sraProfile: second.sraProfile }
  }
  const task = optionalText(input, 'task') || 'daily'
  if (!tasks.some(item => item.value === task)) throw new Error('请选择三月七支持的任务')
  return { engine, task }
}

const weeklySection = '周常与限时'
const nativeSection = '原生账号'
const taskSection = '任务覆盖'

export const hsr: AdapterSpec = {
  id: 'hsr', title: '崩坏：星穹铁道 · 三月七与 SRA', group: '游戏专项', supports: windowsOnly,
  installation: { kinds: [m7aKind, sraKind], required: true },
  isolation: { mode: 'managed', idle: m7aIdle },
  gameClock: ({ account }) => hsrClock(account),
  targets: { supports: [{ kind: 'pc', launch: 'script' }, { kind: 'cloud', launch: 'script' }, { kind: 'other' }], games: ['starrail'], desktopSession: true, perAccount: false },
  exceptions: [{
    kind: 'target.self-launch', summary: '游戏由三月七或 SRA 启动，包括云·星铁。MASuzuran 把游戏配置中 StarRail.exe 的路径交给它们，启动参数无法交接',
    reason: '三月七和 SRA 要自己启动本地游戏并登录，或经浏览器连接云·星铁，也没有接收启动参数的设置',
    scope: ['pc', 'cloud'],
  }, {
    kind: 'option.local-format', summary: '三月七副本名称列表读取三月七安装目录中的 instance_names.json，三月七更新后格式变化时可能暂时读不出来',
    reason: '三月七没有公开的副本列表接口，只能读取它自带的副本数据文件', scope: m7aInstanceSources,
  }, {
    kind: 'credential.handoff', summary: '三月七的更新源为 Mirror酱时，运行期间把脚本程序的 CDK（未填时为全局 CDK）交给三月七，供它下载缺少的模拟宇宙工具',
    reason: '三月七自己下载模拟宇宙工具，只从 config.yaml 读取 CDK；运行结束后由 MASuzuran 还原，运行日志中会隐去', scope: ['cdk'],
  }, {
    kind: 'isolation.plaintext', summary: '交出 CDK 的运行期间，三月七的 config.yaml 中含明文 CDK',
    reason: '三月七只能读取明文 CDK', scope: ['config.yaml#mirrorchyan_cdk'],
  }],
  // Original RunTimesLimit (3 attempts) and a log-idle limit; the module limits above are the original daily/weekly limits.
  runDefaults: { attempts: 3, idleMinutes: 30 },
  fromLegacy: hsrFromLegacy,
  description: '运行三月七、SRA 或按指定顺序组合两个引擎的任务。请先完成原生游戏和账号设置。',
  scriptFields: [{ key: 'engine', label: '运行引擎', kind: 'select', default: 'm7a', hint: '脚本程序须与引擎对应：三月七和双引擎选三月七，SRA 选 SRA。', options: [
    { value: 'm7a', label: '三月七' }, { value: 'sra', label: 'SRA' }, { value: 'combined', label: '三月七与 SRA 按序执行' },
  ] }, { key: 'task', label: '三月七任务', level: 3, kind: 'select', options: tasks, default: 'daily', required: true,
    visibleWhen: { key: 'engine', equals: 'm7a' } },
  { key: 'sraInstallationId', label: '双引擎使用的 SRA', kind: 'select', source: 'hsr.sra-installations', required: true, visibleWhen: { key: 'engine', equals: 'combined' },
    hint: '在「脚本程序」页登记的 SRA。运行前自动更新只作用于上方选择的脚本程序。' },
  { key: 'sraProfile', label: 'SRA 原生配置', kind: 'select', source: 'hsr.sra-profiles', sourceBy: 'engine', sourceInputs: ['installationId', 'sraInstallationId'],
    visibleWhen: { key: 'engine', in: ['sra', 'combined'] } },
  { key: 'steps', label: '双引擎任务顺序', level: 3, kind: 'multiselect', options: modules, required: true, visibleWhen: { key: 'engine', equals: 'combined' } },
  { key: 'skipCompleted', label: '本周已完成的差分宇宙与货币战争不再重复运行', kind: 'boolean', default: true, section: weeklySection,
    hint: `依据日志判定，按账号所在服务器的游戏日每周一重置，可在“周常进度”手动标记。` },
  { key: 'dailyMinutes', label: '日常模块限时（分钟）', kind: 'number', default: limitDefaults.dailyMinutes, min: 0, max: 9999, step: 1, section: weeklySection, hint: '每个日常模块的最长运行时间，0 为不限。' },
  { key: 'weeklyMinutes', label: '周常模块限时（分钟）', kind: 'number', default: limitDefaults.weeklyMinutes, min: 0, max: 9999, step: 1, section: weeklySection, hint: '差分宇宙与货币战争各自的上限，0 为不限；完整运行按两者之和计。' }],
  scriptSections: [{ title: weeklySection, level: 3, description: '周常去重和各模块的运行时长上限。', collapsed: true }],
  accountFields: [{ key: 'server', label: '游戏服务器', kind: 'select', default: 'cn', options: hsrServers.map(({ value, label }) => ({ value, label })),
    hint: '决定换日时间（均为当地 04:00），不修改三月七或 SRA 的设置。' },
    { ...profileOption('uid', '三月七原生账号（可选）', 'hsr.m7a-accounts', 'scriptId'), section: nativeSection, hint: '留空使用当前登录身份。' },
    { ...profileOption('sraProfile', 'SRA 原生配置覆盖（可选）', 'hsr.sra-profiles', 'scriptId'), section: nativeSection, plannable: true },
    { ...profileOption('task', '本账号三月七任务', 'hsr.account.m7a', 'scriptId'), section: taskSection, plannable: true, hint: '留空沿用托管任务。' },
    { ...profileOption('sraTask', '本账号 SRA 任务', 'hsr.account.sra', 'scriptId'), section: taskSection, plannable: true, hint: '留空运行所选档案的完整流程。' },
    { key: 'steps', label: '本账号双引擎任务顺序', kind: 'multiselect', source: 'hsr.account.combined', sourceBy: 'scriptId', section: taskSection, plannable: true, hint: '留空沿用托管顺序。' },
    ...m7aInstanceFields,
  ],
  optionSources: {
    'hsr.sra-profiles': sraProfileSource,
    'hsr.m7a-accounts': {
      // Reading the accounts starts m7a.exe, so the list is kept for a few minutes per M7A program.
      cache: { key: ({ config, installation }) => config.engine === 'sra' ? 'engine:sra' : installation?.path ?? '', ttl: 5 * 60_000 },
      async resolve({ config, installation }) {
        const status = await configuredM7aStatus(config, installation)
        return status && m7aAccounts(status)
      },
    },
    ...Object.fromEntries((['m7a', 'sra', 'combined'] as const).map(engine => [`hsr.account.${engine}`, {
      cache: false, resolve: ({ config }) => hsrAccountChoices(config, engine),
    } satisfies OptionSourceSpec])),
    ...m7aInstanceOptionSources,
  },
  accountSections: [
    { title: nativeSection, level: 3, description: '本账号使用的三月七账号与 SRA 配置，留空沿用当前设置。' },
    { title: taskSection, level: 2, description: '只作用于本账号，留空时继承托管配置。' },
    { title: m7aInstanceSection, level: 2, description: '三月七清体力时默认刷的副本，只对运行三月七的引擎生效，可在计划表中按天更换。', collapsed: true },
  ],
  detailComponents: script => [...(script.adapterConfig as Input ?? {}).engine === 'sra' ? [] as Component[] : [
    { type: 'metrics', title: '三月七状态', query: 'hsr.m7a.status', queryInput: { scriptId: script.id } },
    { type: 'form', title: '三月七原生设置', fixed: { scriptId: script.id }, action: 'hsr.m7a.configure',
      fields: [], submitLabel: '打开原生设置' },
  ] as Component[], ...progressComponents(script)],
  validateAccount(script, account) {
    accountExecution(script.adapterConfig as Input ?? {}, account)
    m7aInstanceChoice(account)
  },
  prepare: async (input, _previous, context) => ({ ...await prepareEngine(input, context?.installation), ...runSettings(input) }),
  async validateRun(script) {
    const config = script.adapterConfig as Input ?? {}
    const account = script.accountConfig as Input ?? {}
    const execution = accountExecution(config, account)
    // Plan values are only range-checked by the host; the per type limit is checked here, before the run starts.
    m7aInstanceChoice(account)
    if (execution.engine !== 'sra') await m7aProgram(script.installation)
    if (execution.engine === 'sra') await sraLaunch(config, account, script.installation, execution.sraTask)
    if (execution.engine === 'combined') await sraLaunch(config, account, script.installation)
  },
  run: async (script, options) => {
    const config = script.adapterConfig as Input ?? {}
    const account = script.accountConfig as Input ?? {}
    const execution = accountExecution(config, account)
    const steps = stepsFor(config, execution)
    const choice = m7aInstanceChoice(account)
    const usesM7a = steps.some(step => step.startsWith('m7a:'))
    const usesSra = steps.some(step => step.startsWith('sra:'))
    const logger = runLogger(options)
    await closeRunningPrograms([
      ...usesM7a ? m7aPrograms((await m7aProgram(script.installation)).installRoot) : [],
      ...usesSra ? sraPrograms((await sraProgram(config, script.installation)).installRoot) : [],
    ], { signal: options.signal, logger, executionTarget: script.executionTarget })
    const gamePath = hsrGamePath(options.target)
    if (options.target?.kind === 'pc') {
      if (!gamePath) logger.warn('所选游戏配置没有指向 StarRail.exe 的完整路径，沿用三月七或 SRA 自己的游戏路径')
      if (options.target.game.args.length) logger.warn('三月七和 SRA 不接收外部的游戏启动参数，游戏配置中的参数未使用')
    }
    if (usesM7a) await configureM7a(script, gamePath, choice, options)
    await runSteps(script, config, steps, options)
  },
}

function record(value: unknown): Input | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : undefined
}

const legacyModules: [string, string, string, string][] = [
  ['Daily', 'm7a:routine', 'sra:power', 'Daily'],
  ['ReceiveRewards', 'm7a:daily', 'sra:reward', 'ReceiveRewards'],
  ['DivergentUniverse', 'm7a:divergent', 'sra:divergent', 'DivergentUniverse'],
  ['CurrencyWars', 'm7a:currencywars', 'sra:currencywars', 'CurrencyWars'],
]

/** Original HSRConfig / HSRUserConfig to this adapter's fields. Cloud, game, update and credential settings are not
 * mapped, and the programs are registered on the script program page; which ones were set decides the engine. */
export function hsrFromLegacy(legacy: { type: string; config: Input }, scope: 'script' | 'account'): Input {
  if (scope === 'account') {
    const profile = text(record(legacy.config.Info)?.SRAProfile)
    return profile ? { sraProfile: profile } : {}
  }
  const config = legacy.config
  const info = record(config.Info) ?? {}
  const run = record(config.Run) ?? {}
  const mapping = record(config.TaskMapping) ?? {}
  const switches = record(config.TaskSwitch) ?? {}
  const m7a = text(info.M7APath)
  const sra = text(info.SRAPath)
  const output: Input = {}
  if (m7a && sra) {
    const steps = legacyModules.filter(([name]) => switches[name] === true)
      .map(([name, m7aStep, sraStep]) => mapping[name] === 'M7A' ? m7aStep : sraStep)
    const unique = [...new Set(steps)]
    if (unique.some(step => step.startsWith('m7a:')) && unique.some(step => step.startsWith('sra:'))) {
      Object.assign(output, { engine: 'combined', steps: unique })
    } else if (unique.every(step => step.startsWith('sra:')) && unique.length) Object.assign(output, { engine: 'sra' })
    else Object.assign(output, { engine: 'm7a' })
  } else if (sra) Object.assign(output, { engine: 'sra' })
  else if (m7a) Object.assign(output, { engine: 'm7a' })
  const profile = text(info.SRAProfile)
  if (profile && sra) output.sraProfile = profile
  for (const [from, to] of [['DailyTimeLimit', 'dailyMinutes'], ['WeeklyTimeLimit', 'weeklyMinutes']] as const) {
    const value = run[from]
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9999) output[to] = value
  }
  return output
}

function text(value: unknown) { return typeof value === 'string' ? value.trim() : '' }

/** Weekly progress table and a manual mark form, for every account of this script. */
function progressComponents(script: Script): Component[] {
  return [
    { type: 'table', title: '周常进度', query: 'hsr.progress', queryInput: { scriptId: script.id },
      columns: [{ key: 'account', label: '账号' }, ...progressKinds.map(({ value, label }) => ({ key: value, label }))] },
    { type: 'form', title: '手动标记周常进度', fixed: { scriptId: script.id }, action: 'hsr.progress.mark', result: true, submitLabel: '保存标记',
      fields: [
        { key: 'accountId', label: '账号', kind: 'select', source: 'hsr.accounts', sourceBy: 'scriptId', required: true },
        { key: 'kind', label: '项目', kind: 'select', required: true, options: progressKinds.map(({ value, label }) => ({ value, label })) },
        { key: 'state', label: '状态', kind: 'select', required: true, default: 'done', options: [{ value: 'done', label: '标记为本周已完成' }, { value: 'reset', label: '重置为未完成' }] },
      ] },
  ]
}

type ProgressAccount = { id: string; name: string; accountConfig?: unknown }

export async function progressRows(accounts: ProgressAccount[], now?: Date) {
  const store = progress
  return Promise.all(accounts.map(async account => {
    const { week } = gameDay(hsrClock(account.accountConfig as Input | undefined), now)
    const status = store ? await store.status(account.id, week) : undefined
    return { id: account.id, account: account.name, ...Object.fromEntries(progressKinds.map(({ value }) => [value, status?.[value] ? '本周已完成' : '未完成'])) }
  }))
}

export async function markProgress(account: ProgressAccount, kind: unknown, state: unknown) {
  if (!progress) throw new Error('周常进度存储不可用')
  if (!progressKinds.some(item => item.value === kind)) throw new Error('请选择有效的进度项目')
  if (state !== 'done' && state !== 'reset') throw new Error('请选择有效的状态')
  await progress.mark(account.id, kind as ProgressKind, state === 'done', gameDay(hsrClock(account.accountConfig as Input | undefined)).week, state === 'done' ? '手动标记' : undefined)
}
