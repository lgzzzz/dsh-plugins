/**
 * 峰谷价指示器的纯逻辑：三家提供商的峰价窗口（左闭右开）、周末、北京时间换 UTC 瞬间、
 * 忽略中国法定节假日（与费用计价模块互不影响）、宿主 `TZ` 无关性，以及整分钟对齐的定时延迟。
 *
 * 时间戳一律用 `utc()` / `beijing()` 构造；最后再起 `TZ` 不同的子进程复算一次，钉住
 * 「只看规则时区、不看宿主时区」这条口径。
 *
 * 运行：`node test/peak.test.mjs`（或 pnpm test 跑全部）。直接 import `src/peak.ts`。
 */
import { execFileSync } from 'node:child_process'
import { isPeakTime } from '../src/pricing.ts'
import {
  PRICE_PROVIDERS,
  msUntilNextMinute,
  pricePeriodAt,
  pricePeriodsAt,
} from '../src/peak.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/**
 * UTC 时间的毫秒时间戳。
 * @param {number} year - 年。
 * @param {number} month - 月（1–12）。
 * @param {number} day - 日。
 * @param {number} hour - 时（UTC）。
 * @param {number} minute - 分（UTC）。
 * @returns {number} 毫秒时间戳。
 */
function utc(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour, minute)
}

/**
 * 北京时间的某个钟点 → 毫秒时间戳（北京 = UTC+8）。
 * @param {number} year - 年。
 * @param {number} month - 月（1–12）。
 * @param {number} day - 日。
 * @param {number} hour - 时（北京时间）。
 * @param {number} minute - 分。
 * @returns {number} 毫秒时间戳。
 */
function beijing(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute)
}

// 2026-11-25 是周三，作为所有边界用例的工作日基准。
check('基准日 2026-11-25 是周三', new Date(utc(2026, 11, 25, 0)).getUTCDay(), 3)

console.log('--- K① 徽章顺序与三家的峰价窗口：Ollama 云端（UTC 12:00–18:00）---')
check('徽章顺序', PRICE_PROVIDERS, ['ollama', 'opencode-go', 'deepseek'])
check('周三 11:59 谷价', pricePeriodAt('ollama', utc(2026, 11, 25, 11, 59)), 'off-peak')
check('周三 12:00 起算峰价（左闭）', pricePeriodAt('ollama', utc(2026, 11, 25, 12)), 'peak')
check('周三 13:30 峰价', pricePeriodAt('ollama', utc(2026, 11, 25, 13, 30)), 'peak')
check('周三 17:59 峰价', pricePeriodAt('ollama', utc(2026, 11, 25, 17, 59)), 'peak')
check('周三 18:00 起算谷价（右开）', pricePeriodAt('ollama', utc(2026, 11, 25, 18)), 'off-peak')
check('周一 12:00 峰价', pricePeriodAt('ollama', utc(2026, 11, 23, 12)), 'peak')
check('周五 17:59 峰价', pricePeriodAt('ollama', utc(2026, 11, 27, 17, 59)), 'peak')
check('周五 18:00 谷价', pricePeriodAt('ollama', utc(2026, 11, 27, 18)), 'off-peak')
check('周六 12:30 全天谷价', pricePeriodAt('ollama', utc(2026, 11, 28, 12, 30)), 'off-peak')
check('周日 15:00 全天谷价', pricePeriodAt('ollama', utc(2026, 11, 29, 15)), 'off-peak')

