/**
 * 字号统一的样式表：覆盖了该覆盖的锚点，且没有越界去改布局属性。
 *
 * 运行：`node test/css-typography.test.mjs`（或 pnpm test）。
 */
import { CSS } from '../src/css-typography.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}
function checkTrue(label, value) { check(label, value === true, true) }

console.log('--- 覆盖的锚点 ---')
for (const [label, needle] of [
  ['右栏预览正文', '[data-textpreview-body]'],
  ['文档预览', '[data-document-markdown]'],
  ['计划预览', '[data-plan-preview]'],
  ['计划卡片', '[data-plan-card]'],
  ['对话流卡片', '[data-chat-flow-kind]'],
  ['后台任务区', '[data-jobs-section]'],
  ['子智能体会话树', '[role="tree"]'],
  ['过程组成员区', '[data-step-process-content]'],
  ['改动文件卡片', '[data-changed-files="true"]'],
  ['授权卡片', '[data-approval-key]'],
  ['会话标题栏', '[data-slot="conversation.session.header"]'],
  ['命令结果行', '[data-slot="conversation.chat.commandview"]'],
  ['侧栏时间戳局部类名', '[class*="_time"]'],
  ['会话面板', '[data-session-panel]'],
]) checkTrue(label, CSS.includes(needle))

console.log('--- 只改字号 ---')
const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '')
checkTrue('声明里有 font-size', /font-size\s*:/.test(declarations))
checkTrue('用 !important 压过模块样式', declarations.includes('!important'))
checkTrue('不碰正文限宽变量', !declarations.includes('--dsh-chat-content-width'))
checkTrue('不碰正文限宽把手', !declarations.includes('data-width-handle'))
checkTrue('不碰左栏锚点', !declarations.includes('data-sidebar'))
checkTrue('不碰过程组限高', !declarations.includes('data-turn-process-body'))
checkTrue('不碰提问卡片热区', !declarations.includes('data-question-key'))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
