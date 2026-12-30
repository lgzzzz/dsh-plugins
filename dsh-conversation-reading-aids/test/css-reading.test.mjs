/**
 * 对话区阅读辅助的样式表：五组锚点都在，手机端只在媒体条件内藏轨道 + 给三枚圆角方形按钮定形；
 * 非手机竖屏的粗指针档仍在左侧空档竖排，手机竖屏改挂输入栏 conversation.input.right 槽位并
 * 横排（窄容器 22px / 4px）；按钮位置只读取 --dsh-chat-content-width 不覆盖，整张表不碰字号与
 * 布局宽度，消息内插件引用胶囊按基线链对齐、不写死构建哈希。
 *
 * 运行：`node test/css-reading.test.mjs`（或 pnpm test）。
 */
import { readFileSync } from 'node:fs'
import { CSS } from '../src/css-reading.ts'
import { CONTROLS_ATTRIBUTE, CONTROLS_STACK_ATTRIBUTE, PHONE_PORTRAIT_QUERY, RAIL_QUERY, TOUCH_QUERY } from '../src/rail.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}
function checkTrue(label, value) { check(label, value === true, true) }

/** 去注释、压空白：中文注释里的引号与换行不参与比较。 */
const normalize = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim()

/** 从 start 处的 `{` 找配对闭合花括号，返回内部文本（去注释压空白）；找不到返回 null。 */
function braceBody(source, start) {
  const open = source.indexOf('{', start)
  if (open === -1) return null
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return normalize(source.slice(open + 1, index))
    }
  }
  return null
}

const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '')

// 消息内插件引用胶囊：chip / Tag / content 三层都按 baseline 对齐，图标退出基线对齐保持居中；
// 只通配局部类名与 title 前缀（不写死构建哈希），也不用实测仍差 0.8px 的 vertical-align:middle。
const flat = normalize(CSS)
checkTrue('胶囊规则限定在用户消息气泡', flat.includes('[data-message-bubble] [class*="_chip"][title^="@["]'))
checkTrue('胶囊三层（chip / Tag / content）都按 baseline 对齐',
  flat.includes('[data-message-bubble] [class*="_chip"][title^="@["] { align-items: baseline; }')
  && flat.includes('[data-message-bubble] [class*="_chip"][title^="@["] > [data-tone] { align-items: baseline; }')
  && flat.includes('[data-message-bubble] [class*="_chip"][title^="@["] > [data-tone] > [class*="_content"] { align-items: baseline; }'))
checkTrue('图标退出基线对齐、保持居中',
  flat.includes('[data-message-bubble] [class*="_chip"][title^="@["] > [data-tone] > [class*="_content"] > svg { align-self: center; }'))
checkTrue('胶囊不用 vertical-align: middle', !/vertical-align\s*:\s*middle/.test(declarations))
checkTrue('胶囊不写死 CSS Module 构建哈希', !/\.[A-Za-z0-9]{4,}_(chip|content|tag)\b/.test(declarations))

for (const [label, needle] of [
  ['轮次导航轨道', '[data-conversation-scroll]'],
  ['轨道 frame 局部类名', '_frame'],
  ['提问卡片热区', '[data-question-key]'],
  ['工具行体量后缀', '_summarySuffix'],
  ['消息内插件引用胶囊', 'data-message-bubble'],
  ['胶囊 title 前缀', 'title^="@["'],
  ['输入栏右槽位', 'conversation.input.right'],
]) checkTrue(label, CSS.includes(needle))

// 契约里的 question-header-structure 必须容忍 section 上新增的属性（DSH 0.4.0-alpha.1 的
// aria-labelledby 与 autoReject 三个事件处理器），同时仍锚住「根 div > section > header」。
const contract = JSON.parse(readFileSync(new URL('../css-contract.json', import.meta.url), 'utf8'))
const headerCheck = contract.checks.find((item) => item.id === 'question-header-structure')
check('契约包含 question-header-structure', headerCheck !== undefined, true)
if (headerCheck !== undefined) {
  const pattern = new RegExp(headerCheck.pattern, 's')
  const attrs = 'className:clsx(QuestionComposer_module_css_default.card,minimized&&QuestionComposer_module_css_default.cardMinimized),"aria-labelledby":`question-${pending.key}-${String(index)}`,onMouseMove:card.autoReject?.hold,onFocusCapture:card.autoReject?.hold,onKeyDownCapture:card.autoReject?.hold'
  const current = `(0,react_jsx_runtime.jsx)(\`div\`,{className:QuestionComposer_module_css_default.frame,"data-question-key":pending.key,children:(0,react_jsx_runtime.jsxs)(\`section\`,{${attrs},children:[(0,react_jsx_runtime.jsxs)(\`header\`,{children:[]})]})})`
  checkTrue('契约容忍 section 新增属性', pattern.test(current))
  const noHeader = `(0,react_jsx_runtime.jsx)(\`div\`,{"data-question-key":pending.key,children:(0,react_jsx_runtime.jsxs)(\`section\`,{${attrs},children:[(0,react_jsx_runtime.jsx)(\`p\`,{children:[]})]})})`
  check('契约仍要求 section 的 children 含 header', pattern.test(noHeader), false)
  const siblingHeader = `(0,react_jsx_runtime.jsx)(\`div\`,{"data-question-key":pending.key,children:[(0,react_jsx_runtime.jsx)(\`section\`,{${attrs}}),(0,react_jsx_runtime.jsx)(\`header\`,{children:[]})]})`
  check('契约不接受 header 挪出 section', pattern.test(siblingHeader), false)
}

