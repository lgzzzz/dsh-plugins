/**
 * QA 独立验收：浏览器半部的静态安全与集成契约。
 *
 * 源码级检查（UI 组件无法在 Node 里直接渲染，这里锁住安全不变量与槽位契约）：
 *   - 邮件 HTML 只经 sandbox（仅 allow-popups*，无脚本 / 同源 / 表单）iframe srcDoc 渲染；无 dangerouslySetInnerHTML /
 *     innerHTML / eval / document.write；无 allow-scripts / allow-same-origin；
 *   - 外部图片始终显示（CSP img-src 固定为 data: https: http:），无提示条 / 开关 / 旧文案；CSP 见 html-doc 的动态测试；
 *   - 只有 api.ts 发 fetch，路径走 API_PREFIX/API_ROUTES，credentials 同源；
 *     只有 mail-events.ts 用 EventSource 连接同源 `${API_PREFIX}/events`（SSE），其它文件禁用网络 API；
 *   - 客户端不运行时 import @deepseek-ai/* 或 Node 内置模块；
 *   - 左侧栏与主面板使用同一 PANEL_ID（email），侧栏 order 50，词条命名空间注册 zh/en；
 *   - 没有 alert/confirm/prompt/localStorage/写入 document.body；
 *   - CSS Modules 只用主题令牌（正文白底卡片只在 html-doc.ts 的隔离文档里，iframe 透明占满剩余高度）；
 *   - 构建产物 lib/client.js 不夹带宿主包运行时依赖，且保留 sandbox / CSP 关键痕迹。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CLIENT = join(ROOT, 'src', 'client')

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function clientFiles(extension) {
  return readdirSync(CLIENT)
    .filter((name) => name.endsWith(extension) && !name.endsWith('.d.ts'))
    .map((name) => ({ name, path: join(CLIENT, name), source: readFileSync(join(CLIENT, name), 'utf8') }))
}

const tsFiles = [...clientFiles('.ts'), ...clientFiles('.tsx')]
const cssFiles = clientFiles('.css')
const sources = new Map(tsFiles.map((file) => [file.name, file.source]))
const codeOf = (file) => stripComments(file.source)

test('客户端入口：侧栏 sidebar.panellist 与主面板 main 共用 PANEL_ID=email，order=50，双语词条', () => {
  const source = codeOf({ source: sources.get('client.tsx') ?? '' })
  assert.match(source, /const PANEL_ID = ['"]email['"]/, 'PANEL_ID 应为 email')
  assert.match(source, /const LOCALE_NS = ['"]email\.page['"]/)
  assert.match(source, /const PANEL_ORDER = 50/)
  assert.match(source, /ctx\.locale\.register\(LOCALE_NS, ['"]zh['"],/, '注册中文词典')
  assert.match(source, /ctx\.locale\.register\(LOCALE_NS, ['"]en['"],/, '注册英文词典')

  // 侧栏入口。
  assert.ok(source.includes("ctx.slots.inject('sidebar.panellist'"))
  const sidebar = /name:\s*'sidebar\.panellist',\s*id:\s*PANEL_ID,\s*order:\s*PANEL_ORDER,\s*label:\s*\(\)\s*=>\s*face\.translate\('panel'\)/.exec(source)
  assert.ok(sidebar !== null, '侧栏注册应使用 name: sidebar.panellist、id: PANEL_ID、order: PANEL_ORDER、label 走词条 panel')
  assert.ok(source.includes('MailIcon'))

  // 主面板（keyed slot）必须与侧栏同 id。
  assert.ok(source.includes("ctx.slots.inject('main'"))
  assert.match(source, /name:\s*'main',\s*key:\s*PANEL_ID/, '主面板槽应使用与侧栏相同的 key: PANEL_ID')
  assert.match(source, /LocaleProvider/, '主面板应包在 LocaleProvider 内')

  // 导出 inject 与 apply：通知器经 layout 服务打开邮箱。
  assert.match(source, /export const inject = \[[^\]]*'slots'[^\]]*'locale'[^\]]*'layout'[^\]]*\]/)
  assert.ok(source.includes('MailNotifier'), '入口应注册新邮件通知组件')
  assert.ok(source.includes("ctx.slots.inject('shell.overlay'"), '通知器应注册到全局 shell.overlay 槽')
  assert.match(source, /name:\s*'shell\.overlay',\s*id:\s*'email\.notifier'/, 'shell.overlay 使用稳定 id')
  assert.ok(source.includes('ctx.layout.selectPanel(PANEL_ID as MainPanelId)'), '打开邮箱应调用 layout.selectPanel')
  assert.match(source, /export function apply\(ctx/)
})

test('HTML 渲染：只经仅放开弹窗的 sandbox iframe srcDoc；无直接 DOM 注入 / 脚本执行面', () => {
  const reader = codeOf({ source: sources.get('MessageReader.tsx') ?? '' })
  const iframes = reader.match(/<iframe\b[\s\S]*?\/>/g) ?? []
  assert.equal(iframes.length, 1, '阅读窗格应有且仅有一个 iframe')
  const iframe = iframes[0]
  assert.match(
    iframe,
    /\bsandbox="allow-popups allow-popups-to-escape-sandbox"/,
    'iframe 只放开 allow-popups / allow-popups-to-escape-sandbox，让用户点击的链接能在新标签页打开',
  )
  assert.match(iframe, /\bsrcDoc=\{document\}/, '正文只通过 srcDoc 注入')
  for (const forbidden of ['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-top-navigation', 'allow-modals', 'allow-downloads']) {
    assert.ok(!iframe.includes(forbidden), `iframe 不应带 ${forbidden}`)
  }
  assert.ok(!/\bsrc=/.test(iframe), 'iframe 不应有外部 src')
  assert.match(iframe, /referrerPolicy="no-referrer"/)

  // 整个客户端不得直接挂 HTML 或写 DOM。
  for (const file of tsFiles) {
    const code = codeOf(file)
    for (const forbidden of ['dangerouslySetInnerHTML', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function(', 'allow-scripts', 'allow-same-origin']) {
      assert.ok(!code.includes(forbidden), `${file.name} 不应出现 ${forbidden}`)
    }
  }

  // 外部图片始终显示：无提示条 / 开关 / 旧文案；HTML 文档由 buildHtmlDocument 生成，图片 CSP 固定放开。
  const htmlDoc = codeOf({ source: sources.get('html-doc.ts') ?? '' })
  assert.match(htmlDoc, /script-src 'none'/)
  assert.match(htmlDoc, /default-src 'none'/)
  assert.match(htmlDoc, /'img-src data: https: http:'/, 'CSP 固定允许 data:/https:/http: 图片，不再按开关切换')
  assert.ok(!htmlDoc.includes('allowExternalImages'), '文档不再接受 allowExternalImages 选项')
  assert.ok(!htmlDoc.includes('hasExternalImages'), '不再有 hasExternalImages 检测函数')
  assert.ok(!/img-src data:;/.test(htmlDoc), '不再生成只允许 data: 的收紧 CSP')
  assert.match(
    reader,
    /buildHtmlDocument\(html, \{ theme: bodyTheme \}\)/,
    '正文文档只按配色主题（默认深色）构造，外部图片始终允许',
  )
  assert.ok(!reader.includes('allowImages') && !reader.includes('setAllowImages'), '阅读窗格不再有外部图片开关状态')
  assert.ok(!reader.includes('hasExternalImages'), '阅读窗格不再检测外部图片')
  assert.ok(!reader.includes('externalBar') && !reader.includes('externalText'), '不再渲染外部图片提示条')
  assert.ok(!reader.includes('aria-live'), '外部图片提示条移除后阅读窗格不再需要 aria-live')
  for (const forbidden of [
    'reader.externalAllowed', 'reader.externalBlocked', 'reader.blockExternalImages', 'reader.showExternalImages',
    '外部图片已显示', '外部图片已阻止', '阻止外部图片', '显示外部图片',
  ]) {
    assert.ok(!reader.includes(forbidden), `MessageReader 不应残留旧外部图片文案/键：${forbidden}`)
  }
  assert.match(reader, /const \[bodyTheme, setBodyTheme\] = useState<MailTheme>\('dark'\)/, '正文配色默认深色')
  assert.match(reader, /aria-label=\{t\('reader\.bodyTheme'\)\}/, '有正文配色切换控件')
  assert.ok(reader.includes("setBodyTheme('dark')") && reader.includes("setBodyTheme('light')"), '可切回深色 / 浅色')
  assert.match(reader, /aria-pressed=\{bodyTheme === 'dark'\}/, '深色按钮带 aria-pressed 状态')
  assert.match(reader, /detail\.attachments\.filter\(attachment => !attachment\.inline\)/, '附件列表过滤内联资源')
  // locale.ts 同步清理不再使用的词条，中英文都不残留旧文案。
  const locale = codeOf({ source: sources.get('locale.ts') ?? '' })
  for (const key of ['externalAllowed', 'externalBlocked', 'blockExternalImages', 'showExternalImages']) {
    assert.ok(!locale.includes(key), `locale.ts 不应残留 ${key}`)
  }
  for (const oldText of [
    '外部图片已显示', '外部图片已阻止', '阻止外部图片', '显示外部图片',
    'External images are shown', 'External images are blocked', 'Block external images', 'Show external images',
  ]) {
    assert.ok(!locale.includes(oldText), `locale.ts 不应残留旧外部图片文案：${oldText}`)
  }
})

test('草稿新契约：编辑器保存草稿不要求收件人，发送仍要求；HTML 文档带 base 防御', () => {
  const composer = codeOf({ source: sources.get('Composer.tsx') ?? '' })
  const saveDraft = /const doSaveDraft = async[\s\S]*?\n  \}/.exec(composer)
  assert.ok(saveDraft !== null, '应能找到 doSaveDraft')
  assert.ok(
    !saveDraft[0].includes('parseRecipientTokens') && !saveDraft[0].includes('validateComposeRecipients'),
    '保存草稿不应要求收件人（未写完的草稿也要能保存）',
  )
  const requestSend = /const requestSend = \(\)[\s\S]*?\n  \}/.exec(composer)
  assert.ok(requestSend !== null, '应能找到 requestSend')
  assert.ok(requestSend[0].includes('validateComposeRecipients'), '发送仍校验 To / Cc / Bcc 收件人')
  assert.ok(requestSend[0].includes("t('compose.toRequired')"), '发送仍要求至少一个收件人')
  const htmlDoc = sources.get('html-doc.ts') ?? ''
  assert.ok(htmlDoc.includes('<base target="_blank">'), '隔离文档应有 base target=_blank 防御（配合 CSP base-uri none）')
})

test('新邮件通知：shell.overlay 全局 SSE 只对 reason=new 提示，忽略快照，持续到打开/关闭且系统通知不主动要权限', () => {
  const client = codeOf({ source: sources.get('client.tsx') ?? '' })
  assert.ok(client.includes('<MailNotifier onOpenMailbox='), 'MailNotifier 由入口以 LocaleProvider 包裹注册')
  const notifier = codeOf({ source: sources.get('MailNotifier.tsx') ?? '' })
  const state = codeOf({ source: sources.get('notifier-state.ts') ?? '' })
  assert.ok(notifier.includes('subscribeMailEvents('), '通知器应建立全局 SSE 订阅')
  assert.ok(notifier.includes('return () => { close() }'), '组件卸载应关闭 SSE')
  assert.ok(notifier.includes("event.reason === 'new'"), '只对新邮件事件触发提示')
  assert.ok(notifier.includes('dispatch({ type: \'inbox\', event })'), '事件交给 reducer 合并状态')
  assert.ok(notifier.includes('role="status"') && notifier.includes('aria-live="polite"'), '通知应有 status/live region')
  assert.ok(!notifier.includes('NOTIFY_AUTO_DISMISS_MS') && !notifier.includes('setTimeout') && !notifier.includes('clearTimeout'), '通知不得自动消失，应持续到用户打开邮箱或手动关闭')
  assert.ok(!state.includes('NOTIFY_AUTO_DISMISS_MS') && !state.includes('setTimeout') && !state.includes('clearTimeout'), '通知状态不得包含自动消失常量或计时逻辑')
  assert.ok(notifier.includes("dispatch({ type: 'open' })") && notifier.includes("dispatch({ type: 'dismiss' })"), '保留打开邮箱与手动关闭')
  assert.ok(notifier.includes("t('notify.openMailbox')") && notifier.includes("t('notify.close')"))
  assert.ok(notifier.includes('deliverSystemNotification'), '已授权时可同步发系统通知')
  assert.ok(state.includes("NotificationCtor.permission === 'granted'"), '系统通知仅在已授权时使用')
  assert.ok(!state.includes('requestPermission') && !notifier.includes('requestPermission'), '不得主动请求通知权限')
  assert.ok(state.includes('reason === \'new\'') || state.includes("reason === 'new'"), 'reducer 只接受 reason=new')
  assert.ok(state.includes("action.type === 'inbox'") && state.includes("action.type === 'dismiss'"))
  const css = stripComments(readFileSync(join(CLIENT, 'MailNotifier.module.css'), 'utf8'))
  assert.ok(css.includes('pointer-events: auto'), '通知卡片仅自身接收指针事件')
  assert.ok(css.includes('position: fixed'), '通知浮层固定在视口')
  assert.ok(
    css.includes('top: 40px') && css.includes('left: 50%') && css.includes('transform: translateX(-50%)'),
    '通知浮层固定在窗口顶部居中（与宿主 toast 同位置）',
  )
})

test('网络：只有 api.ts 发 fetch，全部走同源 /email-api 且 credentials same-origin；SSE 仅 mail-events.ts 同源订阅', () => {
  for (const file of tsFiles) {
    if (file.name === 'api.ts') continue
    const code = codeOf(file)
    assert.ok(!/\bfetch\s*\(/.test(code), `${file.name} 不应直接 fetch（应经 api.ts）`)
    if (file.name === 'mail-events.ts') {
      assert.ok(!/XMLHttpRequest|WebSocket/.test(code), 'mail-events.ts 只允许用 EventSource 订阅 SSE，不应使用其它网络 API')
      continue
    }
    assert.ok(!/XMLHttpRequest|WebSocket|EventSource/.test(code), `${file.name} 不应使用其它网络 API`)
  }
  const events = codeOf({ source: sources.get('mail-events.ts') ?? '' })
  assert.ok(events !== '', 'mail-events.ts 应存在（客户端 SSE 订阅模块）')
  assert.match(events, /import\s*\{[^}]*\bAPI_PREFIX\b[^}]*\}\s*from\s*['"]\.\.\/protocol\.ts['"]/, 'SSE 端点应复用协议常量 API_PREFIX')
  assert.match(events, /import\s*\{[^}]*\bAPI_ROUTES\b[^}]*\}\s*from\s*['"]\.\.\/protocol\.ts['"]/, 'SSE 路由应复用协议常量 API_ROUTES.events')
  assert.ok(
    events.includes('`${API_PREFIX}${API_ROUTES.events}`') || events.includes('`${API_PREFIX}/events`'),
    'SSE 路径应同源拼接协议常量 API_PREFIX 与 API_ROUTES.events',
  )
  assert.ok(!/https?:\/\//.test(events), 'SSE 模块不得出现跨域绝对地址')
  assert.ok(/\bEventSource\b/.test(events), 'mail-events.ts 应使用浏览器原生 EventSource')
  assert.ok(!/new\s+EventSource\s*\(\s*['"`]?(?:https?:|\/\/)/.test(events), 'EventSource 不得连接跨域绝对地址')
  const api = codeOf({ source: sources.get('api.ts') ?? '' })
  assert.ok(api.includes("credentials: 'same-origin'"), 'fetch 应带 credentials: same-origin')
  assert.ok(api.includes('buildApiUrl'), 'URL 通过 buildApiUrl 生成')
  assert.ok(api.includes('API_PREFIX') && api.includes('API_ROUTES'), '端点使用协议常量')
  assert.ok(!/fetch\(\s*['"`]https?:/.test(api), '不得请求跨域绝对地址')
  // 所有 API_ROUTES 键都经客户端 api.ts 有对应函数（静态检查契约覆盖）。
  const routes = sources.get('api.ts') ?? ''
  for (const fn of ['fetchAccount', 'saveAccount', 'testAccount', 'clearAccount', 'fetchFolders', 'fetchMessages', 'readMessage', 'updateMessage', 'saveDraft', 'readDraft', 'prepareReply', 'send', 'downloadAttachment']) {
    assert.ok(new RegExp(`export async function ${fn}\\b`).test(routes), `api.ts 应导出 ${fn}`)
  }
})

test('依赖边界：客户端只 type-import @deepseek-ai，不引 Node 内置模块', () => {
  for (const file of tsFiles) {
    const code = codeOf(file)
    for (const match of code.matchAll(/^\s*import\s+([^;]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
      const clause = match[1]
      const specifier = match[2]
      if (specifier.startsWith('@deepseek-ai/')) {
        assert.match(clause, /^type\b/, `${file.name} 对 ${specifier} 必须是 type-only import（实际：${clause.trim()}）`)
      }
      assert.ok(!specifier.startsWith('node:'), `${file.name} 不应 import Node 内置模块 ${specifier}`)
      assert.ok(!['fs', 'path', 'http', 'https', 'net', 'tls', 'child_process', 'crypto', 'os', 'stream', 'url'].includes(specifier), `${file.name} 不应 import Node 内置模块 ${specifier}`)
    }
  }
})

test('没有 alert / confirm / localStorage / 写宿主 DOM；下载 Blob URL 会回收', () => {
  for (const file of tsFiles) {
    const code = codeOf(file)
    for (const forbidden of ['window.confirm', 'window.alert', 'window.prompt', 'localStorage', 'sessionStorage', 'document.body', 'console.log', 'console.warn', 'console.error']) {
      assert.ok(!code.includes(forbidden), `${file.name} 不应出现 ${forbidden}`)
    }
  }
  const panel = codeOf({ source: sources.get('Panel.tsx') ?? '' })
  assert.ok(panel.includes('URL.createObjectURL') && panel.includes('URL.revokeObjectURL'), '附件下载应创建并在卸载/超时后回收 Blob URL')
  assert.ok(!/\balert\s*\(/.test(panel), '错误应显示在面板内而不是 alert')
})

test('样式：CSS Modules 只消费 --dsw-alias-* 令牌；正文 iframe 透明占满剩余高度，白底由隔离文档卡片提供', () => {
  for (const file of cssFiles) {
    const code = stripComments(file.source)
    assert.ok(!/var\(--dsw-(?!alias-)/.test(code), `${file.name} 应使用 --dsw-alias-* 主题令牌，而不是旧的 --dsw-*`)
    const colors = [...code.matchAll(/(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\))/g)].map((match) => match[0])
    assert.deepEqual(colors, [], `${file.name} 不应硬编码颜色（白底卡片在 html-doc.ts 的隔离文档里）`)
    assert.ok(code.includes('var(--dsw-alias-'), `${file.name} 应使用主题令牌`)
  }
  const readerCss = stripComments(readFileSync(join(CLIENT, 'Reader.module.css'), 'utf8'))
  const frameRule = /\.frame\s*\{[\s\S]*?\}/.exec(readerCss)
  assert.ok(frameRule !== null, 'Reader.module.css 应有 .frame 规则')
  assert.match(frameRule[0], /flex:\s*1 1 0/, '正文 iframe 应占满阅读窗格剩余高度')
  assert.match(frameRule[0], /background:\s*transparent/, 'iframe 画布应透明，短邮件空白区域透出窗格底色')
  assert.ok(!/(?<![-\w])height:\s*(?:clamp\(|[\d.]+vh)/.test(frameRule[0]), '正文 iframe 不再固定视口高度，也不再是 52vh / 64vh')
  assert.match(frameRule[0], /min-height:\s*clamp\(/, '窄/矮窗格仍保留最小高度兜底')
  assert.match(
    readerCss,
    /\.content\s*\{[\s\S]*?flex:\s*1 1 auto[\s\S]*?min-height:\s*0[\s\S]*?overflow-y:\s*auto/,
    '.content 应弹性填充剩余高度并作为正文区滚动容器',
  )
  const htmlDoc = sources.get('html-doc.ts') ?? ''
  assert.ok(htmlDoc.includes("'html{color-scheme:dark;background:transparent}'"), '默认深色：根元素透明、color-scheme 为 dark')
  assert.ok(htmlDoc.includes("'html{color-scheme:light;background:transparent}'"), '仍保留浅色主题')
  assert.ok(htmlDoc.includes('body{margin:0;padding:0;background:transparent;'), '隔离文档 body 透明（两种主题共用）')
  assert.ok(
    htmlDoc.includes('.dsh-mail-doc{padding:16px 18px;background:#16181d;border:0.5px solid #2c313a;border-radius:10px}'),
    '深色卡片样式在包裹正文的 .dsh-mail-doc 上',
  )
  assert.ok(
    htmlDoc.includes('.dsh-mail-doc{padding:16px 18px;background:#ffffff;border:0.5px solid #d9dde3;border-radius:10px}'),
    '浅色卡片样式保留',
  )
  assert.match(htmlDoc, /theme: MailTheme = options\.theme === 'light' \? 'light' : 'dark'/, '省略 theme 时按深色处理')
  assert.match(htmlDoc, /const body = theme === 'dark' \? adaptMailHtmlToDark\(html\) : html/, '只有深色主题才改写邮件内联颜色')
  assert.ok(htmlDoc.includes('adaptMailHtmlToDark'), '深色适配函数存在')
  assert.ok(
    !/filter\s*:\s*invert/i.test(stripComments(htmlDoc)),
    '代码里不使用整篇 invert filter（会让图片反色、品牌栏白字变黑）',
  )
  for (const removed of ['.externalBar', '.externalText', 'data-allowed']) {
    assert.ok(!readerCss.includes(removed), `Reader.module.css 不应残留无用样式 ${removed}`)
  }
  assert.ok(htmlDoc.includes('<div class="dsh-mail-doc">${body}</div>'), '正文（按主题适配后的 HTML）包裹进卡片')
  assert.ok(
    !htmlDoc.includes('img{max-width:100%;height:auto}'),
    '隔离文档不得全局设置 img height:auto：会压过 HTML height 属性，把 Projex 28px 图标按 204x204 自然尺寸渲染',
  )
  assert.ok(htmlDoc.includes('img{max-width:100%}'), '图片仍保留 max-width:100% 约束')
  assert.ok(
    htmlDoc.includes('img[width]{height:auto}'),
    '带 width 属性的图片高度自适应：width / width+height 大图在窄容器按比例缩放、不变形',
  )
  assert.ok(
    !/img\[width\]\{[^}]*!important/.test(htmlDoc),
    'img[width] 规则不得带 !important，内联 style height 仍按层叠优先级生效',
  )
  // 提示条/错误态等要有可见状态令牌，确保明暗主题都能读。
  const allCss = cssFiles.map((file) => file.source).join('\n')
  for (const token of ['--dsw-alias-brand-primary', '--dsw-alias-state-error-primary', '--dsw-alias-label-primary', '--dsw-alias-bg-base', '--dsw-alias-border-l1']) {
    assert.ok(allCss.includes(`var(${token}`), `样式应使用主题令牌 ${token}`)
  }
})

test('构建产物 lib/client.js：入口 id、sandbox/CSP 痕迹、无宿主运行时依赖', () => {
  const bundlePath = join(ROOT, 'lib', 'client.js')
  assert.ok(existsSync(bundlePath), 'lib/client.js 应存在（先执行 pnpm --filter dsh-qq-mail build）')
  const bundle = readFileSync(bundlePath, 'utf8')
  assert.match(bundle, /__ModuleLoader__\.load\(\s*\{[\s\S]{0,400}?id:\s*["']dsh-qq-mail["']/)
  assert.ok(bundle.includes('sidebar.panellist'), '产物应注册侧栏槽')
  assert.ok(bundle.includes('sandbox'), '产物应包含 iframe sandbox 属性')
  assert.ok(bundle.includes('srcDoc'), '产物应包含 srcDoc 渲染')
  assert.ok(bundle.includes("script-src \\'none\\'") || bundle.includes("script-src 'none'"), '产物应保留 CSP 脚本禁止')
  assert.ok(bundle.includes('/email-api'), '产物应调用 /email-api')
  assert.ok(bundle.includes('shell.overlay'), '产物应注册 shell.overlay 全局通知')
  assert.ok(bundle.includes('email.notifier'), '产物应包含通知槽位 id')
  assert.ok(bundle.includes('selectPanel'), '产物应包含 layout.selectPanel 打开邮箱调用')
  assert.ok(bundle.includes('notify.title') && bundle.includes('notify.openMailbox'), '产物应包含通知词条')
  assert.ok(bundle.includes('你有新邮件') && bundle.includes('You have new mail'), '产物应包含只提示有新邮件的通知正文')
  assert.ok(!bundle.includes('收件箱共') && !bundle.includes('Inbox has'), '产物不应包含显示邮件总数的旧通知正文')
  assert.ok(!bundle.includes('@deepseek-ai/dsh-client'), '产物不应夹带宿主客户端包的运行时引用')
  assert.ok(!/require\(["']node:/.test(bundle), '客户端产物不应 require Node 内置模块')
  assert.ok(!/\bdangerouslySetInnerHTML\s*:/.test(bundle), '业务代码不应向 React 传 dangerouslySetInnerHTML')
})
