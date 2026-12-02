/**
 * 对话区阅读辅助的样式表：四个锚点组都在，且不碰字号与布局宽度。
 *
 * 运行：`node test/css-reading.test.mjs`（或 pnpm test）。
 */
import { CSS } from '../src/css-reading.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}
function checkTrue(label, value) { check(label, value === true, true) }

const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '')
for (const [label, needle] of [
  ['轮次导航轨道', '[data-conversation-scroll]'],
  ['轨道 frame 局部类名', '_frame'],
  ['过程组展开体', '[data-step-process-body]'],
  ['提问卡片热区', '[data-question-key]'],
  ['工具行体量后缀', '_summarySuffix'],
]) checkTrue(label, CSS.includes(needle))

checkTrue('过程组取消内层限高', declarations.includes('max-height: none'))
checkTrue('不碰字号', !/font-size\s*:/.test(declarations))
checkTrue('不碰正文限宽', !declarations.includes('--dsh-chat-content-width'))
checkTrue('不碰左右栏宽度', !declarations.includes('[data-side="sidebar"]'))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
