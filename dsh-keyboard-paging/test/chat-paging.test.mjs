/**
 * 消息滚动口翻页补偿（dsh-keyboard-paging）：纯几何决策、直接翻页与 window 捕获监听的行为。
 *
 * 纯函数覆盖“可见消息带”步长、边界钳制、Space 屏蔽与内层滚动让位；行为测试用假
 * document / window 装配真正的 `installChatPaging`，确认命中时同步写入目标位置、只
 * preventDefault、不 stopPropagation，且输入框 / 按钮 / 终端 / 模态 / 多栏 / 内层滚动
 * 都保持原生。最后两组补「焦点在别的分栏滚动口」的整次让位，以及翻页前派发
 * `beforematch` 释放 Chat 历史锚点的契约。
 */
import {
  check,
  FakeElement,
  fakeKeyEvent,
  finish,
  withWindowDom,
} from '../../dsh-global-keyboard-shortcuts/test/focus-helpers.mjs'
import {
  PAGE_OVERLAP,
  decidePaging,
  focusedScrollPort,
  foreignScrollPort,
  installChatPaging,
  pagingKeyFrom,
  pagingStep,
} from '../src/chat-paging.ts'
import {
  PANE_OVERLAP,
  findPaneScrollPort,
  panePagingTop,
  rightbarPage,
} from '../src/rightbar-paging.ts'

console.log('--- P① 键与步长 ---')
{
  check('PageUp 识别', pagingKeyFrom({ key: 'PageUp', code: 'PageUp' }), 'PageUp')
  check('PageDown 识别', pagingKeyFrom({ key: 'PageDown', code: 'PageDown' }), 'PageDown')
  check('Space key 识别', pagingKeyFrom({ key: ' ', code: 'Space' }), 'Space')
  check('Space code 识别', pagingKeyFrom({ key: 'Unidentified', code: 'Space' }), 'Space')
  check('其它键不识别', pagingKeyFrom({ key: 'Escape', code: 'Escape' }), undefined)
  check('默认重叠量', PAGE_OVERLAP, 50)

  check('1440×900 可见带步长', pagingStep(824, 128), 646)
  check('1280×720 可见带步长', pagingStep(644, 128), 466)
  check('800×600 可见带步长', pagingStep(524, 128), 346)
  check('小窗口仍按可见带', pagingStep(337, 128), 159)
  check('可见带小于重叠量时至少 1px', pagingStep(100, 80), 1)
  check('composer 占满滚动口时不翻页', pagingStep(100, 120), 0)
  check('自定义重叠量', pagingStep(824, 128, 0), 696)
}

console.log('--- P② 决策：翻页 / 屏蔽 / 让位 ---')
{
  const geometry = { clientHeight: 824, composerHeight: 128, scrollTop: 1500, scrollHeight: 3149 }
  check('PageDown 从可见带下一页', decidePaging('PageDown', geometry), { type: 'page', top: 2146 })
  check('PageUp 从可见带上一页', decidePaging('PageUp', { ...geometry, scrollTop: 2146 }), { type: 'page', top: 1500 })
  check('PageDown 到底钳制', decidePaging('PageDown', { ...geometry, scrollTop: 2300 }), { type: 'page', top: 2325 })
  check('PageDown 已在底部让位', decidePaging('PageDown', { ...geometry, scrollTop: 2325 }), { type: 'pass' })
  check('PageUp 已在顶部让位', decidePaging('PageUp', { ...geometry, scrollTop: 0 }), { type: 'pass' })
  check('Space 直接屏蔽', decidePaging('Space', geometry), { type: 'block' })
  check('内层还能滚时 PageDown 让位', decidePaging('PageDown', geometry, true), { type: 'pass' })
  check('内层还能滚时 Space 让位', decidePaging('Space', geometry, true), { type: 'pass' })
  check('没有 composer 高度时 PageDown 让位', decidePaging('PageDown', { ...geometry, composerHeight: 0 }), { type: 'pass' })
  check('没有 composer 高度时 Space 也让位', decidePaging('Space', { ...geometry, composerHeight: 0 }), { type: 'pass' })
}

