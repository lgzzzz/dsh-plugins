/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 /
 * inject 声明、字典与样式注入、会话面板分区注册，以及组件在根会话 / 一级 / 多级 /
 * 列表缺行时的渲染与点击。
 *
 * 运行：`node test/artifact-client.test.mjs`（或 pnpm test 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { captureWarnings, check, checkTrue, finish, pluginRoot } from './helpers.mjs'

const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() }
  },
  useMemo(factory) {
    return factory()
  },
  useRef(initial) {
    return { current: initial }
  },
  /** 同步跑一次 effect：测试要看到组件挂载时发出的补读请求。 */
  useEffect(callback) {
    return callback()
  },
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

/**
 * Fragment 的桩：真 React 不会在树里留下它，这里也直接交回子节点，
 * 免得断言「行里直接挂了哪些部件」时多出一层。
 */
const FragmentStub = ({ children }) => children
const jsxRuntimeStub = { Fragment: FragmentStub, jsx: jsxElement, jsxs: jsxElement, jsxDEV: jsxElement }

/** 原生 primitives 的最薄替身：只为看清行里放了哪个部件、点了谁。 */
const primitivesStub = {
  StateDot: ({ state }) => ({ type: 'StateDot', props: { state }, children: [] }),
  /**
   * HoverCard 桩：把锚点原样交回，与真实组件「锚点就在行内」一致。
   * 自动运行时把 `anchor` 留在 props 里、不走 `children`，所以这里两处都读。
   */
  HoverCard: ({ anchor, children }) => anchor ?? children?.[0],
  /** 组的桩保留自己的类型（外壳），好断言「移动行间不必再等一次停留」。 */
  HoverCardGroup: ({ children }) => ({ type: 'HoverCardGroup', props: {}, children: [].concat(children) }),
  IconCheckOutlineRegular: props => ({ type: 'IconCheckOutlineRegular', props: props ?? {}, children: [] }),
  IconChevronRightOutlineRegular: props => ({ type: 'IconChevronRightOutlineRegular', props: props ?? {}, children: [] }),
}

const styleTags = []
const documentStub = {
  querySelector: () => null,
  createElement: (tag) => ({ tag, dataset: {}, textContent: '' }),
  head: { appendChild: (element) => { styleTags.push(element) } },
}

/** 载入产物并返回它的插件对象。 */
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
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return primitivesStub
    throw new Error(`产物要求了未声明的外部模块:${id}`)
  })
}

console.log('--- B① bundle 注册 / 插件声明 ---')
const plugin = loadPlugin()
check('模块 id', plugin.name, 'dsh-subagent-hierarchy-nav')
check('插件名', plugin.name, 'dsh-subagent-hierarchy-nav')
check('inject 声明', plugin.inject, ['slots', 'locale', 'uiWorkspace', 'uiSession:sessionStatus'])

console.log('--- B② apply：字典、样式、两栏分区注册与跳转动作 ---')
const registrations = []
const injections = []
const localeRegistrations = []
const opened = []
const prepared = []
const effects = []
const slots = {
  inject: (slot, callback) => {
    injections.push(slot)
    return callback()
  },
  register: (options, component) => {
    registrations.push({ options, component })
    return () => {}
  },
}
const locale = {
  register: (namespace, dictionaries) => {
    localeRegistrations.push({ namespace, dictionaries })
    return () => {}
  },
  bind: (namespace) => (key, params) => {
    if (namespace !== 'dsh-subagent-parent-nav') throw new Error(`意外的命名空间:${namespace}`)
    return params === undefined ? key : `${key}:${JSON.stringify(params)}`
  },
}
const sessions = {
  refreshProjections: async (sessionId) => { prepared.push(sessionId) },
}
const ctx = {
  slots,
  locale,
  uiWorkspace: { openSession: (sessionId) => { opened.push(sessionId) } },
  get: (service) => (service === 'sessions' ? sessions : undefined),
  effect: (callback) => { effects.push(callback()) },
}

globalThis.document = documentStub
try {
  plugin.apply(ctx)
} finally {
  delete globalThis.document
}

