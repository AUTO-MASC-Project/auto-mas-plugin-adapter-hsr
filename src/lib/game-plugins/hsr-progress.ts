import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WeeklyModule } from './hsr-log.ts'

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

  /** Whether the item was completed in `week`, the game day's ISO week (GameDay.week). */
  async done(accountId: string, kind: ProgressKind, week: string) {
    return (await this.load())[accountId]?.[kind]?.week === week
  }

  async status(accountId: string, week: string) {
    const entry = (await this.load())[accountId] ?? {}
    return Object.fromEntries(progressKinds.map(({ value }) => [value, entry[value]?.week === week ? entry[value] : undefined])) as Record<ProgressKind, Entry | undefined>
  }

  /** `week` is the game week the mark belongs to; `at` only records when it was made. */
  async mark(accountId: string, kind: ProgressKind, completed: boolean, week: string, reason?: string, at = new Date()) {
    const data = await this.load()
    const entry = data[accountId] ??= {}
    if (completed) entry[kind] = { week, at: at.toISOString(), ...(reason ? { reason: reason.slice(0, 200) } : {}) }
    else delete entry[kind]
    if (!Object.keys(entry).length) delete data[accountId]
    await this.save()
  }
}
