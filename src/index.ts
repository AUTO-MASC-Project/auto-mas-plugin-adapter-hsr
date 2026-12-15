import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { configuredM7aStatus, hsr, hsrAccountChoices, m7aAccounts, m7aStatusMetrics, markProgress, openM7aTool, progressRows, useProgressStore } from './lib/game-plugins/hsr.ts'
import { ProgressStore } from './lib/game-plugins/hsr-progress.ts'
import { scopedProfileOptions } from '@auto-mas/plugin-sdk/server/profile-options'
import { sraConfigRoot, sraProfiles } from './lib/game-plugins/sra.ts'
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
    scopedProfileOptions(ctx, hsr.id, 'hsr.sra-profiles', sraProfiles)
    for (const engine of ['m7a', 'sra', 'combined'] as const) {
      scopedProfileOptions(ctx, hsr.id, `hsr.account.${engine}`, input => hsrAccountChoices(input, engine))
    }
    ctx.inject(['mas.ui', 'mas.scripts', 'mas.runner'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const runner = scope.get('mas.runner') as Runner
      const ui = scope.get('mas.ui') as UiRegistry
      const config = (input: Input) => {
        const script = typeof input.scriptId === 'string' ? scripts.get(input.scriptId) : undefined
        if (script?.adapter !== hsr.id) throw new Error('未找到对应的星穹铁道托管')
        return script.adapterConfig as Input ?? {}
      }
      const owned = (input: Input) => {
        config(input)
        return scripts.listAccounts(input.scriptId as string)
      }
      const actions = Object.fromEntries((['configure', 'update'] as const).map(mode => [`hsr.m7a.${mode}`, async (input: Input) => {
        await openM7aTool(config(input), mode, path => runner.claimInstallation(path))
        return { message: mode === 'update' ? '已打开三月七原生更新器' : '已打开三月七原生设置' }
      }]))
      actions['hsr.progress.mark'] = async input => {
        const account = owned(input).find(item => item.id === input.accountId)
        if (!account) throw new Error('账号不属于此托管')
        await markProgress(account.id, input.kind, input.state)
        return { message: input.state === 'done' ? '已标记为本周已完成' : '已重置为未完成' }
      }
      ui.scope(scope, undefined, {
        'hsr.m7a.status': async input => {
          const status = await configuredM7aStatus(config(input))
          return status ? m7aStatusMetrics(status) : []
        },
        'hsr.progress': input => progressRows(owned(input)),
        'hsr.accounts': input => owned(input).map(account => ({ value: account.id, label: account.name })),
        'hsr.m7a-accounts': async input => {
          const status = await configuredM7aStatus(config(input))
          return status && m7aAccounts(status)
        },
      }, actions)
    })
    ctx.on('mas/script-resource-keys', (script, keys) => {
      if (script.adapter !== hsr.id) return
      const config = script.adapterConfig as Input ?? {}
      if (config.engine === 'sra' || config.engine === 'combined') keys.add(lockPath(sraConfigRoot()))
      if (config.engine === 'combined' && typeof config.sraInstallRoot === 'string') keys.add(lockPath(config.sraInstallRoot))
    })
  } })
}
