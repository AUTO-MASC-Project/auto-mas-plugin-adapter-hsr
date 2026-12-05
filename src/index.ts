import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { hsr, hsrAccountChoices } from './lib/game-plugins/hsr.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'
import { sraConfigRoot, sraProfiles } from './lib/game-plugins/sra.ts'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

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
    ctx.on('mas/script-resource-keys', (script, keys) => {
      if (script.adapter !== hsr.id) return
      const config = script.adapterConfig as Input ?? {}
      if (config.engine === 'sra' || config.engine === 'combined') keys.add(lockPath(sraConfigRoot()))
      if (config.engine === 'combined' && typeof config.sraInstallRoot === 'string') keys.add(lockPath(config.sraInstallRoot))
    })
  } })
}
