/**
 * 渲染：浮层与设置页都注册的是组件本体，用真实的 React 渲染成 HTML 再断言。
 *
 * 覆盖固定分页、模型与目录外角标、当前角标、空态、错误 / 进行中提示、浮层六键与滚轮、
 * 以及设置页的列表 / 只读 / 目录错误 / 空列表状态。
 *
 * 运行：`node test/overlay.test.mjs`（或 pnpm test 跑全部）。
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createPaletteStore, installPaletteKeys, installPaletteWheel, wheelStep } from '../src/palette.ts'
import { choiceKey, choiceRows, flattenCatalog, orderCatalogGroups } from '../src/model.ts'
import { panelRows } from '../src/panels.ts'
import { createQueryStore, filterRows } from '../src/search.ts'
import { createModelDataStore } from '../src/model-data.ts'
import { PALETTE_CSS } from '../src/styles.ts'
import { check, checkTrue, finish, installDom, loadClientBundle } from './helpers.mjs'

// JSX 组件不能由 Node 直接执行：组件与浮层文案/计数函数都从构建产物取。
const {
  MODEL_VIEW,
  ModelOverlay,
  ModelSettingsSection,
  PALETTE_OPTION_ATTR,
  PALETTE_QUERY_ATTR,
  PALETTE_ROOT_ATTR,
  SETTINGS_ROOT_ATTR,
  countLabel,
  optionDomId,
} = loadClientBundle()

const GROUPS = [
  { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }] },
  { id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] },
]

/** 造一份「已添加 2 个、当前是第一个」的数据快照。 */
function makeData({ choices, current = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } } = {}) {
  const data = createModelDataStore()
  const groups = orderCatalogGroups(GROUPS)
  const list = choices ?? [
    { provider: 'deepseek', model: 'deepseek-chat' },
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    { provider: 'retired', model: 'old-model' },
  ]
  data.set({
    choices: list,
    groups,
    defaultSelection: { provider: 'deepseek', model: 'deepseek-chat' },
    current,
    sessionId: 's1',
    configStatus: 'ready',
    catalogStatus: 'ready',
    writable: true,
  })
  return data
}

/** 造一张开着（或没开）的浮层，候选与数据快照对齐。 */
function makePalette(data, { open = true, index } = {}) {
  const palette = createPaletteStore()
  const state = data.getSnapshot()
  const rows = choiceRows(state.choices, state.catalog, state.current ?? state.defaultSelection)
  palette.sync(rows)
  if (open) palette.open(() => {}, index ?? Math.max(0, rows.findIndex((row) => row.current === true)))
  return palette
}

/** 渲染浮层 HTML。 */
function renderOverlay(palette, data, query = createQueryStore()) {
  return renderToStaticMarkup(React.createElement(ModelOverlay, { store: palette, data, query, view: MODEL_VIEW }))
}

/** 从 HTML 里读候选行。 */
function rowsOf(html) {
  return [...html.matchAll(/<button[^>]*aria-selected="(true|false)"[^>]*>(.*?)<\/button>/gs)].map(([, selected, body]) => ({
    selected,
    index: /dsh-quick-menu-index">([^<]*)</.exec(body)?.[1],
    title: /dsh-quick-menu-name">([^<]*)</.exec(body)?.[1],
    subtitle: /dsh-quick-menu-path">([^<]*)</.exec(body)?.[1],
    current: body.includes('dsh-quick-menu-current'),
    badges: [...body.matchAll(/dsh-quick-menu-badge[^>]*>([^<]*)</g)].map(([, badge]) => badge),
    enter: body.includes('dsh-quick-menu-enter'),
  }))
}

console.log('--- O① 没打开时不渲染 ---')
{
  const data = makeData()
  const palette = makePalette(data, { open: false })
  check('关闭状态渲染为空串', renderOverlay(palette, data), '')
}

