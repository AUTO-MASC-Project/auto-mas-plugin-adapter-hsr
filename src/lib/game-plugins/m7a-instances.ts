import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { ManagedFiles } from '@auto-mas/plugin-sdk/server/adapters'
import type { OptionContext, OptionSourceSpec } from '@auto-mas/plugin-sdk/server/option-sources'
import { NonRetryableError } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Field, Input } from '@auto-mas/plugin-sdk/server/ui'
import { optionalText } from '@auto-mas/plugin-sdk/server/native-program'
import { m7aProgram } from './hsr-program.ts'

/**
 * M7A's default instance (config.yaml `instance_type`, `instance_names`, `instance_names_challenge_count`), chosen per
 * account and plannable per day (docs/contracts/plans.md). The values are written into M7A's own config.yaml through
 * the host's managed-files session and undone when the run ends.
 */

/** M7A's `instance_type` choices with their longest batch (module/instance_limits.py INSTANCE_LIMITS). */
export const m7aInstanceTypes: { value: string; label: string; limit: number }[] = [
  { value: '拟造花萼（金）', label: '拟造花萼（金）', limit: 24 },
  { value: '拟造花萼（赤）', label: '拟造花萼（赤）', limit: 24 },
  { value: '凝滞虚影', label: '凝滞虚影', limit: 8 },
  { value: '侵蚀隧洞', label: '侵蚀隧洞', limit: 6 },
  { value: '饰品提取', label: '饰品提取', limit: 6 },
]
const typeValues = m7aInstanceTypes.map(item => item.value)

export const m7aInstanceSection = '副本选择'
export const m7aInstanceSources = ['hsr.m7a-instances']

/** Account fields; all plannable. Shown only for engines that run M7A (the sources answer null for SRA). */
export const m7aInstanceFields: Field[] = [
  { key: 'm7aInstanceType', label: '三月七副本类型', kind: 'select', source: 'hsr.m7a-instance-types', sourceBy: 'scriptId',
    section: m7aInstanceSection, plannable: true, hint: '留空沿用三月七中的设置。选择后，运行期间暂停三月七自带的体力计划。' },
  { key: 'm7aInstanceName', label: '三月七副本名称', kind: 'select', source: 'hsr.m7a-instances', sourceBy: 'scriptId', sourceInputs: ['m7aInstanceType'],
    visibleWhen: { key: 'm7aInstanceType', in: typeValues }, section: m7aInstanceSection, plannable: true, hint: '留空沿用三月七中该类型的副本。' },
  { key: 'm7aChallengeCount', label: '三月七连续挑战次数', kind: 'number', min: 1, max: 24, step: 1,
    section: m7aInstanceSection, plannable: true,
    hint: '每批最多挑战的次数，留空沿用三月七中的设置；副本类型留空时改的是三月七当前类型的次数。花萼最多 24，凝滞虚影最多 8，侵蚀隧洞与饰品提取最多 6。' },
]

const runsM7a = (config: Readonly<Input>) => config.engine !== 'sra'
const namesFile = (installRoot: string) => join(installRoot, 'assets', 'config', 'instance_names.json')
const m7aRoot = async ({ installation }: OptionContext) => (await m7aProgram(installation)).installRoot