console.log('--- K② OpenCode Go（UTC 01:00–04:00、06:00–10:00）---')
check('周三 00:59 谷价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 0, 59)), 'off-peak')
check('周三 01:00 峰价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 1)), 'peak')
check('周三 03:59 峰价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 3, 59)), 'peak')
check('周三 04:00 谷价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 4)), 'off-peak')
check('周三 05:59 谷价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 5, 59)), 'off-peak')
check('周三 06:00 峰价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 6)), 'peak')
check('周三 09:59 峰价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 9, 59)), 'peak')
check('周三 10:00 谷价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 10)), 'off-peak')
check('周三 12:00 谷价', pricePeriodAt('opencode-go', utc(2026, 11, 25, 12)), 'off-peak')
check('周六 02:00 全天谷价', pricePeriodAt('opencode-go', utc(2026, 11, 28, 2)), 'off-peak')
check('周日 07:00 全天谷价', pricePeriodAt('opencode-go', utc(2026, 11, 29, 7)), 'off-peak')

console.log('--- K③ DeepSeek 官方 API（北京时间 09:00–12:00、14:00–18:00）---')
check('北京周三 08:59 谷价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 8, 59)), 'off-peak')
check('北京周三 09:00 峰价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 9)), 'peak')
check('北京周三 11:59 峰价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 11, 59)), 'peak')
check('北京周三 12:00 谷价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 12)), 'off-peak')
check('北京周三 13:59 谷价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 13, 59)), 'off-peak')
check('北京周三 14:00 峰价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 14)), 'peak')
check('北京周三 17:59 峰价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 17, 59)), 'peak')
check('北京周三 18:00 谷价', pricePeriodAt('deepseek', beijing(2026, 11, 25, 18)), 'off-peak')
check('北京周六 10:00 全天谷价', pricePeriodAt('deepseek', beijing(2026, 11, 28, 10)), 'off-peak')
check('北京周日 15:00 全天谷价', pricePeriodAt('deepseek', beijing(2026, 11, 29, 15)), 'off-peak')

console.log('--- K④ DeepSeek 按北京时间换到 UTC 瞬间：不按 UTC 钟点判定 ---')
check('UTC 周三 01:00 = 北京 09:00 峰价', pricePeriodAt('deepseek', utc(2026, 11, 25, 1)), 'peak')
check('UTC 周三 04:00 = 北京 12:00 谷价', pricePeriodAt('deepseek', utc(2026, 11, 25, 4)), 'off-peak')
check('UTC 周三 06:00 = 北京 14:00 峰价', pricePeriodAt('deepseek', utc(2026, 11, 25, 6)), 'peak')
check('UTC 周三 10:00 = 北京 18:00 谷价', pricePeriodAt('deepseek', utc(2026, 11, 25, 10)), 'off-peak')
check('UTC 周三 01:00 对 Ollama 仍是谷价（12:00 才峰）', pricePeriodAt('ollama', utc(2026, 11, 25, 1)), 'off-peak')

console.log('--- K⑤ 三家同一时刻 ---')
check('UTC 周三 02:00：Ollama 谷 / OpenCode 峰 / DeepSeek 峰', pricePeriodsAt(utc(2026, 11, 25, 2)), {
  ollama: 'off-peak',
  'opencode-go': 'peak',
  deepseek: 'peak',
})
check('UTC 周三 12:30：Ollama 峰 / OpenCode 谷 / DeepSeek 谷', pricePeriodsAt(utc(2026, 11, 25, 12, 30)), {
  ollama: 'peak',
  'opencode-go': 'off-peak',
  deepseek: 'off-peak',
})
check('UTC 周六 12:30：三家全谷价', pricePeriodsAt(utc(2026, 11, 28, 12, 30)), {
  ollama: 'off-peak',
  'opencode-go': 'off-peak',
  deepseek: 'off-peak',
})

console.log('--- K⑥ 指示器忽略中国法定节假日；费用计价仍保留节假日 ---')
// 2026-02-17（周二）是春节假期；2026-10-01（周四）是国庆。
check('春节北京 10:00 指示器仍峰价', pricePeriodAt('deepseek', beijing(2026, 2, 17, 10)), 'peak')
check('国庆北京 10:00 指示器仍峰价', pricePeriodAt('deepseek', beijing(2026, 10, 1, 10)), 'peak')
check('计价模块春节北京 10:00 仍算空闲', isPeakTime(beijing(2026, 2, 17, 10)), false)
check('计价模块国庆北京 10:00 仍算空闲', isPeakTime(beijing(2026, 10, 1, 10)), false)
check('节后工作日两边都峰价', pricePeriodAt('deepseek', beijing(2026, 2, 24, 10)), 'peak')
check('节后工作日计价也峰价', isPeakTime(beijing(2026, 2, 24, 10)), true)

console.log('--- K⑦ 只看规则时区，与宿主 TZ 无关 ---')
{
  const instants = {
    ollamaPeak: utc(2026, 11, 25, 12, 30),
    opencodePeak: utc(2026, 11, 25, 2),
    deepseekPeak: utc(2026, 11, 25, 6),
    weekend: utc(2026, 11, 28, 12, 30),
  }
  const expected = {
    ollamaPeak: { ollama: 'peak', 'opencode-go': 'off-peak', deepseek: 'off-peak' },
    opencodePeak: { ollama: 'off-peak', 'opencode-go': 'peak', deepseek: 'peak' },
    deepseekPeak: { ollama: 'off-peak', 'opencode-go': 'peak', deepseek: 'peak' },
    weekend: { ollama: 'off-peak', 'opencode-go': 'off-peak', deepseek: 'off-peak' },
  }
  const source = new URL('../src/peak.ts', import.meta.url).href
  const probe = [
    `import { pricePeriodsAt } from ${JSON.stringify(source)}`,
    `const instants = ${JSON.stringify(instants)}`,
    'const out = Object.fromEntries(Object.entries(instants).map(([name, time]) => [name, pricePeriodsAt(time)]))',
    'process.stdout.write(JSON.stringify(out))',
  ].join('; ')
  for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      encoding: 'utf8',
      env: { ...process.env, TZ: zone },
    })
    check(`TZ=${zone} 与基准一致`, JSON.parse(out), expected)
  }
}

console.log('--- K⑧ 整分钟对齐的定时延迟 ---')
check('整分钟 → 60000（不返回 0）', msUntilNextMinute(0), 60_000)
check('整分钟后的 30 秒 → 30000', msUntilNextMinute(30_000), 30_000)
check('59.5 秒 → 500', msUntilNextMinute(59_500), 500)
check('大时间戳 :59.250 → 750', msUntilNextMinute(utc(2026, 11, 25, 12, 0) + 59_250), 750)
checkTrue('始终落在 (0, 60000]', [0, 1, 59_999, 60_000, 60_001, 123_456_789].every(value => {
  const delay = msUntilNextMinute(value)
  return delay > 0 && delay <= 60_000
}))
{
  const time = Date.now()
  check('延迟与当前时间戳的下一分钟对齐', time + msUntilNextMinute(time), Math.ceil((time + 1) / 60_000) * 60_000)
}

finish()
