/**
 * 计价：模型价目表（官方名 / 旧名 / 带前缀写法 / 包含变体）、峰谷判定（北京时间含法定节假日、
 * Ollama / OpenCode Go 的 UTC 时段、provider 别名与未知回退）与逐请求计价（缓存命中、缓存写入、
 * 未知模型）。
 *
 * 时间戳用 `beijing()`（北京 = UTC+8）或 `utc()` 构造，断言与跑测试的机器时区无关；最后再起
 * 三个 `TZ` 不同的子进程复算一次，钉住「各 provider 的峰谷按各自规则时区判定（DeepSeek 官方
 * 北京时间；Ollama / OpenCode Go UTC），与宿主时区无关」这条口径。
 *
 * 运行：`node test/pricing.test.mjs`（或 pnpm test 跑全部）。直接 import `src/pricing.ts`。
 */
import { execFileSync } from 'node:child_process'
import {
  isPeakTime,
  isProviderPeakTime,
  matchModelPrice,
  normalizeModelId,
  priceUsage,
  pricingScheduleOf,
  resolveModelPrice,
} from '../src/pricing.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/**
 * 北京时间的某个钟点 → 毫秒时间戳。
 * @param {number} year - 年。
 * @param {number} month - 月（1–12）。
 * @param {number} day - 日。
 * @param {number} hour - 时（0–23，北京时间）。
 * @param {number} minute - 分。
 * @returns {number} 毫秒时间戳。
 */
function beijing(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute)
}

/**
 * UTC 的某个钟点 → 毫秒时间戳。
 * @param {number} year - 年。
 * @param {number} month - 月（1–12）。
 * @param {number} day - 日。
 * @param {number} hour - 时（0–23，UTC）。
 * @param {number} minute - 分。
 * @returns {number} 毫秒时间戳。
 */
function utc(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour, minute)
}

/**
 * 断言两个浮点数足够接近。
 * @param {string} label - 断言名。
 * @param {number} actual - 实际值。
 * @param {number} expected - 期望值。
 * @param {number} tolerance - 允许误差。
 */
function checkClose(label, actual, expected, tolerance = 1e-12) {
  const ok = Math.abs(actual - expected) <= tolerance
  if (!ok) {
    // 复用 check 的失败计数与输出格式。
    check(`${label}（≈${expected}）`, actual, expected)
    return
  }
  check(label, true, true)
}

console.log('--- P① 价目表：官方名、旧名、带前缀写法与包含匹配 ---')
check('官方名 deepseek-flash', resolveModelPrice('deepseek-flash')?.name, 'DeepSeek V4.1 Flash')
check('用户常写的 v4.1 名', resolveModelPrice('deepseek-v4.1-flash')?.name, 'DeepSeek V4.1 Flash')
check('旧名 deepseek-v4-flash', resolveModelPrice('deepseek-v4-flash')?.name, 'DeepSeek V4.1 Flash')
check('旧名带版本号', resolveModelPrice('deepseek-v4-flash-1017')?.name, 'DeepSeek V4.1 Flash')
check('带厂商前缀', resolveModelPrice('deepseek/deepseek-v4.1-flash')?.name, 'DeepSeek V4.1 Flash')
check('大小写与空白', resolveModelPrice('  DeepSeek-V4.1-Flash  ')?.name, 'DeepSeek V4.1 Flash')
check('ollma 标签后缀', resolveModelPrice('deepseek-v4.1-flash:1214')?.name, 'DeepSeek V4.1 Flash')
check('厂商前缀 + 标签后缀', resolveModelPrice('deepseek/deepseek-v4.1-flash:1214')?.name, 'DeepSeek V4.1 Flash')
check('fast 变体', resolveModelPrice('deepseek-v4.1-flash-fast')?.name, 'DeepSeek V4.1 Flash')
check('ultrafast 变体', resolveModelPrice('deepseek-v4.1-flash-ultrafast')?.name, 'DeepSeek V4.1 Flash')
check('任意前后缀（包含匹配）', resolveModelPrice('foo-deepseek-v4.1-flash-bar')?.name, 'DeepSeek V4.1 Flash')
check('v4-pro', resolveModelPrice('deepseek-v4-pro')?.name, 'DeepSeek V4 Pro')
check('v4-pro 带版本号', resolveModelPrice('deepseek-v4-pro-0813')?.name, 'DeepSeek V4 Pro')
check('未知模型没有价目表', resolveModelPrice('gpt-5-nano'), undefined)
check('近似但未包含价目表键的模型没有价目表', resolveModelPrice('deepseek-v4.2-flash'), undefined)
check('规范化只取最后一个斜杠之后', normalizeModelId('openrouter/deepseek/deepseek-v4.1-flash'), 'deepseek-v4.1-flash')