/** M7A's instance_names.json: instance type → name → short description. */
async function readInstanceNames(installRoot: string) {
  let value: unknown
  try { value = JSON.parse((await readFile(namesFile(installRoot), 'utf8')).replace(/^﻿/u, '')) }
  catch (error) { throw new Error('无法读取三月七的副本列表（assets/config/instance_names.json），请确认三月七安装完整', { cause: error }) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('三月七的副本列表格式无法识别')
  return value as Record<string, unknown>
}

function namesOf(names: Record<string, unknown>, type: string) {
  const group = names[type]
  return group && typeof group === 'object' && !Array.isArray(group) ? group as Record<string, unknown> : undefined
}

export const m7aInstanceOptionSources: Record<string, OptionSourceSpec> = {
  'hsr.m7a-instance-types': { cache: false, resolve: ({ config }) => runsM7a(config) ? m7aInstanceTypes.map(({ value, label }) => ({ value, label })) : null },
  'hsr.m7a-instances': {
    localFormat: true,
    cache: {
      key: async context => runsM7a(context.config) ? `${await m7aRoot(context)}\0${String(context.config.m7aInstanceType ?? '')}` : 'engine:sra',
      watch: async context => runsM7a(context.config) ? [namesFile(await m7aRoot(context))] : [],
    },
    async resolve(context) {
      const { config } = context
      const type = typeof config.m7aInstanceType === 'string' ? config.m7aInstanceType : ''
      if (!runsM7a(config) || !typeValues.includes(type)) return null
      const group = namesOf(await readInstanceNames(await m7aRoot(context)), type)
      if (!group) throw new Error(`三月七的副本列表中没有「${type}」`)
      return Object.entries(group).map(([name, description]) => ({
        value: name, label: name, group: type, ...typeof description === 'string' && description ? { description } : {},
      }))
    },
  },
}

/** Without `type` the count applies to the type M7A's own config.yaml has; the name always needs a type. */
export type M7aInstanceChoice = { type?: string; name?: string; count?: number }

function checkCount(type: string, count: number) {
  const entry = m7aInstanceTypes.find(item => item.value === type)
  if (!entry) throw new NonRetryableError(`三月七副本类型「${type}」无效`)
  if (!(Number.isInteger(count) && count >= 1 && count <= entry.limit)) throw new NonRetryableError(`「${type}」的连续挑战次数须为 1 到 ${entry.limit} 的整数`)
}

/** The account's (plan-merged) instance choice, or undefined when M7A's own setting stays. A bad choice fails without retries. */
export function m7aInstanceChoice(account: Readonly<Input>): M7aInstanceChoice | undefined {
  const type = optionalText(account as Input, 'm7aInstanceType') || undefined
  const name = type ? optionalText(account as Input, 'm7aInstanceName') || undefined : undefined
  const raw = account.m7aChallengeCount
  const count = raw === undefined || raw === null || raw === '' ? undefined : Number(raw)
  if (type && !typeValues.includes(type)) throw new NonRetryableError(`三月七副本类型「${type}」无效`)
  if (count !== undefined) {
    if (type) checkCount(type, count)
    else if (!(Number.isInteger(count) && count >= 1 && count <= 24)) throw new NonRetryableError('三月七连续挑战次数须为 1 到 24 的整数')
  }
  if (!type && count === undefined) return undefined
  return { ...type ? { type } : {}, ...name ? { name } : {}, ...count !== undefined ? { count } : {} }
}

/** One top-level string of M7A's own config.yaml. */
async function configValue(configFile: string, key: string) {
  const text = (await readFile(configFile, 'utf8')).replace(/^\uFEFF/u, '')
  return new RegExp(`^${key}:[ \\t]*(['"]?)(.*?)\\1[ \\t]*(?:#.*)?$`, 'mu').exec(text)?.[2]!.trim()
}

/** M7A's own `instance_type`, the template a count-only override applies to. */
async function templateType(configFile: string) {
  let type: string | undefined
  try { type = await configValue(configFile, 'instance_type') }
  catch (error) { throw new Error('无法读取三月七的配置文件，不能确定当前副本类型', { cause: error }) }
  if (!type || !typeValues.includes(type)) throw new NonRetryableError('三月七配置中的副本类型无法识别，请在「三月七副本类型」中选择后再设置连续挑战次数')
  return type
}

/**
 * The path M7A itself resolves (utils/paths.py config_path, reported by `m7a.exe --status` as config_file), so a custom data
 * folder is respected.
 */
export function m7aConfigFile(status: Readonly<Input>) {
  const file = status.config_file
  if (typeof file !== 'string' || !isAbsolute(file) || basename(file).toLowerCase() !== 'config.yaml') throw new Error('三月七状态缺少有效的配置文件路径')
  return file
}

/**
 * Writes the choice into M7A's config.yaml for this run and returns the type it applies to. When a type is chosen `power_plan` is emptied as well: M7A would otherwise spend stamina on its own plan
 * instead of the instance MASuzuran chose. A count alone keeps M7A's type and plan.
 */
export async function applyM7aInstance(files: ManagedFiles, installRoot: string, configFile: string, choice: M7aInstanceChoice) {
  const type = choice.type ?? await templateType(configFile)
  if (choice.count !== undefined) checkCount(type, choice.count)
  if (choice.name) {
    const group = namesOf(await readInstanceNames(installRoot), type)
    if (!group || !Object.hasOwn(group, choice.name)) throw new NonRetryableError(`三月七没有「${type}」副本「${choice.name}」，请重新选择`)
  }
  const leaves: [string[], unknown][] = choice.type ? [[['power_plan'], []], [['instance_type'], choice.type]] : []
  if (choice.name) leaves.push([['instance_names', type], choice.name])
  if (choice.count !== undefined) leaves.push([['instance_names_challenge_count', type], choice.count])
  await files.patch(configFile, leaves, { format: 'yaml' })
  return type
}

/**
 * Lends M7A the Mirror酱 CDK for this run. While its update source is Mirror酱, M7A downloads a missing simulated universe
 * tool with the plain `mirrorchyan_cdk` of config.yaml (tasks/weekly/universe.py) and stops without one. With another
 * source nothing reads the CDK, so it stays out of the file.
 */
export async function applyM7aCdk(files: ManagedFiles, configFile: string, cdk: string) {
  if (await configValue(configFile, 'update_source') !== 'MirrorChyan') return false
  await files.patch(configFile, [[['mirrorchyan_cdk'], cdk]], { format: 'yaml' })
  return true
}

/** Idle check before the host undoes edits a crashed run left in config.yaml: no m7a.exe may be running. */
export async function m7aIdle(): Promise<true | string> {
  if (process.platform !== 'win32') return true
  try {
    const ids = await new Promise<string>((resolve, reject) => execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-Process -Name m7a -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id',
    ], { windowsHide: true, timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolve(stdout)))
    return ids.trim() ? '三月七（m7a.exe）仍在运行，请等待其结束后再还原配置' : true
  } catch (error) {
    return `无法检查三月七是否在运行：${error instanceof Error ? error.message : String(error)}`
  }
}
