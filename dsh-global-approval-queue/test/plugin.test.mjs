/**
 * 插件装配与产物：清单字段、导出、宿主 apply 注册的内容、构建产物检查。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANSWER_PATH, PENDING_PATH } from '../src/protocol.ts'
import { CARD_CSS } from '../src/client/style.ts'
import { en, zh } from '../src/client/locale.ts'
import { approvalArguments, approvalQueueKey, MAX_APPROVAL_ARGUMENT_CHARS } from '../src/client/queue.ts'
import { name, inject, apply, Config } from '../index.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const translateZh = (key, params) => String(zh[key] ?? key)
  .replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))

function fakeContext({ withSystemPrompt = false } = {}) {
  const registeredTools = []
  const routes = []
  const listeners = []
  const sections = []
  const effects = []
  const services = new Map()
  if (withSystemPrompt) {
    services.set('systemPrompt', {
      section(section) {
        sections.push(section)
        return () => {}
      },
      getSectionOrder(sectionName) {
        assert.equal(sectionName, 'TOOL_BASH')
        return 1000
      },
    })
  }
  const scope = {
    get: serviceName => services.get(serviceName),
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    inject() {},
    tools: {
      register(definition) {
        registeredTools.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
  }
  const ctx = {
    ...scope,
    inject(names, callback) {
      callback(scope)
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, registeredTools, routes, listeners, sections, effects }
}

test('清单字段、导出资源与引擎范围', () => {
  assert.equal(manifest.name, 'dsh-global-approval-queue')
  assert.equal(name, manifest.name)
  assert.equal(manifest.engines.dsh, '>=0.4.1-alpha.1 <0.4.2-0')
  assert.ok([...manifest.description].length <= 80)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  for (const file of ['cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'index.ts']) {
    assert.ok(existsSync(resolve(root, file)), `${file} 应存在`)
  }
  assert.ok(manifest.files.includes('icon.svg'))
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.files.includes('lib/client.js'))
  assert.ok(manifest.files.includes('README.md'))
  const zh = JSON.parse(readFileSync(resolve(root, 'locale/zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(resolve(root, 'locale/en.json'), 'utf8'))
  assert.ok(zh.meta.title.length > 0 && zh.meta.description.length > 0)
  assert.ok(en.meta.title.length > 0 && en.meta.description.length > 0)
  assert.match(readFileSync(resolve(root, 'icon.svg'), 'utf8'), /^<svg /)
})

test('宿主导出：name / inject / apply / Config', () => {
  assert.deepEqual(inject, ['tools', 'webServer'])
  assert.equal(typeof apply, 'function')
  assert.equal(typeof Config, 'function')
})

test('apply 注册 sudo_bash、两条路由、bash 守卫与系统提示', () => {
  const fake = fakeContext({ withSystemPrompt: true })
  apply(fake.ctx, {})
  assert.equal(fake.registeredTools.length, 1)
  const tool = fake.registeredTools[0]
  assert.equal(tool.name, 'sudo_bash')
  assert.equal(tool.host, 'bound')
  assert.equal(tool.isConcurrencySafe(), false)
  assert.match(tool.description, /root/i)
  assert.match(tool.description, /password/i)
  assert.deepEqual(tool.parameters.required, ['description', 'command'])
  assert.ok(tool.parameters.properties.command.description.includes('sudo'))
  assert.deepEqual(fake.routes.map(route => [route.kind, route.path, route.auth]), [
    ['exact', PENDING_PATH, 'required'],
    ['exact', ANSWER_PATH, 'required'],
  ])
  assert.equal(fake.listeners.length, 1)
  assert.equal(fake.listeners[0].event, 'tools/pre-execute')
  assert.equal(fake.sections.length, 1)
  assert.equal(fake.sections[0].name, 'tool:sudo_bash')
  assert.equal(fake.sections[0].order, 1001)
  assert.match(fake.sections[0].text, /sudo_bash/)
  // 关闭时执行全部 effect 清理函数不应抛错。
  for (const dispose of fake.effects) dispose()
})

test('redirectBashSudo=false 时不安装 bash 守卫', () => {
  const fake = fakeContext()
  apply(fake.ctx, { redirectBashSudo: false })
  assert.equal(fake.listeners.length, 0)
  assert.equal(fake.registeredTools.length, 1)
})

test('客户端产物：模块加载格式、必要的 UI 字符串与不使用浏览器存储', () => {
  const bundle = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  assert.match(bundle, /window\.__ModuleLoader__\.load\(/)
  assert.match(bundle, /id:\s*"dsh-global-approval-queue"/)
  assert.ok(bundle.includes('/root-password-api/pending'))
  assert.ok(bundle.includes('"dialog"') || bundle.includes("'dialog'"))
  assert.ok(bundle.includes('conversation.composer'))
  assert.ok(bundle.includes('该审批已在全局等待队列中处理'))
  assert.ok(!bundle.includes('"工具参数"'))
  assert.ok(!bundle.includes('"Tool parameters"'))
  assert.ok(!bundle.includes('"请求来源"'))
  assert.ok(!bundle.includes('"Requested by"'))
  assert.ok(!bundle.includes('approvalParamsLabel'))
  assert.ok(!bundle.includes('approvalRequesterLabel'))
  assert.ok(!bundle.includes('dsh-root-password-params-title'))
  assert.ok(!bundle.includes('dsh-root-password-requester-heading'))
  assert.ok(bundle.includes('原始参数'))
  assert.ok(bundle.includes('（无参数）'))
  assert.ok(!bundle.includes('主智能体'))
  assert.ok(!bundle.includes('子智能体'))
  assert.ok(!bundle.includes('requesterMain'))
  assert.ok(!bundle.includes('requesterSubagentLabel'))
  assert.ok(!bundle.includes('requesterDisplay'))
  assert.ok(!bundle.includes('shortSessionId'))
  assert.ok(bundle.includes('requesterWorkspace: "工作区"'))
  assert.ok(bundle.includes('requesterWorkspace: "Workspace"'))
  assert.ok(bundle.includes('requesterRemoteHost: "远程主机"'))
  assert.ok(bundle.includes('requesterRemoteHost: "Remote host"'))
  assert.ok(!bundle.includes('来源工作区'))
  assert.ok(!bundle.includes('Source workspace'))
  assert.ok(!bundle.includes('将执行的命令'))
  assert.ok(!bundle.includes('Command to run'))
  assert.ok(!bundle.includes('approvalCommandLabel'))
  assert.ok(bundle.includes('已截断'))
  assert.ok(!bundle.includes('localStorage'))
  assert.ok(!bundle.includes('sessionStorage'))
  assert.ok(!bundle.includes('indexedDB'))
  assert.ok(!bundle.includes('批准后该工具调用会继续执行'))
  assert.ok(!bundle.includes('按 Enter 允许一次'))
  assert.ok(!bundle.includes('Approving lets this tool call continue'))
  assert.ok(!bundle.includes('Enter allows once'))
  // 工具审批卡不再有固定标题；允许按钮统一为「允许」/「Allow」。
  assert.ok(!bundle.includes('cardTitleApproval'))
  assert.ok(!bundle.includes('确认工具调用'))
  assert.ok(!bundle.includes('Confirm tool call'))
  assert.ok(bundle.includes('approvalAllowOnce: "允许"'))
  assert.ok(bundle.includes('approvalAllowOnce: "Allow"'))
  assert.ok(!bundle.includes('approvalAllowOnce: "允许一次"'))
  assert.ok(!bundle.includes('approvalAllowOnce: "Allow once"'))
  assert.equal(typeof Config, 'function')
})

test('PromptCard 的程序化 focus 全部带 preventScroll（长卡解锁不滚动）', () => {
  const source = readFileSync(resolve(root, 'src/client/PromptCard.tsx'), 'utf8')
  const focusArguments = [...source.matchAll(/\.focus\(([^)]*)\)/g)].map(match => match[1])
  assert.ok(focusArguments.length > 0, '应找到程序化聚焦调用')
  for (const args of focusArguments) {
    assert.ok(args.includes('preventScroll: true'), `focus 参数缺少 preventScroll: ${args}`)
  }
})

test('locale 已移除 cardTitleApproval 与主 / 子智能体键，允许按钮文案为「允许」/「Allow」', () => {
  for (const dictionary of [zh, en]) {
    assert.ok(!('cardTitleApproval' in dictionary))
    assert.ok(!('approvalParamsLabel' in dictionary))
    assert.ok(!('approvalRequesterLabel' in dictionary))
    assert.ok(!('cooldownHint' in dictionary))
    assert.ok(!('approvalCommandLabel' in dictionary))
    assert.ok(!('requesterMain' in dictionary))
    assert.ok(!('requesterSubagentLabel' in dictionary))
  }
  assert.equal(zh.approvalParamsEmpty, '（无参数）')
  assert.equal(zh.approvalRawArguments, '原始参数')
  assert.equal(zh.requesterWorkspace, '工作区')
  assert.equal(en.requesterWorkspace, 'Workspace')
  assert.equal(zh.requesterRemoteHost, '远程主机')
  assert.equal(en.requesterRemoteHost, 'Remote host')
  assert.equal(zh.approvalAllowOnce, '允许')
  assert.equal(en.approvalAllowOnce, 'Allow')
  assert.ok(en.approvalParamsEmpty.length > 0 && en.approvalRawArguments.length > 0)
})

test('卡片样式：所有卡片文字统一 14px / 22px，不再按来源区分字号', () => {
  const css = CARD_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(match => ({ selector: match[1].trim(), body: match[2].trim() }))
    .filter(rule => !rule.selector.includes('.dsh-root-password-composer-placeholder'))
  assert.ok(rules.length > 0, '应解析出卡片样式规则')
  // 基础卡片设 14px / 22px；卡片内所有字号 / 行高声明都必须与之一致（12 / 13 / 16px 等例外全部移除）。
  const baseCard = rules.find(rule => rule.selector === '.dsh-root-password-card')
  assert.ok(baseCard, '应有基础卡片规则')
  assert.match(baseCard.body, /(?:^|[;\s])font-size:\s*14px;/)
  assert.match(baseCard.body, /(?:^|[;\s])line-height:\s*22px;/)
  for (const rule of rules) {
    for (const [, value] of rule.body.matchAll(/(?:^|[;\s])font-size:\s*([^;]+);/g)) {
      assert.equal(value.trim(), '14px', `${rule.selector} 的 font-size 应统一为 14px`)
    }
    for (const [, value] of rule.body.matchAll(/(?:^|[;\s])line-height:\s*([^;]+);/g)) {
      assert.equal(value.trim(), '22px', `${rule.selector} 的 line-height 应统一为 22px`)
    }
  }
  // 覆盖卡片内每一类文字：标题、次数、警告 / 错误、元信息、标签、参数、命令、输入框、显示按钮、底部与按钮。
  for (const className of [
    'title', 'attempt', 'intro', 'warning', 'insecure', 'last-error', 'offline', 'meta',
    'label', 'param-value', 'param-empty', 'approval-strip', 'subject', 'intent-warning',
    'remember', 'command', 'input', 'eye', 'error', 'foot', 'button',
  ]) {
    const target = `.dsh-root-password-${className}`
    assert.ok(
      rules.some(rule => rule.selector.split(',').some(selector => selector.trim() === target)),
      `${target} 应有基础样式规则`,
    )
  }
  // approval 作用域只保留说明行颜色覆写，不再有字号 / 行高覆写；粗指针 16px 规则已删除。
  for (const rule of rules.filter(rule => rule.selector.includes('data-root-password-source="approval"'))) {
    assert.ok(!/(?:^|[;\s])(?:font-size|line-height)\s*:/.test(rule.body), 'approval 卡不再单设字号 / 行高')
  }
  assert.ok(!css.includes('(pointer: coarse)'), '不再有粗指针 16px 输入框规则')
  assert.ok(!/\.dsh-root-password-title\s*\{[^}]*font-size:\s*16px;/.test(css), '标题不再用 16px')
  assert.ok(!/\.dsh-root-password-meta\s*\{[^}]*font-size:\s*12px;/.test(css), '元信息不再用 12px')
  assert.ok(!/\.dsh-root-password-command\s*\{[^}]*font-size:\s*13px;/.test(css), '命令块不再用 13px')
  // 与字号无关的既有约束保持不变；composer 占位不属于卡片，维持原字号。
  assert.ok(!CARD_CSS.includes('.dsh-root-password-params-title'))
  assert.ok(!CARD_CSS.includes('.dsh-root-password-requester-heading'))
  assert.match(CARD_CSS, /\.dsh-root-password-params\s*\{[^}]*gap:\s*12px;/)
  assert.match(CARD_CSS, /\.dsh-root-password-composer-placeholder\s*\{[^}]*font-size:\s*13px;\s*line-height:\s*20px;/)
})

test('密码卡：冷却首帧输入框 / 显示按钮不禁用，出现即聚焦输入框；决定按钮仍禁用', () => {
  const source = readFileSync(resolve(root, 'src/client/PromptCard.tsx'), 'utf8')
  const inputTag = source.match(/<input\s+ref=\{inputRef\}[\s\S]*?\n\s*\/>/)?.[0]
  assert.ok(inputTag, '应找到密码输入框 JSX')
  assert.match(inputTag, /disabled=\{busy \|\| expired\}/)
  assert.ok(!inputTag.includes('coolingDown'), '密码输入框冷却期间不应禁用')
  const eyeTag = source.match(/<button\s+type="button"\s+className="dsh-root-password-eye"[\s\S]*?<\/button>/)?.[0]
  assert.ok(eyeTag, '应找到显示 / 隐藏按钮 JSX')
  assert.match(eyeTag, /disabled=\{busy \|\| expired\}/)
  assert.ok(!eyeTag.includes('coolingDown'), '显示 / 隐藏按钮冷却期间不应禁用')
  const cancelTag = source.match(/<button\s+ref=\{cancelRef\}[\s\S]*?<\/button>/)?.[0]
  assert.ok(cancelTag, '应找到取消 / 拒绝按钮 JSX')
  assert.match(cancelTag, /disabled=\{busy\s*\|\|\s*coolingDown/)
  const confirmTag = source.match(/<button\s+ref=\{confirmRef\}[\s\S]*?<\/button>/)?.[0]
  assert.ok(confirmTag, '应找到提交 / 允许按钮 JSX')
  assert.match(confirmTag, /disabled=\{primaryDisabled\}/)
  assert.match(source, /const primaryDisabled = busy\s*\|\|\s*coolingDown/)
  // 切换队首的聚焦 effect 在首帧定时器里直接聚焦密码输入框，且不等待冷却结束。
  const focusEffect = source.match(/\/\/ 切换队首[\s\S]*?\}, \[currentKey, kind\]\)/)?.[0]
  assert.ok(focusEffect, '应找到切换队首时的聚焦 effect')
  assert.ok(focusEffect.includes('setTimeout(() => {'), '应在首帧定时器里聚焦主控件')
  assert.match(focusEffect, /kind === 'password' && inputRef\.current !== null && !inputRef\.current\.disabled/)
  assert.ok(focusEffect.includes('inputRef.current.focus({ preventScroll: true })'))
  assert.ok(!focusEffect.includes('coolingDown'), '密码输入框聚焦不等待冷却结束')
  // 密码卡冷却期间整卡可输入，不应标成 aria-disabled；其它卡仍保持整卡禁用语义。
  assert.match(source, /aria-disabled=\{coolingDown && kind !== 'password' \? 'true' : undefined\}/)
})

test('工具审批卡说明行：仅 tool-approval 卡用主标签色，sudo / question 卡保持次级色', () => {
  const css = CARD_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  const introColorRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(match => ({ selector: match[1].trim(), body: match[2].trim() }))
    .filter(rule => rule.selector.includes('.dsh-root-password-intro') && /(?:^|[;\s])color\s*:/.test(rule.body))
  assert.equal(introColorRules.length, 2, '说明行只应有基础色与工具审批卡覆写两条颜色规则')
  const base = introColorRules.find(rule => rule.selector === '.dsh-root-password-intro')
  assert.ok(base, '应有通用 .dsh-root-password-intro 颜色规则')
  assert.ok(base.body.includes('color: var(--dsw-alias-label-secondary);'), 'sudo / question 卡沿用次级标签色')
  const toolRule = introColorRules.find(rule => rule !== base)
  assert.equal(
    toolRule.selector,
    '.dsh-root-password-card[data-root-password-source="approval"][data-root-password-kind="tool-approval"] .dsh-root-password-intro',
    '亮度覆写必须同时限定 approval 来源与 tool-approval 类型',
  )
  assert.equal(toolRule.body, 'color: var(--dsw-alias-label-primary);', '只改颜色，字号 / 行高 / 间距 / 布局不变')
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(toolRule.body), '颜色只能使用宿主主题令牌')
  const bundle = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  assert.ok(bundle.includes(`${toolRule.selector} {\n  ${toolRule.body}\n}`), 'lib/client.js 应包含已构建的说明行样式')
})

/**
 * 在无 DOM 环境下加载客户端 bundle，返回 ModuleLoader 工厂装配出的 clientExports。
 * @param {Record<string, unknown>} [sandbox] - 额外注入 vm 上下文的全局（例如最小 document）。
 * @param {unknown} [reactModule] - 替换给 bundle 的 React 模块（用于给首次 useState 提供初始状态）。
 * @returns {{ id: string, name: string, inject: string[], apply: Function }}
 */
