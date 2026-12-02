/**
 * 每日流量账本：把内核计数器的增量按本机时区的自然日累加，并落盘到运行时目录。
 *
 * 数据来自 `TrafficMeter` 的样本（单调累计的入站字节）：
 *
 * - 相邻两个样本的差就是这段窗口的流量，记到**后一个样本**所在的那一天；
 * - 计数变小说明内核重启过，只把新样本当成基线，不记负流量；
 * - 采样停止（内核退出、重启、插件卸载）时丢弃基线，重启后的第一份样本只用来定基线；
 * - 采样失败不写任何数字。
 *
 * 落盘保留最近 {@link USAGE_WINDOW_DAYS} 天（含今天），最多每 30 秒写一次，插件卸载时强制
 * flush。边界：插件没运行或内核没在跑的时间段没有样本，也就不会累计；只统计经本插件
 * SOCKS/HTTP 端口的流量，绕过代理的流量不可见。同一个 `dataDir` 只应由一个插件实例采样：
 * 两个进程各持一份基线，会让同一段流量被各记一次。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 面板展示的窗口；同时也是落盘保留的天数。 */
export const USAGE_WINDOW_DAYS = 30

/** 一天的累计流量。 */
export interface TrafficDay {
  /** 本机时区的自然日，`YYYY-MM-DD`。 */
  date: string
  /** 上行字节（客户端 → 内核）。 */
  up: number
  /** 下行字节（内核 → 客户端）。 */
  down: number
}

/** 一次采样里账本关心的字段；与 `TrafficSample` 同构。 */
export interface UsageSample {
  time: number
  up: number
  down: number
}

/** 账本构造参数。 */
export interface TrafficLedgerOptions {
  /** 统计文件绝对路径；父目录不存在时会创建。 */
  filePath: string
  /** 保留与展示的天数，默认 30。 */
  windowDays?: number
  /** 落盘最短间隔，默认 30000ms；`0` 表示每次累加都写。 */
  flushIntervalMs?: number
  /** 当前时刻；测试可替换。 */
  now?: () => number
  /** 采样时刻 → 自然日；测试可替换。 */
  dateOf?: (time: number) => string
}

/** 统计文件的格式版本；解析失败时整份丢弃，不影响新数据。 */
const FILE_VERSION = 1

/** 自然日键的形状。 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** 没有任何流量的一天。 */
function emptyDay(date: string): TrafficDay {
  return { date, up: 0, down: 0 }
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 把一个时间戳折成本机时区的自然日键。
 * @param time - epoch ms。
 * @returns `YYYY-MM-DD`。
 */
export function localDateKey(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 把自然日键平移若干天。按本地日历加减，跨月、跨年与夏令时都交给 `Date`。
 * @param key - 起始日期键。
 * @param days - 平移天数，可为负。
 * @returns 平移后的日期键。
 */
function shiftDateKey(key: string, days: number): string {
  const [year, month, day] = key.split('-').map(Number)
  return localDateKey(new Date(year!, month! - 1, day! + days).getTime())
}

/**
 * 校验统计文件里的一天；坏记录直接跳过，而不是让整份统计失效。
 * @param value - 反序列化后的值。
 * @returns 合法的记录；形状不对时为 null。
 */
function parseDay(value: unknown): TrafficDay | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const date = record['date']
  const up = record['up']
  const down = record['down']
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) return null
  if (typeof up !== 'number' || !Number.isFinite(up) || up < 0) return null
  if (typeof down !== 'number' || !Number.isFinite(down) || down < 0) return null
  return { date, up: Math.floor(up), down: Math.floor(down) }
}

/**
 * 每日流量账本。
 *
 * 实例只保存「当天与最近 windowDays 天」的累计值；`ingest()` 由采样器每秒调用一次，
 * 不负责持久化时机之外的任何 IO 判断。
 */
export class TrafficLedger {
  private readonly filePath: string
  private readonly windowDayCount: number
  private readonly flushIntervalMs: number
  private readonly now: () => number
  private readonly dateOf: (time: number) => string
  private readonly days = new Map<string, TrafficDay>()
  /** 上一次样本的累计计数；null 表示下一份样本只用来定基线。 */
  private baseline: { up: number; down: number } | null = null
  private dirty = false
  private lastFlushAt = 0
  private lastError: string | null = null