/** 标准单滚动口场景：824 高、composer 128、内容 3149；可调初始位置与更高的内容。 */
function fixture({
  composer = true,
  composerHeight = 128,
  scrollTop = 1500,
  scrollHeight = 3149,
} = {}) {
  const root = new FakeElement('div')
  const scroller = root.append(new FakeElement('div', { 'data-conversation-scroll': '' }))
  scroller.clientHeight = 824
  scroller.scrollHeight = scrollHeight
  scroller.scrollTop = scrollTop
  scroller.getBoundingClientRect = () => ({ top: 76, bottom: 900, height: 824 })
  const seat = composer ? scroller.append(new FakeElement('div', { 'data-composer-seat': '' })) : null
  if (seat !== null) seat.offsetHeight = composerHeight
  const message = scroller.append(new FakeElement('div', { 'data-chat-flow-kind': 'user' }))
  const dom = withWindowDom({ root, activeElement: message })
  dom.window.innerHeight = 900
  const cleanups = []
  installChatPaging({
    inject(_deps, callback) {
      callback({
        effect(execute) {
          const dispose = execute()
          cleanups.push(dispose)
          return { dispose }
        },
      })
    },
  })
  return {
    ...dom,
    root,
    scroller,
    seat,
    message,
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup?.()
      dom.restore()
    },
  }
}

/** 派发一次捕获阶段的 keydown；返回事件读数。 */
function press(dom, key, path, overrides = {}) {
  const event = fakeKeyEvent({
    key,
    code: key === ' ' ? 'Space' : key,
    path,
    ...overrides,
  })
  if (overrides.defaultPrevented === true) event.defaultPrevented = true
  dom.window.emit(event, 'capture')
  return event
}

