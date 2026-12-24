/**
 * TTFT 读取与显示：只从 `sessionStats` projection 取值、无样本与非法值、时长格式化
 * （与上游同款规则），以及 `withDuration` 只改写 `stats.counts` 且只追加纯时长。
 *
 * 运行：`node test/ttft.test.mjs`（或 pnpm test 跑全部）。
 */
import { averageTTFT, formatDuration, withDuration } from '../src/ttft.ts'
import { check, checkFalse, checkSame, checkTrue, finish } from './helpers.mjs'

const DICT = {
  'stats.counts': (params) => `${params.turns} 轮 ${params.steps} 步`,
  'message.tokensPerSecond': (params) => `${params.tps} tok/s`,
  'stats.dialog.ttft': () => '首 token 平均（TTFT）',
  'duration.compactSeconds': (params) => `${params.seconds}秒`,
  'duration.compactMinutes': (params) => `${params.minutes}分${params.seconds}秒`,
}

function fakeT(key, params = {}) {
  const render = DICT[key]
  if (render === undefined) return key
  return render(params)
}

console.log('--- A 平均 TTFT 取值 ---')
{
  check('平均 = ttftMs / ttftSteps', averageTTFT({ ttftMs: 6900, ttftSteps: 3 }), 2300)
  check('投影缺席 → null（不显示 0秒）', averageTTFT(undefined), null)
  check('样本为 0 → null（不显示 0秒）', averageTTFT({ ttftMs: 0, ttftSteps: 0 }), null)
  check('样本数为负 → null', averageTTFT({ ttftMs: 100, ttftSteps: -1 }), null)
  check('非法 ttftMs → null', averageTTFT({ ttftMs: Number.NaN, ttftSteps: 2 }), null)
  check('非法 ttftSteps → null', averageTTFT({ ttftMs: 100, ttftSteps: Number.NaN }), null)
  check('负 ttftMs 夹到 0', averageTTFT({ ttftMs: -100, ttftSteps: 2 }), 0)
  check('有样本且 ttftMs 为 0 → 0', averageTTFT({ ttftMs: 0, ttftSteps: 2 }), 0)
}

console.log('--- B 时长格式化（与上游逐字一致） ---')
{
  check('2.3 秒', formatDuration(2300, fakeT), '2.3秒')
  check('59.94 秒', formatDuration(59940, fakeT), '59.9秒')
  check('整 60 秒', formatDuration(60000, fakeT), '1分0秒')
  check('125 秒', formatDuration(125000, fakeT), '2分5秒')
  check('0 秒', formatDuration(0, fakeT), '0秒')
}

console.log('--- C 只改写 stats.counts ---')
{
  const calls = []
  const base = (key, params) => {
    calls.push([key, params])
    return fakeT(key, params)
  }
  const wrapped = withDuration(base, '2.3秒')
  const counts = wrapped('stats.counts', { turns: 12, steps: 34 })
  check('第一段追加纯时长', counts, '12 轮 34 步 · 2.3秒')
  checkFalse('不出现「首 token」标签', counts.includes('首 token'))
  check('输出速度不受影响', wrapped('message.tokensPerSecond', { tps: '45.0' }), '45.0 tok/s')
  check('其它键原样', wrapped('stats.dialog.ttft'), '首 token 平均（TTFT）')
  check('参数原样转交', calls[0][1], { turns: 12, steps: 34 })
  checkSame('null 段返回原 t', withDuration(base, null), base)
  checkTrue('空段也追加（空字符串由调用方先转为 null）', withDuration(base, '')('stats.counts', { turns: 1, steps: 1 }).endsWith(' · '))
}

finish()
