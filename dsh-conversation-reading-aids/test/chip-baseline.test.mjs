/**
 * 浏览器级联测试：在无头 Chrome 里装入上游真实的 UserMessageBubble / UserText / PluginReference / Tag
 * 模块 CSS 与插件样式表，按线上顺序（插件 `<style>` 在前、模块样式在后）测量用户消息气泡里
 * 插件引用胶囊的标签文字基线与同一行相邻正文基线的差值。
 *
 * 上游 `_chip` / `_content` 是 inline-flex：inline-flex 的基线取自首个 flex 项——14px SVG 图标
 * （替换元素的基线是底边）——于是 11px/17px 的标签文字比同一行 14px 正文高约 2.5px。
 * 插件把 content / Tag / chip 三层改成 baseline 对齐、并让图标 `align-self: center` 退出
 * 基线对齐：标签基线与正文重合（0px），图标中心位置、胶囊高度与标签行高不变，气泡回到
 * 自然高度（上游被图标底边基线多撑高 0.5px）；气泡字号 14 / 16 / 20px 下都成立。
 * 另量一条 `vertical-align: middle` 的对照：它仍差约 0.8px，不是精确的基线对齐，因此
 * 不是采用的方案。
 *
 * 依赖本机安装的 DSH（scripts/dsh-root.mjs）与 Chrome/Chromium（可用 $CHROME_PATH 指定）。
 * 任一缺失时跳过并以 0 退出；设置 DSH_CSS_STRICT=1 可让跳过也报失败。
 *
 * 运行：`node test/chip-baseline.test.mjs`（或 pnpm test）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CSS as READING_CSS } from '../src/css-reading.ts'
import { resolveDshRoot } from '../../scripts/dsh-root.mjs'

let failures = 0

function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}

function checkClose(label, actual, expected, tolerance = 0.05) {
  const ok = typeof actual === 'number' && Math.abs(actual - expected) <= tolerance
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? ` = ${actual}px` : ` — 期望 ${expected} ± ${tolerance}px,实得 ${actual}`}`)
}

function skip(reason) {
  if (process.env.DSH_CSS_STRICT === '1') {
    failures += 1
    console.log(`FAIL 胶囊基线测试无法运行 — ${reason}(DSH_CSS_STRICT=1)`)
  } else {
    console.log(`skip  胶囊基线测试未运行 — ${reason}`)
  }
  finish()
}

function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

/** 从安装产物里读某个 CSS Module 的模块样式文本（CSS Module 被编进 client.js 的 stylesheets 映射）。 */
function readSheet(dshRoot, pkg, file) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', pkg, 'lib')
  if (!existsSync(dir)) return null
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`"${escaped}":\\{text:[A-Za-z_$][\\w$]*=>\`([^\`]*)\`\\}`)
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const text = readFileSync(join(dir, name), 'utf8')
    const match = text.match(re)
    if (match) return match[1]
  }
  return null
}

/** 从模块 CSS 里取 `[hash]_local` 的完整类名；找不到说明局部名变了。 */
function localClass(sheet, local) {
  if (typeof sheet !== 'string') return null
  const match = sheet.match(new RegExp(`\\.([A-Za-z0-9_-]+)_${local}\\{`))
  return match ? `${match[1]}_${local}` : null
}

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
  for (const path of candidates) if (path && existsSync(path)) return path
  return null
}

/** 启动无头 Chrome 并连到 page target；返回 CDP 的最小 send / once。 */
async function launchChrome(chromePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-chip-baseline-'))
  const child = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })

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
    send,
    once,
    dispose: async () => {
      try { ws.close() } catch { /* 已断开 */ }
      child.kill('SIGKILL')
      await new Promise((resolve) => setTimeout(resolve, 300))
      rmSync(userDataDir, { recursive: true, force: true })
    },
  }
}

