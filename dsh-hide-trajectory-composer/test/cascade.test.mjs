/**
 * 级联测试：把上游会话外壳「输入框座位 / 视图区」与「轨迹视图根」的真实模块规则，连同本插件的
 * 样式表，按 0.4.0-rc.1 的真实挂载结构放进同一个无头 Chrome 页面，用 `getComputedStyle` 断言：
 *
 *   - `conversation.view` 槽的列表行根带 `[data-slot-item]` 与提供方 `data-plugin`：轨迹页是
 *     `@deepseek-ai/dsh-client-ui-trajectory`，对话页是 `@deepseek-ai/dsh-client-ui-chat`；
 *   - 上游单独作用时，两页座位都是 `display: flex` 且 sticky 贴在滚动口底部，轨迹视图根以
 *     `margin-bottom: -152px` 的负下边距延伸到座位下方；
 *   - 本插件只让轨迹页的座位 `display: none`、滚动口的 `--dsh-composer-height` 归零（并压过外壳
 *     写在滚动口上的行内样式）、轨迹视图根的负下边距随之归零；对话页保持 `flex` / sticky / 152px；
 *   - 插件样式放在上游样式之前时结论不变（两条声明都带 `!important`）。
 *
 * 为什么需要它：`check:css` 只能证明锚点还在，证明不了这条 `:has()` 选择器在真实结构上命中、
 * 也证明不了 `display: none !important` 压得过上游 `.composerSeat { display: flex }`、更证明不了
 * 归零的 `--dsh-composer-height` 会取消轨迹视图根的负下边距。
 *
 * 依赖本机安装的 DSH（与 check-css 同一套解析）与 Chrome/Chromium（可用 $CHROME_PATH 指定）。
 * 任一缺失时跳过并以 0 退出；设置 DSH_CSS_STRICT=1 可让跳过也报失败。
 *
 * 运行：`node test/cascade.test.mjs [--dsh-root <path>]`（或 `node test/run-all.mjs cascade`）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CSS as PLUGIN_CSS } from '../src/css.ts'
import { resolveDshRoot } from '../../scripts/dsh-root.mjs'

let failures = 0

function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}

function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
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

/** 读取 `--dsh-root` 参数，与 check-css.mjs 的同名参数一致。 */
function dshRootArg(argv) {
  const index = argv.indexOf('--dsh-root')
  return index === -1 ? undefined : argv[index + 1]
}

/**
 * 从安装的会话外壳产物里抽出座位、滚动口与视图区的真实规则。
 * 类名带构建哈希（如 `.wSkVaW_composerSeat`），每次构建都会变，所以不能写死；
 * 结构变了（找不到任一规则）时返回 null，由调用方报跳过 / 失败。
 */
function readConversationRules(dshRoot) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib')
  if (!existsSync(dir)) return null
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const file = join(dir, name)
    const text = readFileSync(file, 'utf8')
    const hash = /\.([A-Za-z0-9_-]+)_scrollBody\{/.exec(text)?.[1]
    if (hash === undefined) continue
    const pick = (pattern) => {
      const match = pattern.exec(text)
      return match === null ? null : match[0]
    }
    const rules = {
      seat: pick(new RegExp(`\\.${hash}_composerSeat\\{[^}]*\\}`)),
      stickySeat: pick(new RegExp(`\\.${hash}_root\\[data-phase=active\\][^{]*${hash}_composerSeat[^{]*\\{[^}]*\\}`)),
      scroll: pick(new RegExp(`\\.${hash}_scrollBody\\{[^}]*\\}`)),
      viewArea: pick(new RegExp(`\\.${hash}_viewArea\\{[^}]*\\}`)),
      viewAreaActive: pick(new RegExp(`\\.${hash}_root\\[data-phase=active\\][^{]*${hash}_viewArea[^{]*\\{[^}]*\\}`)),
      heightProperty: pick(/@property --dsh-composer-height\{[^}]*\}/),
    }
    if (Object.values(rules).some(rule => rule === null)) return null
    return { hash, rules, file }
  }
  return null
}

/**
 * 从安装的轨迹视图产物里抽出根容器与账本的模块规则。
 * 0.4.0 起视图根用负下边距延伸到输入框下方，不再有 composer 浮层标记。
 */
function readTrajectoryRules(dshRoot) {
  const dir = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-trajectory', 'lib')
  if (!existsSync(dir)) return null
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue
    const file = join(dir, name)
    const text = readFileSync(file, 'utf8')
    const rootMatch = /\.([A-Za-z0-9_-]+)_root\{--dsh-trajectory-toolbar-height:32px;[^}]*\}/.exec(text)
    if (rootMatch === null) continue
    const hash = rootMatch[1]
    const ledger = new RegExp(`\\.${hash}_ledger\\{[^}]*\\}`).exec(text)?.[0] ?? null
    if (ledger === null) return null
    return { hash, rules: { root: rootMatch[0], ledger }, file }
  }
  return null
}

