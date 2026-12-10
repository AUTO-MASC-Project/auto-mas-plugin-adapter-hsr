import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { textList, type AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import { stopProcess, type Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, executableField, existingPath, openNativeEditor, optionalText, prepareExecutable, requiredText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { profileOption } from '../../shared/game-plugins/profile-options.ts'
import { runSra, sraLaunch } from './sra.ts'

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
  { value: 'sra:full', label: 'SRA · 完整运行所选档案' },
]
const modules = [...m7aModules, ...sraModules]
const sraTasks = sraModules.map(({ value, label }) => ({ value: value.slice(4), label: label.slice(6) }))

export function hsrAccountChoices(config: Input, engine: 'm7a' | 'sra' | 'combined') {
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

export async function configuredM7aStatus(config: Input) {
  if (config.engine === 'sra') return null
  const unsupported = windowsOnly()
  if (unsupported) throw new Error(unsupported)
  const { command, installRoot } = await prepareExecutable(config, '三月七公开 CLI', ['m7a.exe'])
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

export async function openM7aTool(config: Input, mode: 'configure' | 'update', claim: (path: string) => () => void) {
  if (config.engine === 'sra') throw new Error('当前托管未配置三月七')
  const unsupported = windowsOnly()
  if (unsupported) throw new Error(unsupported)
  const { command, installRoot } = await prepareExecutable(config, '三月七公开 CLI', ['m7a.exe'])
  const release = claim(installRoot)
  try {
    const status = await readM7aStatus(commandAt(command, installRoot), AbortSignal.timeout(15_000))
    if (status.active_run) throw new Error('请等待当前三月七任务结束')
    const launcher = await existingPath(join(installRoot, 'March7th Launcher.exe'), '三月七图形界面')
    await assertWindowsProgramIdle(launcher, AbortSignal.timeout(10_000))
    const tool = mode === 'update' ? await existingPath(join(installRoot, 'March7th Updater.exe'), '三月七更新器') : launcher
    await openNativeEditor(tool, installRoot, release)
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
    if (sraTask !== 'full' && sraTask !== 'start' && sraTask !== 'power' && sraTask !== 'reward') {
      throw new Error('请选择 SRA 支持的任务')
    }
    return { engine, sraTask } as const
  }
  const task = optionalText(account, 'task') || optionalText(config, 'task') || 'daily'
  if (!tasks.some(entry => entry.value === task)) throw new Error('请选择三月七支持的任务')
  return { engine: 'm7a', task } as const
}

function sraConfig(config: Input): Input {
  return config.engine === 'combined' ? { ...config, command: config.sraCommand } : config
}

async function runMarch(script: Script, task: string, options: RunOptions) {
  const config = script.adapterConfig as Input ?? {}
  const account = script.accountConfig as Input ?? {}
  const command = requiredText(config, 'command', '三月七公开 CLI')
  const cwd = requiredText(config, 'installRoot', '三月七安装目录')
  await runM7a(commandAt(command, cwd), waitRecord, { task, uid: optionalText(account, 'uid') }, options.signal, options.log, options.started)
}

async function runCombined(script: Script, config: Input, steps: string[], options: RunOptions) {
  const linkedSra = { ...script, adapterConfig: sraConfig(config) }
  let started = false
  const moduleOptions: RunOptions = { ...options, started(message) {
    if (started) return
    started = true
    options.started?.(message)
  } }
  for (const step of steps) {
    options.signal.throwIfAborted()
    options.log(modules.find(item => item.value === step)!.label)
    const [engine, module] = step.split(':')
    if (engine === 'sra') await runSra(linkedSra, moduleOptions, module as 'start' | 'power' | 'reward' | 'full')
    else await runMarch(script, module, moduleOptions)
  }
}

export const hsr: AdapterSpec = {
  id: 'hsr', title: '崩坏：星穹铁道 · 三月七与 SRA', group: '游戏专项', supports: windowsOnly,
  description: '运行三月七、SRA 或按指定顺序组合两个引擎的任务。请先完成原生游戏和账号设置。',
  scriptFields: [{ key: 'engine', label: '运行引擎', kind: 'select', default: 'm7a', options: [
    { value: 'm7a', label: '三月七' }, { value: 'sra', label: 'SRA' }, { value: 'combined', label: '三月七与 SRA 按序执行' },
  ] }, executableField('主程序（双引擎时请选择 m7a.exe）'), { key: 'task', label: '三月七任务', kind: 'select', options: tasks, default: 'daily', required: true,
    visibleWhen: { key: 'engine', equals: 'm7a' } },
  { key: 'sraCommand', label: 'SRA-cli.exe', kind: 'hostpath', visibleWhen: { key: 'engine', equals: 'combined' } },
  { key: 'sraProfile', label: 'SRA 原生配置', kind: 'select', source: 'hsr.sra-profiles', sourceBy: 'engine', sourceInputs: ['command', 'sraCommand'] },
  { key: 'steps', label: '双引擎任务顺序', kind: 'multiselect', options: modules, visibleWhen: { key: 'engine', equals: 'combined' } }],
  accountFields: [{ ...profileOption('uid', '三月七原生账号（可选）', 'hsr.m7a-accounts', 'scriptId'), hint: '留空使用当前登录身份。' },
    profileOption('sraProfile', 'SRA 原生配置覆盖（可选）', 'hsr.sra-profiles', 'scriptId'),
    { ...profileOption('task', '本账号三月七任务', 'hsr.account.m7a', 'scriptId'), hint: '留空沿用托管任务。' },
    { ...profileOption('sraTask', '本账号 SRA 任务', 'hsr.account.sra', 'scriptId'), hint: '留空运行所选档案的完整流程。' },
    { key: 'steps', label: '本账号双引擎任务顺序', kind: 'multiselect', source: 'hsr.account.combined', sourceBy: 'scriptId', hint: '留空沿用托管顺序。' },
  ],
  detailComponents: script => (script.adapterConfig as Input ?? {}).engine === 'sra' ? [] : [
    { type: 'metrics', title: '三月七状态', query: 'hsr.m7a.status', queryInput: { scriptId: script.id } },
    { type: 'form', title: '三月七原生设置', fixed: { scriptId: script.id }, action: 'hsr.m7a.configure',
      fields: [], submitLabel: '打开原生设置' },
    { type: 'form', title: '三月七更新', fixed: { scriptId: script.id }, action: 'hsr.m7a.update',
      fields: [], submitLabel: '打开原生更新器' },
  ],
  validateAccount(script, account) { accountExecution(script.adapterConfig as Input ?? {}, account) },
  prepare: async input => {
    const engine = optionalText(input, 'engine') || 'm7a'
    if (engine === 'sra') {
      const launch = await sraLaunch(input, {})
      return { command: launch.command, installRoot: launch.cwd, engine, sraProfile: launch.sraProfile }
    }
    if (engine !== 'm7a' && engine !== 'combined') throw new Error('请选择支持的星穹铁道执行引擎')
    const paths = await prepareExecutable(input, '三月七公开 CLI', ['m7a.exe'])
    if (engine === 'combined') {
      const steps = hsrCombinedSteps(input.steps)
      const second = await sraLaunch(sraConfig({ ...input, engine }), {})
      return { ...paths, engine, steps, sraCommand: second.command, sraInstallRoot: second.cwd, sraProfile: second.sraProfile }
    }
    const task = optionalText(input, 'task') || 'daily'
    if (!tasks.some(item => item.value === task)) throw new Error('请选择三月七支持的任务')
    return { ...paths, engine, task }
  },
  async validateRun(script) {
    const config = script.adapterConfig as Input ?? {}
    const account = script.accountConfig as Input ?? {}
    const execution = accountExecution(config, account)
    if (execution.engine === 'sra') await sraLaunch(config, account, execution.sraTask)
    if (execution.engine === 'combined') await sraLaunch(sraConfig(config), account)
  },
  run: async (script, options) => {
    const config = script.adapterConfig as Input ?? {}
    const execution = accountExecution(config, script.accountConfig as Input ?? {})
    if (execution.engine === 'sra') return runSra(script, options, execution.sraTask)
    if (execution.engine === 'combined') return runCombined(script, config, execution.steps, options)
    await runMarch(script, execution.task, options)
  },
}
