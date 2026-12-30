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
 * `visibility: hidden` 并打开三枚 24px 小圆钮;细指针与 ≥1024 的触屏设备必须保持轨道可见、
 * 按钮不显示——这组断言就是「电脑 web 表现不受影响」的证据;媒体特性由触摸仿真切换。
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
 * 窄视口下同一棵树:768–1023 由插件锁定正文恒取 `V − 104px`;<768 手机档交回上游宽度轴
 * `clamp(680px, 列宽×0.64, 880px)`。两档探针都必须回到 0px(面板让位)。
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
  return {
    column: Math.round(column.getBoundingClientRect().width),
    card: Math.round(card.getBoundingClientRect().width),
    probe: getComputedStyle(probe).width,
    sidebarToggle: getComputedStyle(document.getElementById('sb-toggle')).display,
    panelToggle: getComputedStyle(document.getElementById('panel-toggle')).display,
    forgeWorktree: getComputedStyle(document.getElementById('forge-worktree')).display,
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

  const fixture = `<!doctype html>
<html><head><meta charset="utf-8">
<!-- 手机仿真(mobile:true)下没有 viewport meta 时布局视口固定 980px,媒体查询读不到 390/800,
     手机/平板的宽度断点就测不出来;固定成 device-width 才与真实手机一致。 -->
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- 插件样式在先:与线上一致(插件启动期注入,模块样式随后加载)。平局必须由特异性赢。 -->
<style id="plugin">${CSS}</style>
<style id="upstream">
${baseCss}
${themeCss}
body { --dsh-content-font-size: 14px; }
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
/* 正文宽度轴的上游桩(放在插件样式之后,平局靠特异性与 !important 分胜负):--dsh-conversation-column-width
   是 Conversation 主体宽,正文取 clamp(680px, 列宽×0.64, 880px),输入卡宽 = 正文 + 32px。
   插件只在 ≥768 覆盖宽度变量与卡宽上限,<768 手机档由这套上游规则接管。 */
[data-conversation-content] {
  --dsh-chat-content-width-resolved: var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * 0.64), 880px));
  --dsh-chat-content-width: var(--dsh-chat-content-width-resolved);
  --dsh-composer-card-max-width: calc(var(--dsh-chat-content-width) + 32px);
  --dsh-composer-side-clearance: 16px;
}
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
<!-- 手机端轮次按钮:轨道藏起来之后三枚按钮的外形与位置。容器靠 sticky 停在可见带中段,
     位置读轨道用的同一对变量(这里给 924 − 152 = 772,中线 386px),按钮是 24px 圆钮、间距 10px。
     #turn-viewport 是绝对定位包含块(对应 ChatView .frame);它的宽度与继承的
     --dsh-chat-content-width 在下面按视口档设置,left 在左侧空档 max(32px, (宽 − 内容宽)/2)
     里水平居中(扣掉按钮直径后对半)。 -->
<div id="turn-viewport" style="position:relative;--dsh-conversation-viewport-height:924px;--dsh-composer-height:152px">
  <div id="turn-controls" data-turn-controls>
    <div id="turn-stack" data-turn-controls-stack>
      <button id="turn-next" type="button"><svg id="turn-icon"></svg></button>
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
     内容盒宽度模拟滚动口 V;列照上游用 width:100% + max-width 取正文宽度,输入卡用同一套
     宽度轴取正文 + 32px(容器左右各 16px 内边距),探针桩读同一组变量。 -->
<div data-slot="main.conversation">
  <div id="layout-content" data-conversation-content
    style="--dsh-conversation-viewport-width:1313px;width:1313px">
    <div id="layout-scroll" style="box-sizing:border-box;width:100%;padding:16px 32px">
      <div id="layout-column" style="width:100%;max-width:var(--dsh-chat-content-width);height:4px"></div>
    </div>
    <div id="layout-composer" style="box-sizing:border-box;width:100%;padding:0 16px"><div id="layout-card" style="width:100%;max-width:var(--dsh-composer-card-max-width);margin:0 auto;height:4px"></div></div>
    <div id="layout-probe"></div>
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

    // 窄视口(<1024):
    //   768–1023:插件仍锁定宽度 —— 面板预留归零,正文恒取 V − 104px(左右各 52px),探针 0px;
    //   <768 手机档:交回上游宽度轴 clamp(680px, 列宽×0.64, 880px),内容盒不足 680px 时铺满
    //   (V − 64px,滚动框左右各 32px),输入卡跟正文 +32px。两档探针都得是 0px ——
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
      if (band.width === 800) narrow = measured
    }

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
    // visibility:hidden(刻度留在 DOM 里供按钮点)并打开三枚 24px 小圆钮;细指针与 ≥1024 的
    // 触屏设备必须保持轨道可见、按钮不显示,否则电脑上的轮次导航会被换掉。
    // 按钮水平居中于左侧空档:left = (max(32px, (包含块宽 − 正文宽)/2) − 24px)/2;
    // 390px 视口按 V=383、内容宽 680 量(空档 32 → 4px),800px 粗指针档按 V=737、内容宽 633
    // 量(lock-layout 下内容宽 V−104;空档 52 → 14px)。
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
            buttonSize: [style('turn-next').width, style('turn-next').height],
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
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await setTurnViewport(383, 680)
    const phoneControls = await readTurnControls()
    check('手机(粗指针,390px):轨道整条不可见', phoneControls.railVisibility, 'hidden')
    check('手机(粗指针,390px):按钮容器显示且 sticky', [phoneControls.controlsDisplay, phoneControls.controlsPosition], ['block', 'sticky'])
    check('手机(粗指针,390px):按钮在左侧空档居中，left 4px', phoneControls.stackLeft, '4px')
    check('手机(粗指针,390px):按可见带中线居中(924 − 152 的一半)', phoneControls.stackTop, '386px')
    check('手机(粗指针,390px):按钮 24×24', phoneControls.buttonSize, ['24px', '24px'])
    check('手机(粗指针,390px):图标 16px', phoneControls.iconSize, ['16px', '16px'])
    // 保持粗指针,视口移到 768–1023 平板档:lock-layout 下内容宽 V−104,空档 52 → left 14px。
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 1000, deviceScaleFactor: 1, mobile: true })
    await setTurnViewport(737, 633)
    const tabletControls = await readTurnControls()
    check('触屏 800px(粗指针,768–1023):按钮在左侧空档居中，left 14px', tabletControls.stackLeft, '14px')
    await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
    const restoredControls = await readTurnControls()
    check('恢复桌面态:轨道回到可见', restoredControls.railVisibility, 'visible')
    check('恢复桌面态:手机端按钮再次隐藏', restoredControls.controlsDisplay, 'none')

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