checkTrue('不碰字号', !/font-size\s*:/.test(declarations))
checkTrue('正文限宽只读不覆盖', declarations.includes('var(--dsh-chat-content-width, 680px)')
  && !/--dsh-chat-content-width\s*:/.test(declarations))
checkTrue('不碰左右栏宽度', !declarations.includes('[data-side="sidebar"]'))

// 控件容器的兜底：媒体条件外一律不显示（桌面档连脚本都不装，这条只防残影）。
checkTrue('控件容器默认不显示', /\[data-turn-controls\] \{\s*display: none;?\s*\}/.test(declarations))

// 手机端媒体块：藏轨道 + 把三枚按钮定成 24px 的竖排浮动层，水平位置居中于左侧空档（横屏 / 平板档）。
const mediaAt = CSS.indexOf(`@media ${TOUCH_QUERY}`)
checkTrue('手机端媒体条件（粗指针且 ≤1023px）', mediaAt !== -1)

if (mediaAt === -1) {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = 1
} else {
  const block = CSS.slice(mediaAt)
  const open = block.indexOf('{')
  let depth = 0
  let outerClose = -1
  for (let index = open; index >= 0 && index < block.length; index += 1) {
    if (block[index] === '{') depth += 1
    if (block[index] === '}') {
      depth -= 1
      if (depth === 0) { outerClose = index; break }
    }
  }
  checkTrue('手机端媒体块闭合', open !== -1 && outerClose !== -1)
  const body = normalize(block.slice(open + 1, outerClose === -1 ? undefined : outerClose))

  // 轨道：整条不可见（不是 display:none —— 刻度还要留在 DOM 里给按钮点）。
  check('手机端轨道选择器与常显规则同一组', body.includes(normalize(RAIL_QUERY)), true)
  check('手机端轨道只藏不拆', body.includes('visibility: hidden'), true)
  check('手机端轨道不用 display:none', /display: none/.test(body), false)

  // 控件：sticky 零高容器 + 竖排三按钮，位置读轨道用的同一个「可见带」。
  check('控件容器 sticky 零高', body.includes(`${CONTROLS_ATTRIBUTE}] {`) && body.includes('position: sticky') && body.includes('height: 0'), true)
  check('控件竖排在左侧空档中段', body.includes(`${CONTROLS_STACK_ATTRIBUTE}] { position: absolute`), true)
  check('竖排方向', body.includes('flex-direction: column'), true)
  check('按钮在左侧空档水平居中',
    body.includes('left: calc((max(32px, calc((100% - var(--dsh-chat-content-width, 680px)) / 2)) - var(--dsh-turn-control-size)) / 2)'), true)
  check('按可见带垂直居中', body.includes('var(--dsh-conversation-viewport-height, 100dvh)')
    && body.includes('var(--dsh-composer-height, 152px)'), true)
  check('按钮 24×24（图标 16px）', body.includes('--dsh-turn-control-size: 24px')
    && body.includes('width: var(--dsh-turn-control-size)')
    && body.includes('height: var(--dsh-turn-control-size)'), true)
  check('按钮间距 10px', body.includes('--dsh-turn-control-gap: 10px'), true)
  check('按钮圆角方形 6px（不再是圆形）', body.includes('border-radius: 6px')
    && !body.includes('border-radius: 100px'), true)
  check('图标 16px', body.includes('width: 16px') && body.includes('height: 16px'), true)
  check('按钮用浮动色与面板阴影', body.includes('var(--dsw-alias-button-floating-fill)')
    && body.includes('var(--dsw-elevation-panel)'), true)
  check('媒体块内不碰字号', !/font-size\s*:/.test(body), true)
}

// 手机竖屏媒体块：三按钮搬进输入栏 conversation.input.right 槽位横排（权限与模型之间），
// 窄容器（≤345px）缩成 22px / 4px；不再使用左侧空档的绝对定位竖排。
const portraitAt = CSS.indexOf(`@media ${PHONE_PORTRAIT_QUERY}`)
checkTrue('手机竖屏媒体条件（<768px、竖屏、粗指针）', portraitAt !== -1)
if (portraitAt !== -1) {
  const body = braceBody(CSS, portraitAt)
  checkTrue('手机竖屏媒体块闭合', body !== null)
  if (body !== null) {
    check('三按钮限定在输入栏右槽位', body.includes('[data-slot="conversation.input.right"] [data-turn-controls]'), true)
    check('按钮根回到普通文档流（static / inline-flex / 不伸缩）', body.includes('position: static')
      && body.includes('display: inline-flex') && body.includes('flex: none')
      && body.includes('height: auto') && body.includes('pointer-events: auto'), true)
    check('按钮组横排、取消绝对定位与平移', body.includes('[data-slot="conversation.input.right"] [data-turn-controls-stack]')
      && body.includes('flex-direction: row') && body.includes('transform: none'), true)
    check('窄容器（≤345px）缩成 22px / 4px', body.includes('@container (max-width: 345px)')
      && body.includes('--dsh-turn-control-size: 22px')
      && body.includes('--dsh-turn-control-gap: 4px'), true)
    check('手机竖屏块不碰字号', !/font-size\s*:/.test(body), true)
  }
}

checkTrue('全表不再使用 100px 圆形按钮', !/border-radius\s*:\s*100px/.test(declarations))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
