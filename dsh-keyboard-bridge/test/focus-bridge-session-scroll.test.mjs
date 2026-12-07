/**
 * 会话导航切换后的滚动:两条会话导航键——全部候选那一条(`⌘↑` / `⌘↓`,Windows/Linux
 * `Ctrl+↑` / `Ctrl+↓`)与活跃池那一条(`⌘⌥↑` / `⌘⌥↓`,`Ctrl+Alt+↑` / `Ctrl+Alt+↓`)——
 * 在切换之后都把侧栏「工作区 / 会话」区块送回顶部。两处都只滚,不写工作区顺序。
 *
 * 展开态侧栏是两级滚动容器:外层 `[data-sidebar-scrollport]` 负责把导航滚走、滚到自己的尽头,
 * 内层 `[data-sidebar-list-area]` 负责让列表从第一行开始。两级一起动才算「顶到侧栏顶部」;
 * 单列表视图 / 搜索中 / 收起成 rail 时区块里没有工作区分组行,一律不碰滚动位置。
 */
import { check, checkTrue, fakeDocument, fakeKeyEvent, fakePageSidebar, fakeWindow, FakeElement, finish, harness, keydown, session, shortcutContext, sidebarTree, SESSION_ACTIVE_NEXT_PRESS, SESSION_ACTIVE_PREVIOUS_PRESS, SESSION_NEXT_PRESS, SESSION_PREVIOUS_PRESS } from './focus-helpers.mjs'
import { scrollWorkspaceSectionToTop } from '../src/sidebar-scroll.ts'

/**
 * 一段展开态侧栏:根节点下是外层 viewport,里面是内层区块,区块里是工作区浏览器的分组树。
 * `viewportHeight` / `viewportScrollHeight` 决定外层可滚的范围(`-1` 表示设成与高度相同,
 * 即外层不可滚)。
 * @returns 根节点、两级容器与分组树的引用。
 */
function sidebarSection({
  viewportTop = 0,
  viewportHeight = 300,
  viewportScrollHeight = 500,
  areaTop = 120,
  groups = [{ key: 'w1', sessions: ['s1', 's2', 's3'] }],
} = {}) {
  const root = new FakeElement('div')
  const viewport = root.append(new FakeElement('div', { 'data-sidebar-scrollport': '' }))
  viewport.scrollTop = viewportTop
  viewport.clientHeight = viewportHeight
  viewport.scrollHeight = viewportScrollHeight
  const area = viewport.append(new FakeElement('div', { 'data-sidebar-list-area': '' }))
  area.scrollTop = areaTop
  const tree = area.append(sidebarTree(groups))
  return { root, viewport, area, tree }
}

/** 只装假 document(根节点)、不装 window。 */
function withDocument(root) {
  const previous = globalThis.document
  globalThis.document = fakeDocument({ root })
  return {
    restore() {
      if (previous === undefined) delete globalThis.document
      else globalThis.document = previous
    },
  }
}

/** 装假 document 与假 window(捕获监听装在后者上),用完还原。 */
function withDom({ root, window = fakeWindow() } = {}) {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = fakeDocument({ root })
  globalThis.window = window
  return {
    window,
    restore() {
      if (previousDocument === undefined) delete globalThis.document
      else globalThis.document = previousDocument
      if (previousWindow === undefined) delete globalThis.window
      else globalThis.window = previousWindow
    },
  }
}

const PAGE_SIDEBAR = () => fakePageSidebar({ list: ['t1', 't2'], active: 't1' })