console.log('--- P①b 包含匹配：精确键优先，多个键命中取最长键 ---')
{
  const table = {
    'deepseek-v4.1-flash': { name: '短键模型', peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 } },
    'deepseek-v4.1-flash-1017': { name: '长键模型', peak: { cacheHit: 0.3, cacheMiss: 9, output: 27 } },
  }
  check('精确键取精确行', matchModelPrice('deepseek-v4.1-flash', table)?.price.name, '短键模型')
  check('精确长键取长键行', matchModelPrice('deepseek-v4.1-flash-1017', table)?.price.name, '长键模型')
  check('仅短键命中', matchModelPrice('deepseek-v4.1-flash:1214', table)?.price.name, '短键模型')
  check('短长键都命中取长键（价格不同）', matchModelPrice('foo-deepseek-v4.1-flash-1017-bar', table)?.price.name, '长键模型')
  check('命中键为最长键', matchModelPrice('foo-deepseek-v4.1-flash-1017-bar', table)?.key, 'deepseek-v4.1-flash-1017')
  check('自定义表未命中', matchModelPrice('gpt-5-nano', table), undefined)
}

console.log('--- P② 峰谷：工作日两个窗口，12:00 与 18:00 起算空闲 ---')
// 2026-11-25 是周三。
check('周三 09:00 高峰', isPeakTime(beijing(2026, 11, 25, 9)), true)
check('周三 08:59 空闲', isPeakTime(beijing(2026, 11, 25, 8, 59)), false)
check('周三 11:59 高峰', isPeakTime(beijing(2026, 11, 25, 11, 59)), true)
check('周三 12:00 空闲', isPeakTime(beijing(2026, 11, 25, 12)), false)
check('周三 13:59 空闲', isPeakTime(beijing(2026, 11, 25, 13, 59)), false)
check('周三 14:00 高峰', isPeakTime(beijing(2026, 11, 25, 14)), true)
check('周三 17:59 高峰', isPeakTime(beijing(2026, 11, 25, 17, 59)), true)
check('周三 18:00 空闲', isPeakTime(beijing(2026, 11, 25, 18)), false)
check('周三 23:30 空闲', isPeakTime(beijing(2026, 11, 25, 23, 30)), false)

console.log('--- P③ 峰谷：周末与调休上班的周末都算空闲 ---')
check('周六 10:00 空闲', isPeakTime(beijing(2026, 11, 28, 10)), false)
check('周日 15:00 空闲', isPeakTime(beijing(2026, 11, 29, 15)), false)
// 2026-01-04（周日）是元旦调休上班日；官方口径下周末全天仍按空闲计价。
check('调休上班的周日 10:00 空闲', isPeakTime(beijing(2026, 1, 4, 10)), false)

console.log('--- P④ 峰谷：法定节假日全天空闲，节后恢复正常 ---')
check('国庆 10-01（周四）10:00 空闲', isPeakTime(beijing(2026, 10, 1, 10)), false)
check('春节 02-17（周二）10:00 空闲', isPeakTime(beijing(2026, 2, 17, 10)), false)
check('春节假期最后一天 02-23（周一）10:00 空闲', isPeakTime(beijing(2026, 2, 23, 10)), false)
check('春节后第一个工作日 02-24（周二）10:00 高峰', isPeakTime(beijing(2026, 2, 24, 10)), true)
check('国庆后第一个工作日 10-08（周四）10:00 高峰', isPeakTime(beijing(2026, 10, 8, 10)), true)

