/**
 * 对话区阅读辅助的样式表：五组锚点都在，手机端只在媒体条件内藏轨道 + 给三枚圆角方形按钮定形；
 * 非手机竖屏的粗指针档仍在左侧空档竖排，手机竖屏改挂输入栏 conversation.input.left 槽位并
 * 横排（窄容器 22px / 4px），平时在权限 / 计划右缘到模型左缘的空档居中（tools flex:1 +
 * 轮次根 margin-inline:auto，≤560px 加 translateX(2px)），计划芯片或预设出现时让位回左槽位原位；
 * 计划模式激活时芯片仅图标、工具行收紧，@container 300px 窄屏档在任意手机竖屏状态把
 * 320px 收成单行。按钮位置只读取 --dsh-chat-content-width 不覆盖，全表唯一的 font-size 声明是
 * 计划芯片隐藏文字的 font-size:0（不是字号调整）；消息内插件引用胶囊按基线链对齐、不写死构建哈希。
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
const compact = declarations.replace(/\s+/g, '')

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
  ['输入栏左槽位', 'conversation.input.left'],
  ['主对话槽位', 'main.conversation'],
  ['计划模式槽位', 'conversation.input.plan'],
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

// 全表只允许计划模式芯片这一处 font-size:0（隐藏文字标签，非字号体系调整）。
const fontSizeDeclarations = [...declarations.matchAll(/font-size\s*:\s*([^;}\n]+)/g)].map(match => match[1].trim())
check('全表唯一 font-size 是计划芯片的 0', fontSizeDeclarations.join(','), '0')
checkTrue('计划芯片规则用 font-size:0 隐藏文字但不选 .wrap / .error',
  !/_error/.test(declarations) && !/_wrap/.test(declarations))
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

// 手机竖屏媒体块：三按钮搬进输入栏 conversation.input.left 槽位横排（.tools 内权限 / 计划之后、
// 预设与模型之前），
// 窄容器（≤345px）缩成 22px / 4px；不再使用左侧空档的绝对定位竖排。
const portraitAt = CSS.indexOf(`@media ${PHONE_PORTRAIT_QUERY}`)
checkTrue('手机竖屏媒体条件（<768px、竖屏、粗指针）', portraitAt !== -1)
if (portraitAt !== -1) {
  const body = braceBody(CSS, portraitAt)
  checkTrue('手机竖屏媒体块闭合', body !== null)
  if (body !== null) {
    check('三按钮限定在输入栏左槽位', body.includes('[data-slot="conversation.input.left"] [data-turn-controls]'), true)
    check('按钮根回到普通文档流（static / inline-flex / 不伸缩）', body.includes('position: static')
      && body.includes('display: inline-flex') && body.includes('flex: none')
      && body.includes('height: auto') && body.includes('pointer-events: auto'), true)
    check('按钮组横排、取消绝对定位与平移', body.includes('[data-slot="conversation.input.left"] [data-turn-controls-stack]')
      && body.includes('flex-direction: row') && body.includes('transform: none'), true)
    check('窄容器（≤345px）缩成 22px / 4px', body.includes('@container (max-width: 345px)')
      && body.includes('--dsh-turn-control-size: 22px')
      && body.includes('--dsh-turn-control-gap: 4px'), true)
    const portraitFontSizes = [...body.matchAll(/font-size\s*:\s*([^;}]+)/g)].map(match => match[1].trim())
    check('手机竖屏块只允许计划芯片一处 font-size:0', portraitFontSizes.join(','), '0')
    check('计划芯片仅图标（28×28、文字零宽、保留 aria）', body.includes('[data-slot="main.conversation"] [data-slot="conversation.input.plan"] button')
      && compact.includes('[data-slot="main.conversation"][data-slot="conversation.input.plan"]button{font-size:0;line-height:0;gap:0;padding:0;width:28px;min-width:0;justify-content:center;}'), true)

    const mainCompact = '[data-slot="main.conversation"]'
    const planRow = `${mainCompact}[class*="_row"]:has([data-slot="conversation.input.plan"]button)`
    const planGroups = `${planRow}:is([class*="_tools"],[class*="_modes"],[class*="_trailing"],[class*="_standardControls"])`
    check('计划激活时行 column-gap 6px（:has 限定）', compact.includes(`${planRow}{column-gap:6px;}`), true)
    check('计划激活时 tools / modes / trailing / standardControls gap 4px',
      compact.includes(`${planGroups}{gap:4px;}`), true)
    check('未激活计划时不直接改行 / 控件间距',
      !compact.includes(`${mainCompact}[class*="_row"]{`)
      && !flat.includes(`${mainCompact} [class*="_row"] :is([class*="_tools"]`)
      && !flat.includes(`${mainCompact} [class*="_row"] :is([class*="_modes"]`), true)

    // 居中态：主对话行没有计划芯片、也没有左槽位非轮次按钮（预设等，button 不带 data-turn-step）。
    // tools 占满剩余宽度、轮次根 auto 外边距居中（空档几何中线），≤560px 用 translateX(2px)
    // 补回 row gap 12 与 tools gap 8 的 2px 差；不用 absolute 整行居中，不覆盖模型 compact 变量。
    const centeredRow = `${mainCompact} [class*="_row"]:not(:has([data-slot="conversation.input.plan"] button)):not(:has([data-slot="conversation.input.left"] button:not([data-turn-step])))`
    check('居中态条件：无计划芯片且无左槽位其它按钮（:not(:has(plan)) + :not(:has(left button:not([data-turn-step])))）',
      flat.includes(centeredRow), true)
    check('居中态 tools 占满剩余宽度（flex:1 1 auto、min-width:0）',
      flat.includes(`${centeredRow} [class*="_tools"] { flex: 1 1 auto; min-width: 0; }`), true)
    check('居中态轮次根 margin-inline:auto',
      flat.includes(`${centeredRow} [data-slot="conversation.input.left"] [data-turn-controls] { margin-inline: auto; }`), true)
    check('≤560px 居中态 translateX(2px) 精确修正',
      flat.includes(`@container (max-width: 560px) { ${centeredRow} [data-slot="conversation.input.left"] [data-turn-controls] { transform: translateX(2px); } }`), true)
    check('居中态不用 absolute 整行居中',
      !/\[data-turn-controls\][^{]*\{[^}]*position:\s*absolute/.test(declarations), true)
    check('让位态（计划 / 预设）不命中居中条件时基础规则仍回左槽位原位 static / inline-flex',
      flat.includes('[data-slot="conversation.input.left"] [data-turn-controls] { position: static; top: auto; z-index: auto; display: inline-flex; align-items: center; flex: none; height: auto; pointer-events: auto; }'), true)
    check('不添加模型 compact 变量覆盖（上游 observeControlRow 实测已满足）',
      !declarations.includes('--dsh-composer-model-'), true)
    check('@container 300px 窄屏档存在', body.includes('@container (max-width: 300px)'), true)
    const narrowRow = `${mainCompact} [class*="_row"]`
    const narrowModes = `${narrowRow} :is([data-slot="conversation.input.permission"], [data-slot="conversation.input.model"])`
    check('窄屏 add / send 28×28（任意手机竖屏状态，不再限定计划）',
      flat.includes(`${narrowRow} :is([class*="_add"], [class*="_primary"]) { width: 28px; height: 28px; }`), true)
    check('窄屏语音 24×24（任意状态）',
      flat.includes(`${narrowRow} [data-slot="conversation.input.activity"] button { width: 24px; height: 24px; }`), true)
    check('窄屏权限 / 模型 padding / gap 收紧（任意状态）',
      flat.includes(`${narrowModes} button { gap: 2px; padding: 0 2px 0 4px; }`), true)
    check('窄屏权限 / 模型图标 14px、箭头 12px（任意状态）',
      flat.includes(`${narrowModes} button svg { width: 14px; height: 14px; }`)
      && flat.includes(`${narrowModes} button [class*="_chevron"] svg, ${narrowModes} button > svg[class*="_chevron"] { width: 12px; height: 12px; }`), true)
    check('窄屏轮次按钮 20px / 间距 2px（任意状态）',
      flat.includes(`${narrowRow} [data-slot="conversation.input.left"] [data-turn-controls] { --dsh-turn-control-size: 20px; --dsh-turn-control-gap: 2px; }`), true)
    check('窄屏收紧规则不再限定计划激活',
      !flat.includes(`${planRow} :is([class*="_add"]`)
      && !flat.includes(`${mainCompact} [class*="_row"]:has([data-slot="conversation.input.plan"] button) :is([class*="_add"]`), true)
    check('不残留旧右槽位选择器', !CSS.includes(['conversation', 'input', 'right'].join('.')), true)
  }
}

checkTrue('全表不再使用 100px 圆形按钮', !/border-radius\s*:\s*100px/.test(declarations))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