console.log('--- O② 打开:候选、当前角标、目录外角标、选中行 ---')
{
  const data = makeData()
  const palette = makePalette(data, { index: 0 })
  const html = renderOverlay(palette, data)
  checkTrue('根节点带标记', html.includes(`${PALETTE_ROOT_ATTR}=""`))
  const rows = rowsOf(html)
  check('三行候选', rows.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash', 'old-model'])
  check('没写强度的选择只显示提供方(强度交给默认值)', rows[0].subtitle, 'DeepSeek')
  check('当前行带角标', rows.map((row) => row.current), [true, false, false])
  check('模型行带「模型」角标,目录外的再追加「目录外」', rows.map((row) => row.badges), [['模型'], ['模型'], ['模型', '目录外']])
  checkTrue('「当前」排在「模型」角标后面', html.indexOf('dsh-quick-menu-badge-type') < html.indexOf('dsh-quick-menu-current'))
  checkTrue('模型行带行类型标记', html.includes('data-kind="model"'))
  check('选中行落在当前行', rows.map((row) => row.selected), ['true', 'false', 'false'])
  check('选中行显示 Enter 提示', rows.map((row) => row.enter), [true, false, false])
  checkTrue('列表容器有 aria-activedescendant', html.includes(`aria-activedescendant="${optionDomId(MODEL_VIEW, 0)}"`))
  checkTrue('行带稳定身份', html.includes('data-palette-key='))
  check('行身份是完整选择(JSON 数组)', JSON.parse(html.match(/data-palette-key="([^"]*)"/)[1].replaceAll('&quot;', '"')), ['deepseek', 'deepseek-chat', ''])
  checkTrue('行带候选标记', html.includes(`${PALETTE_OPTION_ATTR}=""`))
  check('计数', [MODEL_VIEW.title, html.includes('3 个模型')], ['快捷命令面板', true])
  check('顶部是空的筛选输入框(没有标题、没有占位符)', [html.includes(`${PALETTE_QUERY_ATTR}=""`), html.includes('placeholder='), html.includes('value=""')], [true, false, true])
  check('可见文本里没有标题', html.includes('>快捷命令面板<'), false)
  check('没有筛选词时 data-active 为 false', html.includes('data-active="false"'), true)
  check('输入框挂成 combobox 并指向列表', [html.includes('role="combobox"'), html.includes('aria-controls="dsh-quick-menu-list"')], [true, true])
  check('底栏提示', ['输入筛选', '↑ ↓ 选择', 'Enter 切换模型', 'Esc 关闭'].map((text) => html.includes(text)), [true, true, true, true])
}

console.log('--- O②b 入口行:角标、当前面板与 Enter 打开提示 ---')
{
  const data = makeData({ choices: [{ provider: 'deepseek', model: 'deepseek-chat' }] })
  const palette = createPaletteStore()
  const rows = [
    ...choiceRows(data.getSnapshot().choices, data.getSnapshot().catalog, data.getSnapshot().current),
    ...panelRows([
      { id: 'plugins', label: '插件', order: 0 },
      { id: 'proxy', label: '分流路由', order: 30 },
    ], 'proxy'),
  ]
  palette.sync(rows)
  // 新行序里模型在入口之前；这份手工 rows 只有模型与入口，打开时选中第一行入口（插件），
  // 底栏才给「Enter 打开」。
  palette.open(() => {}, 1)
  const html = renderOverlay(palette, data)
  check('入口行排在模型之后', rowsOf(html).map((row) => row.title), ['DeepSeek Chat', '插件', '分流路由'])
  check('入口行都带「入口」角标', rowsOf(html).slice(1, 3).map((row) => row.badges), [['入口'], ['入口', '当前面板']])
  checkTrue('入口行带行类型标记', html.includes('data-kind="panel"'))
  checkTrue('当前面板多一枚角标', html.includes('当前面板'))
  checkTrue('行带面板标记', html.includes('data-panel="plugins"'))
  check('选中入口行时提示 Enter 打开', html.includes('Enter 打开'), true)
  check('计数把入口与模型分开报', html.includes('1 个模型 · 2 个入口'), true)
}

console.log('--- O②c 输入筛选:空输入框、计数与空态跟着过滤 ---')
{
  const data = makeData()
  const state = data.getSnapshot()
  const all = choiceRows(state.choices, state.catalog, state.current)
  const query = createQueryStore()
  const palette = createPaletteStore()
  palette.sync(filterRows(all, 'chat'))
  palette.open(() => {}, 0)
  query.set('chat')
  const filtered = renderOverlay(palette, data, query)
  check('输入后 data-active 为 true', filtered.includes('data-active="true"'), true)
  check('输入框显示查询词', filtered.includes('value="chat"'), true)
  check('只剩命中的模型', rowsOf(filtered).map((row) => row.title), ['DeepSeek Chat'])
  check('计数按命中数报', filtered.includes('1 个模型'), true)
  check('底栏的 Esc 提示换成清除筛选', [filtered.includes('Esc 清除筛选'), filtered.includes('Esc 关闭')], [true, false])
  check('输入框没有占位符', filtered.includes('placeholder='), false)

  palette.sync(filterRows(all, 'zzzz'))
  query.set('zzzz')
  const empty = renderOverlay(palette, data, query)
  check('没有命中时计数写明', empty.includes('没有匹配'), true)
  check('没有命中时的空态文案', empty.includes('没有匹配的条目'), true)
  check('没有命中时不显示原来的空态', empty.includes('在「设置 → 快捷命令面板」里添加'), false)
  check('没有候选行', rowsOf(empty).length, 0)
}

console.log('--- O③ 固定分页:每页 10 项、末页余数、翻页保留页内位置 ---')
{
  const choices = Array.from({ length: 23 }, (_, index) => ({ provider: 'deepseek', model: `m-${index + 1}` }))
  const data = makeData({ choices, current: null })
  const palette = makePalette(data, { index: 2 })

  const first = rowsOf(renderOverlay(palette, data))
  check('第 1 页 10 行', first.length, 10)
  check('第 1 页行号是 1–10', first.map((row) => row.index), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])
  check('第 1 页只列 m-1..m-10', first.map((row) => row.title), choices.slice(0, 10).map((choice) => choice.model))
  check('第 1 页选中第 3 项', first.map((row) => row.selected).indexOf('true'), 2)
  check('第 1 页计数显示 1–10', countLabel(MODEL_VIEW, 23, 0), '23 个模型 · 显示 1–10')
  check('第 1 页底栏提示翻页', renderOverlay(palette, data).includes('← → 翻页'), true)
  check('不再出现 2–11 的跨页窗口', renderOverlay(palette, data).includes('2–11'), false)

  palette.turn(1)
  const second = rowsOf(renderOverlay(palette, data))
  check('第 2 页 10 行', second.length, 10)
  check('第 2 页行号是 11–20', second.map((row) => row.index), ['11', '12', '13', '14', '15', '16', '17', '18', '19', '20'])
  check('第 2 页只列 m-11..m-20', second.map((row) => row.title), choices.slice(10, 20).map((choice) => choice.model))
  check('翻到第 2 页仍选中页内第 3 项', second.map((row) => row.selected).indexOf('true'), 2)
  check('第 2 页计数显示 11–20', countLabel(MODEL_VIEW, 23, 10), '23 个模型 · 显示 11–20')
  check('第 2 页没有 1–10 的旧行', renderOverlay(palette, data).includes('m-10<'), false)

  palette.turn(1)
  const third = rowsOf(renderOverlay(palette, data))
  check('第 3 页只剩 3 行', third.length, 3)
  check('第 3 页行号是 21–23', third.map((row) => row.index), ['21', '22', '23'])
  check('第 3 页只列 m-21..m-23', third.map((row) => row.title), ['m-21', 'm-22', 'm-23'])
  check('目标页不足原位置时落到末项', third.map((row) => row.selected), ['false', 'false', 'true'])
  check('第 3 页计数显示 21–23', countLabel(MODEL_VIEW, 23, 20), '23 个模型 · 显示 21–23')
  check('12 项的第 2 页计数显示 11–12', countLabel(MODEL_VIEW, 12, 10), '12 个模型 · 显示 11–12')

  // 从夹到末页第 3 项之后继续向左，落在第 2 页第 3 项，而不是原来记着的第 5 项。
  palette.turn(-1)
  check('夹到第 3 项后向左，落在第 2 页第 3 项', rowsOf(renderOverlay(palette, data)).map((row) => row.selected).indexOf('true'), 2)
  check('回到第 2 页计数仍是 11–20', countLabel(MODEL_VIEW, 23, 10), '23 个模型 · 显示 11–20')

  // 第 2 页第 5 项翻到只有 3 项的末页，再翻回来。
  palette.select(14)
  palette.turn(1)
  check('第 2 页第 5 项翻到 3 项末页，选中末项', rowsOf(renderOverlay(palette, data)).map((row) => row.selected), ['false', 'false', 'true'])
  palette.turn(-1)
  check('随后回第 2 页，选中页内第 3 项', rowsOf(renderOverlay(palette, data)).map((row) => row.selected).indexOf('true'), 2)
}

console.log('--- O④ 空列表与错误 / 进行中提示 ---')
{
  const data = makeData({ choices: [] })
  const palette = makePalette(data, { index: 0 })
  const html = renderOverlay(palette, data)
  checkTrue('空态提示', html.includes('在「设置 → 快捷命令面板」里添加要在这里出现的模型。'))
  checkTrue('计数换成空态文案', html.includes('列表里还没有模型'))
  check('没有候选行', rowsOf(html).length, 0)
  // 状态区始终渲染（空闲 / 进行中 / 出错都是同一个定高容器），否则切换工作树或团队协作时
  // 浮层会因这一行的出现与消失改变高度、在居中的视口里上下跳一下。空态下它是空元素，
  // 由 CSS `:empty` 隐藏；出现消息时才覆盖底栏，不占布局高度。
  checkTrue('空闲时状态区在 DOM 中但为空元素', /class="dsh-quick-menu-status"[^>]*><\/div>/.test(html))

  data.set({ error: '切换失败：session/writer-held: 会话被占用' })
  checkTrue('错误行带 role=alert', renderOverlay(palette, data).includes('role="alert"'))
  checkTrue('错误文案可见', renderOverlay(palette, data).includes('session/writer-held'))
  data.set({ error: null, pending: true })
  const pending = renderOverlay(palette, data)
  checkTrue('进行中提示', pending.includes('正在切换模型…'))
  check('进行中时不再显示错误', pending.includes('role="alert"'), false)
}

console.log('--- O④b 高度策略:面板与每个可选行都固定高度 ---')
{
  const ruleOf = (className) => new RegExp(`\\.${className} \\{([^}]*)\\}`).exec(PALETTE_CSS)?.[1] ?? ''
  const panel = ruleOf('dsh-quick-menu-panel')
  const head = ruleOf('dsh-quick-menu-head')
  const subhead = ruleOf('dsh-quick-menu-subhead')
  const list = ruleOf('dsh-quick-menu-list')
  const option = ruleOf('dsh-quick-menu-option')
  const label = ruleOf('dsh-quick-menu-label')
  const path = ruleOf('dsh-quick-menu-path')
  const empty = ruleOf('dsh-quick-menu-empty')
  const status = ruleOf('dsh-quick-menu-status')
  const foot = ruleOf('dsh-quick-menu-foot')

  checkTrue('面板有固定设计高度', /height:\s*594px;/.test(panel))
  checkTrue('面板保留视口安全上限', /max-height:\s*100%;/.test(panel))
  checkTrue('面板按 border-box 计算固定高度', /box-sizing:\s*border-box;/.test(panel))
  checkTrue('头部固定 48px', /height:\s*48px;/.test(head))
  checkTrue('可选副标题固定 26px', /height:\s*26px;/.test(subhead))
  checkTrue(
    '状态消息出现时覆盖底栏，不占额外高度',
    /position:\s*absolute;/.test(status)
      && /bottom:\s*0;/.test(status)
      && /height:\s*40px;/.test(status)
      && /overflow-y:\s*auto;/.test(status)
      && /background:/.test(status),
  )
  checkTrue('空闲状态区隐藏，不留下空白', /\.dsh-quick-menu-status:empty\s*\{[^}]*display:\s*none;[^}]*\}/s.test(PALETTE_CSS))
  checkTrue('底栏固定 40px', /height:\s*40px;/.test(foot))
  checkTrue('每个可选行固定 48px 且不被压缩', /height:\s*48px;/.test(option) && /flex:\s*none;/.test(option))
  checkTrue('标签用显式像素行高', /line-height:\s*20px;/.test(label))
  checkTrue('副标题用显式像素行高', /line-height:\s*16px;/.test(path))
  checkTrue('列表占满剩余高度并内部滚动', /flex:\s*1 1 auto;/.test(list) && /min-height:\s*0;/.test(list) && /overflow-y:\s*auto;/.test(list))
  checkTrue('空态也占满剩余高度', /flex:\s*1 1 auto;/.test(empty) && /min-height:\s*0;/.test(empty))
  checkTrue('不再按视口高度切换另一套压缩布局', /@media\s*\(max-height:/.test(PALETTE_CSS) === false)

  // 普通模型页的高度预算：头部 48 + 10 行 × 48 + 9 个间距 × 2 + 列表底边距 8 + 底栏 40。
  // 副标题只在思考等级页出现；状态消息绝对定位覆盖底栏，两者都不在底部预留空白。
  const listBudget = 10 * 48 + 9 * 2 + 8
  check('普通模型页 10 行加固定头尾正好占满设计高度', [48 + listBudget + 40, listBudget], [594, 506])
}

