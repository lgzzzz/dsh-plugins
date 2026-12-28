/**
 * 样式表本身：只有一条规则，只改横向对齐，且只在轨迹视图的 list 行根下命中。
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
const [rule] = rules

check('轨迹视图行锚点', TRAJECTORY_VIEW_ANCHOR,
  '[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]')
check('只有一条规则', rules.length, 1)
check('规则挂在轨迹视图行根上',
  rule?.selector,
  `${TRAJECTORY_VIEW_ANCHOR} [class*="_labels"] > span`)
checkTrue('不再依赖已移除的 composer 浮层标记', !CSS.includes('data-conversation-composer-overlay'))
checkTrue('命中三行标签所在的标签列', CSS.includes('[class*="_labels"]'))
checkTrue('两个方向都归零', /\bleft:\s*0;/.test(rule?.body ?? '') && /\bright:\s*0;/.test(rule?.body ?? ''))
checkTrue('flex 轴居中', /justify-content:\s*center;/.test(rule?.body ?? ''))
checkTrue('文本对齐居中', /text-align:\s*center;/.test(rule?.body ?? ''))
checkTrue('不换行', /white-space:\s*nowrap;/.test(rule?.body ?? ''))
checkTrue('不带 !important', !/!important/.test(declarations))
// 防退化:纵向位置、列宽、字号与颜色都不归本插件管,一旦出现这些声明就说明规则跑偏了。
checkTrue('不碰纵向位置', !/(?:^|[;{\s])(?:top|bottom)\s*:/.test(rule?.body ?? ''))
checkTrue('不碰尺寸', !/(?:^|[;\s])(?:width|height|min-width|max-width)\s*:/.test(rule?.body ?? ''))
checkTrue('不碰字号与颜色', !/(?:font-size|color|background)\s*:/.test(rule?.body ?? ''))
checkTrue('不碰纵向对齐', !/align-items\s*:/.test(rule?.body ?? ''))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
