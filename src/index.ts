import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { configuredM7aStatus, hsr, hsrAccountChoices, m7aAccounts, m7aStatusMetrics, openM7aTool } from './lib/game-plugins/hsr.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'
import { sraConfigRoot, sraProfiles } from './lib/game-plugins/sra.ts'
import type { Input, UiRegistry } from '@auto-mas/plugin-sdk/server/ui'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Runner } from '@auto-mas/plugin-sdk/server/execution'

function lockPath(path: string) {
  let directory: string
  try { directory = realpathSync.native(path) } catch { directory = resolve(path) }
  return 'path:' + (process.platform === 'win32' ? directory.toLowerCase() : directory)
}

export default function createFeature() {
  return adapterFeature(hsr, { icon: new URL('./assets/hsr.png', import.meta.url), apply(ctx) {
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
      const actions = Object.fromEntries((['configure', 'update'] as const).map(mode => [`hsr.m7a.${mode}`, async (input: Input) => {
        await openM7aTool(config(input), mode, path => runner.claimInstallation(path))
        return { message: mode === 'update' ? '已打开三月七原生更新器' : '已打开三月七原生设置' }
      }]))
      ui.scope(scope, undefined, {
        'hsr.m7a.status': async input => {
          const status = await configuredM7aStatus(config(input))
          return status ? m7aStatusMetrics(status) : []
        },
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