function loadClientExports(sandbox = {}, reactModule = null) {
  const bundle = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  let registration
  runInNewContext(bundle, {
    console,
    ...sandbox,
    window: {
      ...(sandbox.window ?? {}),
      __ModuleLoader__: { load(value) { registration = value } },
    },
  }, { filename: 'lib/client.js' })
  assert.equal(registration.id, 'dsh-global-approval-queue')
  const require = createRequire(import.meta.url)
  const react = reactModule ?? require('react')
  const jsxRuntime = require('react/jsx-runtime')
  const clientExports = registration.factory(specifier => {
    if (specifier === 'react') return react
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    throw new Error(`unexpected require: ${specifier}`)
  })
  return clientExports
}

test('客户端 bundle 作为 ModuleLoader 工厂可在无 DOM 环境下加载', () => {
  const clientExports = loadClientExports()
  assert.equal(clientExports.name, 'dsh-global-approval-queue')
  assert.deepEqual(Array.from(clientExports.inject), ['slots', 'locale', 'uiSession', 'sessions', 'workspaces'])
  assert.equal(typeof clientExports.apply, 'function')
})

test('客户端 apply：注册全局等待卡片注入与 composer 审批占位，审批队首可渲染', () => {
  const styleTags = []
  const fakeDocument = {
    createElement() {
      return { dataset: {}, textContent: '', remove() {} }
    },
    head: { appendChild(tag) { styleTags.push(tag) } },
  }
  const clientExports = loadClientExports({ document: fakeDocument })
  const registered = []
  const effects = []
  const localeRegistrations = []
  const slotInjects = []
  const pendingInteractions = { getSnapshot: () => new Map(), subscribe: () => () => {} }
  const pendingDomains = []
  const sessionList = {
    getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
    subscribe: () => () => {},
  }
  let workspaceItems = []
  const workspaceList = {
    getSnapshot: () => ({ items: workspaceItems }),
    subscribe: () => () => {},
  }
  const sessions = { list: sessionList, retain() { throw new Error('本测试不应 retain 会话') } }
  const ctx = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    locale: {
      register(namespace, language, dictionary) {
        localeRegistrations.push({ namespace, language, dictionary })
        return () => {}
      },
      resolveText: text => typeof text === 'string' ? text : text.en,
    },
    slots: {
      inject(name, callback) {
        slotInjects.push(name)
        return callback()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    uiSession: { pendingInteractions, pendingDomains },
    sessions,
    workspaces: { list: workspaceList },
  }
  clientExports.apply(ctx)

  assert.deepEqual(slotInjects, ['shell.overlay', 'conversation.composer'])
  assert.equal(localeRegistrations.length, 2)
  assert.deepEqual(localeRegistrations.map(item => [item.namespace, item.language]), [
    ['root-password', 'zh'],
    ['root-password', 'en'],
  ])

  const overlay = registered.find(entry => entry.options.name === 'shell.overlay')
  assert.ok(overlay, '应注册 shell.overlay')
  assert.equal(overlay.options.id, 'root-password.card')
  assert.equal(overlay.options.locale, 'root-password')
  const injected = overlay.options.inject()
  assert.equal(injected.pendingInteractions, pendingInteractions)
  assert.equal(injected.pendingDomains, pendingDomains)
  assert.equal(injected.sessionList, sessionList)
  assert.equal(injected.workspaceList, workspaceList)
  assert.equal(injected.sessions, sessions)
  assert.equal(injected.resolveText({ en: 'Allow?' }), 'Allow?')

  const composer = registered.find(entry => entry.options.name === 'conversation.composer')
  assert.ok(composer, '应注册 conversation.composer')
  assert.equal(composer.options.priority, -2)
  assert.equal(composer.options.locale, 'root-password')
  const approval = { kind: 'approval' }
  assert.equal(composer.options.select({ pendingInteraction: approval, sessionId: 's1' }), approval)
  assert.equal(composer.options.select({ pendingInteraction: { kind: 'question' }, sessionId: 's1' }), null)
  assert.equal(composer.options.select({ pendingInteraction: { kind: 'plan-review' }, sessionId: 's1' }), null)
  const intentQuestion = {
    kind: 'question',
    key: 'question:1',
    sessionId: 's1',
    questions: [{ id: 'cua-app-access', question: '?', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }],
  }
  assert.equal(composer.options.select({ pendingInteraction: intentQuestion, sessionId: 's1' }), intentQuestion)
  assert.equal(composer.options.select({ pendingInteraction: undefined, sessionId: undefined }), null)

  // 用捕获到的 shell.overlay 组件做一次服务端渲染冒烟：审批队首显示工具、本地化原因、
  // 请求会话 / 子代理与按钮，且仍是同一个 aria-modal 模态外壳。
  const zh = localeRegistrations.find(item => item.language === 'zh').dictionary
  const translate = (key, params) => String(zh[key] ?? key)
    .replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))
  const renderedApproval = {
    kind: 'approval',
    key: 'approval:1',
    sessionId: 'sub-1',
    toolName: 'bash',
    callId: 'call-1',
    reason: '列出目录',
    displayReason: { en: 'List files', zh: '列出目录' },
    answerable: true,
    answer: async () => {},
  }
  const byId = {
    'sub-1': {
      id: 'sub-1', title: '子会话标题', displayTitle: '子会话标题', origin: 'subagent', parentId: 'main-1',
      running: false, retainedBy: {}, blank: false, updatedAt: 0,
    },
    'main-1': { id: 'main-1', title: '主会话', displayTitle: '主会话', running: false, retainedBy: {}, blank: false, updatedAt: 0 },
  }
  const listed = {
    ids: Object.keys(byId),
    byId,
    phase: 'ready',
    projectionsBySession: {
      'main-1': {
        state: 'ready',
        error: null,
        values: {
          subagentCatalog: [{ id: 'sub-1', createdAt: 1, mode: 'continuable', name: 'log-reader', label: '整理日志' }],
        },
      },
    },
  }
  // 审批请求来自子会话 sub-1，其父会话 main-1 属于「主会话工作区」；子会话自己被算在另一个工作区，
  // 用来确认「工作区」取的是父会话而不是请求会话本身。
  workspaceItems = [
    { workspaceId: 'ws-main', title: '主会话工作区', path: '/Users/lz/main', sessionIds: ['main-1'] },
    { workspaceId: 'ws-sub', title: '子会话工作区', path: '/Users/lz/sub', sessionIds: ['sub-1'] },
  ]
  const pendingMap = new Map([['sub-1', renderedApproval]])
  const pendingSource = { getSnapshot: () => pendingMap, subscribe: () => () => {} }
  const listedSource = { getSnapshot: () => listed, subscribe: () => () => {} }
  const require = createRequire(import.meta.url)
  const react = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const markup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: pendingSource,
    sessionList: listedSource,
    workspaceList,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(markup.includes('role="dialog"'))
  assert.ok(markup.includes('aria-modal="true"'))
  assert.ok(markup.includes('data-root-password-source="approval"'))
  assert.ok(markup.includes('data-root-password-kind="tool-approval"'), '工具审批卡应标记 tool-approval 供样式精确定位')
  // 工具审批卡不设标题：不渲染标题区 / h2，不设置 aria-labelledby，改用 aria-label 保留可访问名称。
  assert.ok(!markup.includes('确认工具调用'), '工具审批卡不再显示固定标题')
  assert.ok(!markup.includes('dsh-root-password-head'), '工具审批卡不渲染标题区')
  assert.ok(!markup.includes('dsh-root-password-title'), '工具审批卡不渲染 dsh-root-password-title')
  assert.ok(!markup.includes('<h2'), '工具审批卡不渲染 h2 标题')
  assert.ok(!markup.includes('aria-labelledby='), '无标题的审批卡不设置 aria-labelledby')
  assert.ok(markup.includes('aria-label="工具 bash"'), '审批卡用 aria-label 保留可访问名称')
  assert.ok(markup.includes('bash'))
  assert.ok(markup.includes('列出目录'))
  assert.ok(markup.includes('工具'))
  assert.ok(markup.includes('>允许</button>'), '允许按钮文案应为「允许」')
  assert.ok(!markup.includes('允许一次'), '审批卡不再显示「允许一次」')
  assert.ok(markup.includes('拒绝'))
  assert.ok(!markup.includes('sudo 密码'))
  // 每张卡首次渲染先进入 1 秒冷却：整卡标出冷却态，两个决定按钮都必须禁用。
  assert.ok(markup.includes('data-root-password-cooling="true"'))
  assert.ok(markup.includes('aria-disabled="true"'), '非密码卡冷却中整卡应标为不可操作')
  assert.ok((markup.match(/disabled=""/g) ?? []).length >= 2, '冷却中拒绝与允许按钮都应禁用')
  // 不再渲染任何冷却提示，也没有隐藏占位节点。
  assert.ok(!markup.includes('data-root-password-cooling-hint'))
  assert.ok(!markup.includes('data-root-password-cooldown-state'))
  assert.ok(!markup.includes('dsh-root-password-cooldown'))
  assert.ok(!markup.includes('请稍候，冷却结束后再操作。'))
  // 审批卡移除按键说明、黄色警告与「请求来源」标题，也不再显示主 / 子智能体、会话标题或创建标签。
  assert.ok(!markup.includes('按 Enter 允许一次'))
  assert.ok(!markup.includes('Esc 拒绝'))
  assert.ok(!markup.includes('批准后该工具调用会继续执行'))
  assert.ok(!markup.includes('dsh-root-password-warning'))
  assert.ok(!markup.includes('请求来源'))
  assert.ok(!markup.includes('主智能体'), '审批卡不再显示主智能体行')
  assert.ok(!markup.includes('子智能体'), '审批卡不再显示子智能体行')
  assert.ok(!markup.includes('>主会话</span>'), '审批卡不显示父会话标题')
  assert.ok(!markup.includes('子会话标题'), '审批卡不显示子会话标题')
  assert.ok(!markup.includes('整理日志'), '审批卡不显示子智能体创建标签')
  assert.ok(!markup.includes('log-reader'), '审批卡不显示代理名')
  assert.ok(markup.includes('>工作区</span>'), '审批卡应显示工作区标签')
  assert.ok(markup.includes('主会话工作区'), '工作区应取父会话所属工作区')
  assert.ok(!markup.includes('子会话工作区'), '子智能体请求不取子会话自己的工作区')
  assert.ok(markup.indexOf('>工具</span>') >= 0, '审批卡应显示工具标签')
  assert.ok(markup.indexOf('>工作区</span>') < markup.indexOf('>工具</span>'), '工作区应紧邻工具上方')

  // 工作区列表尚未到达（或会话未归组）时不渲染「工作区」行。
  const noWorkspaceMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: pendingSource,
    sessionList: listedSource,
    workspaceList: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} },
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(!noWorkspaceMarkup.includes('>工作区</span>'))
  assert.ok(!noWorkspaceMarkup.includes('>远程主机</span>'))
  assert.ok(!noWorkspaceMarkup.includes('主智能体'))
  assert.ok(!noWorkspaceMarkup.includes('子智能体'))
  const noWorkspaceMeta = noWorkspaceMarkup.match(/<div class="dsh-root-password-meta">([\s\S]*?)<\/div>/)?.[1] ?? ''
  assert.ok(noWorkspaceMeta.includes('>工具</span>'), '无工作区时工具行仍是 meta 唯一一行')
  assert.ok(!noWorkspaceMeta.includes('>工作区</span>'))

  // 取不到请求会话 / 来源时仍渲染工具行，且它是 meta 唯一一行。
  const orphanApproval = { ...renderedApproval, key: 'approval:orphan', sessionId: undefined }
  const orphanMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: {
      getSnapshot: () => new Map([['orphan', orphanApproval]]),
      subscribe: () => () => {},
    },
    sessionList: {
      getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
      subscribe: () => () => {},
    },
    workspaceList: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} },
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(orphanMarkup.includes('>工具</span>') && orphanMarkup.includes('bash'), '无来源时仍应显示工具行')
  assert.ok(!orphanMarkup.includes('>工作区</span>'))
  assert.ok(!orphanMarkup.includes('主智能体') && !orphanMarkup.includes('子智能体'))

  // 审批卡的命令与远程主机来自订阅 effect；SSR 不跑 effect，因此把第 11 个 useState（index 10，toolCall）
  // 与追加在末尾的远程主机 state（index 12）直接种子化，验证整张卡的阅读顺序：
  // 远程主机 → 工作区 → 工具 → 说明 → 命令，且命令块没有标题。
  let stateCalls = 0
  const seededApprovalReact = {
    ...react,
    useState(initial) {
      const index = stateCalls++
      if (index === 10) {
        return react.useState({
          approvalKey: approvalQueueKey('sub-1', 'approval:1'),
          call: {
            name: 'bash',
            arguments: JSON.stringify({ description: '隐藏的审批说明', command: 'echo approval-order' }),
          },
        })
      }
      if (index === 12) {
        return react.useState({
          approvalKey: approvalQueueKey('sub-1', 'approval:1'),
          host: { id: 'ssh-lgz', cwd: '/home/lgz' },
        })
      }
      return react.useState(initial)
    },
  }
  const seededClient = loadClientExports({ document: fakeDocument }, seededApprovalReact)
  seededClient.apply(ctx)
  const seededOverlay = registered.filter(entry => entry.options.name === 'shell.overlay').at(-1)
  assert.ok(seededOverlay, '应再次注册 shell.overlay')
  const seededMarkup = renderToStaticMarkup(react.createElement(seededOverlay.component, {
    t: translate,
    pendingInteractions: pendingSource,
    sessionList: listedSource,
    workspaceList,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  const order = [
    ['远程主机', seededMarkup.indexOf('>远程主机</span>')],
    ['工作区', seededMarkup.indexOf('>工作区</span>')],
    ['工具', seededMarkup.indexOf('>工具</span>')],
    ['说明', seededMarkup.indexOf('class="dsh-root-password-intro">列出目录')],
    ['命令', seededMarkup.indexOf('echo approval-order')],
  ]
  for (const [name, at] of order) assert.ok(at >= 0, `审批卡应显示${name}`)
  for (let index = 1; index < order.length; index++) {
    assert.ok(
      order[index - 1][1] < order[index][1],
      `${order[index - 1][0]}应排在${order[index][0]}之前`,
    )
  }
  assert.ok(!seededMarkup.includes('主智能体') && !seededMarkup.includes('子智能体'))
  assert.ok(seededMarkup.includes('ssh-lgz'), '远程主机行应显示 host id')
  assert.ok(
    seededMarkup.includes('class="dsh-root-password-meta-label">远程主机</span>')
    && seededMarkup.includes('class="dsh-root-password-meta-value dsh-root-password-description">ssh-lgz</span>'),
    '远程主机行使用与工作区相同的 meta label / value 样式',
  )
  assert.ok(!seededMarkup.includes('将执行的命令'), '命令块不应显示「将执行的命令」标题')
  assert.ok(!seededMarkup.includes('Command to run'))
  // aria-describedby 按新 DOM 阅读顺序列出：说明 → 命令（参数区在命令之后）；sudo 见下一测试。
  const seededDescribedBy = seededMarkup.match(/aria-describedby="([^"]*)"/)?.[1]?.split(' ') ?? []
  const seededIntroId = seededMarkup.match(/<p id="([^"]+)" class="dsh-root-password-intro"/)?.[1]
  const seededCommandId = seededMarkup.match(/<pre id="([^"]+)" class="dsh-root-password-command"/)?.[1]
  assert.ok(seededIntroId !== undefined && seededCommandId !== undefined)
  assert.ok(seededDescribedBy.includes(seededIntroId), 'aria-describedby 应引用说明')
  assert.ok(seededDescribedBy.includes(seededCommandId), 'aria-describedby 应引用命令')
  assert.ok(
    seededDescribedBy.indexOf(seededIntroId) < seededDescribedBy.indexOf(seededCommandId),
    'aria-describedby 应先说明后命令（与 DOM 阅读顺序一致）',
  )

  // 追加的 SSR 场景（SSR 不跑 effect，同样按 index 10 / 12 种子化 toolCall 与 remoteHost）：
  // 本地 host=null 不显示远程主机行；非绑定工具即使 host 非空也不显示；工作区缺失时远程主机行
  // 直接紧邻工具行上方；requester 信息缺失但 host 存在时仍显示远程主机行。
  const renderSeededApproval = ({
    approvalItem,
    remoteHostSeed,
    toolCallSeed,
    sessionListSnapshot = listedSource,
    workspaceSnapshot = workspaceList,
  }) => {
    let calls = 0
    const seededReact = {
      ...react,
      useState(initial) {
        const index = calls++
        if (index === 10) return react.useState(toolCallSeed)
        if (index === 12) return react.useState(remoteHostSeed)
        return react.useState(initial)
      },
    }
    const client = loadClientExports({ document: fakeDocument }, seededReact)
    client.apply(ctx)
    const entry = registered.filter(item => item.options.name === 'shell.overlay').at(-1)
    assert.ok(entry, '应注册 shell.overlay')
    return renderToStaticMarkup(react.createElement(entry.component, {
      t: translate,
      pendingInteractions: {
        getSnapshot: () => new Map([[approvalItem.sessionId ?? 'approval', approvalItem]]),
        subscribe: () => () => {},
      },
      sessionList: sessionListSnapshot,
      workspaceList: workspaceSnapshot,
      sessions,
      resolveText: text => text.zh ?? text.en,
    }))
  }
  const approvalKey = approvalQueueKey('sub-1', 'approval:1')
  const toolCallSeed = {
    approvalKey,
    call: {
      name: 'bash',
      arguments: JSON.stringify({ description: '隐藏的审批说明', command: 'echo approval-order' }),
    },
  }
  const remoteHostSeed = { approvalKey, host: { id: 'ssh-lgz', cwd: '/home/lgz' } }
  const emptyWorkspaces = { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} }

  const localHostMarkup = renderSeededApproval({
    approvalItem: renderedApproval,
    remoteHostSeed: null,
    toolCallSeed,
  })
  assert.ok(!localHostMarkup.includes('>远程主机</span>'), '本地 host=null 不显示远程主机行')
  assert.ok(!localHostMarkup.includes('主智能体') && !localHostMarkup.includes('子智能体'))
  assert.ok(localHostMarkup.indexOf('>工作区</span>') < localHostMarkup.indexOf('>工具</span>'), '无远程主机时工作区紧邻工具上方')

  const pmApproval = { ...renderedApproval, key: 'approval:pm', toolName: 'plugin_manager' }
  const pmApprovalKey = approvalQueueKey('sub-1', 'approval:pm')
  const pmMarkup = renderSeededApproval({
    approvalItem: pmApproval,
    remoteHostSeed: { approvalKey: pmApprovalKey, host: { id: 'ssh-lgz', cwd: '/home/lgz' } },
    toolCallSeed: { approvalKey: pmApprovalKey, call: { name: 'plugin_manager', arguments: '{}' } },
  })
  assert.ok(pmMarkup.includes('plugin_manager'))
  assert.ok(!pmMarkup.includes('>远程主机</span>'), '非绑定工具（plugin_manager）即使 host 非空也不显示远程主机行')

  const noWorkspaceHostMarkup = renderSeededApproval({
    approvalItem: renderedApproval,
    remoteHostSeed,
    toolCallSeed,
    workspaceSnapshot: emptyWorkspaces,
  })
  assert.ok(noWorkspaceHostMarkup.includes('>远程主机</span>'), '工作区缺失时仍显示远程主机行')
  assert.ok(!noWorkspaceHostMarkup.includes('>工作区</span>'))
  assert.ok(!noWorkspaceHostMarkup.includes('主智能体') && !noWorkspaceHostMarkup.includes('子智能体'))
  assert.ok(
    noWorkspaceHostMarkup.indexOf('>远程主机</span>') < noWorkspaceHostMarkup.indexOf('>工具</span>'),
    '无工作区时远程主机行仍在工具行之前',
  )

  const emptySessionList = {
    getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
    subscribe: () => () => {},
  }
  const orphanApprovalKey = approvalQueueKey(undefined, renderedApproval.key)
  const orphanApprovalItem = { ...renderedApproval, sessionId: undefined }
  const orphanHostMarkup = renderSeededApproval({
    approvalItem: orphanApprovalItem,
    remoteHostSeed: { approvalKey: orphanApprovalKey, host: { id: 'ssh-lgz', cwd: '/home/lgz' } },
    toolCallSeed: {
      approvalKey: orphanApprovalKey,
      call: { name: 'bash', arguments: JSON.stringify({ command: 'echo orphan' }) },
    },
    sessionListSnapshot: emptySessionList,
    workspaceSnapshot: emptyWorkspaces,
  })
  assert.ok(orphanHostMarkup.includes('>远程主机</span>') && orphanHostMarkup.includes('ssh-lgz'), 'requester 信息缺失但 host 存在时仍显示远程主机行')
  assert.ok(!orphanHostMarkup.includes('主智能体') && !orphanHostMarkup.includes('子智能体'))
  assert.ok(!orphanHostMarkup.includes('>工作区</span>'))
  assert.ok(orphanHostMarkup.indexOf('>远程主机</span>') < orphanHostMarkup.indexOf('>工具</span>'), 'requester 缺失时远程主机行仍在工具行之前')

  // composer 占位：只是一条无按钮的短文案，不重复渲染审批卡。
  const placeholder = renderToStaticMarkup(react.createElement(composer.component, { t: translate }))
  assert.ok(placeholder.includes('data-root-password-approval-placeholder'))
  assert.ok(placeholder.includes('该审批已在全局等待队列中处理'))
  assert.ok(!placeholder.includes('<button'))

  // CUA app access（kind=question + intent.kind=approval）：保留上游全部字段与交互，额外显示来源，
  // 不加「确认工具调用」总标题。
  const appQuestion = {
    kind: 'question',
    key: 'question:approval:1',
    sessionId: 'sub-1',
    questions: [{
      id: 'cua-app-access',
      question: 'Allow computer use to launch if needed, read, capture, and control Google Chrome?',
      detail: 'raw detail',
      intent: {
        kind: 'approval',
        approve: 'Allow for this session',
        reject: 'Deny',
        remember: { approve: 'Always allow', reject: 'Always deny' },
        subject: { name: 'Google Chrome', icon: 'https://example.test/icon.png' },
        display: {
          question: { en: 'Allow computer use...', zh: '允许智能体自动操作此应用吗？' },
          detail: { en: 'Once allowed...', zh: '允许后，智能体将能够查看并操作此应用。你可随时在插件设置中管理应用权限。' },
          approve: { en: 'Allow for this session', zh: '本会话允许' },
        },
      },
    }],
    getSnapshot: () => ({
      channel: 'waterfall',
      closed: false,
      autoReject: { remainingMs: 25_000, hold() {} },
    }),
    subscribe: () => () => {},
    answer: async () => {},
  }
  const appMap = new Map([['sub-1', appQuestion]])
  const appMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: { getSnapshot: () => appMap, subscribe: () => () => {} },
    sessionList: listedSource,
    workspaceList,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(appMarkup.includes('data-root-password-kind="question-approval"'))
  assert.ok(appMarkup.includes('data-root-password-cooling="true"'))
  assert.ok(!appMarkup.includes('data-root-password-cooling-hint'))
  assert.ok(appMarkup.includes('允许智能体自动操作此应用吗？'))
  const appTitleId = appMarkup.match(/<h2 id="([^"]+)" class="dsh-root-password-title">允许智能体自动操作此应用吗？<\/h2>/)?.[1]
  const appLabelledBy = appMarkup.match(/aria-labelledby="([^"]*)"/)?.[1]
  assert.ok(appTitleId !== undefined && appLabelledBy === appTitleId, 'approval-intent question 卡保留 questionTitle 标题与 aria-labelledby')
  assert.ok(!appMarkup.includes('aria-label="工具'), 'question 卡不设置工具审批卡的 aria-label')
  assert.ok(appMarkup.includes('允许后，智能体将能够查看并操作此应用。你可随时在插件设置中管理应用权限。'))
  assert.ok(appMarkup.includes('Google Chrome') && appMarkup.includes('https://example.test/icon.png'))
  assert.ok(appMarkup.includes('风险提示'))
  assert.ok(appMarkup.includes('自动电脑操作风险提示'))
  assert.ok(appMarkup.includes('记住对此应用的选择'))
  assert.ok(appMarkup.includes('本会话允许'))
  assert.ok(appMarkup.includes('拒绝 (25s)'))
  assert.ok(!appMarkup.includes('主智能体'), 'CUA 卡不再显示主智能体行')
  assert.ok(!appMarkup.includes('子智能体'), 'CUA 卡不再显示子智能体行')
  assert.ok(!appMarkup.includes('>主会话</span>'), 'CUA 卡不显示父会话标题')
  assert.ok(!appMarkup.includes('整理日志'), 'CUA 卡不显示子智能体创建标签')
  assert.ok(appMarkup.includes('>工作区</span>') && appMarkup.includes('主会话工作区'))
  assert.ok(
    appMarkup.indexOf('允许后，智能体将能够查看并操作此应用') < appMarkup.indexOf('>工作区</span>'),
    '工作区行仍在描述之后',
  )
  assert.ok(!appMarkup.includes('子会话工作区'), 'CUA 卡的工作区取父会话所属工作区')
  assert.ok(!appMarkup.includes('子会话标题'), 'CUA 卡不显示子会话标题')
  assert.ok(!appMarkup.includes('log-reader'))
  assert.ok(!appMarkup.includes('请求来源'))
  assert.ok(!appMarkup.includes('确认工具调用'))
  assert.ok(!appMarkup.includes('将执行的命令'))
  assert.ok(!appMarkup.includes('工具参数'))

  // 没有工作区归属时 CUA 卡也不渲染工作区行，更不会退回显示主 / 子智能体。
  const appNoWorkspaceMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: { getSnapshot: () => appMap, subscribe: () => () => {} },
    sessionList: listedSource,
    workspaceList: emptyWorkspaces,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(!appNoWorkspaceMarkup.includes('>工作区</span>'))
  assert.ok(!appNoWorkspaceMarkup.includes('主智能体') && !appNoWorkspaceMarkup.includes('子智能体'))
  assert.ok(appNoWorkspaceMarkup.includes('允许智能体自动操作此应用吗？'))

  // CUA system input：只有上游实际给出的标题 / 描述 / 允许文案与倒计时，不凭空加 subject / warning / remember。
  const systemQuestion = {
    ...appQuestion,
    key: 'question:approval:2',
    questions: [{
      id: 'cua-system-input',
      question: 'Allow the agent to directly control your keyboard and mouse?',
      detail: 'raw detail',
      intent: {
        kind: 'approval',
        approve: 'Allow for this session',
        reject: 'Deny',
        display: {
          question: { en: 'Allow the agent to directly control your keyboard and mouse?', zh: '允许智能体直接控制你的键盘和鼠标吗？' },
          detail: {
            en: 'Once allowed...',
            zh: '允许后，智能体可直接输入按键、移动和点击鼠标，可能会打断你当前的操作。授权仅在当前会话内有效，关闭会话或重启 DeepSeek Harness 后自动失效。',
          },
          approve: { en: 'Allow for this session', zh: '本会话允许' },
        },
      },
    }],
  }
  const systemMap = new Map([['sub-1', systemQuestion]])
  const systemMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: { getSnapshot: () => systemMap, subscribe: () => () => {} },
    sessionList: listedSource,
    workspaceList,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(systemMarkup.includes('允许智能体直接控制你的键盘和鼠标吗？'))
  assert.ok(systemMarkup.includes('授权仅在当前会话内有效，关闭会话或重启 DeepSeek Harness 后自动失效。'))
  assert.ok(systemMarkup.includes('本会话允许'))
  assert.ok(systemMarkup.includes('拒绝 (25s)'))
  assert.ok(!systemMarkup.includes('主智能体') && !systemMarkup.includes('子智能体'))
  assert.ok(!systemMarkup.includes('>主会话</span>') && !systemMarkup.includes('整理日志'))
  assert.ok(systemMarkup.includes('>工作区</span>') && systemMarkup.includes('主会话工作区'))
  assert.ok(!systemMarkup.includes('子会话标题'))
  assert.ok(!systemMarkup.includes('log-reader'))
  assert.ok(!systemMarkup.includes('风险提示'))
  assert.ok(!systemMarkup.includes('记住对此应用的选择'))
  assert.ok(!systemMarkup.includes('确认工具调用'))

  // 其他 intent.kind=approval 的问题：display 缺省时退回 raw question/detail 与 intent 原始按钮值。
  const genericQuestion = {
    ...systemQuestion,
    key: 'question:approval:3',
    questions: [{
      id: 'vendor-approval',
      question: 'Allow vendor action?',
      detail: 'Vendor detail',
      intent: { kind: 'approval', approve: 'Approve vendor', reject: 'Decline vendor' },
    }],
  }
  const genericMap = new Map([['sub-1', genericQuestion]])
  const genericMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translate,
    pendingInteractions: { getSnapshot: () => genericMap, subscribe: () => () => {} },
    sessionList: listedSource,
    workspaceList,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(genericMarkup.includes('Allow vendor action?'))
  assert.ok(genericMarkup.includes('Vendor detail'))
  assert.ok(genericMarkup.includes('Approve vendor'))
  assert.ok(genericMarkup.includes('拒绝'))
  assert.ok(!genericMarkup.includes('主智能体') && !genericMarkup.includes('子智能体'))
  assert.ok(!genericMarkup.includes('>主会话</span>') && !genericMarkup.includes('整理日志'))
  assert.ok(genericMarkup.includes('>工作区</span>') && genericMarkup.includes('主会话工作区'))
  assert.ok(!genericMarkup.includes('子会话标题'))
  assert.ok(!genericMarkup.includes('log-reader'))
  assert.ok(!genericMarkup.includes('确认工具调用'))

  // 卸载：effect 的清理函数全部应可安全调用。
  for (const dispose of effects) dispose()
})

