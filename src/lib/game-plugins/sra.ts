import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { runProcess, type Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, configName, existingPath, optionalText, prepareExecutable } from '../../shared/game-plugins/native.ts'
import { profilesIn } from '../../shared/game-plugins/profile-options.ts'

const sraProgram = (input: Input) => prepareExecutable(input, 'SRA-cli.exe', ['sra-cli.exe'])

export function sraConfigRoot() {
  const appData = process.env.APPDATA
  return join(appData && isAbsolute(appData) ? appData : join(homedir(), '.config'), 'SRA', 'configs')
}

export async function sraProfiles(input: Input) {
  if (input.engine !== 'sra' && input.engine !== 'combined') return null
  const command = input.engine === 'combined' ? input.sraCommand : input.command
  if (!command) return []
  await sraProgram({ command })
  return profilesIn(sraConfigRoot())
}

const singleTasks = {
  start: 'StartGameTask', power: 'TrailblazePowerTask', reward: 'ReceiveRewardsTask',
} as const

type SraMode = 'full' | keyof typeof singleTasks

export async function sraLaunch(config: Input, account: Input, mode: SraMode = 'full') {
  const { command, installRoot: cwd } = await sraProgram(config)
  const sraProfile = configName(optionalText(account, 'sraProfile') || optionalText(config, 'sraProfile'), 'SRA 原生配置')
  const pathname = await existingPath(join(sraConfigRoot(), `${sraProfile}.json`), 'SRA 原生配置文件')
  if (/["\u0000-\u001f]/u.test(pathname)) throw new Error('SRA 配置路径含不支持的字符')
  try {
    const value: unknown = JSON.parse((await readFile(pathname, 'utf8')).replace(/^\uFEFF/u, ''))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SRA 配置的根节点必须是对象')
  } catch (error) { throw new Error('SRA 原生配置无法读取，请在 SRA 中核对档案', { cause: error }) }
  const run = mode === 'full' ? `run "${pathname}"` : `single ${singleTasks[mode]} --config "${pathname}"`
  return { command, cwd, sraProfile, args: ['--no-admin', '--inline', run, 'quit'] }
}

export function sraObservation(mode: SraMode = 'full') {
  let reportedCompletion = false
  let skipped = false
  let errorOutput: string | undefined
  return {
    consume(text: string) {
      const line = text.replace(/\u001b\[[0-9;]*m/gu, '').trim()
      if (mode === 'full' && /\bAll tasks completed\.$/u.test(line)) reportedCompletion = true
      if (mode !== 'full' && /(?:任务\s+['"].+['"]\s+已完成。|Task\s+['"].+['"]\s+(?:completed|has been completed)\.|Задача\s+['"].+['"]\s+завершен[ао]?\.)$/iu.test(line)) {
        reportedCompletion = true
      }
      if (/没有选中的任务|no (?:selected tasks|tasks (?:were )?selected)|нет выбранных задач/iu.test(line)) skipped = true
      if (/\[FAIL\]|(?:^|\s)ERROR(?:\s|:|\])|Traceback \(most recent call last\)/u.test(line)) errorOutput = line.slice(0, 400)
    },
    finish() {
      if (skipped) throw new Error('所选 SRA 配置没有启用可运行的任务')
      if (!reportedCompletion) throw new Error(`SRA 未报告任务完成${errorOutput ? `：${errorOutput}` : ''}`)
    },
  }
}

export async function runSra(script: Script, options: RunOptions, mode: SraMode = 'full') {
  const launch = await sraLaunch(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {}, mode)
  await assertWindowsProgramIdle(launch.command, options.signal)
  const observation = sraObservation(mode)
  await runProcess({ ...script, ...launch, env: { ...script.env, PYTHONIOENCODING: 'utf-8' } }, {
    ...options, log: line => { options.log(line); observation.consume(line) },
  })
  observation.finish()
}
