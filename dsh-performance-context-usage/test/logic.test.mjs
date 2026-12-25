/**
 * 纯逻辑：占用计算、Token 格式化、读数拼接、标题拆分与面板分段。
 */
import {
  breakdownParts,
  contextOccupancy,
  formatTokens,
  headlineParts,
  readingOf,
  READING_SLOT,
} from '../src/logic.ts'
import { check, checkIncludes, finish } from './helpers.mjs'

/** 与共享字典同样的 K / M 模板。 */
function fakeT(key, params = {}) {
  if (key === 'number.thousand') return `${params.value}K`
  if (key === 'number.million') return `${params.value}M`
  if (key === 'context.aria') return `上下文已用 ${params.percent}`
  return key
}

console.log('--- A 占用计算 ---')
check('缺投影返回 null', contextOccupancy(undefined), null)
check('缺容量返回 null', contextOccupancy({ pressureTokens: 100 }), null)
check('缺分子返回 null', contextOccupancy({ contextWindow: 500_000 }), null)
check('优先 projectedTokens', contextOccupancy({ pressureTokens: 100, projectedTokens: 200, contextWindow: 1000 }), {
  percent: 20,
  usedTokens: 200,
  contextWindow: 1000,
})
check('回退 pressureTokens', contextOccupancy({ pressureTokens: 250, contextWindow: 1000 }), {
  percent: 25,
  usedTokens: 250,
  contextWindow: 1000,
})
check('百分比封顶 100', contextOccupancy({ pressureTokens: 900, contextWindow: 500 }), {
  percent: 100,
  usedTokens: 900,
  contextWindow: 500,
})

console.log('--- B Token 格式化 ---')
check('小于 1000 原样', formatTokens(999, fakeT), '999')
check('K 且小于 100 保留一位小数', formatTokens(12_340, fakeT), '12.3K')
check('K 且大于等于 100 取整', formatTokens(300_000, fakeT), '300K')
check('M 且小于 100 保留一位小数', formatTokens(1_250_000, fakeT), '1.3M')
check('M 且大于等于 100 取整', formatTokens(250_000_000, fakeT), '250M')

console.log('--- C 读数与标题 ---')
check('读数 300K/500K', readingOf({ percent: 60, usedTokens: 300_000, contextWindow: 500_000 }, fakeT), '300K/500K')
check('读数超窗不封顶', readingOf({ percent: 100, usedTokens: 520_000, contextWindow: 500_000 }, fakeT), '520K/500K')
check('标题拆分', headlineParts(fakeT), { headBefore: '上下文已用', headAfter: '' })
check('英文标题拆分', headlineParts((key, params = {}) => (
  key === 'context.aria' ? `${params.percent} of context used` : key
)), { headBefore: '', headAfter: 'of context used' })

console.log('--- D 面板分段 ---')
check('无明细时单段 total', breakdownParts(60, undefined), [{ key: 'total', width: 60 }])
check('无明细 0% 无段', breakdownParts(0, undefined), [])
check('明细合计为 0 时单段 total', breakdownParts(40, { systemTokens: 0, toolsTokens: 0, messageTokens: 0 }), [
  { key: 'total', width: 40 },
])
check('按比例切分并丢弃零宽段', breakdownParts(50, { systemTokens: 1, toolsTokens: 0, messageTokens: 3 }), [
  { key: 'system', width: 12.5 },
  { key: 'messages', width: 37.5 },
])

checkIncludes('READING_SLOT 是 NUL', READING_SLOT, '\u0000')
finish()