console.log('--- P⑤ 峰谷只看各自规则时区，与宿主时区无关 ---')
{
  const instant = beijing(2026, 11, 25, 10) // 北京时间周三 10:00 = UTC 周三 02:00
  const source = new URL('../src/pricing.ts', import.meta.url).href
  const probe = `import { isPeakTime, isProviderPeakTime } from ${JSON.stringify(source)}; process.stdout.write(JSON.stringify([isPeakTime(${instant}), isProviderPeakTime('ollama', ${instant}), isProviderPeakTime('opencode-go', ${instant}), isProviderPeakTime('deepseek-account', ${instant})]))`
  for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      encoding: 'utf8',
      env: { ...process.env, TZ: zone },
    })
    // 同一时刻：DeepSeek 官方（isPeakTime）峰、Ollama 谷、OpenCode Go 峰、DeepSeek 官方（provider）峰。
    check(`TZ=${zone} 各家时段不变`, JSON.parse(out), [true, false, true, true])
  }
}

console.log('--- P⑥ 计价：峰时单价 ---')
const million = (usage) => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...usage })
checkClose('峰时未命中输入 2 元/M', priceUsage('deepseek-account', 'deepseek-v4.1-flash', beijing(2026, 11, 25, 10), million({ inputTokens: 1_000_000 })).total, 2)
checkClose('峰时缓存命中 0.04 元/M', priceUsage('deepseek-account', 'deepseek-flash', beijing(2026, 11, 25, 10), million({ cacheReadTokens: 1_000_000 })).total, 0.04)
checkClose('峰时输出 8 元/M', priceUsage('deepseek-account', 'deepseek-v4.1-flash', beijing(2026, 11, 25, 10), million({ outputTokens: 1_000_000 })).total, 8)
checkClose('缓存写入按未命中输入计', priceUsage('deepseek-account', 'deepseek-v4.1-flash', beijing(2026, 11, 25, 10), million({ cacheWriteTokens: 1_000_000 })).total, 2)
checkClose('v4-pro 峰时输出 27 元/M', priceUsage('deepseek-account', 'deepseek-v4-pro', beijing(2026, 11, 25, 10), million({ outputTokens: 1_000_000 })).total, 27)

console.log('--- P⑦ 计价：空闲价是峰时的一半，拆分随峰谷落位 ---')
{
  const offPeak = priceUsage('deepseek-account', 'deepseek-v4.1-flash', beijing(2026, 11, 25, 23), million({ outputTokens: 1_000_000 }))
  checkClose('空闲输出 4 元/M', offPeak.total, 4)
  check('空闲整笔落在 offPeak', [offPeak.peak, offPeak.offPeak, offPeak.priced], [0, 4, true])
  const peak = priceUsage('deepseek-account', 'deepseek-v4.1-flash', beijing(2026, 11, 25, 10), million({ outputTokens: 1_000_000 }))
  check('峰时整笔落在 peak', [peak.peak, peak.offPeak], [8, 0])
  checkTrue('peak + offPeak = total', Math.abs(peak.total - (peak.peak + peak.offPeak)) < 1e-12)
}

console.log('--- P⑧ 计价：四桶混合与未知模型 ---')
{
  const mixed = priceUsage('deepseek-account', 'deepseek/deepseek-v4.1-flash', beijing(2026, 11, 25, 10), {
    inputTokens: 500_000,
    cacheReadTokens: 2_000_000,
    cacheWriteTokens: 0,
    outputTokens: 250_000,
  })
  // 0.5M × 2 + 2M × 0.04 + 0.25M × 8 = 1 + 0.08 + 2
  checkClose('混合四桶', mixed.total, 3.08)
  const unknown = priceUsage('deepseek-account', 'some-other-model', beijing(2026, 11, 25, 10), million({ inputTokens: 1_000_000 }))
  check('未知模型只计 Token', [unknown.total, unknown.priced], [0, false])
  const unknownForOllama = priceUsage('ollama', 'gpt-5-nano', utc(2026, 11, 25, 13), million({ inputTokens: 1_000_000 }))
  check('其他 provider 的未知模型也只计 Token', [unknownForOllama.total, unknownForOllama.priced], [0, false])
}

