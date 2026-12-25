/**
 * 三家提供商的峰谷价时段：会话面板「峰谷价」一行的纯逻辑。
 *
 * 时段规则（均为周一至周五，周末全天谷价；左闭右开，按分钟判定）：
 *
 * | 提供商 | 所在时区 | 峰价时段 |
 * |---|---|---|
 * | Ollama 云端 | UTC | 12:00–18:00 |
 * | OpenCode Go | UTC | 01:00–04:00、06:00–10:00 |
 * | DeepSeek 官方 API | 北京时间（Asia/Shanghai） | 09:00–12:00、14:00–18:00 |
 *
 * 这里的 DeepSeek 指示器**不查中国法定节假日**（`src/pricing.ts` 的费用计价仍按节假日打折，
 * 两者互不影响）：它只反映官方 API 的常规峰谷时段，帮助判断当前调用是否在峰价窗口。
 *
 * 时区只来自规则本身（UTC / Asia/Shanghai），不读宿主进程或浏览器的本地时区；同一毫秒时间戳
 * 在任何时区的机器上得到同一个结果。纯模块：不碰 I/O、不依赖 React。
 */

/** 面板上固定展示的三家提供商。 */
export type PriceProvider = 'ollama' | 'opencode-go' | 'deepseek'

/** 当前处于峰价还是谷价。 */
export type PricePeriod = 'peak' | 'off-peak'

/** 徽章展示顺序：Ollama 云端、OpenCode Go、DeepSeek 官方 API。 */
export const PRICE_PROVIDERS: readonly PriceProvider[] = ['ollama', 'opencode-go', 'deepseek']

/** 规则所用的时区；显式传给 Intl，绝不落到宿主本地时区。 */
type ProviderTimeZone = 'UTC' | 'Asia/Shanghai'

/** 一家提供商的峰价规则。 */
interface ProviderRule {
  /** 判定星期与钟点所用时区。 */
  readonly timeZone: ProviderTimeZone
  /** 峰价窗口：自当地零点起的分钟数，左闭右开。 */
  readonly windows: readonly (readonly [number, number])[]
}

/** 三家提供商的规则（分钟数 = 小时 × 60）。 */
const RULES: Readonly<Record<PriceProvider, ProviderRule>> = {
  ollama: {
    timeZone: 'UTC',
    windows: [[12 * 60, 18 * 60]],
  },
  'opencode-go': {
    timeZone: 'UTC',
    windows: [[1 * 60, 4 * 60], [6 * 60, 10 * 60]],
  },
  deepseek: {
    timeZone: 'Asia/Shanghai',
    windows: [[9 * 60, 12 * 60], [14 * 60, 18 * 60]],
  },
}

/** 一分钟的毫秒数。 */
const MINUTE_MS = 60_000

/** en-US 短星期 → 0（周日）… 6（周六），与 `Date.getUTCDay()` 同口径。 */
const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

/** 每个时区一个格式化器（Intl.DateTimeFormat 构造较贵，缓存起来）。 */
const FORMATTERS = new Map<ProviderTimeZone, Intl.DateTimeFormat>()

/**
 * 取某个时区的格式化器；`hourCycle: 'h23'` 保证零点读成 `00` 而不是 `24`。
 * @param timeZone - 规则时区。
 * @returns 只取星期与时分秒的格式化器。
 */
function formatterFor(timeZone: ProviderTimeZone): Intl.DateTimeFormat {
  const cached = FORMATTERS.get(timeZone)
  if (cached !== undefined) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  FORMATTERS.set(timeZone, formatter)
  return formatter
}

/** 某个时区下的星期（0–6）与当天已过的分钟数（0–1439）。 */
interface ZonedClock {
  readonly weekday: number
  readonly minuteOfDay: number
}

/**
 * 把毫秒时间戳读成指定时区的星期与钟点。
 * @param timeZone - 规则时区。
 * @param time - 毫秒时间戳。
 * @returns 星期与当天分钟数。
 */
function clockIn(timeZone: ProviderTimeZone, time: number): ZonedClock {
  const parts = formatterFor(timeZone).formatToParts(new Date(time))
  /** 取一个 formatToParts 字段；缺失时给空串（随后折成 0）。 */
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find(part => part.type === type)?.value ?? ''
  return {
    weekday: WEEKDAY_INDEX[pick('weekday')] ?? 0,
    minuteOfDay: Number(pick('hour')) * 60 + Number(pick('minute')),
  }
}

/**
 * 某个时刻某家提供商处于峰价还是谷价。
 *
 * 周六、周日全天谷价；峰价窗口左闭右开（例如 Ollama 云端 UTC 12:00 起算峰价、18:00 起算谷价）。
 * DeepSeek 只看常规周末与钟点，**不查中国法定节假日**。
 * @param provider - 提供商。
 * @param time - 毫秒时间戳（`Date.now()` 或任意 epoch 毫秒）。
 * @returns `peak` 或 `off-peak`。
 */
export function pricePeriodAt(provider: PriceProvider, time: number): PricePeriod {
  const rule = RULES[provider]
  const clock = clockIn(rule.timeZone, time)
  if (clock.weekday === 0 || clock.weekday === 6) return 'off-peak'
  for (const [start, end] of rule.windows) {
    if (clock.minuteOfDay >= start && clock.minuteOfDay < end) return 'peak'
  }
  return 'off-peak'
}

/**
 * 三家提供商在同一时刻的峰谷状态。
 * @param time - 毫秒时间戳。
 * @returns 以提供商为键的峰谷状态。
 */
export function pricePeriodsAt(time: number): Readonly<Record<PriceProvider, PricePeriod>> {
  return {
    ollama: pricePeriodAt('ollama', time),
    'opencode-go': pricePeriodAt('opencode-go', time),
    deepseek: pricePeriodAt('deepseek', time),
  }
}

/**
 * 距下一个整分钟边界的毫秒数；组件用它对齐定时器，按分钟刷新徽章。
 *
 * 三家规则都只在整分钟切换（窗口起止都是整点），对齐到下一分钟即可；整分钟时刻返回
 * 60000，不会返回 0 而形成忙等。
 * @param time - 毫秒时间戳，通常是 `Date.now()`。
 * @returns 1–60000 之间的毫秒数。
 */
export function msUntilNextMinute(time: number): number {
  const remainder = ((time % MINUTE_MS) + MINUTE_MS) % MINUTE_MS
  return remainder === 0 ? MINUTE_MS : MINUTE_MS - remainder
}