check('字典命名空间', localeRegistrations[0]?.namespace, 'dsh-subagent-parent-nav')
check('字典语言', Object.keys(localeRegistrations[0]?.dictionaries ?? {}), ['zh', 'en'])
check('中文分区标题', localeRegistrations[0]?.dictionaries?.zh?.['section.title'], '主智能体')
check('英文分区标题', localeRegistrations[0]?.dictionaries?.en?.['section.title'], 'Main agent')
check('中文同级标题', localeRegistrations[0]?.dictionaries?.zh?.['sibling.title'], '同级智能体')
check('英文同级标题', localeRegistrations[0]?.dictionaries?.en?.['sibling.title'], 'Sibling agents')
check('英文角色标签按层级措辞', localeRegistrations[0]?.dictionaries?.en?.['row.parent'], 'Ancestor agent')
check('样式注入一次', styleTags.length, 1)
check('样式标记', styleTags[0]?.dataset?.pluginCss, 'dsh-subagent-hierarchy-nav/section.css')
check('等待会话面板分区槽', injections, ['conversation.session.panel.section'])
check('注册两项：主智能体 + 同级智能体', registrations.length, 2)
const registration = registrations[0]
check('注册 name', registration?.options?.name, 'conversation.session.panel.section')
check('注册 id', registration?.options?.id, 'subagent-parent')
check('注册 order：在子智能体(200)之前', registration?.options?.order, 190)
check('注册 locale', registration?.options?.locale, 'dsh-subagent-parent-nav')
check('标题按语言现取', registration?.options?.label?.(), 'section.title')
const face = registration?.options?.inject?.('ignored-session')
check('注入面 open', typeof face?.open, 'function')
check('跳转成功回报 true', face?.open('root'), true)
check('跳转落到主视图导航', opened, ['root'])

const siblingRegistration = registrations[1]
check('同级注册 name', siblingRegistration?.options?.name, 'conversation.session.panel.section')
check('同级注册 id', siblingRegistration?.options?.id, 'subagent-siblings')
check('同级注册 order：紧接主智能体(190)、仍在子智能体(200)之前', siblingRegistration?.options?.order, 195)
check('同级注册 locale', siblingRegistration?.options?.locale, 'dsh-subagent-parent-nav')
check('同级标题按语言现取', siblingRegistration?.options?.label?.(), 'sibling.title')
const siblingFace = siblingRegistration?.options?.inject?.('ignored-session')
check('同级注入面 open', typeof siblingFace?.open, 'function')
check('同级注入面 prepareCatalog', typeof siblingFace?.prepareCatalog, 'function')
check('同级跳转成功回报 true', siblingFace?.open('siblingA'), true)
check('同级跳转落到主视图导航', opened.at(-1), 'siblingA')

console.log('--- B③ 跳转失败：告警而不抛 ---')
{
  const failingPlugin = loadPlugin()
  const failingCtx = {
    ...ctx,
    uiWorkspace: { openSession: () => { throw new Error('session is not retained') } },
  }
  const warnings = captureWarnings(() => {
    const failingSlots = {
      inject: (slot, callback) => callback(),
      register: (options) => { failingSlots.options = options },
    }
    failingPlugin.apply({ ...failingCtx, slots: failingSlots })
    failingSlots.options.inject().open('missing')
  })
  checkTrue('失败有告警', warnings.some(line => line.includes('session is not retained')))
}

console.log('--- B④ 组件渲染：根会话 / 一级 / 多级 ---')
const component = registration?.component
const zh = localeRegistrations[0]?.dictionaries?.zh ?? {}