console.log('--- P⑨ provider → 计价时段规则（trim / 小写 / 别名 / 未知回退） ---')
check('deepseek-account → deepseek', pricingScheduleOf('deepseek-account'), 'deepseek')
check('deepseek 别名 → deepseek', pricingScheduleOf('deepseek'), 'deepseek')
check('ollama → ollama', pricingScheduleOf('ollama'), 'ollama')
check('旧拼写 ollma → ollama', pricingScheduleOf('ollma'), 'ollama')
check('大小写与空白', [
  pricingScheduleOf('  OLLMA  '),
  pricingScheduleOf('OpenCode-Go'),
  pricingScheduleOf(' DEEPSEEK-ACCOUNT '),
], ['ollama', 'opencode-go', 'deepseek'])
check('未知 provider 回退 deepseek', [
  pricingScheduleOf('command-code'),
  pricingScheduleOf('command-code-openai'),
  pricingScheduleOf(''),
], ['deepseek', 'deepseek', 'deepseek'])

console.log('--- P⑩ 同一时刻：Ollama 谷价 4 元/M，DeepSeek 官方峰价 8 元/M（输出 token） ---')
{
  const at = beijing(2026, 11, 25, 10) // UTC 周三 02:00；Ollama 谷、OpenCode Go 峰、DeepSeek 官方峰
  const output = million({ outputTokens: 1_000_000 })
  const ollama = priceUsage('ollama', 'deepseek-v4.1-flash', at, output)
  check('北京时间周三 10:00 = UTC 02:00：Ollama 谷价', [ollama.total, ollama.peak, ollama.offPeak, ollama.priced], [4, 0, 4, true])
  const deepseek = priceUsage('deepseek-account', 'deepseek-v4.1-flash', at, output)
  check('同一时刻 DeepSeek 官方峰价', [deepseek.total, deepseek.peak, deepseek.offPeak, deepseek.priced], [8, 8, 0, true])
  check('同一时刻 OpenCode Go 峰价', priceUsage('opencode-go', 'deepseek-v4.1-flash', at, output).total, 8)
  checkTrue('同一时刻各 provider 总价可以不同', ollama.total !== deepseek.total)
  check('同一个 DeepSeek 价目表：Ollama v4-pro 谷价 13.5', priceUsage('ollama', 'deepseek-v4-pro', at, output).total, 13.5)
  check('ollma 旧拼写按 Ollama 时段', priceUsage('ollma', 'deepseek-v4.1-flash', at, output).total, 4)
  const unknownProvider = priceUsage('command-code', 'deepseek-v4.1-flash', at, output)
  check('未知 provider 回退 DeepSeek 官方时段', [unknownProvider.total, unknownProvider.peak, unknownProvider.offPeak], [8, 8, 0])
}

console.log('--- P⑪ Ollama 时段：UTC 周一至周五 12:00–18:00 峰，18:00 起谷，周末全天谷 ---')
{
  const output = million({ outputTokens: 1_000_000 })
  const at = (hour, minute = 0, day = 25) => utc(2026, 11, day, hour, minute) // 2026-11-25 周三；28 周六
  const price = (t) => priceUsage('ollama', 'deepseek-v4.1-flash', t, output)
  check('11:59 谷', [price(at(11, 59)).total, price(at(11, 59)).peak], [4, 0])
  check('12:00 峰', [price(at(12)).total, price(at(12)).peak, price(at(12)).offPeak], [8, 8, 0])
  check('13:00 峰', price(at(13)).total, 8)
  check('17:59 峰', price(at(17, 59)).total, 8)
  check('18:00 谷', [price(at(18)).total, price(at(18)).offPeak], [4, 4])
  check('周末 13:00 谷', price(at(13, 0, 28)).total, 4)
  check('周日 15:00 谷', price(at(15, 0, 29)).total, 4)
  // 缓存写入也按请求 provider 时段选价：Ollama 峰时按未命中输入峰价 2。
  check('Ollama 峰时缓存写入 2 元/M', priceUsage('ollama', 'deepseek-v4.1-flash', at(13), million({ cacheWriteTokens: 1_000_000 })).total, 2)
  check('isProviderPeakTime 与计价同规则', [
    isProviderPeakTime('ollama', at(11, 59)),
    isProviderPeakTime('ollama', at(12)),
    isProviderPeakTime('ollama', at(18)),
    isProviderPeakTime('ollama', at(13, 0, 28)),
  ], [false, true, false, false])
}