console.log('--- R① 纯函数:两级容器各写各的,已在目标位置不写 ---')
{
  check('没有文档:什么都不做', scrollWorkspaceSectionToTop(undefined), false)

  {
    const section = sidebarSection()
    const dom = withDocument(section.root)
    try {
      check('内层在半路 + 外层在顶上:两级都写', scrollWorkspaceSectionToTop(globalThis.document), true)
      check('内层归零', section.area.scrollTop, 0)
      check('外层推到尽头(导航被滚走)', section.viewport.scrollTop, 200)
      check('再跑一次已在目标位置:不写', scrollWorkspaceSectionToTop(globalThis.document), false)
    } finally {
      dom.restore()
    }
  }

  {
    // 侧栏本来停在最上面(外层 0、内层 0):无条件顶上去。
    const section = sidebarSection({ viewportTop: 0, areaTop: 0 })
    const dom = withDocument(section.root)
    try {
      check('侧栏在顶部也写外层', scrollWorkspaceSectionToTop(globalThis.document), true)
      check('内层保持 0', section.area.scrollTop, 0)
      check('外层到尽头', section.viewport.scrollTop, 200)
    } finally {
      dom.restore()
    }
  }

  {
    // 外层不可滚(高度 == 内容高):只归零内层。
    const section = sidebarSection({ viewportTop: 0, viewportHeight: 500, viewportScrollHeight: 500 })
    const dom = withDocument(section.root)
    try {
      check('外层不可滚时仍写内层', scrollWorkspaceSectionToTop(globalThis.document), true)
      check('内层归零', section.area.scrollTop, 0)
      check('外层不动', section.viewport.scrollTop, 0)
    } finally {
      dom.restore()
    }
  }

  {
    // 单列表视图:区块里只有会话行,没有工作区分组行。
    const root = new FakeElement('div')
    const viewport = root.append(new FakeElement('div', { 'data-sidebar-scrollport': '' }))
    viewport.scrollTop = 0
    viewport.clientHeight = 300
    viewport.scrollHeight = 500
    const area = viewport.append(new FakeElement('div', { 'data-sidebar-list-area': '' }))
    area.scrollTop = 120
    area.append(new FakeElement('div', { 'data-row-key': 'session:s1' }))
    const dom = withDocument(root)
    try {
      check('没有工作区分组行:不写', scrollWorkspaceSectionToTop(globalThis.document), false)
      check('内层不动', area.scrollTop, 120)
      check('外层不动', viewport.scrollTop, 0)
    } finally {
      dom.restore()
    }
  }

  {
    // 侧栏收起成 rail / 还没渲染:两个容器都不在。
    const dom = withDocument(new FakeElement('div'))
    try {
      check('容器缺席:不写', scrollWorkspaceSectionToTop(globalThis.document), false)
    } finally {
      dom.restore()
    }
  }
}

console.log('--- R② Ctrl+Alt+↓ / ↑:切换后把工作区区块顶到侧栏顶部 ---')
{
  const section = sidebarSection()
  const dom = withDom({ root: section.root })
  const summary = {
    s1: session('s1', { running: false }),
    s2: session('s2', { mainView: 0, running: true }),
    s3: session('s3', { mainView: 0, running: false }),
  }
  const { shortcuts, navigation } = harness({ sidebar: PAGE_SIDEBAR(), summary })
  try {
    const down = keydown(SESSION_ACTIVE_NEXT_PRESS, shortcutContext({ target: null }))
    shortcuts.emit(down.input)
    check('切到活跃会话', navigation.opened, ['s2'])
    check('这一按被消费', down.consumed.count, 1)
    check('内层归零', section.area.scrollTop, 0)
    check('外层推到尽头', section.viewport.scrollTop, 200)

    // 反向再去一次:位置先被拨回半路,切完再顶上去。
    section.area.scrollTop = 90
    section.viewport.scrollTop = 0
    const up = keydown(SESSION_ACTIVE_PREVIOUS_PRESS, shortcutContext({ target: null }))
    shortcuts.emit(up.input)
    check('↑ 切到活跃会话', navigation.opened, ['s2', 's2'])
    check('↑ 也顶上去', [section.area.scrollTop, section.viewport.scrollTop], [0, 200])
  } finally {
    dom.restore()
  }
}

console.log('--- R③ 全部候选那一条(Ctrl+↓ / ↑):同样切换后顶到顶部 ---')
{
  const section = sidebarSection()
  const dom = withDom({ root: section.root })
  const summary = {
    s1: session('s1', { running: false }),
    s2: session('s2', { mainView: 0, running: false }),
  }
  const { shortcuts, navigation } = harness({ sidebar: PAGE_SIDEBAR(), summary })
  try {
    const down = keydown(SESSION_NEXT_PRESS, shortcutContext({ target: null }))
    shortcuts.emit(down.input)
    check('Ctrl+↓ 照常切换', navigation.opened, ['s2'])
    check('Ctrl+↓ 也消费', down.consumed.count, 1)
    check('Ctrl+↓ 后内层归零、外层到尽头', [section.area.scrollTop, section.viewport.scrollTop], [0, 200])

    // 反向再按一次:位置先拨回半路,切完再顶上去。
    section.area.scrollTop = 80
    section.viewport.scrollTop = 30
    shortcuts.emit(keydown(SESSION_PREVIOUS_PRESS, shortcutContext({ target: null })).input)
    check('Ctrl+↑ 同样顶上去', [section.area.scrollTop, section.viewport.scrollTop], [0, 200])
  } finally {
    dom.restore()
  }
}