/** 按标准 props 的座位造组件 props。 */
function props(overrides = {}) {
  const state = overrides.state ?? { ids: [], byId: {}, projectionsBySession: {} }
  let dismissals = 0
  const tree = component({
    sessionId: 'grandchild',
    presentation: 'docked',
    dismissOverlay: () => { dismissals += 1 },
    renderFactorySlot: () => null,
    useSession: (selector) => selector(overrides.snapshot ?? { subagent: null }),
    useSessions: (selector) => selector(state),
    open: (sessionId) => { opened.push(sessionId); return true },
    t: (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`),
    ...overrides.props,
  })
  return { tree, dismissals: () => dismissals }
}

const summaries = {
  root: { id: 'root', displayTitle: '主会话', running: true, origin: 'root' },
  child: { id: 'child', displayTitle: '一级子智能体', running: false, origin: 'subagent', parentId: 'root' },
  grandchild: { id: 'grandchild', displayTitle: '二级子智能体', running: false, origin: 'subagent', parentId: 'child' },
}
const state = { ids: ['root', 'child', 'grandchild'], byId: summaries, projectionsBySession: {} }
const address = { parentSessionId: 'child', childSessionId: 'grandchild', mode: 'continuable' }

const multi = props({ state, snapshot: { subagent: { address } } })
check('多级：根节点是列表', multi.tree?.type, 'ul')
check('多级：显式列表语义', multi.tree?.props?.role, 'list')
check('多级：带插件标记', multi.tree?.props?.['data-subagent-parent-nav'], '')
check('多级：两行', multi.tree?.children?.length, 2)
const rootItem = multi.tree?.children?.[0]
const childItem = multi.tree?.children?.[1]
check('链首列表项', rootItem?.type, 'li')
const rootButton = rootItem?.children?.[0]
check('链首按钮', rootButton?.type, 'button')
check('链首读屏名称带运行中', rootButton?.props?.['aria-label'], 'row.jumpRunning:{"title":"主会话"}')
check('链首原生 title 兜底看全名', rootButton?.props?.title, '主会话')
checkTrue('链首标出运行状态', 'data-running' in (rootButton?.props ?? {}))
check('链首标题', rootButton?.children?.[1]?.children?.[0], '主会话')
check('链首没有角色标签', rootButton?.children?.[2], null)
const childButton = childItem?.children?.[0]
check('直接上级读屏名称', childButton?.props?.['aria-label'], 'row.jump:{"title":"一级子智能体"}')
checkTrue('直接上级无运行标记', !('data-running' in (childButton?.props ?? {})))
check('直接上级带角色标签', childButton?.children?.[2]?.children?.[0], 'row.parent')
check('行尾箭头在最后', childButton?.children?.[3]?.props?.className, 'dsh-subagent-parent-nav__arrow')

rootButton?.props?.onClick?.()
check('点一行切到该会话', opened.at(-1), 'root')
check('点一行收起浮层', multi.dismissals(), 1)

const failedJump = props({ state, snapshot: { subagent: { address } }, props: { open: () => false } })
failedJump.tree?.children?.[0]?.children?.[0]?.props?.onClick?.()
check('跳转失败不收起浮层', failedJump.dismissals(), 0)

const single = props({
  state: { ids: ['root', 'child'], byId: { ...summaries }, projectionsBySession: {} },
  snapshot: { subagent: { address: { parentSessionId: 'root', childSessionId: 'grandchild', mode: 'continuable' } } },
})
check('一级：一行', single.tree?.children?.length, 1)
check('一级：不显示角色标签', single.tree?.children?.[0]?.children?.[0]?.children?.[2], null)

const rootSession = props({ state: { ids: ['root'], byId: { root: summaries.root }, projectionsBySession: {} } })
check('根会话整节不渲染', rootSession.tree, null)

console.log('--- B⑤ 列表缺行 / 目录投影兜底 ---')
const orphan = props({
  state: { ids: ['grandchild'], byId: { grandchild: summaries.grandchild }, projectionsBySession: {} },
  snapshot: { subagent: { address } },
})
check('列表缺父行仍列出', orphan.tree?.children?.length, 1)
check('标题退回 id', orphan.tree?.children?.[0]?.children?.[0]?.children?.[1]?.children?.[0], 'child')

const fromProjection = props({
  state: {
    ids: ['grandchild'],
    byId: {
      grandchild: summaries.grandchild,
      catalogParent: { id: 'catalogParent', displayTitle: '目录父会话', running: false, origin: 'root' },
    },
    projectionsBySession: { catalogParent: { state: 'ready', error: null, values: { subagentCatalog: [{ id: 'child' }] } } },
  },
  snapshot: { subagent: null },
})
check('目录投影认出父会话', fromProjection.tree?.children?.[0]?.children?.[0]?.children?.[1]?.children?.[0], '目录父会话')

console.log('--- B⑥ 同级一栏：含当前会话 / 跳到同级 / 目录未读时催读 ---')

/**
 * 元素树里的子节点，摊平嵌套数组、空槽位与 Fragment。
 *
 * 这里的桩只记录元素、不执行组件，所以 Fragment 元素不会被真 React 那样就地展开；
 * 断言「行里直接挂了哪些部件」时必须自己摊开它，否则会数到一个空壳。
 */
function children(node) {
  const out = []
  for (const child of (node?.children ?? []).flat(Infinity)) {
    if (child === null || child === undefined) continue
    if (child.type === FragmentStub) out.push(...children(child))
    else out.push(child)
  }
  return out
}

/** 深度优先摊平一棵元素树，含根节点。 */
function collect(node, out = []) {
  if (node === null || node === undefined) return out
  out.push(node)
  for (const child of children(node)) collect(child, out)
  return out
}

/** 找到组件输出里的那个列表。 */
function findList(tree) {
  return collect(tree).find(node => node?.props?.['data-subagent-siblings'] !== undefined)
}

/** 列表各项显示的文字，按行序。可点行的内容挂在 HoverCard 的锚点上，先取出那一行。 */
function titlesOf(tree) {
  return children(findList(tree)).map((item) => {
    const content = collect(rowOf(item)).find(node => node?.props?.['data-row-part'] === 'content')
    return content?.children?.[0]
  })
}

/** 造一行父会话目录项。 */
function catalogEntry(id, overrides = {}) {
  return { id, createdAt: 100, mode: 'continuable', label: `任务-${id}`, name: id, ...overrides }
}

/** 造一份父会话目录投影。 */
function catalogProjection(entries) {
  return { state: 'ready', error: null, values: { subagentCatalog: entries } }
}

const siblingSummaries = {
  root: { id: 'root', displayTitle: '主会话', running: false, origin: 'root', updatedAt: 100 },
  child: { id: 'child', displayTitle: '当前子智能体', running: false, origin: 'subagent', parentId: 'root', updatedAt: 100 },
  siblingA: { id: 'siblingA', displayTitle: '同级甲', running: false, origin: 'subagent', parentId: 'root', updatedAt: 200 },
  siblingB: { id: 'siblingB', displayTitle: '同级乙', running: true, origin: 'subagent', parentId: 'root', updatedAt: 300 },
}

/** 同级一栏的 props：组件从 registrations[1] 取。 */
function siblingProps(overrides = {}) {
  const state = overrides.state ?? { ids: [], byId: {}, projectionsBySession: {} }
  const calls = []
  let dismissals = 0
  const component = siblingRegistration?.component
  const tree = component({
    sessionId: overrides.sessionId ?? 'child',
    presentation: 'docked',
    dismissOverlay: () => { dismissals += 1 },
    renderFactorySlot: () => null,
    useSession: (selector) => selector(overrides.snapshot ?? { subagent: null }),
    useSessions: (selector) => selector(state),
    useSessionStatus: (selector) => selector(overrides.statuses ?? new Map()),
    open: (sessionId) => { calls.push(['open', sessionId]); return true },
    prepareCatalog: (sessionId) => { calls.push(['prepare', sessionId]); return Promise.resolve() },
    t: (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`),
    ...overrides.props,
  })
  return { tree, calls, dismissals: () => dismissals }
}

