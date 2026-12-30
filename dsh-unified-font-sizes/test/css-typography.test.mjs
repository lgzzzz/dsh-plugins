/**
 * 字号统一的样式表：覆盖了该覆盖的锚点，且没有越界去改布局属性。
 *
 * 运行：`node test/css-typography.test.mjs`（或 pnpm test）。
 */
import { CSS, TRAJECTORY_VIEW_ANCHOR } from '../src/css-typography.ts'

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
  ['重试状态行 flow kind', '[data-chat-flow-kind="model-retry"]'],
  ['失败卡片 flow kind', '[data-chat-flow-kind="turn-error"]'],
  ['输出上限提示 flow kind', '[data-chat-flow-kind="turn-max-tokens"]'],
  ['后台任务区', '[data-session-panel-activities="background-jobs"]'],
  ['子智能体会话树', '[role="tree"]'],
  ['过程组成员区', '[data-step-process-content]'],
  ['改动文件卡片', '[data-changed-files="true"]'],
  ['授权卡片', '[data-approval-key]'],
  ['会话标题栏', '[data-slot="conversation.session.header"]'],
  ['命令结果行', '[data-slot="conversation.chat.commandview"]'],
  ['侧栏时间戳局部类名', '[class*="_time"]'],
  ['会话面板', '[data-session-panel]'],
  ['轨迹视图', '[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]'],
]) checkTrue(label, CSS.includes(needle))

console.log('--- 重试状态行 / 失败卡片 / 输出上限提示（14px） ---')
const retryKinds = ['model-retry', 'turn-error', 'turn-max-tokens']
const kindRoots = retryKinds.map(kind => `[data-chat-flow-kind="${kind}"]`)
const kindSubtrees = kindRoots.map(root => `${root} *`)
const kindRule = /\[data-chat-flow-kind="model-retry"\],\s*\[data-chat-flow-kind="model-retry"\] \*,\s*\[data-chat-flow-kind="turn-error"\],\s*\[data-chat-flow-kind="turn-error"\] \*,\s*\[data-chat-flow-kind="turn-max-tokens"\],\s*\[data-chat-flow-kind="turn-max-tokens"\] \*\s*\{([^}]*)\}/.exec(CSS)?.[1] ?? ''
checkTrue('三种 kind 的根与子树都在同一条规则里', kindRule !== ''
  && [...kindRoots, ...kindSubtrees].every(selector => CSS.includes(selector)))
checkTrue('流项根与整棵子树统一主字号 14px 且带 !important',
  /font-size:\s*var\(--dsh-content-font-size,\s*14px\)\s*!important/.test(kindRule))
const diagnosticTokenRule = /\[data-chat-flow-kind="model-retry"\],\s*\[data-chat-flow-kind="turn-error"\],\s*\[data-chat-flow-kind="turn-max-tokens"\]\s*\{([^}]*)\}/.exec(CSS)?.[1] ?? ''
checkTrue('失败诊断令牌规则挂在三种 kind 根上', diagnosticTokenRule !== '')
checkTrue('诊断块小号代码令牌跟随主字号 14px / 19px 代码字体族',
  /--dsw-font-markdown-code-block-small:\s*var\(--dsh-content-font-size,\s*14px\)\/calc\(var\(--dsh-content-font-size,\s*14px\) \+ 5px\) var\(--ds-font-family-code\)/.test(diagnosticTokenRule))
