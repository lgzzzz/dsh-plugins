/**
 * 级联测试:在真实浏览器里把「上游 CSS + 四个 UI 补丁包的合体样式」按真实挂载顺序放进同一个页面,
 * 用 `getComputedStyle` 断言最终字号,以及编辑工具行体量后缀 / diff 统计的 display。
 *
 * 为什么需要它:`check-css.mjs` 只能证明锚点 / 令牌还在,证明不了声明的级联胜负。
 * 2026-11 的正文行内代码失效就是后一类——上游 `.…_markdown :not(pre) > code` 是
 * `font-size: .875em !important`、特异性 `(0,1,2)`,而插件 `<style>` 在模块样式之前注入,
 * 同特异性 + 都带 `!important` 时后写者胜,规则肉眼可见地存在、契约也全绿,计算值却是 12.25px。
 * 这里把上游那段真实规则从安装产物里抽出来,和合体样式 按「插件在前、上游在后」放进同一页,
 * 谁赢由浏览器判定,不再靠人读特异性。
 * 工具行那条同理:体量后缀与 diff 统计共用 summarySuffix,只有前者应被 `:not(…_diffStat)`
 * 排除出去,display 的计算值由浏览器给出。
 * 正文限宽那条也是同一类问题:静态契约只能证明 280 / 1024 / 348 / 52 / 滚动条还在,
 * 证明不了 `min(100vw − 687px, V − 104px)` 的三段取值(参考态、右栏占轨、左栏收起)
 * 以及窄视口(<1024)面板让位后的 `V − 104px` 与探针 1px / 0px 的翻转。这里用一份最小
 * DOM(内容盒 + 聊天框 + 列 + 上游探针公式桩)在浏览器里改 V 与视口,量计算宽度。
 * 右栏的滑入 / 滑出同理:上游给 dockkit 的 host / empty / divider 挂的是
 * `transform + visibility` 过渡,插件用 `transition: none !important` 压掉;过渡属性算不算
 * `none`、稳态位移有没有被误改,只有浏览器知道。这里用右栏真实的模块 CSS 搭一个打开态 +
 * 一个关闭态的面板,外加一块面板外的 dockkit 内容作对照组。
 * 会话面板的限高同理:上游 `.panel` 的 `max-height` 把输入框座位的实测高度减进去,插件用双写
 * 锚点(`(0,2,0)`)压过它、但刻意不带 `!important`。这里用面板真实的 `.panel` 规则搭一个停靠态
 * 面板,在同一个面板上把 `--dsh-composer-height` 从 130px 改到 400px,量两次限高;同时量
 * 承载面板的侧边层与一个空侧边层的 `z-index`,确认只有前者被抬到 10。
 * 手机端轮次按钮同理:dsh-conversation-reading-aids 在「粗指针且 ≤1023px」时把轨道整条
 * `visibility: hidden` 并打开三枚圆角方形按钮(常规 24px、圆角 6px、间距 10px、图标 16px)。
 * 手机竖屏(<768px、竖屏、粗指针)把按钮根挂到 InputBar `.tools` 内 conversation.input.left 槽位
 * 宿主 `span[data-turn-controls-seat]`(display:contents),排在权限 / 计划之后、同槽位预设芯片
 * (order 0)与模型之前。计划关闭且无预设(居中态)时 `.tools` flex:1 1 auto 占满模型左侧剩余宽度、
 * 按钮根 margin-inline:auto 在「权限 / 计划右缘到模型左缘」空档居中,≤560px 用 translateX(2px)
 * 修正 row gap 12 与 tools gap 8 的 2px 偏移;320px 命中 @container 300px 收紧后也单行(行高 40,
 * 其余 44px)。计划芯片或预设等左槽位其它按钮出现时让位回左槽位原位 static(margin 0 / transform
 * none),预设出现时 DOM 顺序 turn → preset → model。其它粗指针档仍竖排在 ChatView 左侧空档;
 * 细指针与 ≥1024 的触屏设备必须保持轨道可见、按钮不显示,宿主为空且不改变输入栏宽度——
 * 这组断言就是「电脑 web 表现不受影响」的证据;媒体特性由触摸仿真切换。夹具用真实上游
 * InputBar / Button / PermissionSelect / PlanModeControl / ModelSelect / AgentPresetComposerSeat /
 * VoiceInput 模块 CSS 与 DOM,并按上游 observeControlRow 逻辑重算 data-model-compact(居中态
 * 320px 模型折叠为 34px,360 / 390 / 430px 为 46px,700 / 767px 展开 164.83px)。
 * 预设芯片用真实 AgentPresetComposerSeat 结构(button.seat + 16px seatIcon + seatLabel + 14px
 * chevron,无 data-turn-step;≤620px 容器把 seatLabel 裁成 1px),可开 / 关验证让位与恢复居中。
 * 计划模式开启时把 PlanModeControl 的真实结构(button.chip > span.glyph 两个 14px SVG +
 * 直接文本节点,带 aria-label / title,另有可选 .error)克隆进 conversation.input.plan 槽位:
 * 手机竖屏 320 / 360 / 390 / 430px 计划芯片收成 28×28 仅图标(font-size:0、文本 range 0×0)、
 * 行 / 组间距收紧为 6 / 4px,320px 命中 @container 300px 再缩 add/send/voice/权限/模型/轮次
 * 按钮并保持单行(行高 40px,其余 44px);计划关闭、桌面 1200/1600px、细指针 700px、横屏
 * 700px、平板 800px 的计划芯片仍显示图标 + 文字(BUTTON width > 28px),布局保持上游。
 * embedded 侧边对话另挂一份输入栏夹具(宿主在 input.left 空置):居中 / 收紧规则都限定
 * main.conversation,不得命中它;桌面 / 横屏 / 平板 / 768px 边界 / embedded 的宿主均为空。
 * 最终回复操作栏(复制 / 赞 / 踩 / 朗读 / 分支 + 用量 / 时间)也同理:上游 TurnTailNodeView 根
 * [data-turn-tail] 直接包着 MessageIconActions 行 [data-clock="end"],TurnTailNodeView 的 .actions
 * 带 -6px 光学左偏移、MessageIconActions 的 .actions 是 flex gap 8 / 高 28px、末尾 .endInfo
 * 带 8px 左边距。夹具用真实模块 CSS 与 DOM(含 display:contents 插槽包装、赞 / 踩 / 朗读、
 * 用量药丸与时间标签)在触屏竖屏 320–767px 量整行 / 换行压力下每行的中心偏移,并回归细指针
 * 窄窗、768px 触屏边界、横屏手机与桌面 1200 / 1600px 保持上游左对齐、用户消息操作栏不被误伤。
 *
 * 依赖本机安装的 DSH(与 check-css 同一套解析)与 Chrome/Chromium(可用 $CHROME_PATH 指定)。
 * 任一缺失时跳过并以 0 退出;设置 DSH_CSS_STRICT=1 可让跳过也报失败。
 *
 * 运行:`node test/cascade.test.mjs [--dsh-root <path>]`,或 `node test/run-all.mjs cascade`。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CSS as LAYOUT_CSS } from '../src/css-layout.ts'
// 级联是跨需求族的：四包规则按 selector + property 不重叠分配，合成一份样式就等于线上的四条 <style>。
import { CSS as TYPOGRAPHY_CSS } from '../../dsh-unified-font-sizes/src/css-typography.ts'
import { CSS as MOTION_CSS } from '../../dsh-disable-ui-animations/src/css-motion.ts'
import { CSS as READING_CSS } from '../../dsh-conversation-reading-aids/src/css-reading.ts'
import { resolveDshRoot } from '../../scripts/dsh-root.mjs'

/** 四个 UI 补丁包合起来的样式；平局由特异性 / !important 决定，与包间注入顺序无关。 */
const CSS = [LAYOUT_CSS, TYPOGRAPHY_CSS, MOTION_CSS, READING_CSS].join('\n')

let failures = 0

function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}

function skip(reason) {
  if (process.env.DSH_CSS_STRICT === '1') {
    failures += 1
    console.log(`FAIL 级联测试无法运行 — ${reason}(DSH_CSS_STRICT=1)`)
  } else {
    console.log(`skip  级联测试未运行 — ${reason}`)
  }
  finish()
}

function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

/** 读取 `--dsh-root` 参数,与 check-css.mjs 的同名参数一致。 */
function dshRootArg(argv) {
  const i = argv.indexOf('--dsh-root')
  return i === -1 ? undefined : argv[i + 1]
}

/**
 * 从安装的 Web 前端产物里抽出 Markdown 组件的真实规则。
 * 类名带构建哈希(如 `.vD2sAq_markdown`),每次构建都会变,所以不能写死;
 * 结构变了(找不到规则)时返回 null,由调用方报失败。
 */
function readMarkdownRules(primitivesDir) {
  if (!existsSync(primitivesDir)) return null
  for (const name of readdirSync(primitivesDir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(primitivesDir, name), 'utf8')
    const code = text.match(/\.([A-Za-z0-9_-]+)_markdown\s*:not\(pre\)\s*>\s*code\{([^}]*)\}/)
    if (!code) continue
    const hash = code[1]
    const pick = (re) => {
      const m = text.match(re)
      return m ? m[0] : null
    }
    const root = pick(new RegExp(`\\.${hash}_markdown\\{[^}]*\\}`))
    const compactRoot = pick(new RegExp(`\\.${hash}_compact\\{[^}]*\\}`))
    const compactCode = pick(new RegExp(`\\.${hash}_compact\\s*:not\\(pre\\)\\s*>\\s*code\\{[^}]*\\}`))
    if (!root || !compactRoot || !compactCode) return null
    return { hash, file: join(primitivesDir, name), markdownRoot: root, markdownCode: code[0], compactRoot, compactCode }
  }
  return null
}

/**
 * 从安装产物里抽出工具行(ToolRow)与摘要后缀(TextShimmer)的真实模块 CSS 与类名。
 * 体量后缀就是 TextShimmer 根类 + ToolRow 的 summarySuffix 局部类名,diff 统计再多一个
 * diffStat 局部类名;这些类名都带构建哈希,运行时从类名映射对象 / 规则文本里读,不写死。
 * 结构变了(找不到类名或规则)时返回 null,由调用方报失败。
 */
