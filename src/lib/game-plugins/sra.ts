import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { runProcess, type Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { configName, existingPath, optionalText } from '@auto-mas/plugin-sdk/server/native-program'
import { profileSource } from '@auto-mas/plugin-sdk/server/profile-options'
import { errorText, runLogger } from '@auto-mas/plugin-sdk/server/logging'
import { failureLine } from './hsr-log.ts'
import { sraProgram, type HsrInstallation } from './hsr-program.ts'

/** The selected game's own program, which M7A and SRA both start by its full path. */
export function hsrGamePath(target: RunOptions['target']) {
  if (target?.kind !== 'pc') return undefined
  return [target.game.executable, target.game.windowExecutable].find(path => path && isAbsolute(path) && /(?:^|[\\/])StarRail\.exe$/iu.test(path))
}

export function sraConfigRoot() {
  const appData = process.env.APPDATA
  return join(appData && isAbsolute(appData) ? appData : join(homedir(), '.config'), 'SRA', 'configs')
}

let workRoot = tmpdir()
/** Where temporary SRA profiles for single cosmic-strife modules are written. */
export function useSraWorkRoot(directory: string) { workRoot = directory }

/** `hsr.sra-profiles`: SRA profiles in its config folder, for scripts that run SRA (alone or combined with M7A). */
export const sraProfileSource = profileSource(async ({ config, installation }) => {
  if (config.engine !== 'sra' && config.engine !== 'combined') return null
  await sraProgram(config, installation)
  return sraConfigRoot()
})

/**
 * The original's automatic choice for an empty profile: `Default.json` when present,
 * otherwise the first profile by case-insensitive file name.
 */
export async function autoSraProfile(root = sraConfigRoot()) {
  const names = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).map(entry => entry.name.slice(0, -5))
  if (names.includes('Default')) return 'Default'
  const first = names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))[0]
  if (!first) throw new Error('SRA 配置目录下没有任何配置档案，请先在 SRA 中保存一次设置')
  return first
}

const singleTasks = {
  start: 'StartGameTask', power: 'TrailblazePowerTask', reward: 'ReceiveRewardsTask',
  divergent: 'CosmicStrifeTask', currencywars: 'CosmicStrifeTask',
} as const

export type SraMode = 'full' | keyof typeof singleTasks
export const sraModes: readonly SraMode[] = ['full', 'start', 'power', 'reward', 'divergent', 'currencywars']

/** Same switches the original wrote for its DivergentUniverse / CurrencyWars modules. */
const cosmicOverrides: Partial<Record<SraMode, Record<string, boolean>>> = {
  divergent: { enabled: true, 'divergentUniverse.enabled': true, 'currencyWars.enabled': false },
  currencywars: { enabled: true, 'divergentUniverse.enabled': false, 'currencyWars.enabled': true },
}