async function main() {
  const dshRoot = resolveDshRoot()
  if (!dshRoot) return skip('无法定位 DSH 包根（可用 $DSH_ROOT 指定）')

  const chipSheet = readSheet(dshRoot, 'dsh-client-ui-plugin-manager', 'src/client/PluginReference.module.css')
  const tagSheet = readSheet(dshRoot, 'dsh-client-ui-primitives', 'src/client/Tag.module.css')
  const bubbleSheet = readSheet(dshRoot, 'dsh-client-ui-primitives', 'src/client/UserMessageBubble.module.css')
  const userTextSheet = readSheet(dshRoot, 'dsh-client-ui-conversation', 'src/client/user-text/UserText.module.css')
  const plainSheet = readSheet(dshRoot, 'dsh-client-ui-primitives', 'src/client/user-text.module.css')
  for (const [name, sheet] of [
    ['PluginReference.module.css', chipSheet],
    ['Tag.module.css', tagSheet],
    ['UserMessageBubble.module.css', bubbleSheet],
    ['UserText.module.css', userTextSheet],
    ['user-text.module.css', plainSheet],
  ]) {
    if (typeof sheet !== 'string') {
      failures += 1
      console.log(`FAIL 上游 ${name} 的模块样式在安装产物里找不到 — 请复核本测试与 css-reading.ts 的插件引用胶囊基线规则`)
      return finish()
    }
  }

  const classes = {
    chip: localClass(chipSheet, 'chip'),
    content: localClass(chipSheet, 'content'),
    tag: localClass(tagSheet, 'tag'),
    bubble: localClass(bubbleSheet, 'bubble'),
    root: localClass(userTextSheet, 'root'),
    plainRun: localClass(plainSheet, 'plainRun'),
  }
  for (const [name, value] of Object.entries(classes)) {
    if (value === null) {
      failures += 1
      console.log(`FAIL 上游局部类名 _${name} 找不到 — 插件引用胶囊基线规则依赖的 [class*="_${name}"] 可能已失效`)
      return finish()
    }
  }

  const chromePath = findChrome()
  if (!chromePath) return skip('未找到 Chrome/Chromium（可用 $CHROME_PATH 指定）')
  if (typeof WebSocket === 'undefined') return skip('当前 Node 没有全局 WebSocket（需要 Node 22+）')

  const themeDir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles')
  const baseCssPath = join(themeDir, 'base.css')
  const themeCssPath = join(themeDir, 'gradient-shadow-text.css')
  if (!existsSync(baseCssPath) || !existsSync(themeCssPath)) {
    return skip('主题令牌样式不存在: base.css / gradient-shadow-text.css')
  }
  const baseCss = readFileSync(baseCssPath, 'utf8')
  const themeCss = readFileSync(themeCssPath, 'utf8')

  // 与 @deepseek-ai/dsh-client-ui-primitives 的 PluginArtworkDefault 同构（36×36 viewBox，size=14）。
  const svg = '<svg width="14" height="14" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M24.6294 8.63696C26.2862 8.63705 27.6294 9.98016 27.6294 11.637V12.7825C27.6292 14.4391 26.2861 15.7824 24.6294 15.7825H23.4839C22.6519 15.7825 21.5454 16.3459 21.5454 17.1778V18.1573C21.5454 18.7757 22.216 19.1966 22.8345 19.1965H24.6294C26.2861 19.1965 27.6292 20.5398 27.6294 22.1965V23.9924C27.6292 25.6491 26.2861 26.9924 24.6294 26.9924H22.8345C21.1778 26.9924 19.8347 25.649 19.8345 23.9924V22.1965C19.8345 21.7148 19.4957 21.2327 19.014 21.2327H16.4792C15.7975 21.2327 15.3374 22.0061 15.3374 22.6877V23.8333C15.3373 25.49 13.9942 26.8333 12.3374 26.8333H11.1919C9.53509 26.8333 8.19198 25.49 8.19189 23.8333V22.6877C8.19189 21.0309 9.53504 19.6877 11.1919 19.6877H12.3374C13.1964 19.6877 14.3999 19.0959 14.3999 18.2369V16.0185C14.3999 14.9518 15.2646 14.0872 16.3312 14.0872H19.435C20.0596 14.0872 20.484 13.4071 20.4839 12.7825V11.637C20.4839 9.98011 21.827 8.63696 23.4839 8.63696H24.6294Z" fill="#658EFF"/></svg>'
  const probe = 'display:inline-block;width:0;height:0;vertical-align:baseline'
  const mention = '@[数据库连接](dsh-plugin:dsh-database-workbench)'
  const plainText = ' 针对这个插件, 我们已经测试了哪些数据库'

  // 与 React 的真实输出同构：UserMessageBubble > UserText 的 display:contents 根 >（零宽基线探针）
  // PluginReference 的 chip（title=raw）> Tag[data-tone] > content > SVG + 标签 span；
  // 相邻正文是 UserTextRun 的 span._plainRun（前后不留换行，bubble 的 pre-wrap 会把换行当文本）。
  // 探针是 0×0 的 inline-block（vertical-align: baseline），其顶边 = 所在行的基线。
  const bubbleHtml = `<div id="bubble" class="${classes.bubble}" data-message-bubble="" data-text-interaction-source="" style="width:640px"><span class="${classes.root}"><span data-probe="line" style="${probe}"></span><span class="${classes.chip}" title="${mention}"><span class="${classes.tag}" data-tone="neutral"><span class="${classes.content}">${svg}<span id="label">数据库连接<span data-probe="label" style="${probe}"></span></span></span></span></span><span class="${classes.plainRun}">${plainText}</span><span data-probe="text" style="${probe}"></span></span></div>`

  // 插件 <style> 在模块样式之前：模拟线上插件启动期注入、模块样式随后加载的顺序。
  const fixture = `<!doctype html>
<html><head><meta charset="utf-8">
<style id="plugin">${READING_CSS}</style>
<style id="theme">
${baseCss}
${themeCss}
body { --dsh-content-font-size: 14px; font-family: var(--dsw-font-family); }
</style>
<style id="upstream">
${bubbleSheet}
${userTextSheet}
${plainSheet}
${chipSheet}
${tagSheet}
</style>
</head>
<body>${bubbleHtml}</body></html>`

  const MEASURE = `(() => {
    const q = (s) => document.querySelector(s)
    const rect = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, height: b.height } }
    const chip = q('.${classes.chip}')
    const tag = q('.${classes.tag}')
    const content = q('.${classes.content}')
    const label = q('#label')
    const svg = chip.querySelector('svg')
    const bubble = q('#bubble')
    const labelProbe = q('[data-probe="label"]')
    const textProbe = q('[data-probe="text"]')
    const lineProbe = q('[data-probe="line"]')
    const labelBaseline = labelProbe.getBoundingClientRect().top
    const textBaseline = textProbe.getBoundingClientRect().top
    const bubbleStyle = getComputedStyle(bubble)
    return {
      labelBaseline,
      textBaseline,
      lineBaseline: lineProbe.getBoundingClientRect().top,
      delta: labelBaseline - textBaseline,
      lineDelta: textBaseline - lineProbe.getBoundingClientRect().top,
      iconCenterFromLabelBaseline: (svg.getBoundingClientRect().top + svg.getBoundingClientRect().bottom) / 2 - labelBaseline,
      labelOffsetInChip: label.getBoundingClientRect().top - chip.getBoundingClientRect().top,
      chipHeight: chip.getBoundingClientRect().height,
      tagHeight: tag.getBoundingClientRect().height,
      contentHeight: content.getBoundingClientRect().height,
      bubbleHeight: bubble.getBoundingClientRect().height,
      bubbleNaturalHeight: parseFloat(bubbleStyle.lineHeight) + parseFloat(bubbleStyle.paddingTop) + parseFloat(bubbleStyle.paddingBottom),
      svgHeight: svg.getBoundingClientRect().height,
    }
  })()`

  const dir = mkdtempSync(join(tmpdir(), 'dsh-chip-baseline-fixture-'))
  writeFileSync(join(dir, 'index.html'), fixture)
  const chrome = await launchChrome(chromePath)
  try {
    await chrome.send('Page.enable')
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false })
    const loaded = chrome.once('Page.loadEventFired')
    await chrome.send('Page.navigate', { url: pathToFileURL(join(dir, 'index.html')).href })
    await Promise.race([
      loaded,
      new Promise((_, reject) => setTimeout(() => reject(new Error('fixture 页面 10s 内未加载完成')), 10000)),
    ])

    const settle = async () => {
      await chrome.send('Runtime.evaluate', {
        expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
        awaitPromise: true,
      })
    }
    const measure = async (pluginCss, fontSize = '14px') => {
      await chrome.send('Runtime.evaluate', {
        expression: `document.getElementById('plugin').textContent = ${JSON.stringify(pluginCss)}; document.body.style.setProperty('--dsh-content-font-size', '${fontSize}')`,
      })
      await settle()
      const outcome = await chrome.send('Runtime.evaluate', { expression: MEASURE, returnByValue: true })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '页面测量脚本抛错')
      return outcome.result.value
    }

    console.log(`fixture:${classes.chip} / ${classes.content} / ${classes.tag} / ${classes.bubble} / ${classes.plainRun}`)

    // 对照组：上游样式单独作用（插件样式置空），先证明这个 fixture 真的复现了胶囊偏上的问题。
    const upstream = await measure('')
    console.log(`上游单独作用:标签基线 ${upstream.labelBaseline}px,正文基线 ${upstream.textBaseline}px,差值 ${upstream.delta}px;图标中心 ${upstream.iconCenterFromLabelBaseline}px(相对标签基线);胶囊高 ${upstream.chipHeight}px;气泡高 ${upstream.bubbleHeight}px(自然高 ${upstream.bubbleNaturalHeight}px)`)
    check('上游单独作用:胶囊标签基线比正文高 1px 以上(复现偏上)', upstream.delta < -1, true)
    checkClose('上游单独作用:正文基线与行基线重合(探针自检)', upstream.lineDelta, 0)

    // 被测：插件样式在模块样式之前注入。
    const fixed = await measure(READING_CSS)
    console.log(`插件生效:标签基线 ${fixed.labelBaseline}px,正文基线 ${fixed.textBaseline}px,差值 ${fixed.delta}px;图标中心 ${fixed.iconCenterFromLabelBaseline}px;胶囊高 ${fixed.chipHeight}px;气泡高 ${fixed.bubbleHeight}px(自然高 ${fixed.bubbleNaturalHeight}px)`)
    checkClose('插件生效:胶囊标签与正文基线差 = 0px', fixed.delta, 0)
    checkClose('插件生效:图标中心相对标签基线不变(胶囊内部居中保持)', fixed.iconCenterFromLabelBaseline, upstream.iconCenterFromLabelBaseline)
    checkClose('插件生效:标签相对胶囊顶部位置不变', fixed.labelOffsetInChip, upstream.labelOffsetInChip)
    check('插件生效:胶囊高度不变', fixed.chipHeight, upstream.chipHeight)
    check('插件生效:标签行高 17px 不变(行盒)', fixed.contentHeight, upstream.contentHeight)
    // 上游胶囊的基线（图标底边，距顶 16.5px）比正文字号的 strut 上伸更高，把行盒撑高 0.5px；
    // 修好后基线回到标签文字，行盒回到 line-height（22px）+ 上下 padding（20px）= 42px。
    check('上游胶囊基线撑高了行盒(气泡高于自然高度)', upstream.bubbleHeight > upstream.bubbleNaturalHeight, true)
    checkClose('插件生效:气泡高度回到自然高度(行盒不再被胶囊撑高)', fixed.bubbleHeight, fixed.bubbleNaturalHeight)
    check('插件生效:图标仍是 14px', fixed.svgHeight, 14)

    for (const fontSize of ['16px', '20px']) {
      const scaledFixed = await measure(READING_CSS, fontSize)
      checkClose(`插件生效:气泡字号 ${fontSize} 时基线差 = 0px`, scaledFixed.delta, 0)
      checkClose(`插件生效:气泡字号 ${fontSize} 时图标中心不变`, scaledFixed.iconCenterFromLabelBaseline, upstream.iconCenterFromLabelBaseline)
    }

    // 对照：vertical-align: middle 单独作用于上游样式。只用于记录「为什么不选它」，不是采用的规则。
    const middle = await measure('[data-message-bubble] [class*="_chip"] { vertical-align: middle; }')
    console.log(`对照 vertical-align:middle:标签基线差 ${middle.delta}px;气泡高 ${middle.bubbleHeight}px(上游 ${upstream.bubbleHeight}px)`)
    check('对照:vertical-align:middle 的基线差比基线链方案大(0.5px 以上)', Math.abs(middle.delta) > Math.abs(fixed.delta) + 0.5, true)
    check('对照:vertical-align:middle 不是精确对齐(差值 > 0.5px)', Math.abs(middle.delta) > 0.5, true)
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
