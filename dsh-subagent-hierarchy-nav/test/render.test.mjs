/**
 * 真实 React 渲染：用 `react-dom/server` 把产物里的分区组件渲染成 HTML，验证它在
 * 真 React（hooks 与元素树）下能渲染、文案插值正确、根会话渲染为空。
 *
 * 元素树与点击的逐项断言在 `artifact-client.test.mjs`；这里补的是「真 React 不抛」。
 *
 * 运行：`node test/render.test.mjs`（或 pnpm test 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'

import { check, checkTrue, finish, pluginRoot } from './helpers.mjs'

const require = createRequire(import.meta.url)

/** 原生 primitives 的最薄替身：真 React 元素，保留部件结构。 */
const primitivesStub = {
  StateDot: ({ state }) => require('react').createElement('span', { 'data-state-dot': state }),
  HoverCard: ({ anchor }) => anchor,
  HoverCardGroup: ({ children }) => require('react').createElement('div', { 'data-hover-card-group': '' }, children),
  IconCheckOutlineRegular: () => require('react').createElement('svg', { 'data-icon': 'check' }),
  IconChevronRightOutlineRegular: () => require('react').createElement('svg', { 'data-icon': 'chevron' }),
}

const documentStub = {
  querySelector: () => null,
  createElement: (tag) => ({ tag, dataset: {}, textContent: '' }),
  head: { appendChild: () => {} },
}

/** 载入产物并返回它的插件对象；`react` 交给真 React。 */
function loadPlugin() {
  let registration = null
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => { registration = value },
    },
  }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    delete globalThis.window
  }
  if (registration === null) throw new Error('bundle 没有注册到 __ModuleLoader__')
  return registration.factory((id) => {
    if (id === 'react') return require('react')
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return require(id)
    // 原生 primitives 是浏览器 bundle，Node 里不能直接加载；这里用真 React 造的最薄替身，
    // 验证的仍是「标记与文案对、渲染不抛」，行的视觉由原生样式表负责。
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return primitivesStub
    throw new Error(`产物要求了未声明的外部模块:${id}`)
  })
}

const plugin = loadPlugin()
const registrations = []
const dictionaries = {}
const ctx = {
  slots: {
    inject: (slot, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  },
  locale: {
    register: (namespace, dicts) => {
      Object.assign(dictionaries, dicts)
      return () => {}
    },
    bind: () => (key) => key,
  },
  uiWorkspace: { openSession: () => {} },
  get: (service) => (service === 'sessions' ? { refreshProjections: async () => {} } : undefined),
  effect: (callback) => { callback() },
}

globalThis.document = documentStub
try {
  plugin.apply(ctx)
} finally {
  delete globalThis.document
}

const component = registrations[0]?.component
const siblingComponent = registrations[1]?.component
const zh = dictionaries.zh ?? {}

/** 按本插件中文词典做插值。 */
const t = (key, params) => {
  const template = zh[key]
  if (typeof template !== 'string') throw new Error(`缺少字典键:${key}`)
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name) => (params[name] === undefined ? `{${name}}` : String(params[name])))
}

const summaries = {
  root: { id: 'root', displayTitle: '主会话', running: true, origin: 'root' },
  child: { id: 'child', displayTitle: '一级子智能体', running: false, origin: 'subagent', parentId: 'root' },
  grandchild: { id: 'grandchild', displayTitle: '二级子智能体', running: false, origin: 'subagent', parentId: 'child' },
}

function props({ sessionId, address, byId }) {
  return {
    sessionId,
    presentation: 'docked',
    dismissOverlay: () => {},
    useSession: (selector) => selector({ subagent: address === undefined ? null : { address } }),
    useSessions: (selector) => selector({ ids: Object.keys(byId), byId, projectionsBySession: {} }),
    open: () => true,
    t,
  }
}

/** 渲染并收集 React 的告警（渲染期不该有）。 */
function render(overrides, element = component) {
  const messages = []
  const originalError = console.error
  const originalWarn = console.warn
  console.error = (...args) => messages.push(args.map(String).join(' '))
  console.warn = (...args) => messages.push(args.map(String).join(' '))
  try {
    const html = renderToStaticMarkup(require('react').createElement(element, props(overrides)))
    return { html, warnings: messages }
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }
}

console.log('--- R① 多级：真 React 渲染出两行 ---')
const multi = render({
  sessionId: 'grandchild',
  address: { parentSessionId: 'child', childSessionId: 'grandchild', mode: 'continuable' },
  byId: summaries,
})
checkTrue('渲染出列表', multi.html.includes('data-subagent-parent-nav=""'))
checkTrue('链首标题', multi.html.includes('>主会话<'))
checkTrue('链首运行读屏名', multi.html.includes('aria-label="跳转到 主会话（正在运行）"'))
checkTrue('链首运行标记', multi.html.includes('data-running=""'))
checkTrue('直接上级标题', multi.html.includes('>一级子智能体<'))
checkTrue('直接上级读屏名', multi.html.includes('aria-label="跳转到 一级子智能体"'))
checkTrue('直接上级角色标签', multi.html.includes('>上级智能体<'))
checkTrue('两行', (multi.html.match(/<li/g) ?? []).length === 2)
check('渲染期无告警', multi.warnings, [])