const siblingAddress = { parentSessionId: 'root', childSessionId: 'child', mode: 'continuable' }
const loadedState = {
  ids: Object.keys(siblingSummaries),
  byId: siblingSummaries,
  projectionsBySession: { root: catalogProjection([catalogEntry('child'), catalogEntry('siblingA'), catalogEntry('siblingB')]) },
}

const siblings = siblingProps({ state: loadedState, snapshot: { subagent: { address: siblingAddress } } })
const list = findList(siblings.tree)
check('同级：行间悬停卡共用一个组', collect(siblings.tree).some(node => node?.type === primitivesStub.HoverCardGroup), true)
check('同级：根节点是列表', list?.type, 'ul')
check('同级：显式列表语义', list?.props?.role, 'list')
check('同级：带插件标记', list?.props?.['data-subagent-siblings'], '')
const items = children(list)
check('同级：含自己共三行', items.length, 3)
// 父会话面板的规则：运行中的（siblingB）第一，其余按最近活跃倒序（siblingA 200 → child 100）。
check('同级：与父会话面板同序', titlesOf(siblings.tree), ['任务-siblingB', '任务-siblingA', '任务-child'])

/**
 * 从列表项里找出那一行原生面板行。
 * 可点行的 `li` 里放的是尚未渲染的 `HoverCard` 元素，行在它的 `anchor` 属性上。
 */