console.log('--- R④ 没有可切的目标:只消费,不滚 ---')
{
  const section = sidebarSection({ groups: [{ key: 'w1', sessions: ['s1', 's2'] }] })
  const dom = withDom({ root: section.root })
  // 唯一的活跃会话就是当前会话:活跃池里没有别人。
  const summary = {
    s1: session('s1', { running: true }),
    s2: session('s2', { mainView: 0, running: false }),
  }
  const { shortcuts, navigation } = harness({ sidebar: PAGE_SIDEBAR(), summary })
  try {
    const before = [section.area.scrollTop, section.viewport.scrollTop]
    const input = keydown(SESSION_ACTIVE_NEXT_PRESS, shortcutContext({ target: null }))
    shortcuts.emit(input.input)
    check('不切换', navigation.opened, [])
    check('仍消费', input.consumed.count, 1)
    check('不滚', [section.area.scrollTop, section.viewport.scrollTop], before)
  } finally {
    dom.restore()
  }
}

console.log('--- R⑤ macOS 口径:⌘⌥↓ 同样滚 ---')
{
  const section = sidebarSection()
  const dom = withDom({ root: section.root })
  const summary = {
    s1: session('s1', { running: false }),
    s2: session('s2', { mainView: 0, running: true }),
  }
  const { shortcuts, navigation } = harness({ sidebar: PAGE_SIDEBAR(), summary, platform: 'macos' })
  try {
    shortcuts.emit(keydown({ code: 'ArrowDown', meta: true, alt: true }, shortcutContext({ target: null })).input)
    check('⌘⌥↓ 切换', navigation.opened, ['s2'])
    check('⌘⌥↓ 也顶上去', [section.area.scrollTop, section.viewport.scrollTop], [0, 200])
  } finally {
    dom.restore()
  }
}

console.log('--- R⑥ 终端内(Ctrl+Alt+↓ / Ctrl+↓):捕获路切换后同样滚 ---')
{
  for (const [key, ctrlKey, altKey, opened, expected] of [
    ['Ctrl+Alt+↓', true, true, ['s2'], [0, 200]],
    ['Ctrl+↓', true, false, ['s2'], [0, 200]],
  ]) {
    const section = sidebarSection()
    const terminal = section.tree.append(new FakeElement('div', { class: 'xterm' }))
    const textarea = terminal.append(new FakeElement('textarea'))
    const dom = withDom({ root: section.root })
    const summary = {
      s1: session('s1', { running: false }),
      s2: session('s2', { mainView: 0, running: true }),
    }
    const { shortcuts, navigation } = harness({ sidebar: PAGE_SIDEBAR(), summary })
    try {
      const event = fakeKeyEvent({ path: [textarea, terminal, section.tree], code: 'ArrowDown', ctrlKey, altKey })
      dom.window.emit(event)
      checkTrue(`${key} 终端内被捕获路拦下`, [event.prevented, event.stopped].every((count) => count === 1))
      check(`${key} 切换`, navigation.opened, opened)
      check(`${key} 滚动位置`, [section.area.scrollTop, section.viewport.scrollTop], expected)
    } finally {
      dom.restore()
    }
  }
}

console.log('--- R⑦ 模态层之上 / 长按重复:不切换,也不滚 ---')
{
  const section = sidebarSection()
  const dom = withDom({ root: section.root })
  const summary = {
    s1: session('s1', { running: false }),
    s2: session('s2', { mainView: 0, running: true }),
  }
  const { shortcuts, navigation } = harness({ sidebar: PAGE_SIDEBAR(), summary })
  try {
    const before = [section.area.scrollTop, section.viewport.scrollTop]
    shortcuts.emit(keydown(SESSION_ACTIVE_NEXT_PRESS, shortcutContext({ modal: 'settings', target: null })).input)
    shortcuts.emit(keydown({ ...SESSION_ACTIVE_NEXT_PRESS, repeat: true }, shortcutContext({ target: null })).input)
    check('都不切换', navigation.opened, [])
    check('都不滚', [section.area.scrollTop, section.viewport.scrollTop], before)
  } finally {
    dom.restore()
  }
}

finish()
