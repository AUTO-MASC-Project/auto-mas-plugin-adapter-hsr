// Log semantics ported from the original HSR adapter (hsr_adapter/shared/log_detect.py).
// Pure functions only: they read three月七 / SRA output and never touch the run.

export type Engine = 'm7a' | 'sra'

const ansi = /\u001b\[[0-9;]*m/gu
export const stripAnsi = (text: string) => text.includes('\u001b') ? text.replace(ansi, '') : text

const backslashU = /\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/gu
/** 三月七 frozen builds write `\uXXXX` on non-Chinese code pages. Restore the original text. */
export function unescapeBackslashU(text: string) {
  if (!text.includes('\\u')) return text
  return text.replace(backslashU, (_match, high?: string, low?: string, single?: string) => {
    if (single === undefined) return String.fromCodePoint(0x10000 + ((parseInt(high!, 16) - 0xd800) << 10) + (parseInt(low!, 16) - 0xdc00))
    const code = parseInt(single, 16)
    return code >= 0xd800 && code <= 0xdfff ? '�' : String.fromCharCode(code)
  })
}

const eowIncomplete = ['体力不足', '开拓力 < 30', '历战余响失败']
const eowComplete = ['体力计划已完成: 历战余响', '体力计划已完成：历战余响', '历战余响尚未刷新']
const eowRewardCount = /历战余响本周(?:可领取|剩余)奖励次数[:：]\s*(\d+)\s*\/\s*3/gu
const eowRemainingCount = /本周[「"]?历战余响[」"；:：]?\s*剩余次数[:：]\s*(\d+)\s*\/\s*3/gu
const eowM7aStart = /开始刷历战余响.*?每轮包含\s*(\d+)\s*次/gu
const eowSraPlan = /任务\s+历战余响.*?将执行\s*(\d+)\s*次/gu
const eowSraDone = '任务完成：历战余响'
const eowSraStart = '执行任务：历战余响'
const eowSraBattleTimeout = '等待战斗结束超时'
const eowSraBattleFailed = /(?<!退出)战斗失败/u
/** Lines that show the run touched Echo of War at all. Without them no verdict is given. */
export const eowMention = /历战余响/u

const englishFailure = /Traceback \(most recent call last\):|Failed to execute script|Fatal error|SRAError\(|Exception:|failed\. Stopping further execution|No such task|Could not find config file|To enable full traceback, run the following command/u
const chineseFailure = ['停止进一步执行', '主循环超时', '强制退出', '未识别到战斗按钮', 'MemoryOfChaos 主循环失败', '[页面定位] 检测超时', '等待挑战结束超时',
  '货币战争开拓者名称为空', '旷宇纷争-货币战争任务失败', '旷宇纷争-货币战争刷开局任务失败', '无法切换到指定游戏界面', '没有此任务', '找不到文件', '首次使用请先打开图形界面']
const benignFailure = ['未找到匹配文字', '未找到目标文字', '未匹配到目标文字', '目标图片：', 'ImageNotFound:', 'Error taking screenshot:', 'Could not locate the image',
  'EOF when reading a line', '网络错误:', 'HTTPSConnectionPool(', 'Max retries exceeded', 'SSLCertVerificationError', 'certificate verify failed', '寻找图片出错：OpenCV',
  'cv::matchTemplate', 'Assertion failed']
const pauseErrorMarkers = ['pause_on_error', 'utils\\console.py', 'utils/console.py']
const exitCrashMarkers = ['Traceback', 'During handling of the above exception', 'Failed to execute script', 'unhandled exception', 'utils\\console.py', 'utils/console.py',
  'pause_on_success', 'pause_on_error']

/** Port of `has_failure_output`: the first line with a definite failure, ignoring known benign noise. */
export function failureLine(lines: readonly string[]): string | undefined {
  const full = lines.join('\n')
  const exitPauseCrash = full.includes('pause_on_success') || (full.includes('EOF when reading a line') && pauseErrorMarkers.some(marker => full.includes(marker)))
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || benignFailure.some(marker => line.includes(marker))) continue
    if (exitPauseCrash && exitCrashMarkers.some(marker => line.includes(marker))) continue
    if (englishFailure.test(line) || chineseFailure.some(marker => line.includes(marker))) return line
  }
}