function rowOf(item) {
  for (const node of collect(item)) {
    if (node?.props?.['data-session-panel-row'] !== undefined) return node
    const anchor = node?.props?.anchor
    if (anchor?.props?.['data-session-panel-row'] !== undefined) return anchor
  }
  return undefined
}

/** 原生行里的部件。 */
function partsOf(row) {
  return collect(row).filter(node => node?.props?.['data-row-part'] !== undefined)
}

/** 直接挂在行下的部件；原生样式表只用 `>` 定位它们，套进别的容器就会被当成别的东西。 */
function topPartsOf(row) {
  return children(row).filter(node => node?.props?.['data-row-part'] !== undefined)
}

const currentRow = rowOf(items[2])
checkTrue('同级：当前会话那一行带选中标记', currentRow !== undefined && 'data-sibling-current' in currentRow.props)
check('同级：当前行 aria-current', currentRow?.props?.['aria-current'], 'true')
check('同级：当前行读屏名', currentRow?.props?.['aria-label'], 'row.current:{"title":"任务-child"}')
const currentParts = partsOf(currentRow)
check('同级：当前行是原生行', currentRow?.props?.['data-session-panel-row'], '')
check(
  '同级：行首是原生状态点列',
  currentParts.find(p => p.props['data-row-part'] === 'icon')?.children?.[0]?.type,
  primitivesStub.StateDot,
)
check(
  '同级：状态点报告空闲',
  currentParts.find(p => p.props['data-row-part'] === 'icon')?.children?.[0]?.props?.state,
  'idle',
)
check(
  '同级：当前行以原生勾选收尾',
  currentParts.find(p => p.props['data-row-part'] === 'trailing')?.children?.[0]?.type,
  primitivesStub.IconCheckOutlineRegular,
)
checkTrue('同级：当前行不是按钮', currentRow?.type !== 'button')
// 多套一层 body 会让原生 `gap` 与 `height: 28px` 叠加两次：状态点与标题整体右移 8px、
// 上下各溢出 5px，与同面板的原生行错位。这里钉住「body 恰好一个、且是行内其它部件的父级」。
check(
  '同级：选中行只有一个 body 且直接挂在行下',
  topPartsOf(currentRow).map(part => part.props['data-row-part']),
  ['body', 'trailing'],
)
check(
  '同级：选中行 body 里的部件不再套 body',
  children(topPartsOf(currentRow).find(part => part.props['data-row-part'] === 'body'))
    .map(part => part.props?.['data-row-part']),
  ['icon', 'lines'],
)