function readToolRowRules(dshRoot) {
  const toolDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-tool', 'lib')
  // TextShimmer 的模块样式随 primitives 客户端包发布,不在 web-frontend 的静态 CSS 里。
  const primitivesDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-primitives', 'lib')
  if (!existsSync(toolDir) || !existsSync(primitivesDir)) return null

  let tool = null
  for (const name of readdirSync(toolDir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(toolDir, name), 'utf8')
    const sheet = text.match(/"src\/client\/tool\/components\/ToolRow\.module\.css":\{text:context=>`([^`]*)`/)
    const suffix = text.match(/"summarySuffix":`([A-Za-z0-9_-]+_summarySuffix)`/)
    const diffStat = text.match(/"diffStat":`([A-Za-z0-9_-]+_diffStat)`/)
    if (!sheet || !suffix || !diffStat) continue
    if (!sheet[1].includes(`.${suffix[1]}{`) || !sheet[1].includes(`.${diffStat[1]}{`)) continue
    tool = { suffix: suffix[1], diffStat: diffStat[1], toolCss: sheet[1], toolFile: join(toolDir, name) }
    break
  }
  if (tool === null) return null

  for (const name of readdirSync(primitivesDir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(primitivesDir, name), 'utf8')
    const sheet = text.match(/"src\/client\/TextShimmer\.module\.css":\{text:[A-Za-z_$][\w$]*=>`([^`]*)`/)
    if (!sheet) continue
    const root = sheet[1].match(/\.([A-Za-z0-9_-]+_root)\{/)
    if (!root || !sheet[1].includes('display:inline-grid')) continue
    return { ...tool, shimmerRoot: root[1], shimmerCss: sheet[1], shimmerFile: join(primitivesDir, name) }
  }
  return null
}

/**
 * 从安装产物里抽出轮次导航轨道(TurnNavigator)的真实模块 CSS 与类名。
 * 这条轨道由上游 `@container (width<48px){.…_frame{display:none}}` 在窄槽位里隐藏
 * (主对话变体另有 `<74px` 一条),
 * 插件要把它恢复成 block;frame / slot 的类名带构建哈希,运行时从模块 CSS 文本里读,
 * 不写死。结构变了(找不到 sheet 或两条规则)时返回 null,由调用方报失败。
 */
function readTurnRailRules(dshRoot) {
  const chatDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-chat', 'lib')
  if (!existsSync(chatDir)) return null
  for (const name of readdirSync(chatDir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(chatDir, name), 'utf8')
    const sheet = text.match(/"src\/client\/chat\/TurnNavigator\.module\.css":\{text:context=>`([^`]*)`/)
    if (!sheet) continue
    const railCss = sheet[1]
    const slot = railCss.match(/\.([A-Za-z0-9_-]+)_slot\{/)
    const frame = railCss.match(/\.([A-Za-z0-9_-]+)_frame\{/)
    if (!slot || !frame || slot[1] !== frame[1]) continue
    if (!/@container \(width<48px\)\{[^{}]*_frame\{display:none\}\}/.test(railCss)) continue
    return { hash: slot[1], railCss, railFile: join(chatDir, name) }
  }
  return null
}

/**
 * 从安装产物里抽出右栏(SidebarRight)的真实模块 CSS 与面板局部类名。
 * 面板里的 dockkit 内容(host / empty / divider)在打开 / 关闭时靠 `transform: translateX(
 * var(--dsh-sidebar-width))` + `transition: transform …` 滑入滑出;插件的
 * `[data-sidebar-right-panel] [data-dockkit-*]` 规则要把过渡压成 none。类名带构建哈希,
 * 运行时从模块 CSS 文本里读,不写死。结构变了(找不到 sheet / 面板类 / 那条过渡)时返回 null。
 */
function readSidebarRightRules(dshRoot) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar-right', 'lib')
  if (!existsSync(dir)) return null
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(dir, name), 'utf8')
    const sheet = text.match(/"src\/client\/shell\/SidebarRight\.module\.css":\{text:context=>`([^`]*)`/)
    if (!sheet) continue
    const rightCss = sheet[1]
    const panel = rightCss.match(/\.([A-Za-z0-9_-]+)_panel\{/)
    if (!panel) continue
    const slide = /\[data-dockkit-host=dock\][^{}]*\{[^}]*transform:translateX\(var\(--dsh-sidebar-width\)\)[^}]*transition:transform var\(--ds-transition-duration-slow\)/
    if (!slide.test(rightCss)) continue
    return { hash: panel[1], rightCss, rightFile: join(dir, name) }
  }
  return null
}

/**
 * 从安装产物里抽出左栏(SidebarRoot)的真实模块 CSS 与展开态 / 收起态 / 轨道的局部类名。
 * 开关左栏时,展开态内容播 200ms 的 wide-in 淡入、收起时根上的 fading 让子元素淡出、
 * 轨道内容播 150ms 的 rail-in;插件在左栏槽位里把这三组动画关掉(与上游
 * prefers-reduced-motion 的声明一致),槽位外同名的类不受影响。类名带构建哈希,运行时
 * 从模块 CSS 文本里读,不写死。结构变了(找不到 sheet 或三组规则)时返回 null。
 */
function readSidebarRules(dshRoot) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar', 'lib')
  if (!existsSync(dir)) return null
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(dir, name), 'utf8')
    const sheet = text.match(/"src\/client\/SidebarRoot\.module\.css":\{text:context=>`([^`]*)`/)
    if (!sheet) continue
    const shellCss = sheet[1]
    const hash = shellCss.match(/\.([A-Za-z0-9_-]+)_root\{/)
    if (!hash) continue
    const wide = `.${hash[1]}_wide{animation:${hash[1]}_wide-in`
    const fading = `.${hash[1]}_fading>*`
    const railSelector = `.${hash[1]}_railIn .${hash[1]}_panelList`
    const railAnimation = `animation:${hash[1]}_rail-in`
    if (!shellCss.includes(wide) || !shellCss.includes(fading)) continue
    if (!shellCss.includes(railSelector) || !shellCss.includes(railAnimation)) continue
    return { hash: hash[1], shellCss, shellFile: join(dir, name) }
  }
  return null
}

/**
 * 从安装产物里抽出会话面板(SessionPanel)的 `.panel` 规则。
 * 停靠面板的上游限高是 `calc(--dsh-conversation-viewport-height − --dsh-composer-height
 * − 24px)`——输入框一变高面板就变矮;插件的 `[data-session-panel='docked'][data-session-panel='docked']`
 * 把它换成「滚动口 − 24px」,且刻意不带 `!important`(内联声明要能继续压过它)。
 * 类名带构建哈希,运行时从模块 CSS 文本里读,不写死。找不到那条例限高规则时返回 null。
 */
function readSessionPanelRules(dshRoot) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-session-panel', 'lib')
  if (!existsSync(dir)) return null
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(dir, name), 'utf8')
    const rule = text.match(/\.([A-Za-z0-9_-]+)_panel\{[^}]*max-height:calc\(var\(--dsh-conversation-viewport-height,100dvh\) - var\(--dsh-composer-height,152px\) - 24px\)[^}]*\}/)
    if (!rule) continue
    return { hash: rule[1], panelCss: rule[0], panelFile: join(dir, name) }
  }
  return null
}

/**
 * 从安装产物里抽出某个 CSS Module 的构建后样式文本。
 * 模块文本是 JS 模板字符串;ChatView 里嵌了 context.asset(...) 插值,按反引号切分取偶数段
 * 就能把字面 CSS 拼回来(插值段是资产 URL,与布局无关)。找不到返回 null。
 */
function readCssModule(dshRoot, packageName, sourcePath) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', packageName, 'lib')
  if (!existsSync(dir)) return null
  const bt = String.fromCharCode(96)
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(dir, name), 'utf8')
    const marker = JSON.stringify(sourcePath) + ':{text:'
    const at = text.indexOf(marker)
    if (at < 0) continue
    const start = text.indexOf(bt, at + marker.length)
    if (start < 0) continue
    // 模块可能是 meta.stylesheets 的最后一项(后面直接是 }}} 而非 },"src/),
    // 所以按闭合反引号 + } 定位;模板插值里中间那些反引号后面跟的是美元符和左花括号,不会误判。
    const end = text.indexOf(bt + '}', start + 1)
    if (end < 0) continue
    const css = text.slice(start + 1, end).split(bt).filter((_, index) => index % 2 === 0).join('')
    return { css, file: join(dir, name) }
  }
  return null
}

/**
 * 抽出手机竖屏规则依赖的真实上游布局 CSS:ConversationRoot(.body 的宽度轴与 clearance)、
 * ChatView(.scroll 的 clearance 内边距与 .column 宽度上限)、InputBar(.root 的 clearance
 * 内边距与 .card 宽度上限),以及它们的局部类名哈希。结构或公式变了返回 null,
 * 由调用方报失败,避免夹具退回手工桩把回归测漏。
 */
function readLayoutWidthRules(dshRoot) {
  const conv = readCssModule(dshRoot, 'dsh-client-ui-conversation', 'src/client/skeleton/ConversationRoot.module.css')
  const input = readCssModule(dshRoot, 'dsh-client-ui-conversation', 'src/client/skeleton/InputBar.module.css')
  const chat = readCssModule(dshRoot, 'dsh-client-ui-chat', 'src/client/chat/ChatView.module.css')
  if (!conv || !input || !chat) return null
  const convBody = conv.css.match(/\.([A-Za-z0-9_-]+)_body\{/)
  const chatScroll = chat.css.match(/\.([A-Za-z0-9_-]+)_scroll\{/)
  const chatColumn = chat.css.match(/\.([A-Za-z0-9_-]+)_column\{/)
  const inputRoot = input.css.match(/\.([A-Za-z0-9_-]+)_root\{/)
  const inputCard = input.css.match(/\.([A-Za-z0-9_-]+)_card\{/)
  if (!convBody || !chatScroll || !chatColumn || !inputRoot || !inputCard) return null
  if (!conv.css.includes('--dsh-composer-side-clearance:16px')) return null
  if (!/padding:16px calc\(var\(--dsh-composer-side-clearance\) \+ 16px\)/.test(chat.css)) return null
  if (!/max-width:var\(--dsh-chat-content-width\)/.test(chat.css)) return null
  if (!/padding:0 var\(--dsh-composer-side-clearance\) 4px/.test(input.css)) return null
  if (!/max-width:var\(--dsh-composer-card-max-width\)/.test(input.css)) return null
  return {
    conv: { hash: convBody[1], css: conv.css, file: conv.file },
    chat: { hash: chatScroll[1], css: chat.css, file: chat.file },
    input: { hash: inputRoot[1], css: input.css, file: input.file },
  }
}

/**
 * 抽出手机竖屏最终回复操作栏依赖的真实上游结构与模块 CSS:
 * TurnTailNodeView 根 [data-turn-tail] 与 .actions 的 -6px 左偏移、MessageIconActions
 * 行 [data-clock="end"] 的 .actions / .action / .endInfo / .timeEnd、TurnUsagePanel
 * 的用量药丸(≤480px 折成图标),以及可选插槽动作 feedback / read-aloud 的按钮类
 * (存在时一起放进夹具,缺包时退回核心 .action 形状)。结构 / 关键布局声明变了返回 null。
 */
function readActionRowRules(dshRoot) {
  const tail = readCssModule(dshRoot, 'dsh-client-ui-chat', 'src/client/chat/TurnTailNodeView.module.css')
  const icon = readCssModule(dshRoot, 'dsh-client-ui-chat', 'src/client/chat/MessageIconActions.module.css')
  const usage = readCssModule(dshRoot, 'dsh-client-ui-chat', 'src/client/chat/TurnUsagePanel.module.css')
  if (!tail || !icon || !usage) return null
  const localClass = (css, name) => {
    const match = css.match(new RegExp('\\.([A-Za-z0-9_-]+_' + name + ')(?=[\\s{,:])'))
    return match ? match[1] : null
  }
  const tailRoot = localClass(tail.css, 'root')
  const tailActions = localClass(tail.css, 'actions')
  const iconActions = localClass(icon.css, 'actions')
  const iconAction = localClass(icon.css, 'action')
  const endInfo = localClass(icon.css, 'endInfo')
  const timeEnd = localClass(icon.css, 'timeEnd')
  const usageRoot = localClass(usage.css, 'root')
  const usageTrigger = localClass(usage.css, 'trigger')
  const usageLabel = localClass(usage.css, 'label')
  if (!tailRoot || !tailActions || !iconActions || !iconAction || !endInfo || !timeEnd
    || !usageRoot || !usageTrigger || !usageLabel) return null
  if (!new RegExp('\\.' + tailActions + '\\{[^}]*margin-left:-6px').test(tail.css)) return null
  if (!new RegExp('\\.' + iconActions + '\\{[^}]*display:flex').test(icon.css)) return null
  if (!new RegExp('\\.' + iconActions + '\\{[^}]*gap:8px').test(icon.css)) return null
  if (!new RegExp('\\.' + iconActions + '\\{[^}]*height:calc\\(28px \\+ var\\(--dsh-content-font-delta,0px\\)\\)').test(icon.css)) return null
  if (!new RegExp('\\.' + endInfo + '\\{[^}]*margin-left:8px').test(icon.css)) return null
  const feedback = readCssModule(dshRoot, 'dsh-client-ui-message-feedback', 'src/client/MessageFeedbackActions.module.css')
  const feedbackAction = feedback ? localClass(feedback.css, 'action') : null
  const readAloud = readCssModule(dshRoot, 'dsh-client-ui-read-aloud', 'src/client/ReadAloud.module.css')
  const readAloudAction = readAloud ? localClass(readAloud.css, 'action') : null
  return {
    tail: { css: tail.css, file: tail.file, root: tailRoot, actions: tailActions },
    icon: { css: icon.css, file: icon.file, actions: iconActions, action: iconAction, endInfo, timeEnd },
    usage: { css: usage.css, file: usage.file, root: usageRoot, trigger: usageTrigger, label: usageLabel },
    feedback: feedbackAction ? { css: feedback.css, file: feedback.file, action: feedbackAction } : null,
    readAloud: readAloudAction ? { css: readAloud.css, file: readAloud.file, action: readAloudAction } : null,
  }
}


/**
 * 抽出手机竖屏轮次按钮宿主所在的 InputBar 工具行依赖的真实上游模块 CSS 与类名:
 * PermissionSelect / PlanModeControl / ModelSelect / AgentPresetComposerSeat / VoiceInput。
 * 结构或局部类名变了返回 null,由调用方报失败;InputBar 本身的 CSS 与类名由
 * readLayoutWidthRules 提供(其中 .row 是 container query 容器与 data-model-compact 承载体)。
 */
function readInputControlRules(dshRoot) {
  const button = readCssModule(dshRoot, 'dsh-client-ui-primitives', 'src/client/Button.module.css')
  const perm = readCssModule(dshRoot, 'dsh-client-ui-permission-presets', 'src/client/PermissionSelect.module.css')
  const plan = readCssModule(dshRoot, 'dsh-client-ui-plan', 'src/client/PlanModeControl.module.css')
  const model = readCssModule(dshRoot, 'dsh-client-ui-model-selection', 'src/client/ModelSelect.module.css')
  const preset = readCssModule(dshRoot, 'dsh-client-ui-agent-preset', 'src/client/AgentPresetComposerSeat.module.css')
  const voice = readCssModule(dshRoot, 'dsh-experimental-client-ui-voice-input', 'src/client/VoiceInput.module.css')
  if (!button || !perm || !plan || !model || !preset || !voice) return null
  const localClass = (css, name) => {
    const match = css.match(new RegExp('\\.([A-Za-z0-9_-]+_' + name + ')(?=[\\s{,:])'))
    return match ? match[1] : null
  }
  const pick = (css, names) => {
    const classes = {}
    for (const name of names) {
      const value = localClass(css, name)
      if (value === null) return null
      classes[name] = value
    }
    return classes
  }
  const classes = {
    button: pick(button.css, ['button', 'ghost', 'sm']),
    perm: pick(perm.css, ['trigger', 'triggerIcon', 'triggerLabel', 'chevron']),
    plan: pick(plan.css, ['wrap', 'chip', 'glyph', 'restGlyph', 'hoverGlyph', 'error']),
    model: pick(model.css, ['root', 'trigger', 'triggerIcon', 'triggerLabel', 'triggerCaption', 'chevron']),
    preset: pick(preset.css, ['seat', 'seatIcon', 'seatLabel', 'chevron']),
    voice: pick(voice.css, ['triggerAnchor', 'trigger']),
  }
  if (Object.values(classes).some((value) => value === null)) return null
  return {
    classes,
    // Button 在 VoiceInput 之前:VoiceInput .trigger 的 width/padding 覆盖 Button 尺寸类,与线上模块顺序一致。
    css: [button.css, perm.css, plan.css, model.css, preset.css, voice.css].join('\n'),
    files: { button: button.file, perm: perm.file, plan: plan.file, model: model.file, preset: preset.file, voice: voice.file },
  }
}
/** 按平台常见路径找 Chrome/Chromium;都没有时返回 null。 */
function findChrome() {
  const explicit = process.env.CHROME_PATH
  if (explicit && existsSync(explicit)) return explicit

  const candidates = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : process.platform === 'win32'
      ? [
          join(process.env.PROGRAMFILES ?? '', 'Google/Chrome/Application/chrome.exe'),
          join(process.env['PROGRAMFILES(X86)'] ?? '', 'Google/Chrome/Application/chrome.exe'),
          join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ]
  for (const path of candidates) {
    if (path && existsSync(path)) return path
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const probe = spawnSync(name, ['--version'], { encoding: 'utf8' })
    if (probe.status === 0) return name
  }
  return null
}

/**
 * 启动一台无头 Chrome,返回 CDP 页面连接。
 * @returns {Promise<{ ws: WebSocket, send: Function, once: Function }>}
 */
async function launchChrome(chromePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-cascade-'))
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )

  let browserWs
  try {
    browserWs = await new Promise((resolve, reject) => {
      let buffered = ''
      const timer = setTimeout(() => reject(new Error('Chrome 未在 20s 内打印 DevTools 地址')), 20000)
      const cleanup = () => { clearTimeout(timer); child.stderr.off('data', onData); child.off('exit', onExit) }
      const onData = (chunk) => {
        buffered += chunk
        const match = buffered.match(/DevTools listening on (ws:\/\/\S+)/)
        if (match) { cleanup(); resolve(match[1]) }
      }
      const onExit = (code) => { cleanup(); reject(new Error(`Chrome 提前退出(code ${code})`)) }
      child.stderr.on('data', onData)
      child.on('exit', onExit)
    })
  } catch (error) {
    child.kill('SIGKILL')
    rmSync(userDataDir, { recursive: true, force: true })
    throw error
  }

  // Chrome 只会把浏览器级地址打到 stderr;页面目标要从 /json/list 取。
  const port = new URL(browserWs).port
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((target) => target.type === 'page')
  if (!page) throw new Error('Chrome 没有可用的 page target')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let seq = 0
  const pending = new Map()
  const listeners = new Map()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.id !== undefined) {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
      else entry.resolve(message.result)
      return
    }
    for (const listener of listeners.get(message.method) ?? []) listener(message.params)
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const once = (method) => new Promise((resolve) => {
    const listener = (params) => {
      listeners.set(method, (listeners.get(method) ?? []).filter((each) => each !== listener))
      resolve(params)
    }
    listeners.set(method, [...(listeners.get(method) ?? []), listener])
  })

  return {
    ws,
    send,
    once,
    dispose: async () => {
      try { ws.close() } catch { /* 已断开 */ }
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        child.kill('SIGKILL')
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))])
      }
      try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* Windows 上偶发占用 */ }
    },
  }
}

/** 页面里的测量脚本:同一棵 fixture,分别在启用 / 禁用插件样式时读计算字号与 display。 */
const MEASURE = `(() => {
  const size = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : getComputedStyle(el).fontSize
  }
  const display = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : getComputedStyle(el).display
  }
  const transition = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : getComputedStyle(el).transitionProperty
  }
  const transform = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : getComputedStyle(el).transform
  }
  const visibility = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : getComputedStyle(el).visibility
  }
  const animation = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : getComputedStyle(el).animationName
  }
  const width = (id) => {
    const el = document.getElementById(id)
    return el === null ? null : Math.round(el.getBoundingClientRect().width)
  }
  const read = () => {
    // 面板限高:同一个面板,先用 130px 的输入框座位量一次,再改成 400px 量一次,
    // 量完把变量撤掉(基线的 924px 滚动口高度留在 #sp-scroller 的行内样式上)。
    const scroller = document.getElementById('sp-scroller')
    const panelEl = document.getElementById('sp-panel')
    const maxAt = (composer) => {
      scroller.style.setProperty('--dsh-composer-height', composer)
      return getComputedStyle(panelEl).maxHeight
    }
    const panelMaxShort = maxAt('130px')
    const panelMaxTall = maxAt('400px')
    scroller.style.removeProperty('--dsh-composer-height')
    return {
      answer: size('answer-code'),
      thinking: size('thinking-code'),
      plan: size('plan-code'),
      document: size('doc-code'),
      kbSuffix: display('kb-suffix'),
      diffStat: display('diff-stat'),
      animatingTransition: transition('animating-frame'),
      staticTransition: transition('static-frame'),
      railFrame: display('rail-frame'),
      railFrameBare: display('rail-frame-bare'),
      railFrameWide: display('rail-frame-wide'),
      dockOpenTransition: transition('rb-dock'),
      emptyOpenTransition: transition('rb-empty'),
      dividerOpenTransition: transition('rb-divider'),
      dockClosedTransition: transition('rb-dock-closed'),
      outsideDockTransition: transition('rb-outside-dock'),
      dockOpenTransform: transform('rb-dock'),
      dockClosedTransform: transform('rb-dock-closed'),
      dockClosedVisibility: visibility('rb-dock-closed'),
      navPush: width('nav-push'),
      navPushNarrow: width('nav-push-narrow'),
      navOverlay: width('nav-overlay'),
      navOverlayNarrow: width('nav-overlay-narrow'),
      sbWideAnimation: animation('sb-brand'),
      sbWideOutsideAnimation: animation('sb-brand-outside'),
      sbFadeTransition: transition('sb-fade-child'),
      sbRailAnimation: animation('sb-panel-list'),
      sbDrawerColTransition: transition('sb-col-drawer'),
      sbDrawerMaskTransition: transition('sb-mask'),
      sbPlainColTransition: transition('sb-col-plain'),
      sidebarToggle: display('sb-toggle'),
      sidebarToggleRail: display('sb-toggle-rail'),
      panelToggle: display('panel-toggle'),
      forgeWorktree: display('forge-worktree'),
      panelMaxShort,
      panelMaxTall,
      asideZ: getComputedStyle(document.getElementById('sp-aside')).zIndex,
      asideEmptyZ: getComputedStyle(document.getElementById('sp-aside-empty')).zIndex,
    }
  }
  const plugin = document.getElementById('plugin')
  const withPlugin = read()
  plugin.disabled = true
  const upstreamOnly = read()
  plugin.disabled = false
  return { withPlugin, upstreamOnly }
})()`

/**
 * 视口 1600 下的正文限宽三态:参考态(V=1313)、右栏占轨(V=593)、左栏收起(V=1593)。
 * 正文取 min(100vw − 687px, V − 104px),输入卡取正文 + 32px,探针桩按上游公式回报 1px / 0px。
 */
const LAYOUT_MEASURE = `(() => {
  const content = document.getElementById('layout-content')
  const column = document.getElementById('layout-column')
  const card = document.getElementById('layout-card')
  const probe = document.getElementById('layout-probe')
  const read = () => ({
    column: Math.round(column.getBoundingClientRect().width),
    card: Math.round(card.getBoundingClientRect().width),
    probe: getComputedStyle(probe).width,
  })
  const viewport = (px) => {
    content.style.setProperty('--dsh-conversation-viewport-width', px + 'px')
    content.style.width = px + 'px'
    /* 上游 @property 让 --dsh-conversation-viewport-width 不继承:探针桩直接收同一测量值。 */
    probe.style.setProperty('--dsh-conversation-viewport-width', px + 'px')
  }
  viewport(1313)
  const normal = read()
  viewport(593)
  const squeezed = read()
  viewport(1593)
  const sidebarClosed = read()
  return { normal, squeezed, sidebarClosed }
})()`

/**
 * 窄视口下同一棵树:768–1023 由插件锁定正文恒取 `V − 104px`;手机竖屏(<768、竖屏、粗指针)
 * 只把 clearance 与 .scroll 左右内边距改成 8px(正文 V − 16px);其余 <768 手机档交回上游宽度轴
 * `clamp(680px, 列宽×0.64, 880px)`。除手机竖屏档外,探针都必须回到 0px(面板让位)。
 * @param viewport 滚动口宽 V(px);正文容器宽度、--dsh-conversation-viewport-width 与探针都读它。
 * @param width 视口宽(px);填给上游 --dsh-conversation-column-width,模拟 Conversation 主体宽。
 */
const narrowMeasure = (viewport, width) => `(() => {
  const content = document.getElementById('layout-content')
  const column = document.getElementById('layout-column')
  const card = document.getElementById('layout-card')
  const probe = document.getElementById('layout-probe')
  content.style.setProperty('--dsh-conversation-viewport-width', '${viewport}px')
  content.style.setProperty('--dsh-conversation-column-width', '${width}px')
  content.style.width = '${viewport}px'
  /* 上游 @property 让 --dsh-conversation-viewport-width 不继承:探针桩直接收同一测量值。 */
  probe.style.setProperty('--dsh-conversation-viewport-width', '${viewport}px')
  const readActionRow = (id) => {
    const row = document.getElementById(id)
    const style = getComputedStyle(row)
    const rowRect = row.getBoundingClientRect()
    const columnRect = document.getElementById('layout-column').getBoundingClientRect()
    const contentRect = content.getBoundingClientRect()
    const items = []
    const visit = (el) => {
      for (const child of el.children) {
        if (getComputedStyle(child).display === 'contents') visit(child)
        else if (child.getBoundingClientRect().width > 0) items.push(child)
      }
    }
    visit(row)
    const rects = items.map(el => el.getBoundingClientRect())
    const lines = []
    for (const r of rects) {
      const cy = (r.top + r.bottom) / 2
      let line = lines.find(l => Math.abs(l.cy - cy) < 1)
      if (line === undefined) { line = { cy, left: r.left, right: r.right, count: 0 }; lines.push(line) }
      line.left = Math.min(line.left, r.left)
      line.right = Math.max(line.right, r.right)
      line.count += 1
    }
    lines.sort((a, b) => a.cy - b.cy)
    const rowCenter = (rowRect.left + rowRect.right) / 2
    const clusterLeft = Math.min(...rects.map(r => r.left))
    const clusterRight = Math.max(...rects.map(r => r.right))
    const endEl = row.querySelector('[class*="_endInfo"]')
    return {
      justifyContent: style.justifyContent,
      flexWrap: style.flexWrap,
      marginLeft: style.marginLeft,
      height: style.height,
      minHeight: style.minHeight,
      rowWidth: Math.round(rowRect.width),
      rowLeft: Math.round(rowRect.left),
      rowRight: Math.round(rowRect.right),
      rowCenter: Math.round(rowCenter),
      columnCenter: Math.round((columnRect.left + columnRect.right) / 2),
      clusterWidth: Math.round(clusterRight - clusterLeft),
      clusterCenterOffset: Math.round((clusterLeft + clusterRight) / 2 - rowCenter),
      lineCount: lines.length,
      lineCenterOffsets: lines.map(l => Math.round((l.left + l.right) / 2 - rowCenter)),
      lineCounts: lines.map(l => l.count),
      endInfoMarginLeft: endEl === null ? null : getComputedStyle(endEl).marginLeft,
      rowOverflow: row.scrollWidth - row.clientWidth,
      clusterOverflow: Math.round(Math.max(0, rowRect.left - clusterLeft, clusterRight - rowRect.right)),
      withinContent: rowRect.left >= contentRect.left - 0.5 && rowRect.right <= contentRect.right + 0.5,
    }
  }
  return {
    column: Math.round(column.getBoundingClientRect().width),
    card: Math.round(card.getBoundingClientRect().width),
    probe: getComputedStyle(probe).width,
    sidebarToggle: getComputedStyle(document.getElementById('sb-toggle')).display,
    panelToggle: getComputedStyle(document.getElementById('panel-toggle')).display,
    forgeWorktree: getComputedStyle(document.getElementById('forge-worktree')).display,
    scrollPadding: [
      getComputedStyle(document.getElementById('layout-scroll')).paddingLeft,
      getComputedStyle(document.getElementById('layout-scroll')).paddingRight,
      getComputedStyle(document.getElementById('layout-scroll')).paddingTop,
      getComputedStyle(document.getElementById('layout-scroll')).paddingBottom,
    ],
    clearance: getComputedStyle(content).getPropertyValue('--dsh-composer-side-clearance').trim(),
    resolvedWidth: getComputedStyle(content).getPropertyValue('--dsh-chat-content-width-resolved').trim(),
    groupBodyPadding: [
      getComputedStyle(document.getElementById('layout-group-body')).paddingLeft,
      getComputedStyle(document.getElementById('layout-group-body')).paddingRight,
    ],
    inputScrollPadding: getComputedStyle(document.getElementById('layout-input-scroll')).paddingLeft,
    embeddedScrollPadding: getComputedStyle(document.getElementById('embedded-scroll')).paddingLeft,
    embeddedClearance: getComputedStyle(document.getElementById('embedded-content')).getPropertyValue('--dsh-composer-side-clearance').trim(),
    actions: readActionRow('assistant-actions'),
    wrapActions: readActionRow('wrap-actions'),
    userActions: readActionRow('user-actions'),
  }
})()`


/**
 * 手机竖屏轮次按钮夹具:按钮根由 controller 挂到 InputBar 的宿主 span 里(display:contents),
 * 结构为 root[data-turn-controls] > stack[data-turn-controls-stack][role=toolbar] > 三枚按钮;
 * 与线上注入的 DOM 一致,图标用简单 SVG,尺寸由阅读增强 CSS 的 16px 规则决定。
 */
const INPUT_TURN_MOUNT = `(() => {
  const seat = document.getElementById('turn-seat')
  if (seat.querySelector('[data-turn-controls]') !== null) return { mounted: true, already: true }
  const root = document.createElement('div')
  root.id = 'input-turn-controls'
  root.setAttribute('data-turn-controls', '')
  const stack = document.createElement('div')
  stack.id = 'input-turn-stack'
  stack.setAttribute('data-turn-controls-stack', '')
  stack.setAttribute('role', 'toolbar')
  stack.setAttribute('aria-label', '轮次')
  for (const [step, label] of [['previous', '上一轮'], ['collapse', '折叠中间步骤'], ['next', '下一轮']]) {
    const button = document.createElement('button')
    button.setAttribute('type', 'button')
    button.setAttribute('data-turn-step', step)
    button.setAttribute('aria-label', label)
    button.innerHTML = '<svg viewBox="0 0 16 16"><path d="M3 8h10" fill="none" stroke="currentColor" stroke-width="1.5"></path></svg>'
    stack.appendChild(button)
  }
  root.appendChild(stack)
  seat.appendChild(root)
  return { mounted: true, buttons: stack.children.length }
})()`

/** 卸下手机竖屏按钮根,恢复空宿主(非手机竖屏 / 桌面 / 横屏;并清掉上一状态的 compact 标记)。 */
const INPUT_TURN_UNMOUNT = `(() => {
  const root = document.getElementById('input-turn-controls')
  if (root !== null) root.remove()
  const row = document.getElementById('input-row')
  if (row !== null) row.removeAttribute('data-model-compact')
  return { seatChildren: document.getElementById('turn-seat').children.length }
})()`

/** 切换计划模式:关闭时槽位为空;开启时克隆真实 PlanChip 结构(error 默认 hidden)。 */
const INPUT_PLAN_SET = (enabled) => `(() => {
  const slot = document.getElementById('input-plan-slot')
  const template = document.getElementById('plan-chip-template')
  if (slot === null || template === null) return { ok: false, active: false, children: 0 }
  slot.replaceChildren()
  if (${enabled ? 'true' : 'false'}) slot.appendChild(template.content.cloneNode(true))
  return { ok: true, active: slot.querySelector('[data-plan-chip]') !== null, children: slot.children.length }
})()`

/** 切换计划退出失败文案的可见性(真实 .error 节点仍在 .wrap 内)。 */
const INPUT_PLAN_ERROR_SET = (visible) => `(() => {
  const error = document.getElementById('input-plan-error')
  if (error === null) return { present: false, hidden: null }
  error.hidden = ${visible ? 'false' : 'true'}
  return { present: true, hidden: error.hidden }
})()`

/** 切换智能体预设芯片:关闭时 input.left 内的预设项为空;开启时克隆真实 AgentPresetComposerSeat 结构。 */
const INPUT_PRESET_SET = (enabled) => `(() => {
  const slot = document.getElementById('input-preset-slot')
  const template = document.getElementById('preset-chip-template')
  if (slot === null || template === null) return { ok: false, active: false, children: 0 }
  slot.replaceChildren()
  if (${enabled ? 'true' : 'false'}) slot.appendChild(template.content.cloneNode(true))
  return { ok: true, active: slot.querySelector('#input-preset') !== null, children: slot.children.length }
})()`

/** 切换 embedded 侧边对话的计划芯片(独立于主对话槽位,验证 main.conversation 限定规则不命中)。 */
const EMBEDDED_PLAN_SET = (enabled) => `(() => {
  const slot = document.getElementById('embedded-plan-slot')
  const template = document.getElementById('plan-chip-template')
  if (slot === null || template === null) return { ok: false, active: false, children: 0 }
  slot.replaceChildren()
  if (${enabled ? 'true' : 'false'}) slot.appendChild(template.content.cloneNode(true))
  return { ok: true, active: slot.querySelector('[data-plan-chip]') !== null, children: slot.children.length }
})()`

/**
 * 量 InputBar 工具行与轮次按钮:按上游 InputBar 的 observeControlRow 逻辑先重算
 * data-model-compact(移除后按 row 可用宽与子项需求宽比较),再读 row / tools / trailing /
 * 各控件与宿主 / 按钮根的几何与样式;空宿主时额外临时移除宿主量一次 row 宽差。
 */
const INPUT_BAR_MEASURE = `(() => {
  const round = (value) => Math.round(value * 100) / 100
  const rectOf = (el) => {
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), right: round(r.right), bottom: round(r.bottom) }
  }
  const row = document.getElementById('input-row')
  const seat = document.getElementById('turn-seat')
  const rowRect = row.getBoundingClientRect()
  const rowStyle = getComputedStyle(row)
  row.removeAttribute('data-model-compact')
  const probeStyle = getComputedStyle(row)
  const available = rowRect.width - parseFloat(probeStyle.paddingLeft) - parseFloat(probeStyle.paddingRight)
  const childWidths = Array.from(row.children, (child) => child.getBoundingClientRect().width).filter((width) => width > 0)
  const gap = parseFloat(probeStyle.columnGap)
  const needed = childWidths.reduce((sum, width) => sum + width, 0) + Math.max(0, childWidths.length - 1) * gap
  if (needed > available) row.setAttribute('data-model-compact', '')
  const currentRowStyle = getComputedStyle(row)
  const tools = document.getElementById('input-tools')
  const modes = document.getElementById('input-modes')
  const trailing = document.getElementById('input-trailing')
  const standardControls = document.getElementById('input-standard-controls')
  const add = document.getElementById('input-add')
  const perm = document.getElementById('input-permission')
  const permLabel = perm !== null ? perm.querySelector('[class*="_triggerLabel"]') : null
  const permIcon = perm !== null ? perm.querySelector('[class*="_triggerIcon"] svg') : null
  const permChevron = perm !== null ? perm.querySelector('[class*="_chevron"] svg') : null
  const planSlot = row.querySelector('[data-slot="conversation.input.plan"]')
  const planButton = planSlot !== null ? planSlot.querySelector('button') : null
  const planWrap = planButton !== null && planButton.parentElement !== null ? planButton.parentElement : null
  const planGlyph = planButton !== null ? planButton.querySelector('[class*="_glyph"]') : null
  const planRest = planButton !== null ? planButton.querySelector('[class*="_restGlyph"]') : null
  const planHover = planButton !== null ? planButton.querySelector('[class*="_hoverGlyph"]') : null
  const planError = planSlot !== null ? planSlot.querySelector('[role="status"]') : null
  const modelTrigger = document.getElementById('input-model')
  const modelLabel = modelTrigger.querySelector('[class*="_triggerLabel"]')
  const modelIcon = modelTrigger.querySelector('[class*="_triggerIcon"] svg')
  const modelChevron = modelTrigger.querySelector('svg[class*="_chevron"]') ?? modelTrigger.querySelector('[class*="_chevron"] svg')
  const voice = document.getElementById('input-voice')
  const send = document.getElementById('input-send')
  const card = document.getElementById('layout-card')
  const leftSlot = row.querySelector('[data-slot="conversation.input.left"]')
  const rightSlot = row.querySelector('[data-slot="conversation.input.right"]')
  const modelSlot = modelTrigger.closest('[data-slot="conversation.input.model"]')
  const presetButton = row.querySelector('#input-preset')
  const presetLabel = presetButton !== null ? presetButton.querySelector('[class*="_seatLabel"]') : null
  const turn = seat.querySelector('[data-turn-controls]')
  const stack = seat.querySelector('[data-turn-controls-stack]')
  const buttons = Array.from(seat.querySelectorAll('[data-turn-controls] button'))
  const overlaps = (a, b) => a !== null && b !== null
    ? !(a.right <= b.x || a.x >= b.right || a.bottom <= b.y || a.y >= b.bottom)
    : false
  const rects = {
    tools: rectOf(tools),
    modes: rectOf(modes),
    trailing: rectOf(trailing),
    standardControls: rectOf(standardControls),
    add: rectOf(add),
    perm: rectOf(perm),
    plan: rectOf(planButton),
    model: rectOf(modelTrigger),
    voice: rectOf(voice),
    send: rectOf(send),
    turn: rectOf(turn),
    stack: rectOf(stack),
    seat: rectOf(seat),
    row: rectOf(row),
    card: rectOf(card),
    composer: rectOf(document.getElementById('layout-composer')),
    preset: rectOf(presetButton),
    presetLabel: rectOf(presetLabel),
  }
  const turnStyle = turn !== null ? getComputedStyle(turn) : null
  const stackStyle = stack !== null ? getComputedStyle(stack) : null
  const toolsStyle = getComputedStyle(tools)
  const permStyle = perm !== null ? getComputedStyle(perm) : null
  const permIconRect = rectOf(permIcon)
  const permChevronRect = rectOf(permChevron)
  const planStyle = planButton !== null ? getComputedStyle(planButton) : null
  let planTextWidth = null
  let planTextHeight = null
  if (planButton !== null) {
    const textNode = Array.from(planButton.childNodes).find((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== '')
    if (textNode !== undefined) {
      const range = document.createRange()
      range.selectNodeContents(textNode)
      const rangeRect = range.getBoundingClientRect()
      planTextWidth = round(rangeRect.width)
      planTextHeight = round(rangeRect.height)
    }
  }
  const planGlyphRect = rectOf(planGlyph)
  const planRestRect = rectOf(planRest)
  const planHoverRect = rectOf(planHover)
  const planButtonRect = rects.plan
  const planIconOffset = planGlyphRect !== null && planButtonRect !== null ? [
    round((planGlyphRect.x + planGlyphRect.w / 2) - (planButtonRect.x + planButtonRect.w / 2)),
    round((planGlyphRect.y + planGlyphRect.h / 2) - (planButtonRect.y + planButtonRect.h / 2)),
  ] : null
  const planErrorStyle = planError !== null ? getComputedStyle(planError) : null
  const modelStyle = getComputedStyle(modelTrigger)
  const presetStyle = presetButton !== null ? getComputedStyle(presetButton) : null
  const presetLabelStyle = presetLabel !== null ? getComputedStyle(presetLabel) : null
  const modelIconRect = rectOf(modelIcon)
  const modelChevronRect = rectOf(modelChevron)
  const addStyle = getComputedStyle(add)
  const sendStyle = getComputedStyle(send)
  const voiceStyle = getComputedStyle(voice)
  const controlRects = [['add', rects.add], ['perm', rects.perm], ['plan', rects.plan], ['preset', rects.preset], ['turn', rects.turn], ['model', rects.model], ['voice', rects.voice], ['send', rects.send]]
  const overlapPairs = []
  for (let first = 0; first < controlRects.length; first += 1) {
    for (let second = first + 1; second < controlRects.length; second += 1) {
      if (overlaps(controlRects[first][1], controlRects[second][1])) overlapPairs.push(controlRects[first][0] + '+' + controlRects[second][0])
    }
  }
  const emptySeat = seat.children.length === 0
  let emptySeatWidthDelta = null
  if (emptySeat) {
    const before = row.getBoundingClientRect().width
    const parent = seat.parentNode
    const next = seat.nextSibling
    parent.removeChild(seat)
    const without = row.getBoundingClientRect().width
    parent.insertBefore(seat, next)
    emptySeatWidthDelta = round(without - before)
  }
  const leftEdge = rects.perm !== null && rects.model !== null
    ? (rects.plan !== null ? Math.max(rects.perm.right, rects.plan.right) : rects.perm.right)
    : null
  const center = rects.turn !== null && leftEdge !== null && rects.model !== null ? (() => {
    const modelLeft = rects.model.x
    const mid = (leftEdge + modelLeft) / 2
    const groupCenter = (rects.turn.x + rects.turn.right) / 2
    return {
      leftEdge: round(leftEdge),
      modelLeft: round(modelLeft),
      mid: round(mid),
      center: round(groupCenter),
      error: round(groupCenter - mid),
    }
  })() : null
  return {
    railVisibility: getComputedStyle(document.getElementById('rail-frame')).visibility,
    row: {
      ...rects.row,
      available: round(available),
      needed: round(needed),
      compact: row.hasAttribute('data-model-compact'),
      styleHeight: currentRowStyle.height,
      scrollWidth: row.scrollWidth,
      clientWidth: row.clientWidth,
      overflow: row.scrollWidth > row.clientWidth,
      columnGap: currentRowStyle.columnGap,
      rowGap: currentRowStyle.rowGap,
      gap: currentRowStyle.gap,
    },
    gaps: {
      row: currentRowStyle.columnGap,
      tools: getComputedStyle(tools).gap,
      modes: modes !== null ? getComputedStyle(modes).gap : null,
      trailing: getComputedStyle(trailing).gap,
      standardControls: standardControls !== null ? getComputedStyle(standardControls).gap : null,
    },
    tools: {
      ...rects.tools,
      gap: getComputedStyle(tools).gap,
      flexGrow: toolsStyle.flexGrow,
      flexShrink: toolsStyle.flexShrink,
      flexBasis: toolsStyle.flexBasis,
      minWidth: toolsStyle.minWidth,
      scrollWidth: tools.scrollWidth,
      clientWidth: tools.clientWidth,
      overflow: tools.scrollWidth > tools.clientWidth,
    },
    modes: modes !== null ? {
      ...rects.modes,
      gap: getComputedStyle(modes).gap,
      scrollWidth: modes.scrollWidth,
      clientWidth: modes.clientWidth,
      overflow: modes.scrollWidth > modes.clientWidth,
    } : null,
    trailing: {
      ...rects.trailing,
      gap: getComputedStyle(trailing).gap,
      scrollWidth: trailing.scrollWidth,
      clientWidth: trailing.clientWidth,
      overflow: trailing.scrollWidth > trailing.clientWidth,
    },
    standardControls: standardControls !== null ? {
      ...rects.standardControls,
      gap: getComputedStyle(standardControls).gap,
    } : null,
    card: {
      ...rects.card,
      scrollWidth: card.scrollWidth,
      clientWidth: card.clientWidth,
      overflow: card.scrollWidth > card.clientWidth,
    },
    seat: {
      ...rects.seat,
      display: getComputedStyle(seat).display,
      children: seat.children.length,
      hasTurn: turn !== null,
      emptySeatWidthDelta,
      inLeftSlot: leftSlot !== null && leftSlot.contains(seat),
      inRightSlot: rightSlot !== null && rightSlot.contains(seat),
      inTools: tools.contains(seat),
      parentIsItem: seat.parentElement !== null && seat.parentElement.hasAttribute('data-slot-item'),
    },
    turn: turn !== null ? {
      ...rects.turn,
      display: turnStyle.display,
      position: turnStyle.position,
      top: turnStyle.top,
      pointerEvents: turnStyle.pointerEvents,
      marginLeft: turnStyle.marginLeft,
      marginRight: turnStyle.marginRight,
      transform: turnStyle.transform,
      stack: {
        ...rects.stack,
        display: stackStyle.display,
        position: stackStyle.position,
        flexDirection: stackStyle.flexDirection,
        transform: stackStyle.transform,
        gap: stackStyle.gap,
        left: stackStyle.left,
        top: stackStyle.top,
      },
      buttons: buttons.map((button) => {
        const style = getComputedStyle(button)
        const icon = button.querySelector('svg')
        return {
          step: button.getAttribute('data-turn-step'),
          ...rectOf(button),
          radius: style.borderRadius,
          iconW: icon !== null ? round(icon.getBoundingClientRect().width) : null,
          iconH: icon !== null ? round(icon.getBoundingClientRect().height) : null,
        }
      }),
    } : null,
    add: { ...rects.add, width: addStyle.width, height: addStyle.height },
    perm: perm !== null ? {
      ...rects.perm,
      gap: permStyle.gap,
      padding: [permStyle.paddingTop, permStyle.paddingRight, permStyle.paddingBottom, permStyle.paddingLeft],
      labelDisplay: permLabel !== null ? getComputedStyle(permLabel).display : null,
      fontSize: permStyle.fontSize,
      iconW: permIconRect !== null ? permIconRect.w : null,
      iconH: permIconRect !== null ? permIconRect.h : null,
      chevronW: permChevronRect !== null ? permChevronRect.w : null,
      chevronH: permChevronRect !== null ? permChevronRect.h : null,
    } : null,
    planSlotPresent: planSlot !== null,
    plan: planButton !== null ? {
      ...rects.plan,
      wrap: rectOf(planWrap),
      fontSize: planStyle.fontSize,
      lineHeight: planStyle.lineHeight,
      gap: planStyle.gap,
      padding: [planStyle.paddingTop, planStyle.paddingRight, planStyle.paddingBottom, planStyle.paddingLeft],
      width: planStyle.width,
      height: planStyle.height,
      borderRadius: planStyle.borderRadius,
      display: planStyle.display,
      alignItems: planStyle.alignItems,
      justifyContent: planStyle.justifyContent,
      pointerEvents: planStyle.pointerEvents,
      type: planButton.getAttribute('type'),
      disabled: planButton.disabled === true,
      ariaLabel: planButton.getAttribute('aria-label'),
      title: planButton.getAttribute('title'),
      text: planButton.textContent.trim(),
      textWidth: planTextWidth,
      textHeight: planTextHeight,
      glyph: planGlyphRect,
      restGlyph: planRestRect,
      hoverGlyph: planHoverRect,
      restDisplay: planRest !== null ? getComputedStyle(planRest).display : null,
      hoverDisplay: planHover !== null ? getComputedStyle(planHover).display : null,
      iconOffset: planIconOffset,
      error: planError !== null && planErrorStyle !== null ? {
        hidden: planError.hidden,
        display: planErrorStyle.display,
        fontSize: planErrorStyle.fontSize,
        lineHeight: planErrorStyle.lineHeight,
        color: planErrorStyle.color,
        text: planError.textContent.trim(),
        ...rectOf(planError),
      } : null,
    } : null,
    preset: presetButton !== null ? {
      ...rects.preset,
      hasTurnStep: presetButton.hasAttribute('data-turn-step'),
      type: presetButton.getAttribute('type'),
      ariaHasPopup: presetButton.getAttribute('aria-haspopup'),
      ariaExpanded: presetButton.getAttribute('aria-expanded'),
      ariaLabel: presetButton.getAttribute('aria-label'),
      title: presetButton.getAttribute('title'),
      text: presetButton.textContent.trim(),
      width: presetStyle.width,
      height: presetStyle.height,
      label: presetLabel !== null ? {
        ...rects.presetLabel,
        text: presetLabel.textContent.trim(),
        display: presetLabelStyle.display,
        position: presetLabelStyle.position,
        clip: presetLabelStyle.clip,
      } : null,
    } : null,
    model: {
      ...rects.model,
      labelDisplay: modelLabel !== null ? getComputedStyle(modelLabel).display : null,
      gap: modelStyle.gap,
      padding: [modelStyle.paddingTop, modelStyle.paddingRight, modelStyle.paddingBottom, modelStyle.paddingLeft],
      fontSize: modelStyle.fontSize,
      iconW: modelIconRect !== null ? modelIconRect.w : null,
      iconH: modelIconRect !== null ? modelIconRect.h : null,
      chevronW: modelChevronRect !== null ? modelChevronRect.w : null,
      chevronH: modelChevronRect !== null ? modelChevronRect.h : null,
      chevronTag: modelChevron !== null ? modelChevron.tagName.toLowerCase() : null,
    },
    voice: { ...rects.voice, width: voiceStyle.width, height: voiceStyle.height },
    send: { ...rects.send, width: sendStyle.width, height: sendStyle.height },
    overlaps: {
      perm: overlaps(rects.turn, rects.perm),
      plan: overlaps(rects.turn, rects.plan),
      preset: overlaps(rects.turn, rects.preset),
      model: overlaps(rects.turn, rects.model),
      voice: overlaps(rects.turn, rects.voice),
      send: overlaps(rects.turn, rects.send),
      pairs: overlapPairs,
    },
    sameLine: Math.abs(tools.getBoundingClientRect().y - trailing.getBoundingClientRect().y) < 5,
    center,
    order: turn !== null ? {
      afterPermission: Boolean(perm.compareDocumentPosition(turn) & Node.DOCUMENT_POSITION_FOLLOWING),
      afterPlan: planSlot !== null ? Boolean(planSlot.compareDocumentPosition(turn) & Node.DOCUMENT_POSITION_FOLLOWING) : false,
      afterPlanButton: planButton !== null ? Boolean(planButton.compareDocumentPosition(turn) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
      beforePreset: presetButton !== null ? Boolean(turn.compareDocumentPosition(presetButton) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
      afterPreset: presetButton !== null ? Boolean(presetButton.compareDocumentPosition(turn) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
      beforeModel: Boolean(turn.compareDocumentPosition(modelTrigger) & Node.DOCUMENT_POSITION_FOLLOWING),
      presetBeforeModel: presetButton !== null ? Boolean(presetButton.compareDocumentPosition(modelTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
    } : null,
    slot: leftSlot !== null && rightSlot !== null && modelSlot !== null ? {
      leftParentIsTools: leftSlot.parentElement === tools,
      rightParentIsStandardControls: rightSlot.parentElement === standardControls,
      rightSlotEmpty: rightSlot.children.length === 0,
      leftAfterModes: Boolean(modes.compareDocumentPosition(leftSlot) & Node.DOCUMENT_POSITION_FOLLOWING),
      beforeModelSlot: Boolean(leftSlot.compareDocumentPosition(modelSlot) & Node.DOCUMENT_POSITION_FOLLOWING),
    } : null,
  }
})()`

/**
 * embedded 侧边对话输入栏的测量:同一套真实 InputBar CSS,但不在 main.conversation 槽位里。
 * 按上游 observeControlRow 逻辑重算 data-model-compact 后读行 / 工具组 / 宿主 / 计划芯片;
 * 用于验证居中态与 300px 收紧的 [data-slot="main.conversation"] 限定不会命中 embedded。
 */
const EMBEDDED_INPUT_MEASURE = `(() => {
  const round = (value) => Math.round(value * 100) / 100
  const rectOf = (el) => {
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), right: round(r.right), bottom: round(r.bottom) }
  }
  const row = document.getElementById('embedded-input-row')
  const seat = document.getElementById('embedded-turn-seat')
  const card = document.getElementById('embedded-card')
  const tools = document.getElementById('embedded-input-tools')
  const modes = document.getElementById('embedded-modes')
  const trailing = document.getElementById('embedded-trailing')
  const planSlot = document.getElementById('embedded-plan-slot')
  const planButton = planSlot !== null ? planSlot.querySelector('button') : null
  const model = document.getElementById('embedded-model')
  const modelLabel = model.querySelector('[class*="_triggerLabel"]')
  row.removeAttribute('data-model-compact')
  const probeStyle = getComputedStyle(row)
  const rowRect = row.getBoundingClientRect()
  const available = rowRect.width - parseFloat(probeStyle.paddingLeft) - parseFloat(probeStyle.paddingRight)
  const childWidths = Array.from(row.children, (child) => child.getBoundingClientRect().width).filter((width) => width > 0)
  const gap = parseFloat(probeStyle.columnGap)
  const needed = childWidths.reduce((sum, width) => sum + width, 0) + Math.max(0, childWidths.length - 1) * gap
  if (needed > available) row.setAttribute('data-model-compact', '')
  const emptySeat = seat.children.length === 0
  let emptySeatWidthDelta = null
  if (emptySeat) {
    const before = row.getBoundingClientRect().width
    const parent = seat.parentNode
    const next = seat.nextSibling
    parent.removeChild(seat)
    const without = row.getBoundingClientRect().width
    parent.insertBefore(seat, next)
    emptySeatWidthDelta = round(without - before)
  }
  const planStyle = planButton !== null ? getComputedStyle(planButton) : null
  const rowStyle = getComputedStyle(row)
  const toolsStyle = getComputedStyle(tools)
  return {
    row: {
      ...rectOf(row),
      available: round(available),
      needed: round(needed),
      compact: row.hasAttribute('data-model-compact'),
      columnGap: rowStyle.columnGap,
      overflow: row.scrollWidth > row.clientWidth,
    },
    card: { ...rectOf(card), overflow: card.scrollWidth > card.clientWidth },
    tools: {
      ...rectOf(tools),
      flexGrow: toolsStyle.flexGrow,
      flexShrink: toolsStyle.flexShrink,
      flexBasis: toolsStyle.flexBasis,
      gap: toolsStyle.gap,
      overflow: tools.scrollWidth > tools.clientWidth,
    },
    modes: { ...rectOf(modes), gap: getComputedStyle(modes).gap },
    trailing: { ...rectOf(trailing), overflow: trailing.scrollWidth > trailing.clientWidth },
    seat: {
      ...rectOf(seat),
      display: getComputedStyle(seat).display,
      children: seat.children.length,
      hasTurn: seat.querySelector('[data-turn-controls]') !== null,
      inLeftSlot: row.querySelector('[data-slot="conversation.input.left"]').contains(seat),
      emptySeatWidthDelta,
    },
    inMainConversation: document.getElementById('embedded-content').closest('[data-slot="main.conversation"]') !== null,
    plan: planButton !== null ? {
      ...rectOf(planButton),
      width: planStyle.width,
      height: planStyle.height,
      fontSize: planStyle.fontSize,
      lineHeight: planStyle.lineHeight,
      gap: planStyle.gap,
      padding: planStyle.padding,
      text: planButton.textContent.trim(),
      ariaLabel: planButton.getAttribute('aria-label'),
      title: planButton.getAttribute('title'),
    } : null,
    model: {
      ...rectOf(model),
      labelDisplay: modelLabel !== null ? getComputedStyle(modelLabel).display : null,
    },
    sameLine: Math.abs(tools.getBoundingClientRect().y - trailing.getBoundingClientRect().y) < 5,
  }
})()`

async function main() {
  const dshRoot = resolveDshRoot(dshRootArg(process.argv.slice(2)))
  if (!dshRoot) return skip('无法定位 DSH 根目录(可用 --dsh-root 或 $DSH_ROOT 指定)')

  const rules = readMarkdownRules(join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-primitives', 'lib'))
  if (!rules) {
    failures += 1
    console.log('FAIL 上游 Markdown 规则的结构变了 — 找不到 `.…_markdown :not(pre) > code` 及其 compact 变体,请复核本测试与对应包的 css-*.ts 里的行内代码规则')
    return finish()
  }
  if (!/font-size\s*:\s*\.875em\s*!important/.test(rules.markdownCode)) {
    failures += 1
    console.log(`FAIL 上游行内代码规则不再是 .875em !important — 请复核测试与补丁规则:${rules.markdownCode}`)
    return finish()
  }

  const tool = readToolRowRules(dshRoot)
  if (!tool) {
    failures += 1
    console.log('FAIL 上游工具行的结构变了 — 找不到 ToolRow 的 summarySuffix / diffStat 类名或 TextShimmer 的 inline-grid 根规则,请复核本测试与对应包的 css-*.ts 里的 KB 体量后缀规则')
    return finish()
  }

  const rail = readTurnRailRules(dshRoot)
  if (!rail) {
    failures += 1
    console.log('FAIL 上游轮次导航轨道的结构变了 — 找不到 TurnNavigator 的 frame / slot 类名或窄容器隐藏规则,请复核本测试与对应包的 css-*.ts 里的轨道常显规则')
    return finish()
  }

  const right = readSidebarRightRules(dshRoot)
  if (!right) {
    failures += 1
    console.log('FAIL 上游右栏的结构变了 — 找不到 SidebarRight 的面板类名或 dockkit 的 translateX + 300ms 过渡,请复核本测试与对应包的 css-*.ts 里的「右栏不做滑入滑出」规则')
    return finish()
  }

  const sidebar = readSidebarRules(dshRoot)
  if (!sidebar) {
    failures += 1
    console.log('FAIL 上游左栏的结构变了 — 找不到 SidebarRoot 的 wide / fading / railIn 规则,请复核本测试与 dsh-disable-ui-animations 的「左栏开关不做内容动画」规则')
    return finish()
  }

  const panel = readSessionPanelRules(dshRoot)
  if (!panel) {
    failures += 1
    console.log('FAIL 上游会话面板的结构变了 — 找不到 `.…_panel` 的 max-height(视口 − 输入框高度 − 24px)规则,请复核本测试与对应包的 css-*.ts 里的「停靠面板高度只随滚动口」规则')
    return finish()
  }

  const widthRules = readLayoutWidthRules(dshRoot)
  if (!widthRules) {
    failures += 1
    console.log('FAIL 上游正文宽度轴 / 滚动区 / 输入卡的结构变了 — 找不到真实 ConversationRoot / ChatView / InputBar 模块 CSS 或 clearance 驱动的 padding / 宽度公式,请复核本测试与 dsh-lock-layout 的手机竖屏全宽规则')
    return finish()
  }

  const actionRules = readActionRowRules(dshRoot)
  if (!actionRules) {
    failures += 1
    console.log('FAIL 上游最终回复操作栏的结构变了 — 找不到 TurnTailNodeView / MessageIconActions / TurnUsagePanel 的真实模块 CSS、局部类名或 margin-left:-6px / gap:8px 等布局声明,请复核本测试与 dsh-lock-layout 的手机竖屏操作栏居中规则')
    return finish()
  }

  const inputRules = readInputControlRules(dshRoot)
  if (!inputRules) {
    failures += 1
    console.log('FAIL 上游 InputBar 工具行的结构变了 — 找不到 Button / PermissionSelect / PlanModeControl / ModelSelect / AgentPresetComposerSeat / VoiceInput 的真实模块 CSS 或局部类名,请复核本测试与 dsh-conversation-reading-aids 的输入栏槽位 / 手机竖屏计划模式规则')
    return finish()
  }
  const inputHash = widthRules.input.hash
  const inputNeeded = ['input', 'scroll', 'row', 'tools', 'add', 'modes', 'trailing', 'standardControls', 'model', 'activity', 'primary']
  const inputClassesOk = inputNeeded.every((name) => new RegExp('\\.' + inputHash + '_' + name + '\\b').test(widthRules.input.css))
  if (!inputClassesOk || !widthRules.input.css.includes('data-model-compact') || !widthRules.input.css.includes('--dsh-composer-model-text-display:none')) {
    failures += 1
    console.log('FAIL 上游 InputBar 模块 CSS 缺少工具行所需类名(data-model-compact / model 折叠变量或 .row / .tools / .trailing 等),请复核本测试与子插件侧栏规则')
    return finish()
  }

  const chromePath = findChrome()
  if (!chromePath) return skip('未找到 Chrome/Chromium(可用 $CHROME_PATH 指定)')
  if (typeof WebSocket === 'undefined') return skip('当前 Node 没有全局 WebSocket(需要 Node 22+)')

  // 与线上同一来源的主题令牌:--dsw-font-markdown-base 等都由它在 body 上定义。
  const themeCssPath = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles', 'gradient-shadow-text.css')
  if (!existsSync(themeCssPath)) return skip(`主题令牌样式不存在:${themeCssPath}`)
  const themeCss = readFileSync(themeCssPath, 'utf8')
  // base.css 定义 --dsw-font-family / --ds-font-family-code;没有它,markdown 根上的
  // `font: var(--dsw-font-markdown-base)` 整条失效,会退回浏览器默认的 16px。
  const baseCssPath = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles', 'base.css')
  if (!existsSync(baseCssPath)) return skip(`主题基础样式不存在:${baseCssPath}`)
  const baseCss = readFileSync(baseCssPath, 'utf8')
  // platform 令牌与滚动条令牌:InputBar / ModelSelect / 用量药丸等控件的字号、圆角、间距
  // 依赖这些主题变量;和线上同一来源,避免夹具退回浏览器默认样式。
  const designCssPath = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles', 'design-platform.css')
  if (!existsSync(designCssPath)) return skip(`主题平台令牌样式不存在:${designCssPath}`)
  const designCss = readFileSync(designCssPath, 'utf8')
  const scrollbarCssPath = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles', 'scrollbar.css')
  if (!existsSync(scrollbarCssPath)) return skip(`主题滚动条样式不存在:${scrollbarCssPath}`)
  const scrollbarCss = readFileSync(scrollbarCssPath, 'utf8')

  const actionButton = actionRules.icon.action
  const feedbackAction = actionRules.feedback === null ? actionButton : actionRules.feedback.action
  const readAloudAction = actionRules.readAloud === null ? actionButton : actionRules.readAloud.action
  const actionModuleCss = [
    '/* 最终回复操作栏的真实模块 CSS(从安装产物抽出的构建后样式):',
    '   TurnTailNodeView 根 [data-turn-tail] 与 .actions 的 -6px 左偏移、MessageIconActions',
    '   行 [data-clock="end"] 的 actions/action/endInfo/timeEnd、TurnUsagePanel 的用量药丸',
    '   (≤480px 折成图标)以及插槽动作 feedback / read-aloud 的按钮类。 */',
    actionRules.tail.css,
    actionRules.icon.css,
    actionRules.usage.css,
    actionRules.feedback === null ? '' : actionRules.feedback.css,
    actionRules.readAloud === null ? '' : actionRules.readAloud.css,
  ].join('\n')
  const actionRowMarkup = (id, extraButtons = '') => [
    '<div id="' + id + '" class="' + actionRules.icon.actions + ' ' + actionRules.tail.actions + '" data-clock="end">',
    '<button type="button" class="' + actionButton + '" aria-label="复制"><svg></svg></button>',
    '<span data-slot="conversation.chat.assistant-actions" style="display:contents">',
    '<span data-slot-item="" style="display:contents">',
    '<button type="button" class="' + feedbackAction + '" aria-label="赞"><svg></svg></button>',
    '<button type="button" class="' + feedbackAction + '" aria-label="踩"><svg></svg></button>',
    '</span>',
    '<span data-slot-item="" style="display:contents">',
    '<button type="button" class="' + readAloudAction + '" data-read-aloud="idle" aria-label="朗读"><svg></svg></button>',
    '</span>',
    extraButtons,
    '</span>',
    '<button type="button" class="' + actionButton + '" aria-label="分支"><svg></svg></button>',
    '<span class="' + actionRules.icon.endInfo + '">',
    '<span class="' + actionRules.usage.root + '">',
    '<button type="button" class="' + actionRules.usage.trigger + '" aria-haspopup="dialog" aria-expanded="false"><svg></svg>',
    '<span class="' + actionRules.usage.label + '">消耗 12.3K</span></button>',
    '</span>',
    '<span class="' + actionRules.icon.timeEnd + '">00:40</span>',
    '</span>',
    '</div>',
  ].join('')
  const extraActionButtons = Array.from({ length: 10 }, () => '<button type="button" class="' + actionButton + '" aria-label="追加动作"><svg></svg></button>').join('')
  const tailFixture = [
    '<!-- 最终回复操作栏:真实 TurnTailNodeView 根 [data-turn-tail] 直接包着真实 MessageIconActions',
    '     行 [data-clock="end"],插槽槽位用 display:contents 包装(与线上 ui-renderer 一致);',
    '     行内有复制 / 赞 / 踩 / 朗读 / 分支、用量药丸与时间标签 00:40。 -->',
    '<div class="' + widthRules.chat.hash + '_flowItem" data-chat-flow-kind="turn-tail">',
    '  <div id="assistant-tail" class="' + actionRules.tail.root + '" data-turn-tail="1" data-actions-reveal="always">',
    '    <span data-slot="conversation.chat.turnTail" style="display:contents"></span>',
    '    ' + actionRowMarkup('assistant-actions'),
    '  </div>',
    '</div>',
    '<!-- 换行压力:同一操作栏在插槽里多出 10 枚动作按钮;窄屏换行后每行仍须居中且不溢出。 -->',
    '<div class="' + widthRules.chat.hash + '_flowItem" data-chat-flow-kind="turn-tail">',
    '  <div id="wrap-tail" class="' + actionRules.tail.root + '" data-turn-tail="2" data-actions-reveal="always">',
    '    <span data-slot="conversation.chat.turnTail" style="display:contents"></span>',
    '    ' + actionRowMarkup('wrap-actions', extraActionButtons),
    '  </div>',
    '</div>',
    '<!-- 用户消息操作栏(data-clock="start",不在 [data-turn-tail] 内):居中的新规则不得误伤它。 -->',
    '<div id="user-actions" class="' + actionRules.icon.actions + '" data-clock="start" style="align-self:flex-end">',
    '  <button type="button" class="' + actionButton + '" aria-label="复制"><svg></svg></button>',
    '</div>',
  ].join('\n')

  const fixture = `<!doctype html>
<html><head><meta charset="utf-8">
<!-- 手机仿真(mobile:true)下没有 viewport meta 时布局视口固定 980px,媒体查询读不到 390/800,
     手机/平板的宽度断点就测不出来;固定成 device-width 才与真实手机一致。 -->
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- 插件样式在先:与线上一致(插件启动期注入,模块样式随后加载)。平局必须由特异性赢。 -->
<style id="plugin">${CSS}</style>
<style id="upstream">
${baseCss}
${designCss}
${themeCss}
${scrollbarCss}
body { margin: 0; --dsh-content-font-size: 14px; }
${rules.markdownRoot}
${rules.markdownCode}
${rules.compactRoot}
${rules.compactCode}
${tool.toolCss}
${tool.shimmerCss}
/* 轮次导航轨道(TurnNavigator)的真实模块 CSS:含窄容器隐藏 frame 的 @container 规则。 */
${rail.railCss}
/* 右栏(SidebarRight)的真实模块 CSS:面板里的 dockkit host / empty / divider 在打开 /
   关闭时用 transform:translateX(var(--dsh-sidebar-width)) + 300ms 过渡滑入滑出,插件必须把
   过渡压成 none,同时不改稳态位移(打开态 none、关闭态 translateX(720px))。 */
${right.rightCss}
/* 左栏(SidebarRoot)的真实模块 CSS:展开态 .wide 播 200ms 的 wide-in 淡入,收起时
   .fading>* 淡出,轨道 .railIn .panelList 播 150ms 的 rail-in;插件必须在左栏槽位里把
   这三组动画关掉,槽位外同名的类照常播放(作用域只到 [data-slot="sidebar"] 子树)。 */
${sidebar.shellCss}
/* 窄屏抽屉列与遮罩的上游写法(列挂 transform 300ms、遮罩挂 opacity 300ms):插件按
   data-sidebar-drawer / data-sidebar-mask 把这两个过渡压成 none,不在抽屉里的列照旧。 */
[data-sbcol] { transition: transform 300ms var(--ds-ease-in-out); }
[data-sidebar-mask] { transition: opacity 300ms var(--ds-ease-in-out); }
/* 会话面板(SessionPanel)的真实 .panel 规则:限高是「视口 − --dsh-composer-height − 24px」,
   输入框长高面板就变矮;插件必须把停靠态的限高换成「滚动口 − 24px」,且不带 !important。 */
${panel.panelCss}
/* Chat 侧边层(asideSlot)的上游写法:sticky + z-index 9,与输入框座位同层、靠 DOM 顺序压在上面。 */
[data-chat-aside] { position: sticky; z-index: 9; }
:root { --ds-transition-duration-slow: 300ms; --ds-ease-in-out: ease; }
/* 开关时帧上的轨道过渡(上游 .frame[data-animating] 的原样写法):插件必须把帧自己的
   transition 关掉,否则正文列会被 300ms 的中间态逐帧拖动。 */
.frame[data-animating] { transition: grid-template-columns 300ms var(--ds-ease-in-out); }
/* 正文限宽的上游桩:探针宽度按上游公式 max(尾部空档 − 348 + 1px, reserve-room) 取,
   尾部空档用 (V − 正文宽)/2,reserve-max 用 V − 正文宽 − 32;max-width:1px 把结果钉成 1/0。 */
#layout-probe {
  display: block;
  max-width: 1px;
  height: 0;
  width: max(
    calc((var(--dsh-conversation-viewport-width, 1040px) - var(--dsh-chat-content-width, 100%)) / 2 - 348px + 1px),
    clamp(0px, calc((var(--dsh-conversation-viewport-width, 1040px) - var(--dsh-chat-content-width, 100%) - 380px) * 10000000 + 1px), 1px)
  );
}
/* 正文宽度轴 / 滚动区 / 输入卡的真实模块 CSS(从安装产物抽出的构建后样式):
   ConversationRoot .body 发布宽度轴与 --dsh-composer-side-clearance:16px,
   ChatView .scroll 用 padding:16px calc(var(--dsh-composer-side-clearance) + 16px),
   InputBar .root 用 padding:0 var(--dsh-composer-side-clearance) 4px 且 .card 取 card-max-width。
   手机竖屏规则只覆盖 clearance 与 .scroll 的 padding-inline;这里不再用桩。 */
${widthRules.conv.css}
${widthRules.chat.css}
${widthRules.input.css}
/* InputBar 工具行控件的真实模块 CSS(见 readInputControlRules):权限 / 计划 / 模型 /
   智能体预设 / 语音输入的布局与圆角;InputBar 的 .row 是 container query 容器。 */
${inputRules.css}
/* 最终回复操作栏的真实模块 CSS(见 readActionRowRules):根 [data-turn-tail] / [data-clock="end"]
   行的 actions / action / endInfo / timeEnd、用量药丸以及插槽动作 feedback / read-aloud。 */
${actionModuleCss}
</style></head>
<body>
<div data-chat-flow-kind="assistant-step">
  <div class="${rules.hash}_markdown"><p>正文 <code id="answer-code">inline</code></p></div>
</div>
<div data-chat-flow-kind="turn-process">
  <div data-step-process-content>
    <div class="${rules.hash}_markdown ${rules.hash}_compact" data-markdown-variant="compact">
      <p>思考 <code id="thinking-code">inline</code></p>
    </div>
  </div>
</div>
<section data-plan-preview>
  <div class="${rules.hash}_markdown"><p>计划 <code id="plan-code">inline</code></p></div>
</section>
<div data-textpreview-body>
  <div data-document-markdown>
    <div class="${rules.hash}_markdown"><p>文档 <code id="doc-code">inline</code></p></div>
  </div>
</div>
<!-- 编辑工具行:体量后缀是 TextShimmer 根 + summarySuffix,diff 统计再多一个 diffStat。 -->
<div data-tool="edit" data-state="ok">
  <div>
    <span id="kb-suffix" class="${tool.shimmerRoot} ${tool.suffix}">4KB</span>
    <span id="diff-stat" class="${tool.shimmerRoot} ${tool.suffix} ${tool.diffStat}">+12 -3</span>
  </div>
</div>
<!-- 开关轨道动画:上游只在 data-animating 上挂 grid-template-columns 过渡,插件必须关掉;
     没有该属性的帧不受影响(transition-property 保持初始的 all)。 -->
<div id="animating-frame" class="frame" data-animating></div>
<div id="static-frame" class="frame"></div>
<!-- 轮次导航轨道:slot 自带 container-type:inline-size,宽度是正文两侧那条空档
     max(0px, (100% − var(--dsh-chat-content-width)) / 2);@container 读它的内容盒,
     空档 <48px 时上游把 frame 隐藏,插件必须恢复成 block。
     第一份空档 (600 − 520) / 2 = 40px,在 [data-conversation-scroll] 下(主选择器);
     第二份同样 40px 但不在滚动口里(父子兜底);第三份空档 (1200 − 800) / 2 = 200px,
     上游本来就可见,插件不能误伤。 -->
<div data-conversation-scroll style="position:relative;width:600px;--dsh-chat-content-width:520px">
  <div class="${rail.hash}_slot"><nav id="rail-frame" class="${rail.hash}_frame"></nav></div>
</div>
<div style="position:relative;width:600px;--dsh-chat-content-width:520px">
  <div class="${rail.hash}_slot"><nav id="rail-frame-bare" class="${rail.hash}_frame"></nav></div>
</div>
<div style="position:relative;width:1200px;--dsh-chat-content-width:800px">
  <div class="${rail.hash}_slot"><nav id="rail-frame-wide" class="${rail.hash}_frame"></nav></div>
</div>
<!-- 非手机竖屏粗指针档(横屏手机 / 768–1023 触屏平板)的轮次按钮:按钮根仍挂在 ChatView
     浮动层(帧第一个子位置),容器靠 sticky 停在可见带中段,位置读轨道用的同一对变量
     (这里给 924 − 152 = 772,中线 386px),三枚 24px 圆角方形按钮竖排、间距 10px、圆角 6px。
     #turn-viewport 是绝对定位包含块(对应 ChatView .frame);它的宽度与继承的
     --dsh-chat-content-width 在下面按视口档设置,left 在左侧空档 max(32px, (宽 − 内容宽)/2)
     里水平居中(扣掉按钮直径后对半)。手机竖屏(<768px、竖屏、粗指针)的按钮根不再挂这里,
     而是挂 InputBar 的 conversation.input.left 槽位宿主(.tools 内);下方按 390px 挂入 #turn-seat 验证。 -->
<div id="turn-viewport" style="position:relative;--dsh-conversation-viewport-height:924px;--dsh-composer-height:152px">
  <div id="turn-controls" data-turn-controls>
    <div id="turn-stack" data-turn-controls-stack role="toolbar" aria-label="轮次">
      <button id="turn-previous" data-turn-step="previous" type="button" aria-label="上一轮"><svg width="16" height="16"></svg></button>
      <button id="turn-collapse" data-turn-step="collapse" type="button" aria-label="折叠中间步骤"><svg width="16" height="16"></svg></button>
      <button id="turn-next" data-turn-step="next" type="button" aria-label="下一轮"><svg id="turn-icon" width="16" height="16"></svg></button>
    </div>
  </div>
</div>
<!-- 右栏滑入滑出:面板根带 data-sidebar-right-panel(push / fullscreen 都输出该属性)。
     打开态:上游 [data-sidebar-right-open] 把三块 dockkit 内容的 transform 改回 none;
     关闭态:transform:translateX(var(--dsh-sidebar-width)) + visibility:hidden。单窗格关闭态的
     --dsh-sidebar-width 是 dockkit 内容宽度的 100%(这里给 720px 还原真实面板宽度),多窗格
     split 面板才直接取 --dsh-sidebar-right-panel-width。插件只压过渡,不改这两个稳态。
     最后一块在面板外(dockkit 也可能出现在别的用法里),过渡不能被误伤。 -->
<div id="rb-open" class="${right.hash}_panel" data-sidebar-right-panel="push" data-sidebar-right-open
  style="--dsh-sidebar-right-panel-width:720px">
  <div class="${right.hash}_panelBody">
    <div id="rb-dock" data-dockkit-host="dock"></div>
    <div id="rb-empty" data-dockkit-empty="true"></div>
    <div id="rb-divider" data-dockkit-divider="pane1:0"></div>
  </div>
</div>
<div id="rb-closed" class="${right.hash}_panel" data-sidebar-right-panel="push"
  style="--dsh-sidebar-right-panel-width:720px">
  <div class="${right.hash}_panelBody">
    <div id="rb-dock-closed" data-dockkit-host="dock" style="width:720px"></div>
  </div>
</div>
<div id="rb-outside-dock" data-dockkit-host="dock"></div>
<!-- 左栏开关的内容动画:展开态 wide-in、收起时 fading 子元素淡出、轨道 rail-in。
     插件必须在左栏槽位里关掉这三组动画;槽位外同名的类不能被误伤。 -->
<div data-slot="sidebar" style="display:contents">
  <div class="${sidebar.hash}_root">
    <button id="sb-brand" class="${sidebar.hash}_brand ${sidebar.hash}_wide"></button>
    <div class="${sidebar.hash}_fading"><div id="sb-fade-child"></div></div>
  </div>
  <div class="${sidebar.hash}_root ${sidebar.hash}_railIn">
    <div id="sb-panel-list" class="${sidebar.hash}_panelList"></div>
  </div>
</div>
<button id="sb-brand-outside" class="${sidebar.hash}_brand ${sidebar.hash}_wide"></button>
<!-- 窄屏抽屉:列与遮罩的上游过渡要关掉;不在抽屉里的同一列样式不受影响。 -->
<div id="sb-drawer" data-sidebar-drawer>
  <div id="sb-mask" data-sidebar-mask="true"></div>
  <div id="sb-col-drawer" data-sbcol><div data-slot="sidebar" style="display:contents"></div></div>
</div>
<div id="sb-plain">
  <div id="sb-col-plain" data-sbcol><div data-slot="sidebar" style="display:contents"></div></div>
</div>
<!-- 右栏预览旁的文件列表(workspace navigator):push / overlay 两种布局默认 280px,
     并按上游 navigatorGeometry 的公式收窄(push 最多行宽 − 336,overlay 最多行宽 − 120)。 -->
<div style="display:flex;width:720px;height:120px">
  <div style="flex:1"></div>
  <aside id="nav-push" data-files-navigator="pane1" data-files-navigator-mode="push"
    style="--files-navigator-width:260px"></aside>
</div>
<div style="display:flex;width:560px;height:120px">
  <div style="flex:1"></div>
  <aside id="nav-push-narrow" data-files-navigator="pane2" data-files-navigator-mode="push"
    style="--files-navigator-width:260px"></aside>
</div>
<div style="position:relative;width:500px;height:120px">
  <aside id="nav-overlay" data-files-navigator="pane3" data-files-navigator-mode="overlay"
    style="--files-navigator-width:260px;position:absolute;top:8px;right:8px;bottom:8px"></aside>
</div>
<div style="position:relative;width:400px;height:120px">
  <aside id="nav-overlay-narrow" data-files-navigator="pane4" data-files-navigator-mode="overlay"
    style="--files-navigator-width:260px;position:absolute;top:8px;right:8px;bottom:8px"></aside>
</div>
<!-- 会话面板的限高与叠放:滚动口 924px、输入框座位 130px(测量时再改成 400px)。
     上游:924 − 130 − 24 = 770px,改大输入框后 924 − 400 − 24 = 500px。
     插件:两种输入框高度下都是 924 − 24 = 900px;承载面板的侧边层抬到 z-index 10,
     里面没有停靠面板的侧边层不受影响(仍是 9)。 -->
<div id="sp-scroller" style="--dsh-conversation-viewport-height:924px">
  <div id="sp-aside" data-chat-aside>
    <aside id="sp-panel" class="${panel.hash}_panel" data-session-panel="docked" style="position:absolute"></aside>
  </div>
  <div id="sp-aside-empty" data-chat-aside></div>
</div>
<!-- 正文限宽:100vw 由 Emulation 固定成 1600 / 1023 / 800 / 768 / 767 / 700 / 430 / 390 / 360,
     内容盒宽度 width 模拟滚动口 V;DOM 使用真实 ConversationRoot/ChatView/InputBar 类名与
     结构(.scroll > .column[data-chat-flow]、InputBar .root > .card),宽度由真实模块 CSS 决定:
     正文列取 max-width --dsh-chat-content-width、.scroll 左右内边距 = clearance + 16px,
     输入卡在 .root 的 clearance 内边距里取 card-max-width。探针桩读同一组变量。 -->
<div data-slot="main.conversation">
  <div id="layout-content" class="${widthRules.conv.hash}_body" data-conversation-content
    data-conversation-variant="main"
    style="--dsh-conversation-column-width:1600px;--dsh-conversation-viewport-width:1313px;width:1313px">
    <div data-conversation-scroll>
      <div class="${widthRules.chat.hash}_frame">
        <div class="${widthRules.chat.hash}_root">
          <div id="layout-scroll" class="${widthRules.chat.hash}_scroll">
            <div id="layout-column" class="${widthRules.chat.hash}_column" data-chat-flow="">
              <!-- 过程组 body 也直接包着 child data-chat-flow;插件选择器不得给它的 padding 加宽。 -->
              <div id="layout-group-body" data-step-process-body>
                <div class="FakeGrp_content" data-chat-flow=""></div>
              </div>
              ${tailFixture}
            </div>
          </div>
        </div>
      </div>
      <div id="layout-composer" class="${inputHash}_root">
        <div id="layout-card" class="${inputHash}_card">
          <!-- InputBar 编辑器自己的 .scroll 也在滚动口内;插件选择器不得误伤它的 padding。 -->
          <div id="layout-input-scroll" class="${inputHash}_scroll">
            <div class="${inputHash}_input">draft text</div>
          </div>
          <!-- 真实 InputBar 工具行结构:左 .tools(attach + .modes(权限 / 计划) + 左插槽),
               右 .trailing(.standardControls(空右插槽 + 模型) + .activity(语音) + 发送)。
               手机竖屏轮次按钮通过 conversation.input.left 槽位进入 .tools(权限 / 计划之后、
               预设 / 模型之前),宿主 span[data-turn-controls-seat] 默认 display:contents,按钮根由
               测量脚本临时挂入;同槽位预设项排在 turn 项之后(order 0 对 -10,无 data-turn-step),
               开启时克隆 #preset-chip-template 的 AgentPresetComposerSeat 真实结构。
               .row 是 container query 容器,ModelSelect 折叠由 data-model-compact 驱动。
               基线与上游默认输入栏一致:计划模式关闭(plan 槽位为空,开启时由测量脚本克隆
               #plan-chip-template 的 PlanModeControl 真实结构)、预设关闭(input.left 内预设项为空)。 -->
          <div id="input-row" class="${inputHash}_row">
            <div id="input-tools" class="${inputHash}_tools">
              <button id="input-add" type="button" class="${inputHash}_add" aria-label="命令"><svg width="14" height="14"></svg></button>
              <div id="input-modes" class="${inputHash}_modes">
                <div data-slot="conversation.input.permission" style="display:contents">
                  <div data-plugin="dsh-client-ui-permission-presets" data-slot-item="" style="display:contents">
                    <button id="input-permission" type="button" class="${inputRules.classes.perm.trigger}" aria-label="权限模式" title="权限">
                      <span class="${inputRules.classes.perm.triggerIcon}" aria-hidden="true"><svg width="16" height="16"></svg></span>
                      <span class="${inputRules.classes.perm.triggerLabel}">读写</span>
                      <span class="${inputRules.classes.perm.chevron}" aria-hidden="true"><svg width="14" height="14"></svg></span>
                    </button>
                  </div>
                </div>
                <div data-slot="conversation.input.plan" style="display:contents">
                  <div id="input-plan-slot" data-plugin="dsh-client-ui-plan" data-slot-item="" style="display:contents"></div>
                </div>
              </div>
              <div data-slot="conversation.input.left" style="display:contents">
                <div data-plugin="dsh-conversation-reading-aids" data-slot-item="" style="display:contents">
                  <span id="turn-seat" data-turn-controls-seat="" style="display:contents"></span>
                </div>
                <div id="input-preset-slot" data-plugin="dsh-client-ui-agent-preset" data-slot-item="" style="display:contents"></div>
              </div>
            </div>
            <div id="input-trailing" class="${inputHash}_trailing">
              <div id="input-standard-controls" class="${inputHash}_standardControls">
                <div data-slot="conversation.input.right" style="display:contents"></div>
                <div class="${inputHash}_model">
                  <div data-slot="conversation.input.model" style="display:contents">
                    <div data-plugin="dsh-client-ui-model-selection" data-slot-item="" style="display:contents">
                      <div class="${inputRules.classes.model.root}">
                        <button id="input-model" type="button" class="${inputRules.classes.model.trigger}" aria-label="模型">
                          <span class="${inputRules.classes.model.triggerIcon}"><svg width="16" height="16"></svg></span>
                          <span class="${inputRules.classes.model.triggerLabel}">DeepSeek V4 Pro</span>
                          <span class="${inputRules.classes.model.triggerCaption}">High</span>
                          <svg class="${inputRules.classes.model.chevron}" width="14" height="14" viewBox="0 0 14 14"></svg>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <div id="input-activity" class="${inputHash}_activity">
                <div data-slot="conversation.input.activity" style="display:contents">
                  <div data-plugin="dsh-experimental-client-ui-voice-input" data-slot-item="" style="display:contents">
                    <span class="${inputRules.classes.voice.triggerAnchor}">
                      <button id="input-voice" type="button" class="${inputRules.classes.button.button} ${inputRules.classes.button.ghost} ${inputRules.classes.button.sm} ${inputRules.classes.voice.trigger}" aria-label="语音输入"><svg width="18" height="18"></svg></button>
                    </span>
                  </div>
                </div>
              </div>
              <button id="input-send" type="button" class="${inputHash}_primary" aria-label="发送"><svg width="16" height="16"></svg></button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div id="layout-probe"></div>
  </div>
</div>
<!-- PlanModeControl 计划开启状态的真实结构(上游 PlanChip 仅在计划激活时渲染):
     .wrap > button.chip[aria-label][title](span.glyph > 两个 14px SVG + 直接文本节点 t('chip.label'))
     + 可选的 .error 退出失败文案。计划关闭时整棵子树不渲染;测量脚本按需克隆到 #input-plan-slot。 -->
<template id="plan-chip-template"><span class="${inputRules.classes.plan.wrap}"><button id="input-plan-chip" data-plan-chip type="button" class="${inputRules.classes.plan.chip}" aria-label="计划模式已开启，按下关闭" title="计划模式已开启 — 点击关闭（/plan off）"><span class="${inputRules.classes.plan.glyph}" aria-hidden="true"><svg class="${inputRules.classes.plan.restGlyph}" width="14" height="14" viewBox="0 0 14 14"></svg><svg class="${inputRules.classes.plan.hoverGlyph}" width="14" height="14" viewBox="0 0 14 14"></svg></span>计划</button><span id="input-plan-error" class="${inputRules.classes.plan.error}" role="status" title="退出计划模式失败" hidden>退出计划模式失败</span></span></template>
<!-- AgentPresetComposerSeat 预设开启状态的真实结构(上游 PresetPicker 仅在预设可选时渲染):
     button.seat[aria-haspopup=menu][aria-expanded][aria-label][title] > 16px seatIcon SVG + span.seatLabel
     + 14px chevron SVG;不带 data-turn-step(居中条件据此区分轮次按钮与预设等左槽位按钮)。
     .seatLabel 在 .row 容器 ≤620px 时被上游 CSS 裁成 1px 绝对定位(不再占位)。 -->
<template id="preset-chip-template"><button id="input-preset" type="button" class="${inputRules.classes.preset.seat}" aria-haspopup="menu" aria-expanded="false" aria-label="智能体预设 通用" title="切换智能体预设"><svg class="${inputRules.classes.preset.seatIcon}" width="16" height="16" viewBox="0 0 16 16"></svg><span class="${inputRules.classes.preset.seatLabel}">通用</span><svg class="${inputRules.classes.preset.chevron}" width="14" height="14" viewBox="0 0 14 14"></svg></button></template>
<!-- embedded 侧边对话(不在 main.conversation 槽位,data-conversation-variant="embedded"):
     手机竖屏规则不得把它的 .scroll 左右内边距改成 8px(embedded 上游 clearance 8 + 16 = 24px);
     另挂一份真实 InputBar 工具行,宿主在 conversation.input.left 内空置,用于验证居中 / 收紧规则
     限定 main.conversation,不命中 embedded(计划关闭行高 44,计划开启计划芯片仍完整文字)。 -->
<div data-slot="rightbar">
  <div id="embedded-content" class="${widthRules.conv.hash}_body ${widthRules.conv.hash}_embeddedBody"
    data-conversation-content data-conversation-variant="embedded"
    style="--dsh-conversation-column-width:390px;--dsh-conversation-viewport-width:383px;width:383px">
    <div data-conversation-scroll>
      <div class="${widthRules.chat.hash}_frame">
        <div class="${widthRules.chat.hash}_root">
          <div id="embedded-scroll" class="${widthRules.chat.hash}_scroll">
            <div class="${widthRules.chat.hash}_column" data-chat-flow="" style="height:4px"></div>
          </div>
        </div>
      </div>
    </div>
    <div id="embedded-input-root" class="${inputHash}_root">
      <div id="embedded-card" class="${inputHash}_card">
        <div id="embedded-input-row" class="${inputHash}_row">
          <div id="embedded-input-tools" class="${inputHash}_tools">
            <button id="embedded-add" type="button" class="${inputHash}_add" aria-label="命令"><svg width="14" height="14"></svg></button>
            <div id="embedded-modes" class="${inputHash}_modes">
              <div data-slot="conversation.input.permission" style="display:contents">
                <div data-plugin="dsh-client-ui-permission-presets" data-slot-item="" style="display:contents">
                  <button id="embedded-permission" type="button" class="${inputRules.classes.perm.trigger}" aria-label="权限模式" title="权限">
                    <span class="${inputRules.classes.perm.triggerIcon}" aria-hidden="true"><svg width="16" height="16"></svg></span>
                    <span class="${inputRules.classes.perm.triggerLabel}">读写</span>
                    <span class="${inputRules.classes.perm.chevron}" aria-hidden="true"><svg width="14" height="14"></svg></span>
                  </button>
                </div>
              </div>
              <div data-slot="conversation.input.plan" style="display:contents">
                <div id="embedded-plan-slot" data-plugin="dsh-client-ui-plan" data-slot-item="" style="display:contents"></div>
              </div>
            </div>
            <div data-slot="conversation.input.left" style="display:contents">
              <div data-plugin="dsh-conversation-reading-aids" data-slot-item="" style="display:contents">
                <span id="embedded-turn-seat" data-turn-controls-seat="" style="display:contents"></span>
              </div>
            </div>
          </div>
          <div id="embedded-trailing" class="${inputHash}_trailing">
            <div id="embedded-standard-controls" class="${inputHash}_standardControls">
              <div data-slot="conversation.input.right" style="display:contents"></div>
              <div class="${inputHash}_model">
                <div data-slot="conversation.input.model" style="display:contents">
                  <div data-plugin="dsh-client-ui-model-selection" data-slot-item="" style="display:contents">
                    <div class="${inputRules.classes.model.root}">
                      <button id="embedded-model" type="button" class="${inputRules.classes.model.trigger}" aria-label="模型">
                        <span class="${inputRules.classes.model.triggerIcon}"><svg width="16" height="16"></svg></span>
                        <span class="${inputRules.classes.model.triggerLabel}">DeepSeek V4 Pro</span>
                        <span class="${inputRules.classes.model.triggerCaption}">High</span>
                        <svg class="${inputRules.classes.model.chevron}" width="14" height="14" viewBox="0 0 14 14"></svg>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div class="${inputHash}_activity">
              <div data-slot="conversation.input.activity" style="display:contents">
                <div data-plugin="dsh-experimental-client-ui-voice-input" data-slot-item="" style="display:contents">
                  <span class="${inputRules.classes.voice.triggerAnchor}">
                    <button id="embedded-voice" type="button" class="${inputRules.classes.button.button} ${inputRules.classes.button.ghost} ${inputRules.classes.button.sm} ${inputRules.classes.voice.trigger}" aria-label="语音输入"><svg width="18" height="18"></svg></button>
                  </span>
                </div>
              </div>
            </div>
            <button id="embedded-send" type="button" class="${inputHash}_primary" aria-label="发送"><svg width="16" height="16"></svg></button>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
<!-- 左栏收起按钮:宽窗口展开态隐藏(插件禁用时是按钮默认的 inline-block),窄窗口展开态保留;
     收起状态的图标轨道在两种宽度下都保留按钮。 -->
<button id="sb-toggle" data-sidebar-toggle></button>
<div data-sidebar-collapsed><button id="sb-toggle-rail" data-sidebar-toggle></button></div>
<!-- 手机端(<768):会话面板开关重新出现(桌面隐藏),开始页的 forge「新建工作树」芯片隐藏。 -->
<button id="panel-toggle" data-session-panel-toggle></button>
<span id="forge-worktree" data-forge-worktree></span>
</body></html>`

  const dir = mkdtempSync(join(tmpdir(), 'dsh-cascade-fixture-'))
  const fixturePath = join(dir, 'index.html')
  writeFileSync(fixturePath, fixture)

  const chrome = await launchChrome(chromePath)
  try {
    await chrome.send('Page.enable')
    // 正文限宽用 100vw 计算:固定成 1600,让最大宽度可断言(1600 − 280 − 348 − 52 − 5 − 2 = 913)。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
    const loaded = chrome.once('Page.loadEventFired')
    await chrome.send('Page.navigate', { url: pathToFileURL(fixturePath).href })
    await Promise.race([
      loaded,
      new Promise((_, reject) => setTimeout(() => reject(new Error('fixture 页面 10s 内未加载完成')), 10000)),
    ])

    const evaluatePage = async (expression, label) => {
      const result = await chrome.send('Runtime.evaluate', { expression, returnByValue: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? `${label} 抛错`)
      return result.result.value
    }
    const mountInputTurnControls = async () => {
      const result = await evaluatePage(INPUT_TURN_MOUNT, '挂载手机竖屏轮次按钮')
      if (result.mounted !== true) throw new Error('手机竖屏轮次按钮未挂载')
      return result
    }
    const unmountInputTurnControls = async () => {
      const result = await evaluatePage(INPUT_TURN_UNMOUNT, '卸下手机竖屏轮次按钮')
      if (result.seatChildren !== 0) throw new Error('手机竖屏轮次按钮未正确卸下')
      return result
    }
    const measureInputBar = () => evaluatePage(INPUT_BAR_MEASURE, 'InputBar 工具行测量')
    const setPlanMode = async (enabled) => {
      const result = await evaluatePage(INPUT_PLAN_SET(enabled), '切换计划模式')
      if (result.ok !== true || result.active !== enabled) throw new Error('计划模式切换失败:' + JSON.stringify(result))
      return result
    }
    const setPlanError = async (visible) => {
      const result = await evaluatePage(INPUT_PLAN_ERROR_SET(visible), '切换计划错误文案')
      if (result.present !== true) throw new Error('计划错误文案夹具缺失')
      return result
    }
    const setPreset = async (enabled) => {
      const result = await evaluatePage(INPUT_PRESET_SET(enabled), '切换智能体预设芯片')
      if (result.ok !== true || result.active !== enabled) throw new Error('预设芯片切换失败:' + JSON.stringify(result))
      return result
    }
    const setEmbeddedPlan = async (enabled) => {
      const result = await evaluatePage(EMBEDDED_PLAN_SET(enabled), '切换 embedded 计划芯片')
      if (result.ok !== true || result.active !== enabled) throw new Error('embedded 计划芯片切换失败:' + JSON.stringify(result))
      return result
    }
    const measureEmbeddedInput = () => evaluatePage(EMBEDDED_INPUT_MEASURE, 'embedded InputBar 工具行测量')

    /** 桌面 / 细指针 / 平板等「非手机竖屏」状态:宿主保持空置、零布局,不改变输入栏宽度。 */
    const checkEmptyInputSeat = (prefix, bar, expectedRowWidth) => {
      check(prefix + ':空宿主 display:contents 且尺寸为 0', [bar.seat.display, bar.seat.w, bar.seat.h], ['contents', 0, 0])
      check(prefix + ':空宿主内没有轮次按钮根(不出现按钮)', [bar.seat.children, bar.seat.hasTurn, bar.turn], [0, false, null])
      check(prefix + ':宿主在 conversation.input.left 槽位内(.tools 内 .modes 之后、模型之前)',
        [bar.seat.inLeftSlot, bar.seat.inRightSlot, bar.seat.inTools, bar.seat.parentIsItem, bar.slot.leftParentIsTools, bar.slot.leftAfterModes, bar.slot.beforeModelSlot, bar.slot.rightSlotEmpty],
        [true, false, true, true, true, true, true, true])
      check(prefix + ':临时移除空宿主不改变输入栏宽度(0px)', bar.seat.emptySeatWidthDelta, 0)
      check(prefix + ':输入栏行宽保持 ' + expectedRowWidth + 'px 且无横向溢出',
        [bar.row.w, bar.card.w, bar.row.w === bar.card.w, bar.row.overflow, bar.card.overflow],
        [expectedRowWidth, expectedRowWidth, true, false, false])
      check(prefix + ':_row 居中规则不命中(tools 不伸缩、无按钮)',
        [bar.tools.flexGrow, bar.tools.flexShrink, bar.tools.flexBasis, bar.turn, bar.preset],
        ['0', '1', 'auto', null, null])
    }

    /** 手机竖屏居中态(计划关闭且无预设)各宽度的实测基线:按钮组在权限 / 计划右缘到模型左缘的空档居中。 */
    const phoneCenterCases = {
      320: { rowWidth: 297, available: 281, rowHeight: 40, compact: true, modelW: 34, modelIcon: 14, modelChevron: 12, permW: 34, permIcon: 14, permChevron: 12, addW: 28, sendW: 28, voiceW: 24, size: 20, gap: 2, turnWidth: 64, toolsW: 167, trailingW: 102, transform: 'matrix(1, 0, 0, 1, 2, 0)', gaps: ['12px', '8px', '8px', '8px', '12px'], turnX: 108.5, modelX: 195, voiceX: 237, sendX: 269 },
      360: { rowWidth: 337, available: 321, rowHeight: 44, compact: true, modelW: 46, modelIcon: 16, modelChevron: 14, permW: 50, permIcon: 16, permChevron: 14, addW: 32, sendW: 32, voiceW: 28, size: 22, gap: 4, turnWidth: 74, toolsW: 187, trailingW: 122, transform: 'matrix(1, 0, 0, 1, 2, 0)', gaps: ['12px', '8px', '8px', '8px', '12px'], turnX: 123.5, modelX: 215, voiceX: 269, sendX: 305 },
      390: { rowWidth: 367, available: 351, rowHeight: 44, compact: true, modelW: 46, modelIcon: 16, modelChevron: 14, permW: 50, permIcon: 16, permChevron: 14, addW: 32, sendW: 32, voiceW: 28, size: 24, gap: 10, turnWidth: 92, toolsW: 217, trailingW: 122, transform: 'matrix(1, 0, 0, 1, 2, 0)', gaps: ['12px', '8px', '8px', '8px', '12px'], turnX: 129.5, modelX: 245, voiceX: 299, sendX: 335 },
      430: { rowWidth: 407, available: 391, rowHeight: 44, compact: true, modelW: 46, modelIcon: 16, modelChevron: 14, permW: 50, permIcon: 16, permChevron: 14, addW: 32, sendW: 32, voiceW: 28, size: 24, gap: 10, turnWidth: 92, toolsW: 257, trailingW: 122, transform: 'matrix(1, 0, 0, 1, 2, 0)', gaps: ['12px', '8px', '8px', '8px', '12px'], turnX: 149.5, modelX: 285, voiceX: 339, sendX: 375 },
      700: { rowWidth: 677, available: 661, rowHeight: 44, compact: false, modelW: 164.83, modelIcon: 0, modelChevron: 14, permW: 80.02, permIcon: 16, permChevron: 14, addW: 32, sendW: 32, voiceW: 28, size: 24, gap: 10, turnWidth: 92, toolsW: 400.17, trailingW: 248.83, transform: 'none', gaps: ['12px', '12px', '12px', '12px', '12px'], turnX: 238.09, modelX: 428.17, voiceX: 605, sendX: 645 },
      767: { rowWidth: 712, available: 696, rowHeight: 44, compact: false, modelW: 164.83, modelIcon: 0, modelChevron: 14, permW: 80.02, permIcon: 16, permChevron: 14, addW: 32, sendW: 32, voiceW: 28, size: 24, gap: 10, turnWidth: 92, toolsW: 435.17, trailingW: 248.83, transform: 'none', gaps: ['12px', '12px', '12px', '12px', '12px'], turnX: 271.59, modelX: 479.17, voiceX: 656, sendX: 696 },
    }

    /** 手机竖屏居中态:DOM 在左槽位(.tools 内权限 / 计划之后、预设 / 模型之前),flex 空档居中。 */
    const checkPhoneCenterState = (width, bar, prefix = '手机竖屏居中(' + width + 'px)') => {
      const expected = phoneCenterCases[width]
      if (expected === undefined) throw new Error('未配置手机竖屏居中态断言:' + width + 'px')
      check(prefix + ':轨道整条不可见', bar.railVisibility, 'hidden')
      check(prefix + ':按钮根在文档流(position:static、非 sticky)',
        [bar.turn.position, bar.turn.top, bar.turn.display, bar.turn.pointerEvents],
        ['static', 'auto', 'flex', 'auto'])
      check(prefix + ':stack 横排 static、transform:none',
        [bar.turn.stack.position, bar.turn.stack.flexDirection, bar.turn.stack.transform, bar.turn.stack.left, bar.turn.stack.top],
        ['static', 'row', 'none', 'auto', 'auto'])
      check(prefix + ':宿主 display:contents 且零尺寸、内含按钮根',
        [bar.seat.display, bar.seat.w, bar.seat.h, bar.seat.children, bar.seat.hasTurn, bar.seat.inLeftSlot, bar.seat.inRightSlot, bar.seat.inTools, bar.seat.parentIsItem, bar.slot.leftParentIsTools, bar.slot.leftAfterModes, bar.slot.rightSlotEmpty, bar.slot.beforeModelSlot],
        ['contents', 0, 0, 1, true, true, false, true, true, true, true, true, true])
      check(prefix + ':按钮顺序与 DOM 位置(权限 / 计划之后、预设 / 模型之前,无预设)',
        [bar.turn.buttons.map(button => button.step), bar.order.afterPermission, bar.order.afterPlan, bar.order.beforeModel, bar.order.beforePreset, bar.order.afterPlanButton, bar.preset],
        [['previous', 'collapse', 'next'], true, true, true, null, null, null])
      check(prefix + ':按钮 ' + expected.size + '×' + expected.size + '、圆角 6px、图标 16px',
        bar.turn.buttons.every(button => button.w === expected.size && button.h === expected.size && button.radius === '6px' && button.iconW === 16 && button.iconH === 16),
        true)
      const gaps = bar.turn.buttons.slice(1).map((button, index) => Math.round(button.x - (bar.turn.buttons[index].x + bar.turn.buttons[index].w)))
      check(prefix + ':按钮间距 ' + expected.gap + 'px(行内容宽 ' + bar.row.available + 'px ' + (bar.row.available <= 345 ? '命中' : '未命中') + ' 345px 容器查询)',
        [gaps, bar.turn.stack.gap, bar.turn.buttons[0].w],
        [[expected.gap, expected.gap], expected.gap + 'px', expected.size])
      check(prefix + ':三按钮横排总宽 ' + expected.turnWidth + 'px',
        [Math.round(bar.turn.w), Math.round(bar.turn.h)],
        [expected.turnWidth, expected.size])
      check(prefix + ':输入栏行宽 ' + expected.rowWidth + 'px、内容宽 ' + expected.available + 'px、行高 ' + expected.rowHeight + 'px 单行',
        [bar.row.w, bar.card.w, bar.row.available, bar.row.h, bar.sameLine],
        [expected.rowWidth, expected.rowWidth, expected.available, expected.rowHeight, true])
      check(prefix + ':tools flex:1 1 auto / min-width:0 占满剩余宽度',
        [bar.tools.flexGrow, bar.tools.flexShrink, bar.tools.flexBasis, bar.tools.minWidth, bar.tools.w, bar.trailing.w],
        ['1', '1', 'auto', '0px', expected.toolsW, expected.trailingW])
      check(prefix + ':按钮根 margin-inline:auto(左右自动边距相等且非零)',
        [bar.turn.marginLeft === bar.turn.marginRight, parseFloat(bar.turn.marginLeft) > 0],
        [true, true])
      check(prefix + (width <= 560 ? ':≤560px 居中态 translateX(2px)' : ':>560px 居中态无平移'),
        bar.turn.transform, expected.transform)
      check(prefix + ':按钮组中心与权限 / 计划右缘到模型左缘的空档中线一致(误差≤0.05px)',
        [bar.center !== null, Math.abs(bar.center.error) <= 0.05, Math.abs(bar.center.center - bar.center.mid) <= 0.05],
        [true, true, true])
      check(prefix + ':按钮位于权限 / 计划右缘与模型左缘之间',
        [bar.turn.x > bar.center.leftEdge, bar.turn.right < bar.center.modelLeft, bar.perm.right < bar.turn.x, bar.turn.right < bar.model.x],
        [true, true, true, true])
      check(prefix + ':行 / 工具组 / 尾部组 / 卡片无横向溢出',
        [bar.row.overflow, bar.tools.overflow, bar.trailing.overflow, bar.card.overflow],
        [false, false, false, false])
      check(prefix + ':按钮与权限 / 计划 / 模型 / 语音 / 发送都不重叠',
        [bar.overlaps.perm, bar.overlaps.plan, bar.overlaps.model, bar.overlaps.voice, bar.overlaps.send, bar.overlaps.pairs],
        [false, false, false, false, false, []])
      check(prefix + ':模型选择器 compact=' + expected.compact + ' 宽 ' + expected.modelW + 'px',
        [bar.row.compact, bar.model.labelDisplay, bar.model.w],
        [expected.compact, expected.compact ? 'none' : 'block', expected.modelW])
      check(prefix + ':行 / 工具组 / 尾部组 / standardControls 间距(计划关闭保持上游 12 / 8 或 12 / 12)',
        [bar.gaps.row, bar.gaps.tools, bar.gaps.modes, bar.gaps.trailing, bar.gaps.standardControls],
        expected.gaps)
      check(prefix + ':控件尺寸符合居中态基线',
        [bar.add.w, bar.send.w, bar.voice.w, bar.perm.w, bar.perm.iconW, bar.perm.chevronW, bar.model.iconW, bar.model.chevronW],
        [expected.addW, expected.sendW, expected.voiceW, expected.permW, expected.permIcon, expected.permChevron, expected.modelIcon, expected.modelChevron])
      check(prefix + ':按钮根 / 模型 / 语音 / 发送的 x 位置',
        [bar.turn.x, bar.model.x, bar.voice.x, bar.send.x],
        [expected.turnX, expected.modelX, expected.voiceX, expected.sendX])
      check(prefix + ':尾部控件保持在卡片内', bar.send.right <= bar.card.right + 0.5, true)
    }

    /** 手机竖屏计划开启的实测基线(真实 PlanModeControl + Button CSS;320px 命中 @container 300px 窄档)。 */
    const planOnCases = {
      320: { rowWidth: 297, available: 281, rowHeight: 40, turnSize: 20, turnGap: 2, turnWidth: 64, turnX: 118, modelX: 203, voiceX: 241, sendX: 269, planX: 86, toolsW: 166, modesW: 66, trailingW: 94, standardW: 34, addW: 28, sendW: 28, voiceW: 24, permW: 34, modelW: 34, permIcon: 14, permChevron: 12, modelIcon: 14, modelChevron: 12, permGap: '2px', modelGap: '2px', permPadding: ['0px', '2px', '0px', '4px'], modelPadding: ['0px', '2px', '0px', '4px'] },
      360: { rowWidth: 337, available: 321, rowHeight: 44, turnSize: 22, turnGap: 4, turnWidth: 74, turnX: 138, modelX: 223, voiceX: 273, sendX: 305, planX: 106, toolsW: 196, modesW: 82, trailingW: 114, standardW: 46, addW: 32, sendW: 32, voiceW: 28, permW: 50, modelW: 46, permIcon: 16, permChevron: 14, modelIcon: 16, modelChevron: 14, permGap: '4px', modelGap: '4px', permPadding: ['0px', '4px', '0px', '12px'], modelPadding: ['0px', '4px', '0px', '8px'] },
      390: { rowWidth: 367, available: 351, rowHeight: 44, turnSize: 24, turnGap: 10, turnWidth: 92, turnX: 138, modelX: 253, voiceX: 303, sendX: 335, planX: 106, toolsW: 214, modesW: 82, trailingW: 114, standardW: 46, addW: 32, sendW: 32, voiceW: 28, permW: 50, modelW: 46, permIcon: 16, permChevron: 14, modelIcon: 16, modelChevron: 14, permGap: '4px', modelGap: '4px', permPadding: ['0px', '4px', '0px', '12px'], modelPadding: ['0px', '4px', '0px', '8px'] },
      430: { rowWidth: 407, available: 391, rowHeight: 44, turnSize: 24, turnGap: 10, turnWidth: 92, turnX: 138, modelX: 293, voiceX: 343, sendX: 375, planX: 106, toolsW: 214, modesW: 82, trailingW: 114, standardW: 46, addW: 32, sendW: 32, voiceW: 28, permW: 50, modelW: 46, permIcon: 16, permChevron: 14, modelIcon: 16, modelChevron: 14, permGap: '4px', modelGap: '4px', permPadding: ['0px', '4px', '0px', '12px'], modelPadding: ['0px', '4px', '0px', '8px'] },
    }

    /** 让位态公共断言:计划芯片或预设出现,居中条件不命中,按钮回左槽位原位 static。 */
    const checkYieldRoot = (prefix, bar) => {
      check(prefix + ':让位回左槽位原位 static(权限 / 计划之后、预设 / 模型之前)',
        [bar.turn.position, bar.turn.top, bar.turn.display, bar.turn.marginLeft, bar.turn.marginRight, bar.turn.transform, bar.turn.stack.position, bar.turn.stack.flexDirection, bar.turn.stack.transform, bar.turn.stack.left, bar.turn.stack.top, bar.seat.inLeftSlot, bar.slot.leftParentIsTools, bar.slot.leftAfterModes, bar.slot.beforeModelSlot],
        ['static', 'auto', 'flex', '0px', '0px', 'none', 'static', 'row', 'none', 'auto', 'auto', true, true, true, true])
      check(prefix + ':居中态规则不命中(tools 不伸缩、无 auto margin / 无平移)',
        [bar.tools.flexGrow, bar.tools.flexShrink, bar.tools.flexBasis, bar.tools.minWidth, bar.turn.marginLeft, bar.turn.marginRight, bar.turn.transform],
        ['0', '1', 'auto', '0px', '0px', '0px', 'none'])
    }

    /** 手机竖屏计划开启:计划芯片仅图标 + 行 / 组收紧 + 320px 窄档,整行单行且无重叠 / 溢出。 */
    const checkPlanOnPhone = (width, bar) => {
      const expected = planOnCases[width]
      if (expected === undefined) throw new Error('未配置计划开启断言:' + width + 'px')
      const prefix = '手机竖屏计划开启(' + width + 'px)'
      checkYieldRoot(prefix, bar)
      check(prefix + ':计划芯片 28×28、font-size 0 / line-height 0 / gap 0 / padding 0、文字零宽不可见',
        [bar.plan.w, bar.plan.h, bar.plan.width, bar.plan.height, bar.plan.fontSize, bar.plan.lineHeight, bar.plan.gap, bar.plan.padding, bar.plan.textWidth, bar.plan.textHeight],
        [28, 28, '28px', '28px', '0px', '0px', '0px', ['0px', '0px', '0px', '0px'], 0, 0])
      check(prefix + ':计划芯片 14px 图标居中、默认只显示 restGlyph',
        [bar.plan.glyph.w, bar.plan.glyph.h, bar.plan.restGlyph.w, bar.plan.restGlyph.h, bar.plan.iconOffset, bar.plan.restDisplay, bar.plan.hoverDisplay],
        [14, 14, 14, 14, [0, 0], 'block', 'none'])
      check(prefix + ':计划芯片 aria-label / title / 文案 / type / 点击能力保留',
        [bar.plan.ariaLabel, bar.plan.title, bar.plan.text, bar.plan.type, bar.plan.disabled, bar.plan.pointerEvents],
        ['计划模式已开启，按下关闭', '计划模式已开启 — 点击关闭（/plan off）', '计划', 'button', false, 'auto'])
      check(prefix + ':行单行 ' + expected.rowHeight + 'px、行 / 组间距收紧为 6 / 4 / 4 / 4 / 4',
        [bar.row.w, bar.row.h, bar.sameLine, bar.gaps.row, bar.gaps.tools, bar.gaps.modes, bar.gaps.trailing, bar.gaps.standardControls],
        [expected.rowWidth, expected.rowHeight, true, '6px', '4px', '4px', '4px', '4px'])
      check(prefix + ':输入栏行内容宽与各组件宽度符合实测',
        [bar.row.available, bar.tools.w, bar.modes.w, bar.trailing.w, bar.standardControls.w],
        [expected.available, expected.toolsW, expected.modesW, expected.trailingW, expected.standardW])
      check(prefix + ':输入栏行 / 工具组 / modes / 尾部组 / 卡片无横向溢出',
        [bar.row.overflow, bar.tools.overflow, bar.modes.overflow, bar.trailing.overflow, bar.card.overflow],
        [false, false, false, false, false])
      check(prefix + ':add / send / 语音 / 权限 / 模型尺寸',
        [bar.add.w, bar.add.h, bar.send.w, bar.send.h, bar.voice.w, bar.voice.h, bar.perm.w, bar.model.w],
        [expected.addW, expected.addW, expected.sendW, expected.sendW, expected.voiceW, expected.voiceW, expected.permW, expected.modelW])
      check(prefix + ':权限 / 模型间距 / padding / 图标 / 箭头尺寸',
        [bar.perm.gap, bar.perm.padding, bar.perm.iconW, bar.perm.chevronW, bar.model.gap, bar.model.padding, bar.model.iconW, bar.model.chevronW],
        [expected.permGap, expected.permPadding, expected.permIcon, expected.permChevron, expected.modelGap, expected.modelPadding, expected.modelIcon, expected.modelChevron])
      check(prefix + ':模型折叠为仅图标宽 ' + expected.modelW + 'px、权限标签隐藏',
        [bar.row.compact, bar.model.w, bar.model.labelDisplay, bar.perm.labelDisplay],
        [true, expected.modelW, 'none', 'none'])
      check(prefix + ':计划 / 轮次 / 模型 / 语音 / 发送的 x 位置与 DOM 顺序',
        [bar.plan.x, bar.turn.x, bar.model.x, bar.voice.x, bar.send.x, bar.order.afterPermission, bar.order.afterPlan, bar.order.afterPlanButton, bar.order.beforeModel, bar.order.beforePreset, bar.seat.inLeftSlot, bar.slot.beforeModelSlot],
        [expected.planX, expected.turnX, expected.modelX, expected.voiceX, expected.sendX, true, true, true, true, null, true, true])
      const turnButtonXs = [expected.turnX, expected.turnX + expected.turnSize + expected.turnGap, expected.turnX + 2 * (expected.turnSize + expected.turnGap)]
      check(prefix + ':三枚轮次按钮 ' + expected.turnSize + 'px / 间距 ' + expected.turnGap + 'px / 图标 16px / 圆角 6px',
        [bar.turn.buttons.map(button => button.x), bar.turn.buttons.map(button => [button.step, button.w, button.h, button.radius, button.iconW, button.iconH]), bar.turn.stack.gap, Math.round(bar.turn.w)],
        [turnButtonXs, [['previous', expected.turnSize, expected.turnSize, '6px', 16, 16], ['collapse', expected.turnSize, expected.turnSize, '6px', 16, 16], ['next', expected.turnSize, expected.turnSize, '6px', 16, 16]], expected.turnGap + 'px', expected.turnWidth])
      check(prefix + ':轮次按钮仍在输入栏宿主内横排、无重叠',
        [bar.seat.display, bar.seat.children, bar.seat.hasTurn, bar.turn.position, bar.turn.stack.flexDirection, bar.turn.stack.transform, bar.overlaps.pairs],
        ['contents', 1, true, 'static', 'row', 'none', []])
    }

    /** 手机竖屏预设出现(让位态)的实测基线:turn 在预设之前、预设标签按上游容器查询裁剪。 */
    const presetOnCases = {
      320: { rowWidth: 297, available: 281, rowHeight: 80, sameLine: false, compact: true, modelW: 34, size: 20, gap: 2, turnWidth: 64, toolsW: 200, trailingW: 102, toolGap: '8px', turnX: 94, presetX: 166, presetW: 50, labelW: 1, labelPosition: 'absolute' },
      360: { rowWidth: 337, available: 321, rowHeight: 88, sameLine: false, compact: true, modelW: 46, size: 22, gap: 4, turnWidth: 74, toolsW: 230, trailingW: 122, toolGap: '8px', turnX: 114, presetX: 196, presetW: 50, labelW: 1, labelPosition: 'absolute' },
      390: { rowWidth: 367, available: 351, rowHeight: 88, sameLine: false, compact: true, modelW: 46, size: 24, gap: 10, turnWidth: 92, toolsW: 248, trailingW: 122, toolGap: '8px', turnX: 114, presetX: 214, presetW: 50, labelW: 1, labelPosition: 'absolute' },
      430: { rowWidth: 407, available: 391, rowHeight: 44, sameLine: true, compact: true, modelW: 46, size: 24, gap: 10, turnWidth: 92, toolsW: 248, trailingW: 122, toolGap: '8px', turnX: 114, presetX: 214, presetW: 50, labelW: 1, labelPosition: 'absolute' },
      700: { rowWidth: 677, available: 661, rowHeight: 44, sameLine: true, compact: false, modelW: 164.83, size: 24, gap: 10, turnWidth: 92, toolsW: 320.03, trailingW: 248.83, toolGap: '12px', turnX: 152.02, presetX: 256.02, presetW: 80.02, labelW: 26.02, labelPosition: 'static' },
      767: { rowWidth: 712, available: 696, rowHeight: 44, sameLine: true, compact: false, modelW: 164.83, size: 24, gap: 10, turnWidth: 92, toolsW: 320.03, trailingW: 248.83, toolGap: '12px', turnX: 168.02, presetX: 272.02, presetW: 80.02, labelW: 26.02, labelPosition: 'static' },
    }

    const checkPresetYield = (width, bar) => {
      const expected = presetOnCases[width]
      if (expected === undefined) throw new Error('未配置手机竖屏预设让位断言:' + width + 'px')
      const prefix = '手机竖屏预设让位(' + width + 'px)'
      checkYieldRoot(prefix, bar)
      check(prefix + ':预设芯片在 turn 之后、模型之前且不带 data-turn-step',
        [bar.preset !== null, bar.preset.hasTurnStep, bar.order.afterPermission, bar.order.afterPlan, bar.order.beforePreset, bar.order.afterPreset, bar.order.beforeModel, bar.order.presetBeforeModel, bar.seat.children, bar.slot.rightSlotEmpty],
        [true, false, true, true, true, false, true, true, 1, true])
      check(prefix + ':预设按钮保持上游结构(menu 触发器、aria / title、高 28、宽 ' + expected.presetW + 'px)',
        [bar.preset.ariaHasPopup, bar.preset.ariaExpanded, bar.preset.ariaLabel, bar.preset.title, bar.preset.height, bar.preset.w, bar.preset.h],
        ['menu', 'false', '智能体预设 通用', '切换智能体预设', '28px', expected.presetW, 28])
      check(prefix + ':预设标签按上游容器查询裁剪(≤620px 绝对定位 1px / >620px 显示文字)',
        [bar.preset.label !== null, bar.preset.label.position, bar.preset.label.w, bar.preset.label.text],
        [true, expected.labelPosition, expected.labelW, '通用'])
      check(prefix + ':输入栏行宽 / 行高 / 单行状态 ' + expected.rowHeight + 'px',
        [bar.row.w, bar.card.w, bar.row.available, bar.row.h, bar.sameLine],
        [expected.rowWidth, expected.rowWidth, expected.available, expected.rowHeight, expected.sameLine])
      check(prefix + ':tools 保持上游 flex(让位态不伸缩)、行 / 组间距保持 12 / ' + expected.toolGap,
        [bar.tools.flexGrow, bar.tools.flexShrink, bar.tools.flexBasis, bar.tools.w, bar.trailing.w, bar.gaps.row, bar.gaps.tools, bar.gaps.modes, bar.gaps.trailing],
        ['0', '1', 'auto', expected.toolsW, expected.trailingW, '12px', expected.toolGap, expected.toolGap, expected.toolGap])
      check(prefix + ':行 / 工具组 / 尾部组 / 卡片无横向溢出',
        [bar.row.overflow, bar.tools.overflow, bar.trailing.overflow, bar.card.overflow],
        [false, false, false, false])
      check(prefix + ':按钮与预设 / 权限 / 模型 / 语音 / 发送不重叠', bar.overlaps.pairs, [])
      check(prefix + ':模型选择器 compact=' + expected.compact + ' 宽 ' + expected.modelW + 'px',
        [bar.row.compact, bar.model.labelDisplay, bar.model.w],
        [expected.compact, expected.compact ? 'none' : 'block', expected.modelW])
      check(prefix + ':轮次按钮尺寸 / 间距与 turn / 预设 x 位置',
        [bar.turn.buttons[0].w, bar.turn.stack.gap, Math.round(bar.turn.w), bar.turn.x, bar.preset.x],
        [expected.size, expected.gap + 'px', expected.turnWidth, expected.turnX, expected.presetX])
      check(prefix + ':计划槽位仍不渲染计划芯片', [bar.planSlotPresent, bar.plan], [true, null])
    }

    /** 计划退出失败文案:不在 button 选择器范围内,保持 12px / 18px 且可见。 */
    const checkPlanError = (bar) => {
      const error = bar.plan.error
      check('计划错误文案:保持可见、字号 12px / 行高 18px(未被 font-size:0 规则误伤)',
        [error.hidden, error.display !== 'none', error.fontSize, error.lineHeight, error.text, error.w > 50],
        [false, true, '12px', '18px', '退出计划模式失败', true])
      check('计划错误文案:显示后计划芯片仍 28×28、无控件重叠、输入栏不横向溢出',
        [bar.plan.w, bar.plan.h, bar.overlaps.pairs, bar.row.overflow, bar.tools.overflow, bar.card.overflow],
        [28, 28, [], false, false, false])
    }

    /** 桌面 / 横屏 / 平板 / 细指针窄窗:计划开启仍显示图标 + 文字,且不触发手机竖屏间距 / 尺寸 / 仅图标规则。 */
    const checkWidePlanChip = (prefix, bar, expected) => {
      check(prefix + ':计划芯片保持图标 + 文字(明显宽于 28px,保留 13px / 20px / gap4 / padding 0 8px)',
        [bar.plan.w > 50, bar.plan.h, bar.plan.fontSize, bar.plan.lineHeight, bar.plan.gap, bar.plan.padding, bar.plan.textWidth > 20, bar.plan.text, bar.plan.ariaLabel, bar.plan.title, bar.plan.glyph.w, bar.plan.glyph.h],
        [true, 28, '13px', '20px', '4px', ['0px', '8px', '0px', '8px'], true, '计划', '计划模式已开启，按下关闭', '计划模式已开启 — 点击关闭（/plan off）', 14, 14])
      check(prefix + ':上游行 / 组间距未被手机竖屏计划规则改写',
        [bar.gaps.row, bar.gaps.tools, bar.gaps.modes, bar.gaps.trailing, bar.gaps.standardControls],
        ['12px', expected.groupGap, expected.groupGap, expected.groupGap, '12px'])
      check(prefix + ':输入栏行宽 / 行高 / 单行 / 模型不折叠 / 无溢出',
        [bar.row.w, bar.row.h, bar.sameLine, bar.row.compact, bar.row.overflow, bar.card.overflow],
        [expected.rowWidth, 44, true, false, false, false])
      check(prefix + ':权限 / 模型 / add / send / 语音保持上游尺寸与文字',
        [bar.perm.w, bar.perm.labelDisplay, bar.model.w, bar.model.labelDisplay, bar.add.w, bar.send.w, bar.voice.w],
        [80.02, 'block', 164.83, 'block', 32, 32, 28])
      check(prefix + ':无控件重叠、轮次宿主在 input.left 保持空置',
        [bar.overlaps.pairs, bar.seat.children, bar.seat.hasTurn, bar.seat.inLeftSlot, bar.turn, bar.preset],
        [[], 0, false, true, null, null])
    }
    const outcome = await chrome.send('Runtime.evaluate', { expression: MEASURE, returnByValue: true })
    if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '页面测量脚本抛错')
    const { withPlugin, upstreamOnly } = outcome.result.value

    console.log(`fixture:${rules.hash}_markdown(来源 ${rules.file});${tool.suffix} / ${tool.diffStat}(来源 ${tool.toolFile});${rail.hash}_frame(来源 ${rail.railFile});${right.hash}_panel(来源 ${right.rightFile});${sidebar.hash}_root(来源 ${sidebar.shellFile});${panel.hash}_panel(来源 ${panel.panelFile})`)
    // 对照组先证明这棵树真的会命中上游规则,否则下面的 14px 只是没被覆盖。
    check('上游单独作用:正文行内代码 = 0.875em × 14px', upstreamOnly.answer, '12.25px')
    check('上游单独作用:思考行内代码 = 1em × compact 的 13px', upstreamOnly.thinking, '13px')
    check('上游单独作用:计划预览行内代码 = 0.875em × 14px', upstreamOnly.plan, '12.25px')
    check('上游单独作用:文档预览行内代码 = 0.875em × 14px', upstreamOnly.document, '12.25px')
    // 被测值:合体样式 在模块样式之前注入,仍须是 14px。
    check('插件生效:正文行内代码 14px', withPlugin.answer, '14px')
    check('插件生效:思考行内代码 14px(过程组子树已统一 14px)', withPlugin.thinking, '14px')
    check('插件生效:计划预览行内代码 14px(1em × 14px)', withPlugin.plan, '14px')
    check('插件生效:文档预览行内代码 14px(1em × 14px)', withPlugin.document, '14px')
    // 工具行:上游给体量后缀与 diff 统计同一个 TextShimmer 根(inline-grid),插件只压后缀。
    check('上游单独作用:编辑工具行的 KB 体量后缀 = inline-grid', upstreamOnly.kbSuffix, 'inline-grid')
    check('上游单独作用:编辑工具行的 diff 统计 = inline-grid', upstreamOnly.diffStat, 'inline-grid')
    check('插件生效:编辑工具行的 KB 体量后缀 display:none', withPlugin.kbSuffix, 'none')
    check('插件生效:编辑工具行的 diff 统计仍然显示', withPlugin.diffStat, 'inline-grid')
    // 开关轨道动画:上游在 .frame[data-animating] 上挂 grid-template-columns 过渡(后写、特异性更高),
    // 插件用 !important 把帧自己的过渡关掉;没有 data-animating 的帧不受影响。
    check('上游单独作用:data-animating 帧的轨道过渡仍在', upstreamOnly.animatingTransition, 'grid-template-columns')
    check('插件生效:data-animating 帧不做轨道过渡', withPlugin.animatingTransition, 'none')
    check('插件生效:静止帧的过渡不被误伤', withPlugin.staticTransition, 'all')
    // 轮次导航轨道:窄空档里上游整条隐藏,插件必须常显;宽空档两边都显示。
    check('上游单独作用:40px 空档里的轨道隐藏', upstreamOnly.railFrame, 'none')
    check('上游单独作用:不在滚动口里的 40px 空档轨道隐藏', upstreamOnly.railFrameBare, 'none')
    check('上游单独作用:200px 空档里的轨道显示', upstreamOnly.railFrameWide, 'block')
    check('插件生效:40px 空档里的轨道显示', withPlugin.railFrame, 'block')
    check('插件生效:不在滚动口里的轨道由父子兜底显示', withPlugin.railFrameBare, 'block')
    check('插件生效:200px 空档里的轨道不受影响', withPlugin.railFrameWide, 'block')
    // 右栏滑入滑出:上游给 dockkit 的三块内容挂 transform(+ 关闭时 visibility)过渡,
    // 插件必须把过渡全部关掉,同时不改打开 / 关闭两个稳态的位移与隐藏。
    check('上游单独作用:右栏打开时 dockkit 内容有 transform 过渡', upstreamOnly.dockOpenTransition, 'transform')
    check('上游单独作用:右栏关闭时 dockkit 内容有 transform + visibility 过渡', upstreamOnly.dockClosedTransition, 'transform, visibility')
    check('上游单独作用:关闭态位移是 translateX(720px) 且隐藏', [upstreamOnly.dockClosedTransform, upstreamOnly.dockClosedVisibility], ['matrix(1, 0, 0, 1, 720, 0)', 'hidden'])
    check('插件生效:右栏打开时 dockkit 内容不做过渡', withPlugin.dockOpenTransition, 'none')
    check('插件生效:右栏关闭时 dockkit 内容不做过渡', withPlugin.dockClosedTransition, 'none')
    check('插件生效:引导页(empty)不做过渡', withPlugin.emptyOpenTransition, 'none')
    check('插件生效:分栏分隔条(divider)不做过渡', withPlugin.dividerOpenTransition, 'none')
    check('插件生效:稳态位移不变(打开 none / 关闭 translateX(720px))', [withPlugin.dockOpenTransform, withPlugin.dockClosedTransform], ['none', 'matrix(1, 0, 0, 1, 720, 0)'])
    check('插件生效:关闭态仍然隐藏', withPlugin.dockClosedVisibility, 'hidden')
    check('插件生效:面板外的 dockkit 内容过渡不被误伤', withPlugin.outsideDockTransition, 'all')

    // 左栏开关的内容动画:上游在 .wide / .fading> / .railIn 子元素上播 wide-in / opacity
    // 过渡 / rail-in,插件必须在 [data-slot="sidebar"] 子树里把这三组动画关掉,槽位外
    // 同名的类(同一个组件在别处复用)保持原样。
    check('上游单独作用:左栏展开态内容播 wide-in', upstreamOnly.sbWideAnimation, `${sidebar.hash}_wide-in`)
    check('上游单独作用:左栏槽位外的 wide 内容照常播 wide-in', upstreamOnly.sbWideOutsideAnimation, `${sidebar.hash}_wide-in`)
    check('上游单独作用:收起时 fading 子元素有 opacity 过渡', upstreamOnly.sbFadeTransition, 'opacity')
    check('上游单独作用:轨道面板列表播 rail-in', upstreamOnly.sbRailAnimation, `${sidebar.hash}_rail-in`)
    check('插件生效:左栏展开态内容不做 wide-in', withPlugin.sbWideAnimation, 'none')
    check('插件生效:左栏槽位外的 wide 内容不被误伤', withPlugin.sbWideOutsideAnimation, `${sidebar.hash}_wide-in`)
    check('插件生效:收起时 fading 子元素不做 opacity 过渡', withPlugin.sbFadeTransition, 'none')
    check('插件生效:轨道面板列表不做 rail-in', withPlugin.sbRailAnimation, 'none')
    check('上游单独作用:抽屉列有 transform 过渡', upstreamOnly.sbDrawerColTransition, 'transform')
    check('上游单独作用:抽屉遮罩有 opacity 过渡', upstreamOnly.sbDrawerMaskTransition, 'opacity')
    check('插件生效:抽屉列不做 transform 过渡', withPlugin.sbDrawerColTransition, 'none')
    check('插件生效:抽屉遮罩不做 opacity 过渡', withPlugin.sbDrawerMaskTransition, 'none')
    check('插件生效:不在抽屉里的列过渡不被误伤', withPlugin.sbPlainColTransition, 'transform')

    // 右栏文件列表:默认 280,窄行按上游公式收窄(push 行宽 − 336、overlay 行宽 − 120)。
    check('右栏文件列表:push 720px 行宽下 280px', withPlugin.navPush, 280)
    check('右栏文件列表:push 560px 行宽下 224px(行宽 − 336)', withPlugin.navPushNarrow, 224)
    check('右栏文件列表:overlay 500px 行宽下 280px', withPlugin.navOverlay, 280)
    check('右栏文件列表:overlay 400px 行宽下 280px(行宽 − 120 的上限)', withPlugin.navOverlayNarrow, 280)
    const layoutOutcome = await chrome.send('Runtime.evaluate', { expression: LAYOUT_MEASURE, returnByValue: true })
    if (layoutOutcome.exceptionDetails) throw new Error(layoutOutcome.exceptionDetails.exception?.description ?? '正文限宽测量脚本抛错')
    const layout = layoutOutcome.result.value
    // 参考态:左栏 280、右栏关闭、面板打开 —— 正文停在最大宽度,输入卡 +32px,探针 1px。
    check('正文限宽:参考态(V=1313)正文 913px(100vw − 687)', layout.normal.column, 913)
    check('正文限宽:参考态输入卡 945px(正文 + 32)', layout.normal.card, 945)
    check('正文限宽:参考态探针 1px', layout.normal.probe, '1px')
    // 右栏占轨:正文压到 V − 104,输入卡跟着收窄,reserve-room 归零、探针 0px。
    check('正文限宽:右栏占轨(V=593)正文 489px(V − 104)', layout.squeezed.column, 489)
    check('正文限宽:右栏占轨输入卡 521px(正文 + 32)', layout.squeezed.card, 521)
    check('正文限宽:右栏占轨探针 0px', layout.squeezed.probe, '0px')
    // 左栏收起:正文停在最大宽度,不跟着变宽;输入卡与探针也不变。
    check('正文限宽:左栏收起(V=1593)正文停在 913px', layout.sidebarClosed.column, 913)
    check('正文限宽:左栏收起输入卡停在 945px', layout.sidebarClosed.card, 945)
    check('正文限宽:左栏收起探针仍 1px', layout.sidebarClosed.probe, '1px')

    const desktopSeatBar = await measureInputBar()
    checkEmptyInputSeat('桌面(细指针,1600px)', desktopSeatBar, 945)

    // 窄视口(<1024):
    //   768–1023:插件仍锁定宽度 —— 面板预留归零,正文恒取 V − 104px(左右各 52px),探针 0px;
    //   <768(这里是细指针桌面窄窗,orientation portrait 但 pointer:fine):交回上游宽度轴
    //   clamp(680px, 列宽×0.64, 880px),内容盒不足 680px 时铺满(V − 64px,滚动框左右各 32px),
    //   输入卡跟正文 +32px。手机竖屏(粗指针)的 8px 规则见下方单独一节。两档探针都得是 0px ——
    //   面板在 <1024 默认 hidden(把滚动口让给正文),标题栏开关保留为浮层入口。
    // V 取该宽度下真实的滚动口:
    // 768–1023 扣掉 56px 图标轨道与 7px(滚动条 5 + 偏移 2),<768 的抽屉不占列宽。
    const narrowBands = [
      { width: 1023, viewport: 960, column: 856, card: 888, label: '1023px 视口(V=960,768–1023 锁定)正文 856px(V − 104)' },
      { width: 800, viewport: 737, column: 633, card: 665, label: '800px 视口(V=737,768–1023 锁定)正文 633px(V − 104)' },
      { width: 768, viewport: 705, column: 601, card: 633, label: '768px 视口(V=705,768–1023 锁定)正文 601px(V − 104)' },
      { width: 767, viewport: 760, column: 680, card: 712, label: '767px 视口(V=760,<768 上游 clamp)正文 680px(内容盒 696 中居中)' },
      { width: 700, viewport: 693, column: 629, card: 661, label: '700px 视口(V=693,<768 上游铺满内容盒)正文 629px(V − 64)' },
      { width: 430, viewport: 423, column: 359, card: 391, label: '430px 视口(V=423,<768 上游铺满内容盒)正文 359px(V − 64)' },
      { width: 390, viewport: 383, column: 319, card: 351, label: '390px 视口(V=383,<768 上游铺满内容盒)正文 319px(V − 64)' },
      { width: 360, viewport: 353, column: 289, card: 321, label: '360px 视口(V=353,<768 上游铺满内容盒)正文 289px(V − 64)' },
    ]
    let narrow = null
    let fine390 = null
    let fine700Bar = null
    for (const band of narrowBands) {
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: band.width, height: 1000, deviceScaleFactor: 1, mobile: false })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const outcome = await chrome.send('Runtime.evaluate', { expression: narrowMeasure(band.viewport, band.width), returnByValue: true })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '窄视口正文限宽测量脚本抛错')
      const measured = outcome.result.value
      check(`正文限宽:${band.label}`, measured.column, band.column)
      check(`正文限宽:${band.width}px 视口输入卡 ${band.card}px(正文 + 32)`, measured.card, band.card)
      check(`正文限宽:${band.width}px 视口探针 0px(面板让位)`, measured.probe, '0px')
      // 窄窗口 / 手机(<1024,与停靠判定同源):面板开关显示。forge 工作树芯片归芯片档
      // (<=767,与团队芯片、上游窄标题栏同档)。
      check(`窄窗口:${band.width}px 视口面板开关显示(停靠不了就给入口)`,
        measured.panelToggle, 'inline-block')
      check(`手机宽度:${band.width}px 视口 forge 工作树芯片${band.width <= 767 ? '隐藏' : '显示'}`,
        measured.forgeWorktree, band.width <= 767 ? 'none' : 'inline')
      if (band.width === 700) fine700Bar = await measureInputBar()
      if (band.width === 800) narrow = measured
      if (band.width === 390) fine390 = measured
    }
    if (fine700Bar !== null) checkEmptyInputSeat('细指针窄窗(700px)', fine700Bar, 661)
    if (fine390 !== null) {
      const action = fine390.actions
      check('细指针窄窗操作栏:390px 视口保持上游左对齐',
        [action.justifyContent, action.flexWrap, action.marginLeft, action.endInfoMarginLeft],
        ['normal', 'nowrap', '-6px', '8px'])
      check('细指针窄窗操作栏:390px 视口行高 28px、单行且不居中',
        [action.height, action.lineCount, action.clusterCenterOffset < 0, action.withinContent],
        ['28px', 1, true, true])
    }

    // 手机竖屏全宽(方案 A):媒体条件 (width < 768px) and (orientation: portrait) and (pointer: coarse)
    // 下,插件只把主对话的 --dsh-composer-side-clearance 与 ChatView .scroll 的左右内边距改成 8px;
    // 消息列与输入卡同为 V − 16px(仍受 680 / 712 上限约束),不放宽 --dsh-chat-content-width*。
    // 夹具使用真实 ConversationRoot / ChatView / InputBar 模块 CSS 与 DOM;触屏用
    // Emulation.setTouchEmulationEnabled 让 (pointer: coarse) 生效(V=视口−7)。
    const portraitBands = [
      { width: 320, height: 720, viewport: 313, column: 297, card: 297, label: '320px 手机竖屏(V=313)正文 297px(V − 16)' },
      { width: 360, height: 800, viewport: 353, column: 337, card: 337, label: '360px 手机竖屏(V=353)正文 337px(V − 16)' },
      { width: 390, height: 844, viewport: 383, column: 367, card: 367, label: '390px 手机竖屏(V=383)正文 367px(V − 16)' },
      { width: 430, height: 932, viewport: 423, column: 407, card: 407, label: '430px 手机竖屏(V=423)正文 407px(V − 16)' },
      { width: 700, height: 1000, viewport: 693, column: 677, card: 677, label: '700px 手机竖屏(V=693)正文 677px(V − 16)' },
      { width: 767, height: 1024, viewport: 760, column: 680, card: 712, label: '767px 手机竖屏(V=760)正文 680px / 输入卡 712px(上限保留)' },
    ]
    await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
    let phone390 = null
    await mountInputTurnControls()
    for (const band of portraitBands) {
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: band.width, height: band.height, deviceScaleFactor: 1, mobile: true })
      await new Promise((resolve) => setTimeout(resolve, 80))
      const outcome = await chrome.send('Runtime.evaluate', { expression: narrowMeasure(band.viewport, band.width), returnByValue: true })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '手机竖屏正文限宽测量脚本抛错')
      const measured = outcome.result.value
      check('手机竖屏:' + band.label, measured.column, band.column)
      check('手机竖屏:' + band.width + 'px 视口输入卡 ' + band.card + 'px', measured.card, band.card)
      check('手机竖屏:' + band.width + 'px 视口滚动区 padding 8/8/16/16', measured.scrollPadding, ['8px', '8px', '16px', '16px'])
      check('手机竖屏:' + band.width + 'px 视口输入区 clearance 8px', measured.clearance, '8px')
      check('手机竖屏:' + band.width + 'px 视口过程组 body 不被加宽', measured.groupBodyPadding, ['0px', '0px'])
      check('手机竖屏:' + band.width + 'px 视口 InputBar .scroll 不被加宽', measured.inputScrollPadding, '0px')
      const action = measured.actions
      check('手机竖屏操作栏:' + band.width + 'px 视口整行居中且允许换行',
        [action.justifyContent, action.flexWrap, action.marginLeft, action.endInfoMarginLeft],
        ['center', 'wrap', '0px', '0px'])
      check('手机竖屏操作栏:' + band.width + 'px 视口行宽=正文列宽、行高 28px',
        [action.rowWidth, action.rowCenter === action.columnCenter, action.height, action.minHeight],
        [band.column, true, '28px', '28px'])
      check('手机竖屏操作栏:' + band.width + 'px 视口操作组 / 单行居中、无横向溢出',
        [action.clusterCenterOffset, action.lineCenterOffsets, action.lineCount, action.rowOverflow, action.clusterOverflow, action.withinContent],
        [0, [0], 1, 0, 0, true])
      const wrap = measured.wrapActions
      check('手机竖屏换行压力:' + band.width + 'px 视口每行仍居中',
        [wrap.lineCenterOffsets.every(offset => offset === 0), wrap.clusterCenterOffset, wrap.rowOverflow, wrap.clusterOverflow, wrap.withinContent],
        [true, 0, 0, 0, true])
      check('手机竖屏换行压力:' + band.width + 'px 视口窄屏换行、单行保持 28px',
        [band.width >= 700 ? wrap.lineCount === 1 : wrap.lineCount >= 2, band.width >= 700 ? wrap.height === '28px' : wrap.height !== '28px'],
        [true, true])
      const bar = await measureInputBar()
      checkPhoneCenterState(band.width, bar)
      if (band.width === 390) phone390 = measured
      if (band.width === 767) check('手机竖屏:767px 保留 --dsh-chat-content-width-resolved 680px', measured.resolvedWidth, '680px')
    }
    if (phone390 !== null) {
      check('手机竖屏:390px 保留 --dsh-chat-content-width-resolved 680px', phone390.resolvedWidth, '680px')
      check('手机竖屏:embedded 侧边对话滚动区 padding 维持上游 24px', phone390.embeddedScrollPadding, '24px')
      check('手机竖屏:embedded 侧边对话 clearance 维持上游 8px', phone390.embeddedClearance, '8px')
      check('手机竖屏:390px 用户消息操作栏不被误伤',
        [phone390.userActions.justifyContent, phone390.userActions.flexWrap, phone390.userActions.marginLeft],
        ['normal', 'nowrap', '0px'])
    }

    // 手机竖屏计划开启:计划芯片只显示 14px 图标(28×28),计划激活时行 / 组间距收紧;
    // 320px 命中 @container 300px 窄档后整行仍单行(行高 40px),320/360/390/430px 无重叠 / 溢出。
    for (const width of [320, 360, 390, 430]) {
      const band = portraitBands.find((item) => item.width === width)
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: band.width, height: band.height, deviceScaleFactor: 1, mobile: true })
      await new Promise((resolve) => setTimeout(resolve, 80))
      await evaluatePage(narrowMeasure(band.viewport, band.width), '手机竖屏计划开启布局')
      await setPlanMode(true)
      const planBar = await measureInputBar()
      checkPlanOnPhone(width, planBar)
      if (width === 390) {
        // 计划退出失败文案 .error 不在 button 作用域内:保持 12px / 18px 且可见(输入栏自然换行)。
        await setPlanError(true)
        const errorBar = await measureInputBar()
        checkPlanError(errorBar)
        await setPlanError(false)
      }
      await setPlanMode(false)
      if (width === 320) {
        const restoredBar = await measureInputBar()
        checkPhoneCenterState(320, restoredBar, '计划退出后恢复居中(320px)')
      }
    }

    // 手机竖屏预设出现(让位态):左槽位预设项克隆真实 AgentPresetComposerSeat 结构,
    // turn 让位回原位并排在预设之前;320 / 360 / 390px 两行、430 / 700 / 767px 单行;预设关闭恢复居中。
    for (const width of [320, 360, 390, 430, 700, 767]) {
      const band = portraitBands.find((item) => item.width === width)
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: band.width, height: band.height, deviceScaleFactor: 1, mobile: true })
      await new Promise((resolve) => setTimeout(resolve, 80))
      await evaluatePage(narrowMeasure(band.viewport, band.width), '手机竖屏预设让位布局')
      await setPreset(true)
      const presetBar = await measureInputBar()
      checkPresetYield(width, presetBar)
      await setPreset(false)
      if (width === 390 || width === 700) {
        const restoredBar = await measureInputBar()
        checkPhoneCenterState(width, restoredBar, '预设关闭后恢复居中(' + width + 'px)')
      }
    }

    // embedded 侧边对话(不在 main.conversation 槽位):宿主在 input.left 空置、无按钮,
    // 居中态 tools flex 与计划开启的 6 / 4px 间距 / 芯片仅图标规则都不命中。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await new Promise((resolve) => setTimeout(resolve, 80))
    await evaluatePage(narrowMeasure(383, 390), 'embedded 侧边对话布局复位')
    const embeddedOff = await measureEmbeddedInput()
    check('embedded(390px):不在 main.conversation 槽位内', embeddedOff.inMainConversation, false)
    check('embedded(390px):宿主在 input.left 空置、display:contents 且零尺寸、无按钮',
      [embeddedOff.seat.display, embeddedOff.seat.w, embeddedOff.seat.h, embeddedOff.seat.children, embeddedOff.seat.hasTurn, embeddedOff.seat.inLeftSlot],
      ['contents', 0, 0, 0, false, true])
    check('embedded(390px):临时移除空宿主不改变输入栏宽度(0px)', embeddedOff.seat.emptySeatWidthDelta, 0)
    check('embedded(390px):居中态 _row / tools 规则不命中(flex 保持上游 0 1 auto)',
      [embeddedOff.tools.flexGrow, embeddedOff.tools.flexShrink, embeddedOff.tools.flexBasis],
      ['0', '1', 'auto'])
    check('embedded(390px):输入栏行宽 351 / 内容 335 / 行高 44 单行 / 无溢出',
      [embeddedOff.card.w, embeddedOff.row.w, embeddedOff.row.available, embeddedOff.row.h, embeddedOff.sameLine, embeddedOff.row.overflow, embeddedOff.card.overflow],
      [351, 351, 335, 44, true, false, false])
    check('embedded(390px):计划关闭、上游 observeControlRow 触发模型 compact、无计划芯片',
      [embeddedOff.plan, embeddedOff.row.compact, embeddedOff.model.w, embeddedOff.model.labelDisplay],
      [null, true, 46, 'none'])
    await setEmbeddedPlan(true)
    const embeddedOn = await measureEmbeddedInput()
    check('embedded(390px):计划开启不触发主对话计划芯片仅图标规则(芯片保持 28 高 / 13px 文字)',
      [embeddedOn.plan !== null, embeddedOn.plan.w > 50, embeddedOn.plan.h, embeddedOn.plan.fontSize, embeddedOn.plan.lineHeight, embeddedOn.plan.gap, embeddedOn.plan.text, embeddedOn.plan.ariaLabel, embeddedOn.plan.title],
      [true, true, 28, '13px', '20px', '4px', '计划', '计划模式已开启，按下关闭', '计划模式已开启 — 点击关闭（/plan off）'])
    check('embedded(390px):计划开启不触发行 / 组收紧(保持 12 / 8px、tools 不伸缩)且无按钮',
      [embeddedOn.row.columnGap, embeddedOn.tools.gap, embeddedOn.modes.gap, embeddedOn.tools.flexGrow, embeddedOn.seat.children, embeddedOn.seat.hasTurn, embeddedOn.row.overflow, embeddedOn.card.overflow],
      ['12px', '8px', '8px', '0', 0, false, false, false])
    check('embedded(390px):计划开启按上游 observeControlRow 自动 compact(模型 46、单行 44)',
      [embeddedOn.row.h, embeddedOn.row.compact, embeddedOn.model.w, embeddedOn.sameLine],
      [44, true, 46, true])
    await setEmbeddedPlan(false)

    await unmountInputTurnControls()

    // 边界:宽 768 的触屏竖屏不满足 width < 768,仍走 ≥768 锁定档(V=705 → 正文 601 / 输入卡 633)。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 1, mobile: true })
    await new Promise((resolve) => setTimeout(resolve, 80))
    const tabletOutcome = await chrome.send('Runtime.evaluate', { expression: narrowMeasure(705, 768), returnByValue: true })
    if (tabletOutcome.exceptionDetails) throw new Error(tabletOutcome.exceptionDetails.exception?.description ?? '768px 触屏竖屏测量脚本抛错')
    const tablet = tabletOutcome.result.value
    check('手机竖屏边界:768px 触屏竖屏仍为锁定档正文 601px', tablet.column, 601)
    check('手机竖屏边界:768px 触屏竖屏输入卡 633px', tablet.card, 633)
    check('手机竖屏边界:768px 触屏竖屏滚动区 padding 仍为 32/32/16/16', tablet.scrollPadding, ['32px', '32px', '16px', '16px'])
    check('手机竖屏边界:768px 触屏竖屏 clearance 仍为 16px', tablet.clearance, '16px')
    check('手机竖屏边界:768px 触屏竖屏操作栏保持上游左对齐',
      [tablet.actions.justifyContent, tablet.actions.flexWrap, tablet.actions.marginLeft, tablet.actions.endInfoMarginLeft, tablet.actions.height],
      ['normal', 'nowrap', '-6px', '8px', '28px'])
    check('手机竖屏边界:768px 触屏竖屏操作栏不居中', tablet.actions.clusterCenterOffset < 0, true)
    const tabletSeatBar = await measureInputBar()
    checkEmptyInputSeat('触屏 768px 手机竖屏边界', tabletSeatBar, 633)

    // 边界:横屏手机(<768、粗指针、orientation: landscape)不命中手机竖屏规则,交回上游宽度轴。
    const landscapeBands = [
      { width: 430, height: 320, viewport: 423, column: 359, card: 391, label: '430px 手机横屏(V=423)正文 359px' },
      { width: 700, height: 390, viewport: 693, column: 629, card: 661, label: '700px 手机横屏(V=693)正文 629px' },
      { width: 767, height: 390, viewport: 760, column: 680, card: 712, label: '767px 手机横屏(V=760)正文 680px / 输入卡 712px' },
    ]
    for (const band of landscapeBands) {
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: band.width, height: band.height, deviceScaleFactor: 1, mobile: true })
      await new Promise((resolve) => setTimeout(resolve, 80))
      const outcome = await chrome.send('Runtime.evaluate', { expression: narrowMeasure(band.viewport, band.width), returnByValue: true })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '手机横屏正文限宽测量脚本抛错')
      const measured = outcome.result.value
      check('手机横屏:' + band.label, measured.column, band.column)
      check('手机横屏:' + band.width + 'px 视口输入卡 ' + band.card + 'px', measured.card, band.card)
      check('手机横屏:' + band.width + 'px 视口滚动区 padding 维持上游 32/32/16/16', measured.scrollPadding, ['32px', '32px', '16px', '16px'])
      check('手机横屏:' + band.width + 'px 视口 clearance 维持上游 16px', measured.clearance, '16px')
      check('手机横屏操作栏:' + band.width + 'px 视口保持上游左对齐',
        [measured.actions.justifyContent, measured.actions.flexWrap, measured.actions.marginLeft, measured.actions.endInfoMarginLeft],
        ['normal', 'nowrap', '-6px', '8px'])
      check('手机横屏操作栏:' + band.width + 'px 视口不居中', measured.actions.clusterCenterOffset < 0, true)
      if (band.width === 700 || band.width === 767) {
        const bar = await measureInputBar()
        checkEmptyInputSeat('手机横屏(' + band.width + 'px)', bar, band.card)
      }
    }
    await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: false })

    // 停靠边界 1024:开关重新隐藏(面板走停靠),芯片档(<=767)之外仍显示。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 1000, deviceScaleFactor: 1, mobile: false })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const dockedOutcome = await chrome.send('Runtime.evaluate', {
      expression: `(() => ({
        panelToggle: getComputedStyle(document.getElementById('panel-toggle')).display,
        forgeWorktree: getComputedStyle(document.getElementById('forge-worktree')).display,
      }))()`,
      returnByValue: true,
    })
    if (dockedOutcome.exceptionDetails) throw new Error(dockedOutcome.exceptionDetails.exception?.description ?? '1024 边界测量脚本抛错')
    const docked = dockedOutcome.result.value
    check('窄窗口:1024px 视口面板开关隐藏(停靠档)', docked.panelToggle, 'none')
    check('手机宽度:1024px 视口 forge 工作树芯片显示', docked.forgeWorktree, 'inline')

    // 停靠面板的限高:上游随输入框座位高度变矮(770 → 500),插件两种高度下都是 900;
    // 承载面板的侧边层抬到 10,没有停靠面板的侧边层不跟着抬。
    check('上游单独作用:输入框 130px 时面板限高 770px', upstreamOnly.panelMaxShort, '770px')
    check('上游单独作用:输入框 400px 时面板限高 500px', upstreamOnly.panelMaxTall, '500px')
    check('插件生效:输入框 130px 时面板限高 900px(滚动口 − 24px)', withPlugin.panelMaxShort, '900px')
    check('插件生效:输入框 400px 时面板限高不变(900px)', withPlugin.panelMaxTall, '900px')
    check('上游单独作用:侧边层不抬高', upstreamOnly.asideZ, '9')
    check('插件生效:停靠面板所在的侧边层抬到 10', withPlugin.asideZ, '10')
    check('插件生效:没有停靠面板的侧边层不被误伤', withPlugin.asideEmptyZ, '9')

    // 左栏收起按钮:宽窗口展开态由插件隐藏(上游没有这条规则,按钮默认 display);
    // 收起态的轨道照旧显示;窄窗口(800)展开态也保留,作为「收起侧边栏」入口。
    check('上游单独作用:宽窗口展开态按钮默认可见', upstreamOnly.sidebarToggle, 'inline-block')
    check('插件生效:宽窗口展开态没有收起按钮', withPlugin.sidebarToggle, 'none')
    check('插件生效:宽窗口收起态保留打开按钮', withPlugin.sidebarToggleRail, 'inline-flex')
    check('插件生效:800px 视口展开态保留收起按钮', narrow.sidebarToggle, 'inline-flex')

    // 会话面板开关与 forge 开始页芯片的桌面态:1600 视口下开关仍隐藏、芯片仍显示。
    check('上游单独作用:1600px 视口面板开关默认可见', upstreamOnly.panelToggle, 'inline-block')
    check('插件生效:1600px 视口面板开关仍隐藏', withPlugin.panelToggle, 'none')
    check('上游单独作用:1600px 视口 forge 工作树芯片默认显示', upstreamOnly.forgeWorktree, 'inline')
    check('插件生效:1600px 视口 forge 工作树芯片仍显示', withPlugin.forgeWorktree, 'inline')

    // 手机端轮次按钮:dsh-conversation-reading-aids 只在「粗指针且 ≤1023px」时把轨道整条
    // visibility:hidden(刻度留在 DOM 里供按钮点)并打开三枚 24px 圆角方形按钮;细指针与
    // ≥1024 的触屏设备必须保持轨道可见、按钮不显示,否则电脑上的轮次导航会被换掉。
    // 手机竖屏(<768px、竖屏、粗指针)把按钮根改挂 InputBar 的 conversation.input.left
    // 槽位宿主(.tools 内在权限 / 计划之后、预设 / 模型之前,由上方手机竖屏用例逐宽度测量);这里验证
    // 非手机竖屏的粗指针档仍走 ChatView 浮动层分支:按钮竖排、居中于左侧空档
    // left = (max(32px, (包含块宽 − 正文宽)/2) − 24px)/2,800px 粗指针档按 V=737、内容宽 633
    // 量(lock-layout 下内容宽 V−104;空档 52 → 14px),700px 横屏按 V=693、内容宽 680 量
    // (空档 max(32px, 6.5px)=32 → 4px)。
    const setTurnViewport = async (width, contentWidth) => {
      const outcome = await chrome.send('Runtime.evaluate', {
        expression: `(() => {
          const viewport = document.getElementById('turn-viewport')
          viewport.style.width = '${width}px'
          viewport.style.setProperty('--dsh-chat-content-width', '${contentWidth}px')
        })()`,
        returnByValue: true,
      })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '轮次按钮夹具设置抛错')
    }
    const readTurnControls = async () => {
      const outcome = await chrome.send('Runtime.evaluate', {
        expression: `(() => {
          const style = (id) => getComputedStyle(document.getElementById(id))
          return {
            railVisibility: style('rail-frame').visibility,
            controlsDisplay: style('turn-controls').display,
            controlsPosition: style('turn-controls').position,
            stackLeft: style('turn-stack').left,
            stackTop: style('turn-stack').top,
            stackPosition: style('turn-stack').position,
            stackDirection: style('turn-stack').flexDirection,
            stackGap: style('turn-stack').gap,
            buttonCount: document.querySelectorAll('#turn-controls button').length,
            buttonSize: [style('turn-next').width, style('turn-next').height],
            buttonRadius: style('turn-next').borderRadius,
            iconSize: [style('turn-icon').width, style('turn-icon').height],
          }
        })()`,
        returnByValue: true,
      })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '轮次按钮测量脚本抛错')
      return outcome.result.value
    }
    const desktopControls = await readTurnControls()
    check('桌面(细指针,1600px):轨道可见', desktopControls.railVisibility, 'visible')
    check('桌面(细指针,1600px):不显示手机端按钮', desktopControls.controlsDisplay, 'none')
    // `(pointer: coarse)` 由触摸仿真决定(实测:只改 Emulation.setEmulatedMedia 不影响它)。
    await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
    const wideTouchControls = await readTurnControls()
    check('触屏但 ≥1024:轨道仍可见', wideTouchControls.railVisibility, 'visible')
    check('触屏但 ≥1024:仍不显示手机端按钮', wideTouchControls.controlsDisplay, 'none')
    // 手机竖屏:按钮根挂 InputBar 槽位宿主,横排且不再绝对定位;重建一次 390px 布局让尺寸可复核。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await new Promise((resolve) => setTimeout(resolve, 80))
    await evaluatePage(narrowMeasure(383, 390), '手机竖屏 390 输入栏布局复位')
    await mountInputTurnControls()
    const phoneBar = await measureInputBar()
    check('手机竖屏(390px):轮次按钮挂 InputBar 槽位且回到文档流',
      [phoneBar.railVisibility, phoneBar.seat.display, phoneBar.seat.children, phoneBar.seat.hasTurn, phoneBar.turn.position, phoneBar.turn.stack.position, phoneBar.turn.stack.flexDirection, phoneBar.turn.stack.transform],
      ['hidden', 'contents', 1, true, 'static', 'static', 'row', 'none'])
    check('手机竖屏(390px):按钮 24×24 / 间距 10px / 圆角 6px / 图标 16px',
      [phoneBar.turn.stack.gap, phoneBar.turn.buttons.map(button => [button.w, button.h, button.radius, button.iconW, button.iconH])],
      ['10px', [[24, 24, '6px', 16, 16], [24, 24, '6px', 16, 16], [24, 24, '6px', 16, 16]]])
    await unmountInputTurnControls()
    // 横屏手机仍走 ChatView 浮动层分支:700×390 V=693、内容宽 680,空档 max(32px, 6.5px)=32 → left 4px。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 390, deviceScaleFactor: 1, mobile: true })
    await setTurnViewport(693, 680)
    const landscapeControls = await readTurnControls()
    check('手机横屏(700px,粗指针):轨道整条不可见', landscapeControls.railVisibility, 'hidden')
    check('手机横屏(700px,粗指针):按钮容器仍 sticky、stack 绝对定位竖排',
      [landscapeControls.controlsDisplay, landscapeControls.controlsPosition, landscapeControls.stackPosition, landscapeControls.stackDirection],
      ['block', 'sticky', 'absolute', 'column'])
    check('手机横屏(700px,粗指针):左侧空档居中 left 4px', landscapeControls.stackLeft, '4px')
    check('手机横屏(700px,粗指针):按可见带中线居中(924 − 152 的一半)', landscapeControls.stackTop, '386px')
    // 767px 横屏 V=760、内容宽 680,空档 (760−680)/2=40 → left (40−24)/2=8px。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 767, height: 390, deviceScaleFactor: 1, mobile: true })
    await setTurnViewport(760, 680)
    const landscape767Controls = await readTurnControls()
    check('手机横屏(767px,粗指针):左侧空档居中 left 8px', landscape767Controls.stackLeft, '8px')
    // 保持粗指针,视口移到 768–1023 平板档:lock-layout 下内容宽 V−104,空档 52 → left 14px。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 1000, deviceScaleFactor: 1, mobile: true })
    await setTurnViewport(737, 633)
    const tabletControls = await readTurnControls()
    check('触屏 800px(粗指针,768–1023):轨道整条不可见', tabletControls.railVisibility, 'hidden')
    check('触屏 800px(粗指针,768–1023):按钮容器仍 sticky、stack 绝对定位竖排',
      [tabletControls.controlsDisplay, tabletControls.controlsPosition, tabletControls.stackPosition, tabletControls.stackDirection, tabletControls.stackGap],
      ['block', 'sticky', 'absolute', 'column', '10px'])
    check('触屏 800px(粗指针,768–1023):按钮在左侧空档居中，left 14px', tabletControls.stackLeft, '14px')
    check('触屏 800px(粗指针,768–1023):按可见带中线居中(924 − 152 的一半)', tabletControls.stackTop, '386px')
    check('触屏 800px(粗指针,768–1023):三枚圆角方形按钮 24×24 / 图标 16px / 圆角 6px',
      [tabletControls.buttonCount, tabletControls.buttonSize, tabletControls.iconSize, tabletControls.buttonRadius],
      [3, ['24px', '24px'], ['16px', '16px'], '6px'])
    await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
    const restoredControls = await readTurnControls()
    check('恢复桌面态:轨道回到可见', restoredControls.railVisibility, 'visible')
    check('恢复桌面态:手机端按钮再次隐藏', restoredControls.controlsDisplay, 'none')

    // 桌面回归:1200 / 1600 视口(细指针)最终回复操作栏保持上游左对齐,-6px 光学偏移、
    // .endInfo 的 8px 左边距与 28px 行高都不变,既不居中也不换行。
    for (const width of [1200, 1600]) {
      await chrome.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const outcome = await chrome.send('Runtime.evaluate', { expression: narrowMeasure(width - 7, width), returnByValue: true })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '桌面操作栏测量脚本抛错')
      const action = outcome.result.value.actions
      const bar = await measureInputBar()
      checkEmptyInputSeat('桌面(细指针,' + width + 'px)', bar, outcome.result.value.card)
      await setPlanMode(true)
      const planBar = await measureInputBar()
      checkWidePlanChip('桌面(细指针,' + width + 'px)', planBar, { rowWidth: outcome.result.value.card, groupGap: width === 1200 ? '8px' : '12px' })
      await setPlanMode(false)
      check('桌面操作栏:' + width + 'px 视口保持上游左对齐',
        [action.justifyContent, action.flexWrap, action.marginLeft, action.endInfoMarginLeft, action.height],
        ['normal', 'nowrap', '-6px', '8px', '28px'])
      check('桌面操作栏:' + width + 'px 视口行宽=正文列宽 + 6px、不居中不换行',
        [action.rowWidth, width === 1600 ? 919 : 519, action.lineCount, action.clusterCenterOffset < 0, action.rowOverflow, action.withinContent],
        [width === 1600 ? 919 : 519, width === 1600 ? 919 : 519, 1, true, 0, true])
    }

    // 细指针窄窗 / 横屏手机 / 768–1023 平板:计划开启时芯片仍显示图标 + 文字(宽约 60px,远大于 28px),
    // 上游行 / 组间距(12 / 容器 560px 断点 8 或 12),权限 / 模型 / 语音 / add / send 尺寸都不变。
    const widePlanCases = [
      { label: '细指针窄窗 700px', width: 700, height: 800, mobile: false, touch: false, viewport: 693, rowWidth: 661, groupGap: '12px' },
      { label: '手机横屏 700px', width: 700, height: 390, mobile: true, touch: true, viewport: 693, rowWidth: 661, groupGap: '12px' },
      { label: '触屏平板 800px', width: 800, height: 1024, mobile: true, touch: true, viewport: 737, rowWidth: 665, groupGap: '12px' },
    ]
    for (const item of widePlanCases) {
      await chrome.send('Emulation.setTouchEmulationEnabled', item.touch ? { enabled: true, maxTouchPoints: 1 } : { enabled: false })
      await chrome.send('Emulation.setDeviceMetricsOverride', { width: item.width, height: item.height, deviceScaleFactor: 1, mobile: item.mobile })
      await new Promise((resolve) => setTimeout(resolve, 80))
      await evaluatePage(narrowMeasure(item.viewport, item.width), '计划宽档布局')
      if (item.label === '触屏平板 800px') {
        const emptyBar = await measureInputBar()
        checkEmptyInputSeat('触屏平板(800px)', emptyBar, item.rowWidth)
      }
      await setPlanMode(true)
      const bar = await measureInputBar()
      checkWidePlanChip(item.label, bar, item)
      await setPlanMode(false)
    }
    await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })

  } finally {
    await chrome.dispose()
    rmSync(dir, { recursive: true, force: true })
  }

  finish()
}

main().catch((error) => {
  console.error(error)
  failures += 1
  finish()
})
