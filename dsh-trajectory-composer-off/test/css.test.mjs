/**
 * 样式表本身：两条规则都在、都带 `!important`，且都只在轨迹视图的 composer 浮层标记下命中。
 *
 * 运行：`node test/css.test.mjs`（或 pnpm test）。
 */
import { CSS } from '../src/css.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}
function checkTrue(label, value) { check(label, value === true, true) }

const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '')
const rules = [...declarations.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(match => ({ selector: match[1].trim(), body: match[2].trim() }))

checkTrue('滚动口锚点', CSS.includes('[data-conversation-scroll]'))
checkTrue('轨迹视图浮层标记', CSS.includes(':has([data-conversation-composer-overlay])'))
checkTrue('输入框座位锚点', CSS.includes('> [data-composer-seat]'))
checkTrue('隐藏声明带 !important', /display\s*:\s*none\s*!important/.test(declarations))
checkTrue('高度归零带 !important', /--dsh-composer-height\s*:\s*0px\s*!important/.test(declarations))
check('两条规则', rules.length, 2)
// 防退化:任何一条规则都必须挂在「轨迹视图声明了浮层」这个条件上，否则对话页的输入框也会消失。
check('每条规则都要求浮层标记', rules.every(rule => rule.selector.includes(':has([data-conversation-composer-overlay])')), true)
checkTrue('显示规则挂在座位上', /^\[data-conversation-scroll\]:has\(\[data-conversation-composer-overlay\]\) > \[data-composer-seat\]$/.test(rules[0]?.selector ?? ''))
checkTrue('高度规则挂在滚动口上', /^\[data-conversation-scroll\]:has\(\[data-conversation-composer-overlay\]\)$/.test(rules[1]?.selector ?? ''))
checkTrue('不碰对话视图的选择器', !/:not\([^)]*composer-overlay/.test(declarations))
checkTrue('不碰字号', !/font-size\s*:/.test(declarations))
checkTrue('不碰宽度', !/(?:^|[^-])width\s*:/.test(declarations))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
