/**
 * 关闭动画的样式表：轨道动画、右栏滑入滑出、左栏开关内容动画与窄屏抽屉四组规则都在，
 * 且不碰字号 / 布局宽度。
 *
 * 运行：`node test/css-motion.test.mjs`（或 pnpm test）。
 */
import { CSS } from '../src/css-motion.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}
function checkTrue(label, value) { check(label, value === true, true) }

const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '')
checkTrue('轨道动画锚点', CSS.includes('[data-animating]'))
checkTrue('右栏面板锚点', CSS.includes('[data-sidebar-right-panel]'))
checkTrue('dockkit 内容锚点', CSS.includes('data-dockkit-host'))
checkTrue('左栏槽位锚点', CSS.includes('[data-slot="sidebar"]'))
checkTrue('左栏展开态内容锚点', CSS.includes('[class*="_wide"]'))
checkTrue('左栏收起淡出锚点', CSS.includes('[class*="_fading"] > *'))
checkTrue('左栏轨道滑入锚点', CSS.includes('[class*="_railIn"] *'))
checkTrue('抽屉列反选锚点', CSS.includes(':has(> [data-slot="sidebar"])'))
checkTrue('抽屉遮罩锚点', CSS.includes('[data-sidebar-mask]'))
checkTrue('把过渡属性置为 none', /transition(-property)?\s*:\s*none\s*!important/.test(declarations))
checkTrue('把动画置为 none', /animation\s*:\s*none\s*!important/.test(declarations))
check('六段声明', declarations.split('{').length - 1, 6)
checkTrue('不碰字号', !/font-size\s*:/.test(declarations))
checkTrue('不碰宽度', !/(?:^|[^-])width\s*:/.test(declarations))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