console.log('--- R② 一级：一行，不带角色标签 ---')
const single = render({
  sessionId: 'child',
  address: { parentSessionId: 'root', childSessionId: 'child', mode: 'one-shot' },
  byId: summaries,
})
checkTrue('一行', (single.html.match(/<li/g) ?? []).length === 1)
checkTrue('无角色标签', !single.html.includes('上级智能体'))

console.log('--- R③ 根会话：整节渲染为空 ---')
const root = render({
  sessionId: 'root',
  address: undefined,
  byId: { root: summaries.root },
})
check('空输出', root.html, '')
check('渲染期无告警', root.warnings, [])

console.log('--- R④ 同级：列出同一父会话下的全部子智能体（含自己）---')
const siblingSummaries = {
  root: { id: 'root', displayTitle: '主会话', running: false, origin: 'root', updatedAt: 100 },
  child: { id: 'child', displayTitle: '当前子智能体', running: false, origin: 'subagent', parentId: 'root', updatedAt: 200 },
  siblingA: { id: 'siblingA', displayTitle: '同级甲', running: false, origin: 'subagent', parentId: 'root', updatedAt: 300 },
  siblingB: { id: 'siblingB', displayTitle: '同级乙', running: true, origin: 'subagent', parentId: 'root', updatedAt: 400 },
}
const siblingProjections = {
  root: {
    state: 'ready',
    error: null,
    values: {
      subagentCatalog: [
        { id: 'child', createdAt: 100, mode: 'continuable', label: '当前任务', name: 'child' },
        { id: 'siblingA', createdAt: 100, mode: 'continuable', label: '同级甲的任务', name: 'siblingA' },
        { id: 'siblingB', createdAt: 100, mode: 'continuable', label: '同级乙的任务', name: 'siblingB' },
      ],
    },
  },
}

/** 同级一栏的 props：目录投影随用例给。 */
function siblingProps({ sessionId, address, byId, projectionsBySession }) {
  return {
    sessionId,
    presentation: 'docked',
    dismissOverlay: () => {},
    useSession: (selector) => selector({ subagent: address === undefined ? null : { address } }),
    useSessions: (selector) => selector({ ids: Object.keys(byId), byId, projectionsBySession }),
    useSessionStatus: (selector) => selector(new Map()),
    open: () => true,
    prepareCatalog: async () => {},
    // 悬停卡的内容由原生工厂槽渲染；这里返回它的 props，供断言检查标题与状态。
    renderFactorySlot: (name, props) => JSON.stringify({ name, ...props }),
    t,
  }
}

/** 渲染同级一栏；props 形状与 render() 不同，单独走一遍。 */
function renderSiblings(overrides) {
  const messages = []
  const originalError = console.error
  const originalWarn = console.warn
  console.error = (...args) => messages.push(args.map(String).join(' '))
  console.warn = (...args) => messages.push(args.map(String).join(' '))
  try {
    const html = renderToStaticMarkup(require('react').createElement(siblingComponent, siblingProps(overrides)))
    return { html, warnings: messages }
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }
}

const siblings = renderSiblings({
  sessionId: 'child',
  address: { parentSessionId: 'root', childSessionId: 'child', mode: 'continuable' },
  byId: siblingSummaries,
  projectionsBySession: siblingProjections,
})
checkTrue('同级：渲染出列表', siblings.html.includes('data-subagent-siblings=""'))
checkTrue('同级：含当前会话标题', siblings.html.includes('>当前任务<'))
checkTrue('同级：当前行带选中标记', siblings.html.includes('data-sibling-current=""'))
checkTrue('同级：当前行 aria-current', siblings.html.includes('aria-current="true"'))
checkTrue('同级：当前行读屏名', siblings.html.includes('aria-label="当前会话：当前任务"'))
checkTrue('同级：当前行是原生行而不是按钮', siblings.html.includes('<div data-session-panel-row="" data-sibling-current=""'))
checkTrue('同级：同级甲标题', siblings.html.includes('>同级甲的任务<'))
checkTrue('同级：同级甲读屏名', siblings.html.includes('aria-label="跳转到 同级甲的任务"'))
checkTrue('同级：运行中标题', siblings.html.includes('>同级乙的任务<'))
checkTrue('同级：运行中读屏名', siblings.html.includes('aria-label="跳转到 同级乙的任务（正在运行）"'))
checkTrue('同级：三行', (siblings.html.match(/<li/g) ?? []).length === 3)
check(
  '同级：顺序与父会话面板一致（运行中优先，再按最近活跃倒序）',
  // 标题在 title、aria-label 与可见文本里各出现一次，按首次出现位置去重后看行序。
  [...new Set((siblings.html.match(/当前任务|同级甲的任务|同级乙的任务/g) ?? []))],
  ['同级乙的任务', '同级甲的任务', '当前任务'],
)
check('同级：渲染期无告警', siblings.warnings, [])

console.log('--- R⑤ 同级：目录未读时整节渲染为空 ---')
const siblingsUnloaded = renderSiblings({
  sessionId: 'child',
  address: { parentSessionId: 'root', childSessionId: 'child', mode: 'continuable' },
  byId: siblingSummaries,
  projectionsBySession: {},
})
check('同级未读：空输出', siblingsUnloaded.html, '')
check('同级未读：渲染期无告警', siblingsUnloaded.warnings, [])

finish()
