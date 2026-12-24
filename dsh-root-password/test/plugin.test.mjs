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
import { name, inject, apply, Config } from '../index.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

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
  assert.equal(manifest.name, 'dsh-root-password')
  assert.equal(name, manifest.name)
  assert.equal(manifest.engines.dsh, '>=0.4.0-alpha.1 <0.4.1-0')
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
  assert.match(bundle, /id:\s*"dsh-root-password"/)
  assert.ok(bundle.includes('/root-password-api/pending'))
  assert.ok(bundle.includes('"dialog"') || bundle.includes("'dialog'"))
  assert.ok(bundle.includes('conversation.composer'))
  assert.ok(bundle.includes('该审批已在全局等待队列中处理'))
  assert.ok(!bundle.includes('localStorage'))
  assert.ok(!bundle.includes('sessionStorage'))
  assert.ok(!bundle.includes('indexedDB'))
  assert.equal(typeof Config, 'function')
})

/**
 * 在无 DOM 环境下加载客户端 bundle，返回 ModuleLoader 工厂装配出的 clientExports。
 * @param {Record<string, unknown>} [sandbox] - 额外注入 vm 上下文的全局（例如最小 document）。
 * @returns {{ id: string, name: string, inject: string[], apply: Function }}
 */
function loadClientExports(sandbox = {}) {
  const bundle = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  let registration
  runInNewContext(bundle, {
    window: { __ModuleLoader__: { load(value) { registration = value } } },
    console,
    ...sandbox,
  }, { filename: 'lib/client.js' })
  assert.equal(registration.id, 'dsh-root-password')
  const require = createRequire(import.meta.url)
  const react = require('react')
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
  assert.equal(clientExports.name, 'dsh-root-password')
  assert.deepEqual(Array.from(clientExports.inject), ['slots', 'locale', 'uiSession', 'sessions'])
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
  const sessionList = {
    getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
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
    uiSession: { pendingInteractions },
    sessions,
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
  assert.equal(injected.sessionList, sessionList)
  assert.equal(injected.sessions, sessions)
  assert.equal(injected.resolveText({ en: 'Allow?' }), 'Allow?')

  const composer = registered.find(entry => entry.options.name === 'conversation.composer')
  assert.ok(composer, '应注册 conversation.composer')
  assert.equal(composer.options.priority, 0)
  assert.equal(composer.options.locale, 'root-password')
  const approval = { kind: 'approval' }
  assert.equal(composer.options.select({ pendingInteraction: approval, sessionId: 's1' }), approval)
  assert.equal(composer.options.select({ pendingInteraction: { kind: 'question' }, sessionId: 's1' }), null)
  assert.equal(composer.options.select({ pendingInteraction: { kind: 'plan-review' }, sessionId: 's1' }), null)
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
      id: 'sub-1', title: '查日志', displayTitle: '查日志', origin: 'subagent', parentId: 'main-1',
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
          subagentCatalog: [{ id: 'sub-1', createdAt: 1, mode: 'continuable', name: 'log-reader', label: '查日志' }],
        },
      },
    },
  }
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
    sessions,
    resolveText: text => text.zh ?? text.en,
  }))
  assert.ok(markup.includes('role="dialog"'))
  assert.ok(markup.includes('aria-modal="true"'))
  assert.ok(markup.includes('data-root-password-source="approval"'))
  assert.ok(markup.includes('确认工具调用'))
  assert.ok(markup.includes('bash'))
  assert.ok(markup.includes('列出目录'))
  assert.ok(markup.includes('请求来源'))
  assert.ok(markup.includes('主智能体'))
  assert.ok(markup.includes('子智能体'))
  assert.ok(markup.includes('主会话'))
  assert.ok(markup.includes('查日志'))
  assert.ok(!markup.includes('log-reader'), '请求来源不显示子智能体名')
  assert.ok(!markup.includes('sub-1）'), '请求来源不显示短会话 id')
  assert.ok(markup.indexOf('主智能体') < markup.indexOf('子智能体'), '主智能体应排在子智能体前面')
  assert.ok(markup.includes('允许一次'))
  assert.ok(markup.includes('拒绝'))
  assert.ok(!markup.includes('sudo 密码'))

  // composer 占位：只是一条无按钮的短文案，不重复渲染审批卡。
  const placeholder = renderToStaticMarkup(react.createElement(composer.component, { t: translate }))
  assert.ok(placeholder.includes('data-root-password-approval-placeholder'))
  assert.ok(placeholder.includes('该审批已在全局等待队列中处理'))
  assert.ok(!placeholder.includes('<button'))

  // 卸载：effect 的清理函数全部应可安全调用。
  for (const dispose of effects) dispose()
})
