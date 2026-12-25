/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 /
 * inject 声明 / 字典注册 / 会话面板分区注册；组件在拿到数据前渲染为空（数据来自宿主路由）。
 *
 * 行级渲染断言在 `render.test.mjs`（那里用真 React 渲染纯展示组件）。
 *
 * 运行：`node test/artifact-client.test.mjs`（或 pnpm test 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { check, checkTrue, finish, pluginRoot } from './helpers.mjs'

/** 只做结构记录的 React 桩：元素树断言不需要真 reconciler。 */
const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() }
  },
  useMemo(factory) {
    return factory()
  },
  useSyncExternalStore(subscribe, getSnapshot) {
    return getSnapshot()
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect() {},
  Fragment: Symbol.for('react.fragment'),
}

/** 自动 JSX 运行时的桩：子节点按 createElement 的形态摊平。 */
function jsxElement(type, props) {
  const { children, ...rest } = props ?? {}
  return {
    type,
    props: rest,
    children: children === undefined ? [] : (Array.isArray(children) ? children.flat() : [children]),
  }
}

const jsxRuntimeStub = { Fragment: reactStub.Fragment, jsx: jsxElement, jsxs: jsxElement, jsxDEV: jsxElement }

/**
 * 展开 reactStub 产出的元素树：调用本插件的纯展示函数组件（它们不含 hooks），
 * 让测试能看到最终的 `<img>` / `<span data-provider>` / `<svg>` 元素。
 */
function expandTree(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (Array.isArray(node)) return node.flatMap(expandTree)
  if (typeof node === 'string' || typeof node === 'number') return [node]
  if (typeof node.type === 'function') {
    const children = node.children.length === 0
      ? undefined
      : node.children.length === 1 ? node.children[0] : node.children
    const props = children === undefined ? node.props : { ...node.props, children }
    return expandTree(node.type(props))
  }
  return [{ ...node, children: node.children.flatMap(expandTree) }]
}

/** 深度收集展开后的元素节点。 */
function collectElements(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (node.type !== undefined) out.push(node)
  if (Array.isArray(node.children)) for (const child of node.children) collectElements(child, out)
  return out
}

/** 载入产物并返回它的插件对象；`react` 由桩提供。 */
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
    if (id === 'react') return reactStub
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntimeStub
    throw new Error(`产物要求了未声明的外部模块:${id}`)
  })
}

console.log('--- C① bundle 注册与插件声明 ---')
const plugin = loadPlugin()
check('模块 id', plugin.name, 'dsh-token-usage-and-cost')
check('插件名', plugin.name, 'dsh-token-usage-and-cost')
check('inject 声明', plugin.inject, ['slots', 'locale'])

