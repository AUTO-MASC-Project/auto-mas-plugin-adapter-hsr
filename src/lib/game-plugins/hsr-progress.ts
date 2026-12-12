import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gameWeek, type WeeklyModule } from './hsr-log.ts'

/** Weekly items the original kept on each account (Data.EchoOfWar* / Data.Weekly*). */
export type ProgressKind = 'eow' | WeeklyModule
export const progressKinds: { value: ProgressKind; label: string }[] = [
  { value: 'eow', label: '历战余响' }, { value: 'divergent', label: '差分宇宙' }, { value: 'currencywars', label: '货币战争' },
]

type Entry = { week: string; at: string; reason?: string }
type Data = Record<string, Partial<Record<ProgressKind, Entry>>>

/** Per-account weekly completion, kept in the plugin's data directory. Account IDs only, no names or credentials. */
export class ProgressStore {
  private data?: Data
  private writing = Promise.resolve()
  private readonly file: string
  constructor(file: string) { this.file = file }

  static at(dataDir: string) { return new ProgressStore(join(dataDir, 'hsr', 'progress.json')) }

  private async load(): Promise<Data> {
    if (this.data) return this.data
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      this.data = value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
    } catch { this.data = {} }
    return this.data
  }

  private save() {
    const text = JSON.stringify(this.data ?? {}, null, 2)
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.${process.pid}.tmp`
      await writeFile(temporary, text, 'utf8')
      await rename(temporary, this.file)
    })
    return this.writing
  }

  /** Whether the item was completed in the current game week. */
  async done(accountId: string, kind: ProgressKind, now = new Date()) {
    return (await this.load())[accountId]?.[kind]?.week === gameWeek(now)
  }

  async status(accountId: string, now = new Date()) {
    const entry = (await this.load())[accountId] ?? {}
    const week = gameWeek(now)
    return Object.fromEntries(progressKinds.map(({ value }) => [value, entry[value]?.week === week ? entry[value] : undefined])) as Record<ProgressKind, Entry | undefined>
  }

  async mark(accountId: string, kind: ProgressKind, completed: boolean, reason?: string, now = new Date()) {
    const data = await this.load()
    const entry = data[accountId] ??= {}
    if (completed) entry[kind] = { week: gameWeek(now), at: now.toISOString(), ...(reason ? { reason: reason.slice(0, 200) } : {}) }
    else delete entry[kind]
    if (!Object.keys(entry).length) delete data[accountId]
    await this.save()
  }
}
