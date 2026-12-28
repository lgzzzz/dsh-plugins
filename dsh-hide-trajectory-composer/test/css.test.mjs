/**
 * 样式表本身：两条规则都在、都带 `!important`，且都只在轨迹视图的 list 行根锚点下命中。
 *
 * 运行：`node test/css.test.mjs`（或 pnpm test）。
 */
import { CSS, TRAJECTORY_VIEW_ANCHOR } from '../src/css.ts'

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

check('轨迹视图行锚点', TRAJECTORY_VIEW_ANCHOR,
  '[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]')
checkTrue('滚动口锚点', CSS.includes('[data-conversation-scroll]'))
checkTrue('选择器使用轨迹视图行锚点', CSS.includes(`:has(${TRAJECTORY_VIEW_ANCHOR})`))
checkTrue('不再依赖已移除的 composer 浮层标记', !CSS.includes('data-conversation-composer-overlay'))
checkTrue('输入框座位锚点', CSS.includes('> [data-composer-seat]'))
checkTrue('隐藏声明带 !important', /display\s*:\s*none\s*!important/.test(declarations))
checkTrue('高度归零带 !important', /--dsh-composer-height\s*:\s*0px\s*!important/.test(declarations))
check('两条规则', rules.length, 2)
// 防退化:任何一条规则都必须挂在「当前是轨迹视图」这个条件上，否则对话页的输入框也会消失。
check('每条规则都要求轨迹视图行锚点', rules.every(rule => rule.selector.includes(`:has(${TRAJECTORY_VIEW_ANCHOR})`)), true)
check('显示规则挂在座位上', rules[0]?.selector,
  `[data-conversation-scroll]:has(${TRAJECTORY_VIEW_ANCHOR}) > [data-composer-seat]`)
check('高度规则挂在滚动口上', rules[1]?.selector,
  `[data-conversation-scroll]:has(${TRAJECTORY_VIEW_ANCHOR})`)
checkTrue('不碰对话视图的选择器', !/:not\([^)]*data-plugin/.test(declarations))
checkTrue('不碰字号', !/font-size\s*:/.test(declarations))
checkTrue('不碰宽度', !/(?:^|[^-])width\s*:/.test(declarations))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