const timePrefix = /^(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}(?:[,.]\d{3})?\s*\|\s*/u
const errorLevel = /\|\s*(ERROR|CRITICAL)\s*\|/u
/** Port of `select_failure_summary_lines`: prefer ERROR lines and screenshots over trailing WARNING noise. */
export function failureSummary(lines: readonly string[], limit = 8) {
  const clean = lines.map(stripAnsi)
  let picked = clean.filter(line => errorLevel.test(line) || line.includes('错误截图已保存') || line.includes('Traceback'))
  if (!picked.some(line => errorLevel.test(line))) picked = clean
  return picked.map(line => line.replace(timePrefix, '')).filter(line => line.trim()).slice(-limit)
}

const selfGameStop = ['获取当前界面超时', '尝试启动游戏时发生错误', '游戏终止：']
export function m7aSelfGameStop(lines: readonly string[]) {
  for (let index = lines.length - 1; index >= 0; index--) if (selfGameStop.some(marker => lines[index].includes(marker))) return lines[index]
}

const screenshotMarkers = ['Error taking screenshot:', '无法获取窗口客户区域', '窗口可能被最小化']
export const screenshotWindowUnavailable = (line: string) => screenshotMarkers.every(marker => line.includes(marker))

const cloudRemaining = /云游戏剩余时长：(\d+) 分钟（付费：(\d+) 分钟，免费：(\d+) 分钟）/u
export function parseCloudRemaining(line: string) {
  const match = cloudRemaining.exec(stripAnsi(line))
  return match ? { total: Number(match[1]), paid: Number(match[2]), free: Number(match[3]) } : undefined
}
const cloudLoginTimeout = /请在浏览器中完成登录操作，超时时间：(\d+) 分钟/u
export function cloudLoginRequired(line: string) {
  const clean = stripAnsi(line)
  const match = cloudLoginTimeout.exec(clean)
  if (match) return { minutes: Number(match[1]) }
  if (clean.includes('请在浏览器中完成登录操作，超时时间')) return {}
  const message = /\|\s*(?:DEBUG|INFO|WARNING|ERROR|CRITICAL)\s*\|\s*(.*)$/u.exec(clean)?.[1] ?? clean
  return message.trim().endsWith('未登录') ? {} : undefined
}
const cloudNonRetryable = ['等待云游戏登录超时', '云游戏剩余时长为 0，停止运行', '排队超时', '进入云游戏失败', '检测到付费时长耗尽弹窗', '云游戏付费时长已耗尽', '启动或连接浏览器失败', '浏览器启动失败']
const cloudInGame = ['进入云游戏成功', '已在游戏中']
/** Cloud failures that another attempt cannot fix, looking only after the last time the game was entered. */
export function cloudNonRetryableMarker(lines: readonly string[]) {
  let start = 0
  lines.forEach((line, index) => { if (cloudInGame.some(marker => line.includes(marker))) start = index + 1 })
  for (const marker of cloudNonRetryable) if (lines.slice(start).some(line => line.includes(marker))) return marker
}

function maxInt(pattern: RegExp, text: string) {
  const values = [...text.matchAll(pattern)].map(match => Number(match[1])).filter(Number.isFinite)
  return values.length ? Math.max(...values) : undefined
}

function sraLastEowBattleClean(text: string) {
  const done = text.lastIndexOf(eowSraDone)
  if (done < 0) return false
  const start = text.lastIndexOf(eowSraStart, done)
  const segment = start >= 0 ? text.slice(start, done) : text.slice(0, done)
  return !segment.includes(eowSraBattleTimeout) && !eowSraBattleFailed.test(segment)
}