test('sudo 卡：不显示「请求来源」标题与主 / 子智能体行，只保留工作区行', () => {
  // SSR 不执行轮询 effect：替换 React.useState 的前两次初始值（0 = prompts，1 = receivedAt），
  // 把一条 sudo 提示直接交给「刚收到」的首屏渲染，使其处于冷却首帧而不是过期态。
  const require = createRequire(import.meta.url)
  const react = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const sudoPrompts = [{
    id: 'sudo-1',
    kind: 'password',
    description: '安装 nginx',
    command: 'apt-get install -y nginx',
    cwd: '/srv/app',
    hostLabel: null,
    user: 'lz',
    attempt: 1,
    maxAttempts: 3,
    lastError: null,
    reason: null,
    createdAt: Date.now(),
    remainingMs: 120_000,
    requester: {
      sessionId: 'sub-1',
      parentSessionId: 'main-1',
    },
  }]
  let stateCalls = 0
  const seededReact = {
    ...react,
    useState(initial) {
      const index = stateCalls++
      if (index === 0) return react.useState(sudoPrompts)
      if (index === 1) return react.useState(Date.now())
      return react.useState(initial)
    },
  }
  const fakeDocument = {
    createElement() {
      return { dataset: {}, textContent: '', remove() {} }
    },
    head: { appendChild() {} },
  }
  const clientExports = loadClientExports({
    document: fakeDocument,
    window: { location: { protocol: 'https:', hostname: 'localhost' } },
  }, seededReact)
  const registered = []
  const pendingInteractions = { getSnapshot: () => new Map(), subscribe: () => () => {} }
  const sudoListed = {
    ids: ['main-1', 'sub-1'],
    byId: {
      'main-1': {
        id: 'main-1', title: '主会话', displayTitle: '主会话',
        running: false, retainedBy: {}, blank: false, updatedAt: 0,
      },
      'sub-1': {
        id: 'sub-1', title: '子会话标题', displayTitle: '子会话标题', origin: 'subagent', parentId: 'main-1',
        running: false, retainedBy: {}, blank: false, updatedAt: 0,
      },
    },
    phase: 'ready',
    projectionsBySession: {
      'main-1': {
        state: 'ready',
        error: null,
        values: {
          subagentCatalog: [{ id: 'sub-1', createdAt: 1, mode: 'continuable', name: 'log-reader', label: '整理日志' }],
        },
      },
    },
  }
  const sessionList = {
    getSnapshot: () => sudoListed,
    subscribe: () => () => {},
  }
  const sessions = { list: sessionList, retain() { throw new Error('本测试不应 retain 会话') } }
  const workspaceList = {
    getSnapshot: () => ({
      items: [
        { workspaceId: 'ws-main', title: '主会话工作区', path: '/Users/lz/main', sessionIds: ['main-1'] },
        { workspaceId: 'ws-sub', title: '子会话工作区', path: '/Users/lz/sub', sessionIds: ['sub-1'] },
      ],
    }),
    subscribe: () => () => {},
  }
  clientExports.apply({
    effect(callback) { callback() },
    locale: { register() { return () => {} }, resolveText: text => typeof text === 'string' ? text : text.en },
    slots: {
      inject(name, callback) { return callback() },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    uiSession: { pendingInteractions, pendingDomains: [] },
    sessions,
    workspaces: { list: workspaceList },
  })
  const overlay = registered.find(entry => entry.options.name === 'shell.overlay')
  assert.ok(overlay, '应注册 shell.overlay')
  const markup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translateZh,
    pendingInteractions,
    sessionList,
    workspaceList,
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(markup.includes('data-root-password-source="sudo"'))
  // 冷却首帧：密码输入框与显示 / 隐藏按钮已经可用，决定按钮仍禁用；整卡不标 aria-disabled。
  assert.ok(markup.includes('data-root-password-cooling="true"'), '首帧应处于冷却态')
  const passwordInputTag = markup.match(/<input[^>]*class="dsh-root-password-input"[^>]*>/)?.[0]
  assert.ok(passwordInputTag !== undefined, 'sudo 卡应渲染密码输入框')
  assert.ok(!/\sdisabled=""/.test(passwordInputTag), '冷却首帧密码输入框不应禁用，出现即可输入密码')
  const eyeButtonTag = markup.match(/<button[^>]*class="dsh-root-password-eye"[^>]*>/)?.[0]
  assert.ok(eyeButtonTag !== undefined, 'sudo 卡应渲染显示 / 隐藏按钮')
  assert.ok(!/\sdisabled=""/.test(eyeButtonTag), '冷却首帧显示 / 隐藏按钮不应禁用')
  const decisionButtons = markup.match(/<button[^>]*class="dsh-root-password-button[^"]*"[^>]*>/g) ?? []
  assert.equal(decisionButtons.length, 2, 'sudo 卡应有取消与提交两个决定按钮')
  for (const button of decisionButtons) {
    assert.ok(/\sdisabled=""/.test(button), '冷却期间取消与提交按钮仍应禁用')
  }
  assert.ok(!markup.includes('aria-disabled="true"'), '密码输入框可用时整卡不应标为 aria-disabled')
  assert.ok(!markup.includes('data-root-password-kind='), 'sudo 卡不带 approval kind 标记，说明样式不受工具审批卡覆写影响')
  assert.ok(markup.includes('以 root 权限运行命令'))
  const sudoTitleId = markup.match(/<h2 id="([^"]+)" class="dsh-root-password-title">/)?.[1]
  const sudoLabelledBy = markup.match(/aria-labelledby="([^"]*)"/)?.[1]
  assert.ok(sudoTitleId !== undefined && sudoLabelledBy === sudoTitleId, 'sudo 卡保留原标题并用标题 id 作为 aria-labelledby')
  assert.ok(markup.includes('apt-get install -y nginx'))
  assert.ok(!markup.includes('请求来源'))
  assert.ok(!markup.includes('dsh-root-password-requester-heading'))
  assert.ok(!markup.includes('主智能体'), 'sudo 卡不再显示主智能体行')
  assert.ok(!markup.includes('子智能体'), 'sudo 卡不再显示子智能体行')
  assert.ok(!markup.includes('>主会话</span>'), 'sudo 卡不显示父会话标题')
  assert.ok(!markup.includes('整理日志'), 'sudo 卡不显示子智能体创建标签')
  assert.ok(markup.includes('>工作区</span>') && markup.includes('主会话工作区'))
  assert.ok(!markup.includes('子会话工作区'), 'sudo 卡的工作区取父会话所属工作区')
  assert.ok(
    markup.indexOf('安装 nginx') < markup.indexOf('>工作区</span>'),
    '工作区行仍在用途说明之后',
  )
  assert.ok(markup.indexOf('>工作区</span>') < markup.indexOf('apt-get install -y nginx'), '工作区行仍在命令之前')
  assert.ok(!markup.includes('子会话标题'), 'sudo 卡不显示会话标题')
  assert.ok(!markup.includes('log-reader'), 'sudo 卡不显示代理名')
  assert.ok(!markup.includes('sub-1'), 'sudo 卡不显示会话 id')
  // 说明位置未变：sudo 的 aria-describedby 仍是 说明 → 警告 → 命令。
  const sudoIntroId = markup.match(/<p id="([^"]+)" class="dsh-root-password-intro"/)?.[1]
  const sudoWarningId = markup.match(/<p id="([^"]+)" class="dsh-root-password-warning"/)?.[1]
  const sudoCommandId = markup.match(/<pre id="([^"]+)" class="dsh-root-password-command"/)?.[1]
  const sudoDescribedBy = markup.match(/aria-describedby="([^"]*)"/)?.[1]?.split(' ') ?? []
  assert.ok(sudoIntroId !== undefined && sudoWarningId !== undefined && sudoCommandId !== undefined)
  assert.deepEqual(sudoDescribedBy, [sudoIntroId, sudoWarningId, sudoCommandId])

  // 无工作区时不渲染工作区行，也不补出主 / 子智能体行。
  stateCalls = 0
  const noWorkspaceSudoMarkup = renderToStaticMarkup(react.createElement(overlay.component, {
    t: translateZh,
    pendingInteractions,
    sessionList,
    workspaceList: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} },
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(!noWorkspaceSudoMarkup.includes('>工作区</span>'))
  assert.ok(!noWorkspaceSudoMarkup.includes('主智能体') && !noWorkspaceSudoMarkup.includes('子智能体'))
  assert.ok(noWorkspaceSudoMarkup.includes('apt-get install -y nginx'))
})