console.log('--- P③ window 捕获监听 ---')
{

  {
    const dom = fixture()
    try {
      const event = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('PageDown 消费按键', event.prevented, 1)
      check('PageDown 不 stopPropagation', event.stopped, 0)
      check('PageDown 落在可见带下一页', dom.scroller.scrollTop, 2146)

      const up = press(dom, 'PageUp', [dom.message, dom.scroller, dom.root])
      check('PageUp 消费按键', up.prevented, 1)
      check('PageUp 落在可见带上一页', dom.scroller.scrollTop, 1500)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture({ scrollHeight: 5000 })
    try {
      press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('连按第一页', dom.scroller.scrollTop, 2146)
      const second = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('连按在当前位置继续叠加', [second.prevented, dom.scroller.scrollTop], [1, 2792])
      press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('连按第三页', dom.scroller.scrollTop, 3438)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture({ scrollTop: 2300 })
    try {
      const event = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('翻页到底时仍消费按键', event.prevented, 1)
      check('翻页到底时钳制到物理底部', dom.scroller.scrollTop, 2325)
      const atBottom = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('已在底部时让位原生', atBottom.prevented, 0)
      check('底部位置不变', dom.scroller.scrollTop, 2325)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    const native = []
    dom.scroller.scrollTo = (options) => native.push(options)
    try {
      press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('翻页同步写入目标位置', dom.scroller.scrollTop, 2146)
      check('翻页不走原生 smooth', native, [])
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      const event = press(dom, ' ', [dom.message, dom.scroller, dom.root])
      check('Space 被吞掉', event.prevented, 1)
      check('Space 不滚动', dom.scroller.scrollTop, 1500)

      const button = dom.scroller.append(new FakeElement('button'))
      const buttonEvent = press(dom, ' ', [button, dom.scroller, dom.root])
      check('按钮上的 Space 让位', buttonEvent.prevented, 0)
      const selectEvent = press(dom, 'PageDown', [button, dom.scroller, dom.root])
      check('按钮上的 PageDown 仍接管', selectEvent.prevented, 1)
      const textarea = dom.scroller.append(new FakeElement('textarea'))
      check('textarea 上的 PageDown 让位', press(dom, 'PageDown', [textarea, dom.scroller, dom.root]).prevented, 0)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      const editable = dom.seat.append(new FakeElement('div', { contenteditable: 'true' }))
      const space = press(dom, ' ', [editable, dom.seat, dom.scroller, dom.root])
      check('composer 里的 Space 不拦', space.prevented, 0)
      check('composer 里的 Space 不滚动', dom.scroller.scrollTop, 1500)

      const page = press(dom, 'PageDown', [editable, dom.seat, dom.scroller, dom.root])
      check('composer 里的 PageDown 按可见带翻页', page.prevented, 1)
      check('composer 里的 PageDown 步长', dom.scroller.scrollTop, 2146)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      check('Ctrl+PageDown 让位', press(dom, 'PageDown', [dom.message, dom.scroller, dom.root], { ctrlKey: true }).prevented, 0)
      check('Shift+PageUp 让位', press(dom, 'PageUp', [dom.message, dom.scroller, dom.root], { shiftKey: true }).prevented, 0)
      check('组字中的 PageDown 让位', press(dom, 'PageDown', [dom.message, dom.scroller, dom.root], { isComposing: true }).prevented, 0)
      check('已被消费的 PageDown 让位', press(dom, 'PageDown', [dom.message, dom.scroller, dom.root], { defaultPrevented: true }).prevented, 0)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture({ scrollTop: 2325 })
    try {
      check('已在底部时 PageDown 让位给原生', press(dom, 'PageDown', [dom.message, dom.scroller, dom.root]).prevented, 0)
      check('底部位置不变', dom.scroller.scrollTop, 2325)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture({ composer: false })
    try {
      check('没有 composer 座位时不接管', press(dom, 'PageDown', [dom.message, dom.scroller, dom.root]).prevented, 0)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture({ composerHeight: 0 })
    try {
      check('composer 高度为 0 时不接管', press(dom, 'PageDown', [dom.message, dom.scroller, dom.root]).prevented, 0)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      const terminal = dom.scroller.append(new FakeElement('div', { class: 'xterm' }))
      check('终端内 PageDown 让位', press(dom, 'PageDown', [terminal, dom.scroller, dom.root]).prevented, 0)
      const modal = dom.root.append(new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' }))
      check('模态打开时 PageDown 让位', press(dom, 'PageDown', [modal, dom.root]).prevented, 0)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    const previous = globalThis.getComputedStyle
    globalThis.getComputedStyle = (element) => ({ overflowY: element.scrollable === true ? 'auto' : 'visible' })
    try {
      const inner = dom.scroller.append(new FakeElement('div'))
      inner.scrollable = true
      inner.scrollHeight = 1000
      inner.clientHeight = 300
      inner.scrollTop = 0
      const target = inner.append(new FakeElement('div'))
      check('内层还能滚时 PageDown 让位', press(dom, 'PageDown', [target, inner, dom.scroller, dom.root]).prevented, 0)
      check('外层不滚动', dom.scroller.scrollTop, 1500)

      inner.scrollTop = 700
      const atBoundary = press(dom, 'PageDown', [target, inner, dom.scroller, dom.root])
      check('内层到底后外层接管', atBoundary.prevented, 1)
      check('外层按可见带翻页', dom.scroller.scrollTop, 2146)
    } finally {
      dom.dispose()
      if (previous === undefined) delete globalThis.getComputedStyle
      else globalThis.getComputedStyle = previous
    }
  }

  {
    const dom = fixture()
    try {
      // 目标不在滚动口内、焦点也在根上：只有一个可见滚动口时用回退解析。
      const event = press(dom, 'PageDown', [dom.root])
      check('body 类目标回退到唯一滚动口', event.prevented, 1)
      check('回退后按可见带翻页', dom.scroller.scrollTop, 2146)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      const second = dom.root.append(new FakeElement('div', { 'data-conversation-scroll': '' }))
      second.clientHeight = 824
      second.scrollHeight = 3149
      second.scrollTop = 1500
      second.getBoundingClientRect = () => ({ top: 76, bottom: 900, height: 824 })
      const seat = second.append(new FakeElement('div', { 'data-composer-seat': '' }))
      seat.offsetHeight = 128
      globalThis.document.activeElement = dom.root
      check('多栏且无法判定焦点时让位', press(dom, 'PageDown', [dom.root]).prevented, 0)
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      // 直接触发 effect 的清理：fixture 的 dispose 已持有全部清理函数。
      dom.dispose()
      const event = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('卸载后不再接管', event.prevented, 0)
    } finally {
      // dispose 已执行；withWindowDom 已还原，这里不再重复。
    }
  }
}

console.log('--- P④ 焦点在别的滚动口 ---')
{
  /** 把 `scrollable = true` 的假元素读成纵向 auto，其余 visible；其余读数不参与判定。 */
  function withScrollStyles(run) {
    const previous = globalThis.getComputedStyle
    globalThis.getComputedStyle = (element) => ({
      overflowY: element.scrollable === true ? 'auto' : 'visible',
      overflowX: 'visible',
    })
    try {
      return run()
    } finally {
      if (previous === undefined) delete globalThis.getComputedStyle
      else globalThis.getComputedStyle = previous
    }
  }

  /** 在 fixture 的根上加一条左栏：滚动口 + 一行可聚焦的会话。 */
  function sidebar(dom, { range = 500 } = {}) {
    const port = dom.root.append(new FakeElement('div', { 'data-sidebar-scrollport': '' }))
    port.scrollable = true
    port.clientHeight = 500
    port.scrollHeight = 500 + range
    const row = port.append(new FakeElement('div', { tabindex: '0' }))
    return { port, row }
  }

  {
    const dom = fixture()
    try {
      const { port, row } = sidebar(dom)
      withScrollStyles(() => {
        const event = press(dom, 'PageDown', [row, port, dom.root])
        check('焦点在左栏滚动口时 PageDown 让位', event.prevented, 0)
        check('让位时正文不滚', dom.scroller.scrollTop, 1500)
        const space = press(dom, ' ', [row, port, dom.root])
        check('焦点在左栏滚动口时 Space 让位', space.prevented, 0)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      // 短面板没有可滚内容：焦点仍算正文之外，但没有东西可滚，回退到正文。
      const { port, row } = sidebar(dom, { range: 0 })
      withScrollStyles(() => {
        const event = press(dom, 'PageDown', [row, port, dom.root])
        check('短面板没有可滚内容时回退正文', event.prevented, 1)
        check('回退后正文按可见带翻页', dom.scroller.scrollTop, 2146)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      sidebar(dom)
      withScrollStyles(() => {
        dom.scroller.scrollable = true
        const event = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
        check('焦点在正文时仍按可见带翻页', event.prevented, 1)
        check('正文翻页步长不变', dom.scroller.scrollTop, 2146)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture()
    try {
      const { port, row } = sidebar(dom)
      withScrollStyles(() => {
        dom.scroller.scrollable = true
        const inside = fakeKeyEvent({ key: 'PageDown', code: 'PageDown', path: [dom.message, dom.scroller, dom.root] })
        check('正文内没有外来滚动口', foreignScrollPort(inside, dom.scroller) === null, true)
        const outside = fakeKeyEvent({ key: 'PageDown', code: 'PageDown', path: [row, port, dom.root] })
        check('焦点滚动口取最近的可滚容器', focusedScrollPort(outside) === port, true)
        check('外来滚动口返回该容器', foreignScrollPort(outside, dom.scroller) === port, true)
      })
    } finally {
      dom.dispose()
    }
  }
}

console.log('--- P⑤ 翻页前释放 Chat 的历史锚点 ---')
{
  // Chat 消费历史页时会保留阅读锚点，并在保留期间的每个 scroll 事件后把位置写回。
  // 真实 keydown 在焦点位于 body / composer 时到不了滚动口的 onIntent 捕获层，因此
  // 翻页前必须由本模块在滚动口上派发一次阅读手势，让 Chat 先释放锚点。
  {
    const dom = fixture({ scrollHeight: 5000 })
    const intents = []
    dom.scroller.addEventListener('beforematch', () => {
      intents.push(dom.scroller.scrollTop)
    })
    try {
      const event = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('翻页键仍被消费', event.prevented, 1)
      press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('每次翻页派发一次阅读手势', intents.length, 2)
      check('手势发生在写入之前', intents, [1500, 2146])
      check('手势不改变翻页落点', dom.scroller.scrollTop, 2792)
    } finally {
      dom.dispose()
    }
  }

  {
    // 焦点在 composer：Chat 的 onIntent 会忽略那里的真实 keydown，合成手势仍要释放锚点。
    const dom = fixture()
    const intents = []
    dom.scroller.addEventListener('beforematch', () => intents.push(1))
    try {
      const editable = dom.seat.append(new FakeElement('div', { contenteditable: 'true' }))
      const event = press(dom, 'PageDown', [editable, dom.seat, dom.scroller, dom.root])
      check('composer 焦点翻页也派发阅读手势', intents.length, 1)
      check('composer 焦点翻页仍按可见带', [event.prevented, dom.scroller.scrollTop], [1, 2146])
    } finally {
      dom.dispose()
    }
  }

  {
    // 焦点在 body：真实 keydown 不经过滚动口，回退解析到唯一可见滚动口后仍要派发。
    const dom = fixture()
    const intents = []
    dom.scroller.addEventListener('beforematch', () => intents.push(1))
    globalThis.document.activeElement = dom.root
    try {
      const event = press(dom, 'PageUp', [dom.root])
      check('body 目标回退翻页也派发阅读手势', intents, [1])
      check('body 目标回退翻页仍按可见带', [event.prevented, dom.scroller.scrollTop], [1, 854])
    } finally {
      dom.dispose()
    }
  }

  {
    // 不让位的路径不派发手势：Space 被吞掉、顶部 / 没有 composer 时交回原生。
    const dom = fixture()
    const intents = []
    dom.scroller.addEventListener('beforematch', () => intents.push(1))
    try {
      const space = press(dom, ' ', [dom.message, dom.scroller, dom.root])
      check('Space 被吞掉但不派发手势', [space.prevented, intents.length], [1, 0])

      dom.scroller.scrollTop = 0
      const top = press(dom, 'PageUp', [dom.message, dom.scroller, dom.root])
      check('顶部 PageUp 让位且不派发手势', [top.prevented, intents.length], [0, 0])
    } finally {
      dom.dispose()
    }
  }

  {
    const dom = fixture({ composer: false })
    const intents = []
    dom.scroller.addEventListener('beforematch', () => intents.push(1))
    try {
      const event = press(dom, 'PageDown', [dom.message, dom.scroller, dom.root])
      check('没有 composer 座位时不派发手势', [event.prevented, intents.length], [0, 0])
    } finally {
      dom.dispose()
    }
  }
}

console.log('--- P⑥ 焦点在右栏页面：翻右栏内容，不落正文 ---')
{
  /** 把 `scrollable = true` 的假元素读成纵向 auto；其余 visible。 */
  function withPaneStyles(run) {
    const previous = globalThis.getComputedStyle
    globalThis.getComputedStyle = (element) => ({
      overflowY: element.scrollable === true ? 'auto' : 'visible',
      overflowX: 'visible',
    })
    try {
      return run()
    } finally {
      if (previous === undefined) delete globalThis.getComputedStyle
      else globalThis.getComputedStyle = previous
    }
  }

  /**
   * 右栏场景：Session 根 + 展开的停靠面板（或浮动 pane）+ 页面内容滚动口。
   * `range` 是内容比视口多出来的高度；0 表示短页面（没有可滚内容）。
   */
  function rightbarFixture({ open = true, floating = false, range = 2000, height = 400 } = {}) {
    const dom = fixture()
    const owner = dom.root.append(new FakeElement('div', { 'data-sidebar-right-session': 's1' }))
    if (open) owner.setAttribute('data-sidebar-right-open', '')
    const pane = owner.append(new FakeElement('section',
      floating ? { 'data-dockkit-float': 'pane-1' } : { 'data-dockkit-pane': 'pane-1' }))
    const body = pane.append(new FakeElement('div'))
    const port = body.append(new FakeElement('div'))
    port.scrollable = true
    port.clientHeight = height
    port.scrollHeight = height + range
    port.scrollTop = 0
    return { dom, owner, pane, body, port }
  }

  check('右栏翻页重叠量与正文一致', PANE_OVERLAP, PAGE_OVERLAP)
  check('短视口仍至少 1px', panePagingTop('PageDown', { clientHeight: 40, scrollTop: 0, scrollHeight: 500 }), 1)
  check('已在底部时不给落点', panePagingTop('PageDown', { clientHeight: 400, scrollTop: 2000, scrollHeight: 2400 }), null)
  check('已在顶部时不给落点', panePagingTop('PageUp', { clientHeight: 400, scrollTop: 0, scrollHeight: 2400 }), null)
  check('Space 不参与右栏翻页', panePagingTop('Space', { clientHeight: 400, scrollTop: 350, scrollHeight: 2400 }), null)

  {
    const { dom, owner, pane, port } = rightbarFixture()
    try {
      withPaneStyles(() => {
        check('正文目标不算右栏', rightbarPage(dom.message), null)
        check('解析出右栏页面', rightbarPage(pane)?.pane === pane, true)
        check('展开的页面可见', rightbarPage(pane)?.visible, true)
        check('页面里找到内容滚动口', findPaneScrollPort(pane) === port, true)

        const down = press(dom, 'PageDown', [pane, owner, dom.root])
        check('右栏焦点 PageDown 翻右栏', [down.prevented, port.scrollTop], [1, 350])
        check('右栏翻页不动正文', dom.scroller.scrollTop, 1500)

        const up = press(dom, 'PageUp', [pane, owner, dom.root])
        check('右栏焦点 PageUp 翻回', [up.prevented, port.scrollTop], [1, 0])
        check('顶部 PageUp 让位', press(dom, 'PageUp', [pane, owner, dom.root]).prevented, 0)
        check('正文仍不动', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 焦点在页签、页面空白这类非滚动元素上：仍翻页面主要内容，而不是正文。
    const { dom, owner, pane, body, port } = rightbarFixture()
    const chip = pane.append(new FakeElement('button'))
    try {
      withPaneStyles(() => {
        const fromChip = press(dom, 'PageDown', [chip, pane, owner, dom.root])
        check('页签上的 PageDown 翻右栏', [fromChip.prevented, port.scrollTop], [1, 350])
        const fromBlank = press(dom, 'PageDown', [body, pane, owner, dom.root])
        check('页面空白处的 PageDown 翻右栏', [fromBlank.prevented, port.scrollTop], [1, 700])
        check('两次都不动正文', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 焦点已经落在右栏自己的滚动口里：整次让回原生，浏览器滚那个滚动口。
    const { dom, owner, pane, port } = rightbarFixture()
    const row = port.append(new FakeElement('div', { tabindex: '0' }))
    try {
      withPaneStyles(() => {
        port.scrollTop = 700
        const event = press(dom, 'PageDown', [row, port, pane, owner, dom.root])
        check('右栏滚动口内 PageDown 让位', event.prevented, 0)
        check('让位时该滚动口位置不变', port.scrollTop, 700)
        check('让位时正文不动', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 短页面没有可滚内容：不消费按键，但也绝不回退去翻正文。
    const { dom, owner, pane } = rightbarFixture({ range: 0 })
    try {
      withPaneStyles(() => {
        const event = press(dom, 'PageDown', [pane, owner, dom.root])
        check('短右栏页面不消费按键', event.prevented, 0)
        check('短右栏页面不回退正文', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 终端页让回原生：`.xterm` 的滚动条与键盘语义归 xterm 自己。
    const { dom, owner, pane } = rightbarFixture()
    const screen = pane.append(new FakeElement('div', { class: 'xterm' }))
    const viewport = screen.append(new FakeElement('div'))
    viewport.scrollable = true
    viewport.clientHeight = 300
    viewport.scrollHeight = 2000
    viewport.scrollTop = 0
    try {
      withPaneStyles(() => {
        const event = press(dom, 'PageDown', [pane, owner, dom.root])
        check('终端页不翻页', event.prevented, 0)
        check('终端页不动滚动口', viewport.scrollTop, 0)
        check('终端页不动正文', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 浮动页面不受「停靠面板展开」约束；隐藏子树里的滚动口不算页面内容。
    const { dom, owner, pane, port } = rightbarFixture({ open: false, floating: true })
    const hidden = pane.append(new FakeElement('div', { 'aria-hidden': 'true' }))
    const hiddenPort = hidden.append(new FakeElement('div'))
    hiddenPort.scrollable = true
    hiddenPort.clientHeight = 300
    hiddenPort.scrollHeight = 2000
    hiddenPort.scrollTop = 0
    // 放在可见内容之前：遍历必须先跳掉它，才说明隐藏子树真的被剪枝。
    pane.children.unshift(hidden)
    try {
      withPaneStyles(() => {
        check('浮动页面仍解析为右栏', rightbarPage(pane)?.visible, true)
        check('跳过隐藏子树里的滚动口', findPaneScrollPort(pane) === port, true)
        const event = press(dom, 'PageDown', [pane, owner, dom.root])
        check('浮动页面 PageDown 翻它自己', [event.prevented, port.scrollTop], [1, 350])
        check('隐藏子树不动', hiddenPort.scrollTop, 0)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 分栏页面：可视面积最大的页面主滚动口胜出；工具栏里先出现的小下拉不被选中。
    const { dom, owner, pane, body } = rightbarFixture({ range: 0 })
    const small = body.append(new FakeElement('div'))
    small.scrollable = true
    small.clientHeight = 120
    small.clientWidth = 300
    small.scrollHeight = 600
    small.scrollTop = 0
    small.getBoundingClientRect = () => ({ top: 0, left: 0, width: 300, height: 120 })
    const big = body.append(new FakeElement('div'))
    big.scrollable = true
    big.clientHeight = 600
    big.clientWidth = 800
    big.scrollHeight = 2000
    big.scrollTop = 0
    big.getBoundingClientRect = () => ({ top: 0, left: 0, width: 800, height: 600 })
    try {
      withPaneStyles(() => {
        check('面积最大的滚动口是页面主内容', findPaneScrollPort(pane) === big, true)
        const event = press(dom, 'PageDown', [pane, owner, dom.root])
        check('翻页落在主内容滚动口', [event.prevented, big.scrollTop], [1, 550])
        check('小下拉不参与翻页', small.scrollTop, 0)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 收起的面板不算可翻页：仍认领这一按（不再落到正文），但不改任何滚动位置。
    const { dom, owner, pane, port } = rightbarFixture({ open: false })
    try {
      withPaneStyles(() => {
        check('收起面板仍解析为右栏', rightbarPage(pane)?.pane === pane, true)
        check('收起面板不可翻页', rightbarPage(pane)?.visible, false)
        const event = press(dom, 'PageDown', [pane, owner, dom.root])
        check('收起面板不翻页面内容', port.scrollTop, 0)
        check('收起面板不动正文', dom.scroller.scrollTop, 1500)
        check('收起面板不消费按键', event.prevented, 0)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 一到边界就交回原生；连按在当前位置继续叠加。
    const { dom, owner, pane, port } = rightbarFixture({ range: 700, height: 400 })
    try {
      withPaneStyles(() => {
        press(dom, 'PageDown', [pane, owner, dom.root])
        const second = press(dom, 'PageDown', [pane, owner, dom.root])
        check('右栏连按叠加一页', [second.prevented, port.scrollTop], [1, 700])
        const atBottom = press(dom, 'PageDown', [pane, owner, dom.root])
        check('右栏到底让位', atBottom.prevented, 0)
        check('右栏到底钳制', port.scrollTop, 700)
        check('右栏到底不动正文', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }

  {
    // 右栏里的 Space 保持原路径：正文的 Space 屏蔽与分栏让位都不变。
    const { dom, owner, pane, port } = rightbarFixture()
    try {
      withPaneStyles(() => {
        const space = press(dom, ' ', [pane, owner, dom.root])
        check('右栏 Page 焦点上的 Space 仍被吞掉', space.prevented, 1)
        check('右栏 Space 不滚页面内容', port.scrollTop, 0)
        check('右栏 Space 不滚正文', dom.scroller.scrollTop, 1500)
      })
    } finally {
      dom.dispose()
    }
  }
}

finish()
