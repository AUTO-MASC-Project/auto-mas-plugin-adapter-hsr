import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseUpdater, type InstallationProvider, type InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, existingPath, optionalText } from '@auto-mas/plugin-sdk/server/native-program'

/** 三月七与 SRA 的脚本程序类型。 */
export const m7aKind = 'm7a'
export const sraKind = 'sra'
const m7aCli = 'm7a.exe'
const m7aAssistant = 'March7th Assistant.exe'
export const m7aLauncher = 'March7th Launcher.exe'
const sraCli = 'SRA-cli.exe'
/** Every program that uses the engine's configuration. */
export const m7aPrograms = (root: string) => [m7aCli, m7aAssistant, m7aLauncher].map(name => join(root, name))
export const sraPrograms = (root: string) => [sraCli, 'SRA.exe'].map(name => join(root, name))

export type HsrInstallation = Pick<InstallationSnapshot, 'path' | 'kind'> | undefined
export type Program = { command: string; installRoot: string }

// The host links one script program to a script. The entry point supplies the lookup for the second one of a dual-engine script.
let find: (id: string) => InstallationSnapshot | undefined = () => undefined
export function useInstallations(lookup: typeof find | undefined) { find = lookup ?? (() => undefined) }

const isFile = (path: string) => stat(path).then(info => info.isFile(), () => false)

/** The M7A command line of a script whose engine is M7A or both. */
export async function m7aProgram(installation: HsrInstallation): Promise<Program> {
  if (!installation?.path) throw new Error('请选择三月七（在「脚本程序」页登记）')
  if (installation.kind !== m7aKind) throw new Error('运行三月七时，脚本程序须选择三月七')
  const command = join(installation.path, m7aCli)
  if (!await isFile(command)) throw new Error('三月七目录中没有 m7a.exe，请先在「脚本程序」页更新三月七')
  return { command: await existingPath(command, m7aCli), installRoot: installation.path }
}

/** The installation SRA runs from: the main one for the SRA engine, the second one for both engines. */
export function sraInstallation(config: Readonly<Input>, installation: HsrInstallation): HsrInstallation {
  if (config.engine !== 'combined') return installation
  const id = optionalText(config as Input, 'sraInstallationId')
  if (!id) throw new Error('请选择双引擎使用的 SRA（在「脚本程序」页登记）')
  const second = find(id)
  if (!second) throw new Error('双引擎使用的 SRA 已删除或停用，请重新选择')
  return second
}

export async function sraProgram(config: Readonly<Input>, installation: HsrInstallation): Promise<Program> {
  const selected = sraInstallation(config, installation)
  if (!selected?.path) throw new Error('请选择 SRA（在「脚本程序」页登记）')
  if (selected.kind !== sraKind) throw new Error('运行 SRA 时，脚本程序须选择 SRA')
  return { command: await existingPath(join(selected.path, sraCli), sraCli), installRoot: selected.path }
}

const m7aMirror = { rid: 'March7thAssistant', platform: {} }
const m7aGithub = { repository: 'moesnow/March7thAssistant', asset: (name: string) => name === 'March7thAssistant_full.zip' }

export const m7aProvider: InstallationProvider = {
  label: '三月七小助手', pathKind: 'directory', pathHint: '选择含 March7th Assistant.exe 的目录。',
  async inspect(path) {
    // Older releases have no m7a.exe. They can be registered, so that MASuzuran can update them.
    if (!await isFile(join(path, m7aCli)) && !await isFile(join(path, m7aAssistant))) throw new Error('目录中没有 m7a.exe 或 March7th Assistant.exe')
    const version = (await readFile(join(path, 'assets', 'config', 'version.txt'), 'utf8').catch(() => '')).trim()
    return { name: '三月七小助手', version: /^v?\d[\w.-]*$/u.test(version) ? version : undefined }
  },
  catalog: [{ id: 'm7a', label: '三月七小助手', description: '崩坏：星穹铁道自动化', mirrorchyan: m7aMirror, github: m7aGithub }],
  updater: releaseUpdater({
    mirrorchyan: () => m7aMirror,
    github: () => m7aGithub,
    // The simulated universe tools keep the user's settings beside their program.
    preserve: ['config.yaml', 'settings', 'logs', 'temp', 'userdata', '3rdparty/Fhoe-Rail/config.json',
      ...['info.yml', 'info_old.yml', 'logs'].map(name => `3rdparty/Auto_Simulated_Universe/${name}`)],
    requires: [m7aCli, m7aLauncher],
    async install(installation, artifact, context) {
      for (const program of m7aPrograms(installation.path)) await assertWindowsProgramIdle(program, context.signal)
      await context.installArchive(artifact.file, artifact.type)
    },
  }),
}

const sraMirror = { rid: 'StarRailAssistant', platform: {} }
const sraGithub = { repository: 'Shasnow/StarRailAssistant', asset: (name: string) => /^StarRailAssistant_v[\d.]+\.zip$/iu.test(name) }

export const sraProvider: InstallationProvider = {
  label: 'SRA', pathKind: 'directory', pathHint: '选择含 SRA-cli.exe 的目录。自行安装的 SRA 扩展在更新后需要重新安装。',
  async inspect(path) {
    await existingPath(join(path, sraCli), sraCli)
    const source = await readFile(join(path, 'SRACore', 'util', 'const.py'), 'utf8').catch(() => '')
    return { name: 'SRA', version: /^VERSION\s*=\s*["']([^"']+)["']/mu.exec(source)?.[1] }
  },
  catalog: [{ id: 'sra', label: 'SRA', description: '崩坏：星穹铁道自动化', mirrorchyan: sraMirror, github: sraGithub }],
  updater: releaseUpdater({
    mirrorchyan: () => sraMirror,
    github: () => sraGithub,
    preserve: ['log'],
    requires: [sraCli, 'SRACore'],
    async install(installation, artifact, context) {
      for (const program of sraPrograms(installation.path)) await assertWindowsProgramIdle(program, context.signal)
      await context.installArchive(artifact.file, artifact.type)
    },
  }),
}