test('审批卡参数区：全部参数直接显示、命令去重、转义与边界', () => {
  const clientExports = loadClientExports()
  const { ApprovalArguments } = clientExports
  assert.equal(typeof ApprovalArguments, 'function')
  const require = createRequire(import.meta.url)
  const react = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const render = (view, omitKey = null) => renderToStaticMarkup(react.createElement(ApprovalArguments, {
    id: 'params',
    view,
    omitKey,
    t: translateZh,
  }))

  // read：全部顶层参数按 JSON 顺序直接显示，没有任何折叠层。
  const readHtml = render(approvalArguments(JSON.stringify({
    file_path: '/Users/lz/demo/src/index.ts',
    offset: 10,
    limit: 50,
    options: { recursive: true },
  })))
  assert.ok(readHtml.includes('data-root-password-params=""'))
  assert.ok(!readHtml.includes('工具参数'))
  assert.ok(!readHtml.includes('params-title'))
  assert.ok(readHtml.includes('file_path'))
  assert.ok(readHtml.includes('/Users/lz/demo/src/index.ts'))
  assert.ok(readHtml.includes('offset') && readHtml.includes('>10<'))
  assert.ok(readHtml.includes('limit') && readHtml.includes('>50<'))
  assert.ok(readHtml.includes('options') && readHtml.includes('recursive'))
  assert.ok(!readHtml.includes('<details'))
  assert.ok(!readHtml.includes('展开全部参数'))
  assert.ok(!readHtml.includes('收起全部参数'))
  assert.ok(!readHtml.includes('data-root-password-params-all'))
  assert.deepEqual(
    [...readHtml.matchAll(/data-root-password-param-key="([^"]+)"/g)].map(match => match[1]),
    ['file_path', 'offset', 'limit', 'options'],
  )

  // edit：路径与替换前后文本都要显示。
  const editHtml = render(approvalArguments(JSON.stringify({
    file_path: '/tmp/example.ts',
    old_string: 'const value = 1',
    new_string: 'const value = 2',
    replace_all: false,
  })))
  assert.ok(editHtml.includes('/tmp/example.ts'))
  assert.ok(editHtml.includes('old_string') && editHtml.includes('const value = 1'))
  assert.ok(editHtml.includes('new_string') && editHtml.includes('const value = 2'))
  assert.ok(editHtml.includes('replace_all'))

  // bash / terminal_send：命令键已被命令块占用；审批附带的顶层键（含 timeoutMs）不显示，其余参数照常。
  const bashHtml = render(approvalArguments(JSON.stringify({
    description: '列出目录',
    command: 'ls -la',
    timeoutMs: 30000,
    sandbox_permissions: 'danger-full-access',
    justification: '需要查看目录内容',
  })), 'command')
  assert.ok(!bashHtml.includes('description'))
  assert.ok(!bashHtml.includes('列出目录'))
  assert.ok(!bashHtml.includes('sandbox_permissions'))
  assert.ok(!bashHtml.includes('danger-full-access'))
  assert.ok(!bashHtml.includes('justification'))
  assert.ok(!bashHtml.includes('需要查看目录内容'))
  assert.ok(!bashHtml.includes('timeoutMs'))
  assert.ok(!bashHtml.includes('30000'))
  assert.ok(!bashHtml.includes('>command<'))
  assert.ok(!bashHtml.includes('ls -la'))
  // 只剩隐藏键 + 命令时，命令由命令块显示，参数区整体不渲染（也不显示「（无参数）」）。
  const onlyHiddenArgs = JSON.stringify({
    description: '列出目录',
    sandbox_permissions: 'danger-full-access',
    justification: '需要查看目录内容',
    timeoutMs: 30000,
    command: 'ls -la',
  })
  const onlyHiddenView = approvalArguments(onlyHiddenArgs)
  assert.equal(onlyHiddenView.empty, false)
  assert.deepEqual(onlyHiddenView.rows.map(row => row.key), ['command'])
  assert.equal(render(onlyHiddenView, 'command'), '')
  assert.equal(render(approvalArguments(JSON.stringify({
    description: '列出目录',
    sandbox_permissions: 'danger-full-access',
    justification: '需要查看目录内容',
    timeoutMs: 30000,
  }))), '')
  const terminalHtml = render(approvalArguments(JSON.stringify({
    sessionId: 'term-1',
    text: 'echo hi\n',
    submit: true,
  })), 'text')
  assert.ok(terminalHtml.includes('sessionId') && terminalHtml.includes('term-1'))
  assert.ok(terminalHtml.includes('submit'))
  assert.ok(!terminalHtml.includes('>text<'))
  assert.ok(!terminalHtml.includes('echo hi'))
  assert.equal(render(approvalArguments(JSON.stringify({ command: 'pwd' })), 'command'), '')

  // 空参数仍明确告知；坏 JSON 回退原文；结构化值格式化为缩进 JSON。
  const emptyHtml = render(approvalArguments('{}'))
  assert.ok(!emptyHtml.includes('工具参数'))
  assert.ok(!emptyHtml.includes('params-title'))
  assert.ok(emptyHtml.includes('（无参数）'))
  const badHtml = render(approvalArguments('{"file_path":'))
  assert.ok(badHtml.includes('原始参数') && badHtml.includes('file_path'))
  const structureHtml = render(approvalArguments(JSON.stringify({ queries: ['a', 'b'], options: { deep: true } })))
  assert.ok(structureHtml.includes('queries') && structureHtml.includes('&quot;a&quot;'))
  assert.ok(structureHtml.includes('options') && structureHtml.includes('&quot;deep&quot;'))
  const nestedHtml = render(approvalArguments(JSON.stringify({
    options: { description: '保留的嵌套说明', sandbox_permissions: 'nested', justification: 'nested', timeoutMs: 1500 },
  })))
  assert.ok(nestedHtml.includes('options') && nestedHtml.includes('保留的嵌套说明'))
  assert.ok(nestedHtml.includes('sandbox_permissions') && nestedHtml.includes('justification'))
  assert.ok(nestedHtml.includes('timeoutMs') && nestedHtml.includes('1500'))
  assert.ok(renderToStaticMarkup(react.createElement(ApprovalArguments, { view: null, t: translateZh })) === '')

  // 参数是不可信文本：HTML 必须被转义；超长值截断并标注原长度。
  const evilHtml = render(approvalArguments(JSON.stringify({ content: '<img src=x onerror=alert(1)>' })))
  assert.ok(!evilHtml.includes('<img'))
  assert.ok(evilHtml.includes('&lt;img'))
  const longContent = 'A'.repeat(MAX_APPROVAL_ARGUMENT_CHARS + 123)
  const longHtml = render(approvalArguments(JSON.stringify({ content: longContent })))
  assert.ok(longHtml.includes(`…（已截断，共 ${MAX_APPROVAL_ARGUMENT_CHARS + 123} 字符）`))
})