console.log('--- C② apply：字典与分区注册 ---')
const registrations = []
const injections = []
const localeRegistrations = []
const effects = []
const ctx = {
  slots: {
    inject: (slot, callback) => {
      injections.push(slot)
      return callback()
    },
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  },
  locale: {
    register: (namespace, dictionaries) => {
      localeRegistrations.push({ namespace, dictionaries })
      return () => {}
    },
    bind: () => (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`),
  },
  effect: (callback, label) => {
    effects.push({ label, disposer: callback() })
  },
}
plugin.apply(ctx)

check('只注入一个槽', injections, ['conversation.session.panel.section'])
check('一个分区注册', registrations.length, 1)
const { options, component } = registrations[0]
check('槽键', options.name, 'conversation.session.panel.section')
check('分区 id', options.id, 'today-usage')
check('排序', options.order, 310)
check('命名空间', options.locale, 'dsh-today-token-usage')
check('标题走字典（今日）', options.label(), 'section.title')
check('组件是函数', typeof component, 'function')
check('字典登记', localeRegistrations.length, 1)
check('字典命名空间', localeRegistrations[0].namespace, 'dsh-today-token-usage')

const zh = localeRegistrations[0].dictionaries.zh
const en = localeRegistrations[0].dictionaries.en
const zhKeys = Object.keys(zh).sort()
check('中英文字典键一致', Object.keys(en).sort(), zhKeys)
checkTrue('两个标题与每行标签齐全', ['section.title', 'section.monthTitle', 'row.total', 'row.requests', 'row.cacheHit', 'row.uncachedInput', 'row.cacheRead', 'row.cacheWrite', 'row.output', 'row.switchMonth', 'row.switchToday']
  .every(key => typeof zh[key] === 'string' && typeof en[key] === 'string'))
checkTrue('峰谷价一行与三枚徽章文案齐全', ['peak.title', 'peak.ollama.peak', 'peak.ollama.offPeak', 'peak.opencodeGo.peak', 'peak.opencodeGo.offPeak', 'peak.deepseek.peak', 'peak.deepseek.offPeak']
  .every(key => typeof zh[key] === 'string' && typeof en[key] === 'string'))
check('峰谷行标题（中/英）', [zh['peak.title'], en['peak.title']], ['峰谷价', 'Peak / off-peak'])
check('徽章文案含提供商与峰/谷（中）', [zh['peak.ollama.peak'], zh['peak.ollama.offPeak'], zh['peak.opencodeGo.peak'], zh['peak.opencodeGo.offPeak'], zh['peak.deepseek.peak'], zh['peak.deepseek.offPeak']], [
  'Ollama 云端：峰价',
  'Ollama 云端：谷价',
  'OpenCode Go：峰价',
  'OpenCode Go：谷价',
  'DeepSeek 官方 API：峰价',
  'DeepSeek 官方 API：谷价',
])
check('徽章文案含提供商与峰/谷（英）', [en['peak.ollama.peak'], en['peak.ollama.offPeak'], en['peak.opencodeGo.peak'], en['peak.opencodeGo.offPeak'], en['peak.deepseek.peak'], en['peak.deepseek.offPeak']], [
  'Ollama Cloud: peak pricing',
  'Ollama Cloud: off-peak pricing',
  'OpenCode Go: peak pricing',
  'OpenCode Go: off-peak pricing',
  'DeepSeek official API: peak pricing',
  'DeepSeek official API: off-peak pricing',
])
check('切换按钮的可见文案', [zh['row.switchMonth'], zh['row.switchToday']], ['切换本月', '切换今日'])
check('两个标题的文案', [zh['section.title'], zh['section.monthTitle']], ['今日 Token 用量', '本月 Token 用量'])
check('挂了一个 effect', effects.length, 1)
checkTrue('effect 带清理函数', typeof effects[0].disposer === 'function')

console.log('--- C③ 拿到宿主数据前渲染为空 ---')
const tree = component({
  presentation: 'docked',
  dismissOverlay: () => {},
  sessionId: 'current',
  t: (key) => key,
})
check('空', tree, null)

console.log('--- C④ 内联矢量图标、旧 OpenCode SVG 已移除、主题令牌与定时器 ---')
const bundle = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
checkTrue('Ollama / DeepSeek 的 Simple Icons 矢量路径仍在产物里', [
  'M16.361 10.26', // Ollama
  'M23.748 4.651', // DeepSeek
].every(needle => bundle.includes(needle)))
checkTrue('旧 OpenCode SVG 路径都不再出现在产物里', [
  'M8.40005', // dbx 资产里的旧标志
  'M180 240H60V120H180V240Z', // task-3 的内部 20% 叠加
  'M180 60H60V240H180V60ZM240 300H0V0H240V300Z', // task-3 的外框
  '0 0 240 300',
].every(needle => !bundle.includes(needle)))
checkTrue('OpenCode 的 64×36 矢量画布在产物里', bundle.includes('0 0 64 36'))
checkTrue('产物里不再有 PNG / data URL 图片', !bundle.includes('data:image')
  && !bundle.includes('opencode-go-mark')
  && !bundle.includes('.png'))
check('不引用外部 SVG 文件', bundle.includes('.svg'), false)
checkTrue('红 / 绿状态令牌与静态黑前景令牌都在产物里', [
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-static-neutral-1000',
].every(token => bundle.includes(token)))
check('不再使用旧的 inverted 前景 token', bundle.includes('--dsw-alias-label-primary-inverted'), false)
checkTrue('徽章带 data-provider / data-period', bundle.includes('data-provider') && bundle.includes('data-period'))
check('原 SVG 的硬编码颜色没有带进产物', /#(?:000000|5786FE|1F1F1F)/i.test(bundle), false)
checkTrue('整分钟定时器及其清理在产物里', bundle.includes('startMinuteTicker') && bundle.includes('clearTimeout'))
checkTrue('页面恢复监听（visibilitychange / focus）在产物里', bundle.includes('subscribeResumeRefresh')
  && bundle.includes('visibilitychange')
  && bundle.includes('visibilityState')
  && bundle.includes('focus'))

console.log('--- C⑤ 产物组件树：OpenCode 是内联矢量 SVG，三枚徽章顺序与无障碍不变 ---')
const rowTree = plugin.TodayUsageRows({
  totals: {
    uncachedInput: 10,
    cacheRead: 20,
    cacheWrite: 0,
    output: 5,
    prompt: 30,
    total: 35,
    requests: 1,
    cost: { total: 2.5, peak: 2, offPeak: 0.5, unpricedRequests: 0 },
  },
  t: key => key,
  onSwitchMonth: () => {},
  now: Date.UTC(2026, 10, 25, 2),
})
const elements = collectElements(expandTree(rowTree))
const imgNodes = elements.filter(node => node.type === 'img')
check('组件树里没有 <img>（OpenCode 为内联 SVG）', imgNodes.length, 0)
const providerNodes = elements.filter(node => node.type === 'span' && node.props?.['data-provider'] !== undefined)
check('3 枚徽章仍按顺序渲染', providerNodes.map(node => node.props['data-provider']), ['ollama', 'opencode-go', 'deepseek'])
check('三枚徽章的前景统一是静态黑', providerNodes.map(node => node.props.style.color), [
  'var(--dsw-static-neutral-1000)',
  'var(--dsw-static-neutral-1000)',
  'var(--dsw-static-neutral-1000)',
])
check('徽章底色仍是亮色 error / success 状态令牌', providerNodes.map(node => node.props.style.background), [
  'var(--dsw-alias-state-success-primary)',
  'var(--dsw-alias-state-error-primary)',
  'var(--dsw-alias-state-error-primary)',
])
const iconTypes = providerNodes.map(node => collectElements(node.children).map(child => child.type).filter(type => type !== 'path' && type !== 'rect'))
check('Ollama / OpenCode / DeepSeek 的图标元素都是内联 svg', iconTypes, [['svg'], ['svg'], ['svg']])
const openCodeSvg = collectElements(providerNodes[1]?.children ?? []).find(node => node.type === 'svg')
const openCodeProps = openCodeSvg?.props ?? {}
check('OpenCode svg 属性：viewBox 0 0 64 36、16×9、fill currentColor、对读屏隐藏', [
  openCodeProps.viewBox,
  openCodeProps.width,
  openCodeProps.height,
  openCodeProps.fill,
  openCodeProps['aria-hidden'],
  openCodeProps.focusable,
], ['0 0 64 36', 16, 9, 'currentColor', 'true', 'false'])
const openCodeRects = (openCodeSvg?.children ?? [])
  .filter(node => node.type === 'rect')
  .map(node => [node.props.x, node.props.y, node.props.width, node.props.height])
check('OpenCode 9 个矩形的坐标与 G / O 网格一致', openCodeRects, [
  [0, 0, 29, 8],
  [0, 8, 8, 20],
  [0, 28, 29, 8],
  [14, 14, 15, 8],
  [21, 22, 8, 6],
  [35, 0, 29, 8],
  [35, 28, 29, 8],
  [35, 8, 8, 20],
  [56, 8, 8, 20],
])
check('Ollama / DeepSeek 的 24 格 SVG 仍为 2 个', elements.filter(node => node.type === 'svg' && node.props?.viewBox === '0 0 24 24').length, 2)
check('OpenCode 的 64×36 SVG 数为 1，品牌 SVG 共 3 个', elements.filter(node => node.type === 'svg' && node.props?.viewBox === '0 0 64 36').length, 1)

finish()