/** 按平台常见路径找 Chrome/Chromium；都没有时返回 null。 */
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
 * 启动一台无头 Chrome，返回 CDP 页面连接。
 * @returns {Promise<{ send: Function, once: Function, close: Function }>}
 */
async function launchChrome(chromePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-composer-off-'))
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
      const cleanup = () => {
        clearTimeout(timer)
        child.stderr.off('data', onData)
        child.off('exit', onExit)
      }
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
  let sequence = 0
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
    const id = ++sequence
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const once = (method) => new Promise((resolve) => {
    const queue = listeners.get(method) ?? []
    queue.push(resolve)
    listeners.set(method, queue)
  })
  const close = () => {
    try { ws.close() } catch { /* 已关闭 */ }
    child.kill('SIGKILL')
    // Chrome 收到 SIGKILL 后可能还在写这块临时 profile,删目录因此偶发 ENOTEMPTY:
    // 交给 rmSync 自己重试,别让一次清理竞态把整轮测试判成失败。
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  return { send, once, close }
}

/** 量一次两个 fixture 的座位、滚动口与轨迹根状态。 */
const MEASURE = `(() => {
  const read = (seatId, scrollId, viewId) => {
    const seat = document.getElementById(seatId)
    const scroll = document.getElementById(scrollId)
    const view = document.getElementById(viewId)
    return {
      seatDisplay: getComputedStyle(seat).display,
      seatHeight: seat.getBoundingClientRect().height,
      seatPosition: getComputedStyle(seat).position,
      composerHeight: getComputedStyle(scroll).getPropertyValue('--dsh-composer-height').trim(),
      viewDisplay: getComputedStyle(view).display,
      hasTrajectoryItem: scroll.matches(':has([data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"])'),
      viewItemPlugin: scroll.querySelector('[data-slot="conversation.view"] > [data-slot-item]')?.getAttribute('data-plugin') ?? null,
    }
  }
  const trajRoot = document.getElementById('traj-root')
  const rootStyle = getComputedStyle(trajRoot)
  return {
    chat: read('chat-seat', 'chat-scroll', 'chat-view'),
    traj: read('traj-seat', 'traj-scroll', 'traj-view'),
    trajRoot: {
      marginTop: rootStyle.marginTop,
      marginBottom: rootStyle.marginBottom,
      zIndex: rootStyle.zIndex,
      overflow: rootStyle.overflow,
    },
  }
})()`

/** 把插件样式插到文档末尾（正常加载顺序）。 */
const APPEND_PLUGIN_CSS = `(() => {
  const style = document.createElement('style')
  style.id = 'plugin-css'
  style.textContent = ${JSON.stringify(PLUGIN_CSS)}
  document.head.appendChild(style)
})()`

/** 把插件样式挪到文档最前（最不利的注入顺序）。 */
const PREPEND_PLUGIN_CSS = `(() => {
  const style = document.getElementById('plugin-css')
  document.head.insertBefore(style, document.head.firstChild)
})()`

/**
 * 搭一份最小 DOM：按真实结构放好滚动口 > 会话槽包装 > 视图区 > conversation.view 槽 >
 * 列表行根（data-slot-item + data-plugin）> 视图，座位是滚动口的第二个子节点；
 * 滚动口带外壳写入的行内 --dsh-composer-height，验插件能压过它。
 */
function fixture(conversation, trajectory) {
  const h = conversation.hash
  const t = trajectory.hash
  const area = (id, plugin, content) => `
      <div class="${h}_scrollBody" id="${id}-scroll" data-conversation-scroll style="--dsh-composer-height: 152px">
        <div data-plugin="@deepseek-ai/dsh-client-ui-conversation" data-slot="conversation.session" style="display: contents">
          <div class="${h}_viewArea" id="${id}-view">
            <div data-slot="conversation.view" style="display: contents">
              <div data-plugin="${plugin}" data-slot-item="" style="display: contents">
                ${content}
              </div>
            </div>
          </div>
        </div>
        <div class="${h}_composerSeat" id="${id}-seat" data-composer-seat data-conversation-region="composer">输入框</div>
      </div>`
  const css = [
    ...Object.values(conversation.rules),
    ...Object.values(trajectory.rules),
  ].join('\n')
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>${css}</style>
</head>
<body>
<div class="${h}_root" data-phase="active">
  <div class="${h}_body" data-content-phase="active">
    ${area('chat', '@deepseek-ai/dsh-client-ui-chat', '对话')}
  </div>
</div>
<div class="${h}_root" data-phase="active">
  <div class="${h}_body" data-content-phase="active">
    ${area('traj', '@deepseek-ai/dsh-client-ui-trajectory', `<div class="${t}_root" id="traj-root"><div class="${t}_ledger" id="traj-ledger">轨迹</div></div>`)}
  </div>
</div>
</body>
</html>`
}

async function main() {
  const dshRoot = resolveDshRoot(dshRootArg(process.argv.slice(2)))
  if (!dshRoot) return skip('无法定位 DSH 根目录（可用 --dsh-root 或 $DSH_ROOT 指定）')

  const conversation = readConversationRules(dshRoot)
  if (conversation === null) return skip('安装产物里找不到座位 / 滚动口 / 视图区的模块规则（上游结构变了？）')
  const trajectory = readTrajectoryRules(dshRoot)
  if (trajectory === null) return skip('安装产物里找不到轨迹视图根 / 账本的模块规则（上游结构变了？）')

  const chromePath = findChrome()
  if (!chromePath) return skip('未找到 Chrome/Chromium（可用 $CHROME_PATH 指定）')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-composer-off-fixture-'))
  const fixturePath = join(dir, 'index.html')
  writeFileSync(fixturePath, fixture(conversation, trajectory))

  let chrome
  try {
    chrome = await launchChrome(chromePath)
    await chrome.send('Page.enable')
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false })
    const loaded = chrome.once('Page.loadEventFired')
    await chrome.send('Page.navigate', { url: pathToFileURL(fixturePath).href })
    await Promise.race([
      loaded,
      new Promise((_, reject) => setTimeout(() => reject(new Error('fixture 页面 10s 内未加载完成')), 10000)),
    ])

    const evaluate = async (expression) => {
      const outcome = await chrome.send('Runtime.evaluate', { expression, returnByValue: true })
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description ?? '页面脚本抛错')
      return outcome.result.value
    }

    console.log(`fixture:${conversation.hash}_scrollBody / ${trajectory.hash}_root（来源 ${conversation.file}、${trajectory.file}）`)

    // 对照组：先证明这棵树真的命中上游规则，且行根锚点确实是 0.4.0 的 [data-slot-item][data-plugin]。
    const upstreamOnly = await evaluate(MEASURE)
    check('行根锚点：对话页 data-plugin 是 ui-chat', upstreamOnly.chat.viewItemPlugin, '@deepseek-ai/dsh-client-ui-chat')
    check('行根锚点：轨迹页 data-plugin 是轨迹包', upstreamOnly.traj.viewItemPlugin, '@deepseek-ai/dsh-client-ui-trajectory')
    check('行根锚点：对话页滚动口 :has 不命中', upstreamOnly.chat.hasTrajectoryItem, false)
    check('行根锚点：轨迹页滚动口 :has 命中', upstreamOnly.traj.hasTrajectoryItem, true)
    check('上游单独作用：对话页座位是文档流里的 flex', upstreamOnly.chat.seatDisplay, 'flex')
    check('上游单独作用：轨迹页座位仍是 flex（sticky 叠在内容上）', upstreamOnly.traj.seatDisplay, 'flex')
    check('上游单独作用：对话页座位 sticky', upstreamOnly.chat.seatPosition, 'sticky')
    check('上游单独作用：轨迹页座位 sticky', upstreamOnly.traj.seatPosition, 'sticky')
    check('上游单独作用：composer 高度初值 152px', upstreamOnly.traj.composerHeight, '152px')
    check('上游单独作用：轨迹视图根负下边距 -152px', upstreamOnly.trajRoot.marginBottom, '-152px')
    check('上游单独作用：轨迹视图根 z-index 1', upstreamOnly.trajRoot.zIndex, '1')
    check('上游单独作用：轨迹视图根 overflow hidden', upstreamOnly.trajRoot.overflow, 'hidden')

    // 被测值：插件样式按正常顺序注入。
    await evaluate(APPEND_PLUGIN_CSS)
    const withPlugin = await evaluate(MEASURE)
    check('插件生效：轨迹页座位 display:none', withPlugin.traj.seatDisplay, 'none')
    check('插件生效：轨迹页座位高度归零', withPlugin.traj.seatHeight, 0)
    check('插件生效：轨迹页 composer 高度归零（压过行内 152px）', withPlugin.traj.composerHeight, '0px')
    check('插件生效：轨迹视图根负下边距随高度归零', withPlugin.trajRoot.marginBottom, '0px')
    check('插件生效：轨迹页视图区仍是 flex', withPlugin.traj.viewDisplay, 'flex')
    check('插件生效：对话页座位仍是 flex', withPlugin.chat.seatDisplay, 'flex')
    check('插件生效：对话页座位仍是 sticky', withPlugin.chat.seatPosition, 'sticky')
    check('插件生效：对话页 composer 高度不受影响', withPlugin.chat.composerHeight, '152px')

    // 注入顺序最不利时结论不变：两条声明都带 !important。
    await evaluate(PREPEND_PLUGIN_CSS)
    const orderReversed = await evaluate(MEASURE)
    check('样式先于上游注入：轨迹页座位仍隐藏', orderReversed.traj.seatDisplay, 'none')
    check('样式先于上游注入：轨迹页 composer 高度仍归零', orderReversed.traj.composerHeight, '0px')
    check('样式先于上游注入：对话页座位仍显示', orderReversed.chat.seatDisplay, 'flex')
  } catch (error) {
    failures += 1
    console.log(`FAIL 级联测试抛错 — ${error?.message ?? error}`)
  } finally {
    chrome?.close()
    rmSync(dir, { recursive: true, force: true })
  }

  finish()
}

await main()