/** SRA-cli reads JSON in the system ANSI code page, so the temporary copy is written ASCII-only. */
const asciiJson = (value: unknown) => JSON.stringify(value, null, 4).replace(/[\u0080-￿]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

async function readProfile(pathname: string) {
  try {
    const value: unknown = JSON.parse((await readFile(pathname, 'utf8')).replace(/^﻿/u, ''))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SRA 配置的根节点必须是对象')
    return value as Input
  } catch (error) { throw new Error('SRA 原生配置无法读取，请在 SRA 中核对档案', { cause: error }) }
}

export async function sraLaunch(config: Input, account: Input, installation: HsrInstallation, mode: SraMode = 'full', gamePath?: string) {
  const { command, installRoot: cwd } = await sraProgram(config, installation)
  const chosen = optionalText(account, 'sraProfile') || optionalText(config, 'sraProfile')
  const sraProfile = configName(chosen || await autoSraProfile(), 'SRA 原生配置')
  const pathname = await existingPath(join(sraConfigRoot(), `${sraProfile}.json`), 'SRA 原生配置文件')
  if (/["\u0000-\u001f]/u.test(pathname)) throw new Error('SRA 配置路径含不支持的字符')
  const profile = await readProfile(pathname)
  const overrides = cosmicOverrides[mode]
  if (overrides && (!profile.cosmicStrife || typeof profile.cosmicStrife !== 'object' || Array.isArray(profile.cosmicStrife))) {
    throw new Error('所选 SRA 档案没有旷宇纷争设置，请先在 SRA 中保存一次该档案')
  }
  // SRA only opens the game in these modes. Without a start section the profile is too old to take a path.
  const start = profile.startGame
  const launch = gamePath && (mode === 'full' || mode === 'start') && start && typeof start === 'object' && !Array.isArray(start)
    ? { ...start as Input, 'game.path': gamePath, 'game.useGlobalPath': false } : undefined
  const args = (path: string) => ['--no-admin', '--inline', mode === 'full' ? `run "${path}"` : `single ${singleTasks[mode]} --config "${path}"`, 'quit']
  return {
    command, cwd, sraProfile, args: args(pathname),
    /** Writes a temporary copy with only this module enabled and the selected game's path; the native profile stays untouched. */
    async materialize(): Promise<{ args: string[]; cleanup(): Promise<void> }> {
      if (!overrides && !launch) return { args: args(pathname), cleanup: async () => {} }
      await mkdir(workRoot, { recursive: true })
      const directory = await mkdtemp(join(workRoot, 'hsr-sra-'))
      const path = join(directory, `${sraProfile}.json`)
      if (/["\u0000-\u001f]/u.test(path)) {
        await rm(directory, { recursive: true, force: true })
        throw new Error('SRA 临时配置路径含不支持的字符')
      }
      await writeFile(path, asciiJson({ ...profile, ...launch ? { startGame: launch } : {},
        ...overrides ? { cosmicStrife: { ...profile.cosmicStrife as Input, ...overrides } } : {} }), 'utf8')
      return { args: args(path), cleanup: () => rm(directory, { recursive: true, force: true }) }
    },
  }
}

export function sraObservation(mode: SraMode = 'full') {
  let reportedCompletion = false
  let skipped = false
  let errorOutput: string | undefined
  let failed: string | undefined
  return {
    consume(text: string) {
      const line = text.replace(/\u001b\[[0-9;]*m/gu, '').trim()
      failed ??= failureLine([line])
      if (mode === 'full' && /\bAll tasks completed\.$/u.test(line)) reportedCompletion = true
      if (mode !== 'full' && /(?:任务\s+['"].+['"]\s+已完成。|Task\s+['"].+['"]\s+(?:completed|has been completed)\.|Задача\s+«.+»\s+выполнена\.)$/iu.test(line)) {
        reportedCompletion = true
      }
      if (/没有选中的任务|No task is selected in|не выбрано ни одной задачи/iu.test(line)) skipped = true
      if (/\[FAIL\]|(?:^|\s)ERROR(?:\s|:|\])|Traceback \(most recent call last\)/u.test(line)) errorOutput = line.slice(0, 400)
    },
    finish() {
      if (skipped) throw new Error('所选 SRA 配置没有启用可运行的任务')
      // SRA-cli always exits with 0; the original also failed a run whose output carried a definite failure.
      if (failed) throw new Error(`SRA 报告任务失败：${failed.slice(0, 400)}`)
      if (!reportedCompletion) throw new Error(`SRA 未报告任务完成${errorOutput ? `：${errorOutput}` : ''}`)
    },
  }
}

export async function runSra(script: Script, options: RunOptions, mode: SraMode = 'full') {
  const launch = await sraLaunch(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {}, script.installation, mode, hsrGamePath(options.target))
  const observation = sraObservation(mode)
  const logger = runLogger(options)
  const prepared = await launch.materialize()
  try {
    await runProcess({ ...script, command: launch.command, cwd: launch.cwd, args: prepared.args, env: { ...script.env, PYTHONIOENCODING: 'utf-8' } }, {
      ...options, log: line => { options.log(line); observation.consume(line) },
    })
  } finally {
    await prepared.cleanup().catch(error => logger.debug(`删除 SRA 临时配置失败：${errorText(error)}`))
  }
  observation.finish()
}