const siblingARow = rowOf(items[1])
const siblingBRow = rowOf(items[0])
const siblingABody = collect(siblingARow).find(node => node?.props?.['data-row-part'] === 'body')
const siblingBBody = collect(siblingBRow).find(node => node?.props?.['data-row-part'] === 'body')
check('同级：其余按父会话面板的顺序', siblingABody?.props?.['aria-label'], 'row.jump:{"title":"任务-siblingA"}')
check('同级：可点行 body 是按钮', siblingABody?.type, 'button')
check(
  '同级：可点行只有一个 body 且直接挂在行下',
  topPartsOf(siblingARow).map(part => part.props['data-row-part']),
  ['body', 'trailing'],
)
check(
  '同级：可点行 body 里是状态点列与文本列',
  children(topPartsOf(siblingARow).find(part => part.props['data-row-part'] === 'body'))
    .map(part => part.props?.['data-row-part']),
  ['icon', 'lines'],
)
check(
  '同级：可点行以原生箭头收尾',
  partsOf(siblingARow).find(p => p.props['data-row-part'] === 'trailing')?.children?.[0]?.type,
  primitivesStub.IconChevronRightOutlineRegular,
)
check('同级：运行行读屏名', siblingBBody?.props?.['aria-label'], 'row.jumpRunning:{"title":"任务-siblingB"}')
check(
  '同级：运行行状态点是 ongoing',
  collect(siblingBRow).find(node => node?.props?.['data-row-part'] === 'icon')?.children?.[0]?.props?.state,
  'ongoing',
)
check('同级：可继续不加第二行', collect(siblingARow).some(node => node?.props?.['data-row-part'] === 'detail'), false)
siblingABody?.props?.onClick?.()
check('同级：点一行切到该会话', siblings.calls.filter(call => call[0] === 'open').at(-1), ['open', 'siblingA'])
check('同级：点一行收起浮层', siblings.dismissals(), 1)
check('同级：目录已读不再催读', siblings.calls.some(call => call[0] === 'prepare'), false)

console.log('--- B⑦ 同级顺序跟随父会话面板：运行状态与状态表都参与分档 ---')
const reordered = siblingProps({
  state: {
    ids: ['child', 'siblingA', 'siblingB'],
    byId: {
      ...siblingSummaries,
      // 把最近活跃与运行状态整体翻过来：面板的排序跟着翻，这一栏也必须跟着翻。
      siblingA: { ...siblingSummaries.siblingA, running: true, updatedAt: 9999 },
      siblingB: { ...siblingSummaries.siblingB, running: false, updatedAt: 1 },
    },
    projectionsBySession: { root: catalogProjection([catalogEntry('child'), catalogEntry('siblingA'), catalogEntry('siblingB')]) },
  },
  snapshot: { subagent: { address: siblingAddress } },
})
check('翻转后运行中的同级甲排第一', titlesOf(reordered.tree), ['任务-siblingA', '任务-child', '任务-siblingB'])

// 状态表比列表行新：父会话面板按状态表判运行中，这一栏用同一份。
const statusAhead = siblingProps({
  state: loadedState,
  statuses: new Map([['siblingA', { running: true }]]),
  snapshot: { subagent: { address: siblingAddress } },
})
check(
  '状态表说在运行就排前面',
  titlesOf(statusAhead.tree),
  ['任务-siblingA', '任务-siblingB', '任务-child'],
)

const oneShot = siblingProps({
  state: {
    ids: ['child', 'oneShot'],
    byId: { ...siblingSummaries },
    projectionsBySession: { root: catalogProjection([catalogEntry('child'), catalogEntry('oneShot', { mode: 'one-shot' })]) },
  },
  snapshot: { subagent: { address: siblingAddress } },
})
const oneShotRow = rowOf(children(findList(oneShot.tree))[1])
check(
  '同级：一次性带第二行模式',
  collect(oneShotRow).find(node => node?.props?.['data-row-part'] === 'detail')?.children?.[0],
  'sibling.oneShot',
)

const noSiblings = siblingProps({
  state: {
    ids: ['child'],
    byId: siblingSummaries,
    projectionsBySession: { root: catalogProjection([catalogEntry('child')]) },
  },
  snapshot: { subagent: { address: siblingAddress } },
})
check('同级：目录里只有自己时整节不渲染', noSiblings.tree, null)

const rootSibling = siblingProps({ state: loadedState, sessionId: 'root', snapshot: { subagent: null } })
check('同级：根会话整节不渲染', rootSibling.tree, null)

const unloaded = siblingProps({
  state: { ids: ['child'], byId: siblingSummaries, projectionsBySession: {} },
  snapshot: { subagent: { address: siblingAddress } },
})
check('同级：目录未读先不渲染', unloaded.tree, null)
check('同级：目录未读催读父会话', unloaded.calls.filter(call => call[0] === 'prepare').map(call => call[1]), ['root'])

check('中文标题文案存在', typeof zh['row.parent'], 'string')
check('中文同级模式文案存在', typeof zh['sibling.oneShot'], 'string')
check('中文当前会话读屏名存在', typeof zh['row.current'], 'string')

finish()