console.log('--- P⑫ OpenCode Go 时段：UTC 01:00–04:00 与 06:00–10:00 峰，边界左闭右开，周末谷 ---')
{
  const output = million({ outputTokens: 1_000_000 })
  const at = (hour, minute = 0, day = 25) => utc(2026, 11, day, hour, minute)
  const price = (t) => priceUsage('opencode-go', 'deepseek-v4.1-flash', t, output)
  check('00:59 谷', price(at(0, 59)).total, 4)
  check('01:00 峰', [price(at(1)).total, price(at(1)).peak], [8, 8])
  check('03:59 峰', price(at(3, 59)).total, 8)
  check('04:00 谷', [price(at(4)).total, price(at(4)).offPeak], [4, 4])
  check('05:59 谷', price(at(5, 59)).total, 4)
  check('06:00 峰', price(at(6)).total, 8)
  check('09:59 峰', price(at(9, 59)).total, 8)
  check('10:00 谷', price(at(10)).total, 4)
  check('13:00 谷（Ollama 此时段为峰）', [price(at(13)).total, priceUsage('ollama', 'deepseek-v4.1-flash', at(13), output).total], [4, 8])
  check('周末 02:00 谷', price(at(2, 0, 28)).total, 4)
  check('isProviderPeakTime 与计价同规则', [
    isProviderPeakTime('opencode-go', at(1)),
    isProviderPeakTime('opencode-go', at(4)),
    isProviderPeakTime('opencode-go', at(6)),
    isProviderPeakTime('opencode-go', at(10)),
    isProviderPeakTime('opencode-go', at(2, 0, 28)),
  ], [true, false, true, false, false])
}

console.log('--- P⑬ DeepSeek 官方时段含 2026 法定节假日；Ollama / OpenCode Go 不受中国节假日影响 ---')
{
  const output = million({ outputTokens: 1_000_000 })
  const holiday = beijing(2026, 2, 17, 10) // 春节假期（周二 10:00）= UTC 02:00
  check('节假日 isProviderPeakTime 为 false', isProviderPeakTime('deepseek-account', holiday), false)
  check('节假日 DeepSeek 官方谷价 4', [priceUsage('deepseek-account', 'deepseek-v4.1-flash', holiday, output).total, priceUsage('deepseek-account', 'deepseek-v4.1-flash', holiday, output).offPeak], [4, 4])
  check('节假日 DeepSeek 别名同样谷价', priceUsage('deepseek', 'deepseek-v4.1-flash', holiday, output).total, 4)
  check('节假日未知 provider 回退 DeepSeek 时段也按谷价', priceUsage('command-code', 'deepseek-v4.1-flash', holiday, output).total, 4)
  const normal = beijing(2026, 2, 24, 10) // 春节后第一个工作日（周二 10:00）
  check('节后工作日恢复峰价 8', priceUsage('deepseek-account', 'deepseek-v4.1-flash', normal, output).total, 8)
  // UTC 周二 02:00：Ollama 谷（4），OpenCode Go 峰（8）——两家的 UTC 规则不看中国节假日。
  check('Ollama / OpenCode Go 不受中国节假日影响', [
    priceUsage('ollama', 'deepseek-v4.1-flash', holiday, output).total,
    priceUsage('opencode-go', 'deepseek-v4.1-flash', holiday, output).total,
  ], [4, 8])
}

finish()