checkTrue('诊断块行高不再沿用上游 16px（14px 字不挤 16px 行高）', !diagnosticTokenRule.includes('16px'))
checkTrue('新规则只改字号与诊断块令牌（不碰图标 / 颜色 / 布局 / 大代码块令牌）',
  !/width|height|color|margin|padding|display|calc\(\d/.test(kindRule)
  && !/--dsw-font-markdown-code-block:|line-height|font-size:|width|height|color|margin|padding|display/.test(diagnosticTokenRule))

console.log('--- 轨迹页固定 13px（含两个徽标） ---')
check('轨迹视图行锚点', TRAJECTORY_VIEW_ANCHOR,
  '[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]')
checkTrue('不再依赖已移除的 composer 浮层标记', !CSS.replace(/\/\*[\s\S]*?\*\//g, '').includes('data-conversation-composer-overlay'))
const anchorPattern = TRAJECTORY_VIEW_ANCHOR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const trajectoryRule = new RegExp(`${anchorPattern},\\s*${anchorPattern} \\*\\s*\\{([^}]*)\\}`).exec(CSS)?.[1] ?? ''
checkTrue('轨迹规则存在', trajectoryRule !== '')
checkTrue('轨迹规则固定 13px', /font-size:\s*13px\s*!important/.test(trajectoryRule))
checkTrue('轨迹页不跟随应用字号（固定值）', !trajectoryRule.includes('--dsh-content-font-size'))
checkTrue('轮次标签不再排除在 13px 之外', !CSS.includes(':not([class*="_turnLabel"])'))
checkTrue('种类标签不再排除在 13px 之外', !CSS.includes(':not([class*="_kindTag"])'))
const turnLabelRule = /td\[class\*="_event"\]\s*>\s*\[class\*="_turnLabel"\]\s*\{([^}]*)\}/.exec(CSS)?.[1] ?? ''
checkTrue('轮次标签行高提到 16px（13px 字形不顶出底色）', /line-height:\s*16px\s*!important/.test(turnLabelRule))
checkTrue('轮次标签与种类标签同一条中心线（行内垂直居中）',
  /top:\s*50%\s*!important/.test(turnLabelRule) && /translate:\s*0\s+-50%/.test(turnLabelRule))
checkTrue('轮次标签在左缘与种类标签之间左右等距（left/right + auto margin）',
  /left:\s*0\s*!important/.test(turnLabelRule)
  && /right:\s*calc\(100% - 58px\)\s*!important/.test(turnLabelRule)
  && /width:\s*max-content\s*!important/.test(turnLabelRule)
  && /margin-left:\s*auto\s*!important/.test(turnLabelRule)
  && /margin-right:\s*auto\s*!important/.test(turnLabelRule))
checkTrue('垂直居中只作用在事件单元格的直接子元素（不误伤内部文字网格项）',
  /td\[class\*="_event"\]\s*>\s*\[class\*="_turnLabel"\]/.test(CSS) && !/\[class\*="_turnLabel"\]\s*\{[^}]*translate/.test(CSS.replace(turnLabelRule, '')))

console.log('--- 轨迹页轨道（两个 13px 徽标不重叠） ---')
const narrowRail = /\[class\*="_eventColumn"\]\s*\{\s*width:\s*82px\s*!important/.exec(CSS)?.[0] ?? ''
const narrowPad = /td\[class\*="_event"\]\s*\{\s*padding-left:\s*58px\s*!important/.exec(CSS)?.[0] ?? ''
checkTrue('窄档事件列 82px', narrowRail !== '')
checkTrue('窄档左内边距 58px', narrowPad !== '')
const wide = /@container \(width > 620px\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? ''
checkTrue('宽档容器查询存在（与上游 620px 断点互补）', wide !== '')
checkTrue('宽档事件列 166px / 中文 135px',
  /\[class\*="_eventColumn"\]\s*\{\s*width:\s*166px\s*!important/.test(wide)
  && /\[class\*="_eventColumn"\]:lang\(zh\)\s*\{\s*width:\s*135px\s*!important/.test(wide))
checkTrue('宽档种类槽收缩到标签宽度（种类标签贴左内边距）',
  /\[class\*="_kindSlot"\]\s*\{\s*width:\s*auto\s*!important/.test(wide))
checkTrue('宽档不再按语言给种类槽固定宽度', !/\[class\*="_kindSlot"\]:lang\(zh\)/.test(wide))
checkTrue('宽档左内边距 78px', /td\[class\*="_event"\]\s*\{\s*padding-left:\s*78px\s*!important/.test(wide))
checkTrue('宽档居中区间右端 78px（种类标签左缘）', /right:\s*calc\(100% - 78px\)\s*!important/.test(wide))
checkTrue('窄档在前、宽档在后（同特异性时宽档覆盖窄档）', CSS.indexOf('@container (width > 620px)') > CSS.indexOf('width: 82px'))

console.log('--- 只改字号（另加轨迹页轨道的列宽 / 内边距 / 行高） ---')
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