  /**
   * @param options - 文件路径、窗口天数、落盘节奏与可替换的时钟。
   */
  constructor(options: TrafficLedgerOptions) {
    this.filePath = options.filePath
    this.windowDayCount = Math.max(1, Math.floor(options.windowDays ?? USAGE_WINDOW_DAYS))
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? 30_000)
    this.now = options.now ?? Date.now
    this.dateOf = options.dateOf ?? localDateKey
    this.load()
    // 刚加载时不急着写：第一次累加后等满间隔，避免插件启动瞬间多一次 IO。
    this.lastFlushAt = this.now()
  }

  /** 保留的天数。 */
  get windowDays(): number {
    return this.windowDayCount
  }

  /** 最近一次读写失败的原因；成功后清空。 */
  get error(): string | null {
    return this.lastError
  }

  /**
   * 吃进一份样本，把增量记到样本所在的自然日。
   *
   * 第一份样本、计数回退后的第一份样本、以及两个方向都没有增长的样本不产生记录。
   * @param sample - 内核计数器的累计字节。
   * @returns 本次新增的字节数；没有新增时两个方向都是 0。
   */
  ingest(sample: UsageSample): { up: number; down: number } {
    const previous = this.baseline
    this.baseline = { up: sample.up, down: sample.down }
    if (previous === null) return { up: 0, down: 0 }
    // 内核重启：计数器归零（或至少变小）。这份样本只当新基线，不能记成负流量。
    if (sample.up < previous.up || sample.down < previous.down) return { up: 0, down: 0 }
    const up = sample.up - previous.up
    const down = sample.down - previous.down
    if (up === 0 && down === 0) return { up: 0, down: 0 }

    const date = this.dateOf(sample.time)
    const day = this.days.get(date) ?? emptyDay(date)
    day.up += up
    day.down += down
    this.days.set(date, day)
    this.prune(date)
    this.dirty = true
    if (this.now() - this.lastFlushAt >= this.flushIntervalMs) this.flush()
    return { up, down }
  }

  /** 丢弃基线：采样停止后计数器会归零，下一份样本必须重新定基线。 */
  reset(): void {
    this.baseline = null
  }

  /**
   * 某一天的累计值；没有记录时返回 0。
   * @param at - 时间戳，默认当前时刻。
   * @returns 该自然日的副本。
   */
  today(at: number = this.now()): TrafficDay {
    const date = this.dateOf(at)
    return { ...(this.days.get(date) ?? emptyDay(date)) }
  }

  /**
   * 最近若干天，按日期升序，缺失的天补 0。
   * @param days - 天数，默认账本窗口；超过窗口时按窗口截断。
   * @param at - 窗口结束的那一天，默认当前时刻。
   * @returns 每天的副本。
   */
  window(days: number = this.windowDayCount, at: number = this.now()): TrafficDay[] {
    const requested = Number.isFinite(days) ? Math.floor(days) : this.windowDayCount
    const count = Math.max(1, Math.min(requested, this.windowDayCount))
    const end = this.dateOf(at)
    const result: TrafficDay[] = []
    for (let offset = count - 1; offset >= 0; offset -= 1) {
      const date = shiftDateKey(end, -offset)
      result.push({ ...(this.days.get(date) ?? emptyDay(date)) })
    }
    return result
  }

  /**
   * 把当前窗口写到磁盘；没有新数据或未到落盘间隔时是空操作。
   * @param force - true 时忽略落盘间隔（卸载、测试用）。
   * @returns 是否真的写了文件。
   */
  flush(force = false): boolean {
    if (!this.dirty) return false
    if (!force && this.now() - this.lastFlushAt < this.flushIntervalMs) return false
    this.lastFlushAt = this.now()
    try {
      const payload = {
        version: FILE_VERSION,
        days: [...this.days.values()].sort((left, right) => left.date.localeCompare(right.date)),
      }
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
      const temporary = `${this.filePath}.tmp`
      writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, this.filePath)
      this.dirty = false
      this.lastError = null
      return true
    } catch (error) {
      this.lastError = `写入流量统计失败：${(error as Error).message}`
      return false
    }
  }

  /** 读出磁盘上的历史；文件缺失就当从零开始。 */
  private load(): void {
    if (!existsSync(this.filePath)) return
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      const records = typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { days?: unknown }).days)
        ? (parsed as { days: unknown[] }).days
        : []
      for (const entry of records) {
        const day = parseDay(entry)
        if (day !== null) this.days.set(day.date, day)
      }
      this.prune(this.dateOf(this.now()))
    } catch (error) {
      this.lastError = `读取流量统计失败：${(error as Error).message}`
    }
  }

  /** 丢掉窗口之外的日期。ISO 日期键按字典序就是时间序。 */
  private prune(today: string): void {
    const oldest = shiftDateKey(today, -(this.windowDayCount - 1))
    for (const date of this.days.keys()) {
      if (date < oldest) this.days.delete(date)
    }
  }
}