/** Port of `detect_echo_of_war_completion`. */
export function echoOfWarCompletion(text: string, engine: Engine): { completed: boolean; reason: string } {
  if (!text) return { completed: false, reason: '外部脚本未返回可判断的历战余响日志' }
  const remaining = [...text.matchAll(eowRemainingCount)].map(match => Number(match[1]))
  if (remaining.length && remaining.at(-1)! <= 0) return { completed: true, reason: '外部脚本日志显示历战余响本周剩余次数为 0' }
  const rewards = [...text.matchAll(eowRewardCount)].map(match => Number(match[1]))
  if (rewards.length) {
    const left = rewards.at(-1)!
    if (left <= 0) return { completed: true, reason: '外部脚本日志显示历战余响本周已无可领取次数' }
    const attempts = maxInt(eowM7aStart, text)
    if (engine === 'm7a' && attempts !== undefined && attempts >= left) {
      return { completed: true, reason: `三月七日志显示本次执行 ${attempts} 次，已覆盖剩余 ${left} 次历战余响` }
    }
    return { completed: false, reason: `外部脚本日志显示历战余响仍需 ${left} 次，本次未确认全部完成` }
  }
  if (eowComplete.some(marker => text.includes(marker))) return { completed: true, reason: '外部脚本日志显示历战余响体力计划已完成' }
  const planned = maxInt(eowSraPlan, text)
  if (engine === 'sra' && text.includes(eowSraDone)) {
    if (planned !== undefined && planned >= 3) return { completed: true, reason: `SRA 日志显示历战余响已执行 ${planned} 次` }
    if (planned === undefined && sraLastEowBattleClean(text)) return { completed: true, reason: 'SRA 日志显示历战余响战斗结束且无战斗失败，视为本周完成' }
  }
  if (eowIncomplete.some(marker => text.includes(marker))) return { completed: false, reason: '外部脚本日志显示历战余响未完成或体力不足' }
  return { completed: false, reason: '未从外部脚本日志确认历战余响已完成' }
}

export type WeeklyModule = 'divergent' | 'currencywars'
const weeklyMarkers: Record<WeeklyModule, Record<Engine, (string | RegExp)[]>> = {
  divergent: {
    m7a: ['已达到最高积分 12000，记录时间', '已达到最高积分 14000，记录时间', '已达到最高积分 18000，记录时间', '检测到积分奖励已由邮件发放，跳过积分检查', '「差分宇宙」积分奖励尚未刷新'],
    sra: ['Mission accomplished', /当前积分奖励: 18000.*18000/u, '旷宇纷争任务全部完成'],
  },
  currencywars: {
    m7a: ['货币战争积分 18000/18000，已领取本次奖励', '货币战争积分 18000/18000，当前无待领奖励', '已达到最高积分 18000，记录时间', '「货币战争」积分奖励尚未刷新'],
    sra: ['旷宇纷争任务全部完成', '达到终止状态：主界面', '达到终止状态：游戏结束'],
  },
}

/** Port of `detect_weekly_completion`, limited to the engine that actually ran the module. */
export function weeklyCompletion(text: string, engine: Engine, module: WeeklyModule) {
  const marker = weeklyMarkers[module][engine].find(item => typeof item === 'string' ? text.includes(item) : item.test(text))
  return marker === undefined ? undefined : typeof marker === 'string' ? marker : marker.source
}

/**
 * Game week used for weekly progress: ISO week in UTC+4, so a week starts on Monday 04:00 China time,
 * the same boundary as the original `_period_markers`.
 */
export function gameWeek(now = new Date()) {
  const day = new Date(now.getTime() + 4 * 3600_000)
  const date = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()))
  const weekday = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - weekday)
  const year = date.getUTCFullYear()
  const week = Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7)
  return `${year}-W${String(week).padStart(2, '0')}`
}