console.log('--- O⑤ 浮层内六键:捕获阶段接管、页内循环、翻页保留位置、关闭清状态 ---')
{
  const dom = installDom()
  try {
    const entries = Array.from({ length: 25 }, (_, index) => ({
      key: `k${index + 1}`,
      title: `T${index + 1}`,
      subtitle: 'p',
    }))
    const store = createPaletteStore()
    store.sync(entries)
    let confirmed = 0
    let confirms = 0
    const off = installPaletteKeys(store, dom.document, () => { confirms += 1 })
    store.open(() => { confirmed += 1 }, 2)
    check('document 上挂了一个捕获监听', dom.document.listenerCount(), 1)

    const right = dom.pressKey('ArrowRight')
    check('→ 翻到第 2 页并保留页内第 3 项(第 13 项)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 12])
    check('→ 被吞掉', [right.defaultPrevented, right.stopped], [true, true])
    dom.pressKey('ArrowLeft')
    check('← 回第 1 页第 3 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 2])

    store.open(() => { confirmed += 1 }, 0)
    const up = dom.pressKey('ArrowUp')
    check('第 1 页第 1 项再 ↑ 到第 10 项，不跨页', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 9])
    check('↑ 被吞掉', [up.defaultPrevented, up.stopped], [true, true])
    dom.pressKey('ArrowDown')
    check('第 1 页第 10 项再 ↓ 到第 1 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])

    store.open(() => { confirmed += 1 }, 10)
    dom.pressKey('ArrowUp')
    check('第 2 页第 1 项再 ↑ 到第 20 项，不跨页', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 19])
    dom.pressKey('ArrowDown')
    check('第 2 页第 20 项再 ↓ 到第 11 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 10])

    const enter = dom.pressKey('Enter')
    check('Enter 交给自定义确认', confirms, 1)
    check('Enter 被吞掉', [enter.defaultPrevented, enter.stopped], [true, true])

    store.open(() => { confirmed += 1 }, 2)
    const modified = dom.pressKey('ArrowUp', { ctrlKey: true })
    check('带修饰键的键放行', [modified.defaultPrevented, modified.stopped], [false, false])
    check('放行的键不改选中行', store.getSnapshot().activeIndex, 2)

    dom.pressKey('Escape')
    check('Escape 关闭', store.getSnapshot().open, false)
    off()
    check('卸载撤掉监听', dom.document.listenerCount(), 0)

    // 第二步（选思考等级）传入 back 时，Esc 退回上一步而不是关闭浮层。
    store.open(() => {}, 0)
    let backs = 0
    const offBack = installPaletteKeys(store, dom.document, undefined, { back: () => { backs += 1 } })
    dom.pressKey('Escape')
    check('Esc 交给 back 且浮层不关', [backs, store.getSnapshot().open], [1, true])
    offBack()
    check('卸载撤掉返回监听', dom.document.listenerCount(), 0)
  } finally {
    dom.uninstall()
  }
}

console.log('--- O⑥ 滚轮:一格翻一页、保留页内位置、捏合放行、卸载撤监听 ---')
{
  const listeners = new Set()
  const root = {
    addEventListener(type, listener) {
      if (type === 'wheel') listeners.add(listener)
    },
    removeEventListener(type, listener) {
      listeners.delete(listener)
    },
  }
  const store = createPaletteStore()
  store.sync(Array.from({ length: 23 }, (_, index) => ({
    key: `k${index + 1}`,
    title: `T${index + 1}`,
    subtitle: 'p',
  })))
  store.open(() => {}, 2)
  const directions = []
  const off = installPaletteWheel(root, (direction) => {
    directions.push(direction)
    store.turn(direction)
  })
  const fire = (overrides = {}) => {
    const event = {
      deltaY: 0,
      deltaMode: 0,
      ctrlKey: false,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true
      },
      ...overrides,
    }
    for (const listener of [...listeners]) listener(event)
    return event
  }
  const one = fire({ deltaY: 1 })
  check('1px 翻到下一页', [directions, store.getSnapshot().offset, store.getSnapshot().activeIndex], [[1], 10, 12])
  check('滚轮被浮层吃掉', one.defaultPrevented, true)
  fire({ deltaY: 300 })
  check('300px 也只翻一页；末页不足位置时夹到末项', [directions, store.getSnapshot().offset, store.getSnapshot().activeIndex], [[1, 1], 20, 22])
  fire({ deltaY: 3, deltaMode: 1 })
  check('行模式同样一格一页；下一页从夹后的第 3 项继续', [directions, store.getSnapshot().offset, store.getSnapshot().activeIndex], [[1, 1, 1], 0, 2])
  const pinch = fire({ deltaY: 20, ctrlKey: true })
  check('捏合手势放行', [directions.length, pinch.defaultPrevented], [3, false])
  fire({ deltaY: 0 })
  check('零位移不动', directions.length, 3)
  off()
  check('卸载撤掉滚轮监听', listeners.size, 0)
  check('wheelStep 只判方向', [wheelStep(1), wheelStep(120), wheelStep(-1)], [1, 1, -1])
}

console.log('--- O⑦ 设置页:列表、当前、只读、目录错误与不可用 ---')
{
  const data = makeData()
  const actions = { loadCatalog: async () => {}, add: async () => {}, remove: async () => {} }
  const html = renderToStaticMarkup(React.createElement(ModelSettingsSection, { data, actions }))
  checkTrue('设置页根标记', html.includes(`${SETTINGS_ROOT_ATTR}=""`))
  checkTrue('标题', html.includes('快捷命令面板'))
  checkTrue('快捷键说明', html.includes('⌘⌥U') && html.includes('Ctrl+Alt+U'))
  checkTrue('当前会话', html.includes('当前会话：DeepSeek Chat · DeepSeek · High'))
  checkTrue('三个已添加项', html.includes('3 个'))
  checkTrue('删除按钮', html.includes('从列表删除 DeepSeek Chat'))
  checkTrue('目录外的项在设置页也标出来', html.includes('目录外'))
  checkTrue('添加按钮', html.includes('添加模型'))

  data.set({ current: null })
  checkTrue('没有显式选择时说明跟随默认', renderToStaticMarkup(React.createElement(ModelSettingsSection, { data, actions })).includes('跟随默认（DeepSeek Chat · DeepSeek）'))
  data.set({ current: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }, writable: false })
  checkTrue('只读提示', renderToStaticMarkup(React.createElement(ModelSettingsSection, { data, actions })).includes('只读'))
  data.set({ writable: true, catalogError: 'connection lost' })
  checkTrue('目录错误可见', renderToStaticMarkup(React.createElement(ModelSettingsSection, { data, actions })).includes('connection lost'))
  data.set({ catalogError: null, configStatus: 'unavailable' })
  checkTrue('命名空间不可用提示', renderToStaticMarkup(React.createElement(ModelSettingsSection, { data, actions })).includes('没有提供本插件的设置命名空间'))

  const empty = createModelDataStore()
  empty.set({ choices: [], groups: orderCatalogGroups(GROUPS), configStatus: 'ready', writable: true })
  const emptyHtml = renderToStaticMarkup(React.createElement(ModelSettingsSection, { data: empty, actions }))
  checkTrue('空列表提示', emptyHtml.includes('还没有添加模型'))
  checkTrue('空列表也有添加入口', emptyHtml.includes('添加模型'))
}

console.log('--- O⑧ 设置页:模型目录按提供方分组、显示推理强度 ---')
{
  const data = createModelDataStore()
  data.set({
    choices: [],
    groups: orderCatalogGroups(GROUPS),
    configStatus: 'ready',
    writable: true,
  })
  const actions = { loadCatalog: async () => {}, add: async () => {}, remove: async () => {} }
  // 目录面板默认收起；这里直接验证展开所需的模型行投影由 `flattenCatalog` 提供。
  const catalog = flattenCatalog(orderCatalogGroups(GROUPS))
  check('模型行按目录展开', catalog.map((row) => row.provider), ['deepseek', 'opencode-go'])
  check('推理强度名单', catalog[0].efforts.map((effort) => effort.name ?? effort.id), ['Low', 'High'])
  check('提供方名', catalog.map((row) => row.providerName), ['DeepSeek', 'OpenCode Go'])
  const html = renderToStaticMarkup(React.createElement(ModelSettingsSection, { data, actions }))
  checkTrue('收起时提示可以添加', html.includes('添加模型'))
}

finish()
