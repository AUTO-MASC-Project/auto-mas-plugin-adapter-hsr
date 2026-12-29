import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { configuredM7aStatus, hsr, m7aStatusMetrics, markProgress, openM7aSettings, progressRows, useProgressStore } from './lib/game-plugins/hsr.ts'
import { m7aKind, m7aProvider, sraInstallation, sraKind, sraProvider, useInstallations } from './lib/game-plugins/hsr-program.ts'
import { ProgressStore } from './lib/game-plugins/hsr-progress.ts'
import { sraConfigRoot } from './lib/game-plugins/sra.ts'
import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import type { Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Runner } from '@auto-mas/plugin-sdk/server/execution'

function lockPath(path: string) {
  let directory: string
  try { directory = realpathSync.native(path) } catch { directory = resolve(path) }
  return 'path:' + (process.platform === 'win32' ? directory.toLowerCase() : directory)
}

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(hsr, { icon: new URL('./assets/hsr.png', import.meta.url), apply(ctx) {
    ctx.effect(() => {
      useProgressStore(ProgressStore.at(dataDir))
      return () => useProgressStore(undefined)
    })
    ctx.inject(['mas.environment', 'mas.scripts', 'mas.ui'], scope => {
      const { installations } = scope.get('mas.environment') as Environment
      const scripts = scope.get('mas.scripts') as ScriptManager
      scope.effect(() => installations.register(m7aKind, m7aProvider))
      scope.effect(() => installations.register(sraKind, sraProvider))
      scope.effect(() => {
        useInstallations(id => scripts.installation(id))
        return () => useInstallations(undefined)
      })
      ;(scope.get('mas.ui') as UiRegistry).optionSource(scope, 'hsr.sra-installations', { adapter: hsr.id, cache: false,
        resolve: () => installations.list().filter(item => item.kind === sraKind && item.enabled !== false).map(item => ({ value: item.id, label: item.name })) })
    })
    ctx.inject(['mas.ui', 'mas.scripts', 'mas.runner'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const runner = scope.get('mas.runner') as Runner
      const ui = scope.get('mas.ui') as UiRegistry
      const scriptOf = (input: Input) => {
        const script = typeof input.scriptId === 'string' ? scripts.get(input.scriptId) : undefined
        if (script?.adapter !== hsr.id) throw new Error('未找到对应的星穹铁道托管')
        return { config: script.adapterConfig as Input ?? {}, installation: script.installationId ? scripts.installation(script.installationId) : undefined }
      }
      const owned = (input: Input) => {
        scriptOf(input)
        return scripts.listAccounts(input.scriptId as string)
      }
      const actions = {
        'hsr.m7a.configure': async (input: Input) => {
          const { config, installation } = scriptOf(input)
          await openM7aSettings(config, installation, path => runner.claimInstallation(path))
          return { message: '已打开三月七原生设置' }
        },
        'hsr.progress.mark': async (input: Input) => {
          const account = owned(input).find(item => item.id === input.accountId)
          if (!account) throw new Error('账号不属于此托管')
          await markProgress(account, input.kind, input.state)
          return { message: input.state === 'done' ? '已标记为本周已完成' : '已重置为未完成' }
        },
      }
      ui.scope(scope, undefined, {
        'hsr.m7a.status': async input => {
          const { config, installation } = scriptOf(input)
          const status = await configuredM7aStatus(config, installation)
          return status ? m7aStatusMetrics(status) : []
        },
        'hsr.progress': input => progressRows(owned(input)),
      }, actions)
      // MASuzuran's own accounts of the script, read live from the script manager.
      ui.optionSource(scope, 'hsr.accounts', { adapter: hsr.id, cache: false,
        resolve: ({ script }) => script ? scripts.listAccounts(script.id).map(account => ({ value: account.id, label: account.name })) : null })
    })
    ctx.on('mas/script-resource-keys', (script, keys) => {
      if (script.adapter !== hsr.id) return
      const config = script.adapterConfig as Input ?? {}
      if (config.engine === 'sra' || config.engine === 'combined') keys.add(lockPath(sraConfigRoot()))
      if (config.engine !== 'combined') return
      // A missing second program is reported when the run is validated.
      try { keys.add(lockPath(sraInstallation(config, script.installation)!.path)) } catch { /* nothing to lock */ }
    })
  } })
}
