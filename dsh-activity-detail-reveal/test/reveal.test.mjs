/**
 * `src/reveal.ts` 的时序测试：点击 → 等状态 → 等详情 → 逐帧校正（详情可见且标题行不被顶出）→ 收手。
 *
 * `window` 用替身：只实现插件真正调用的那几个成员（监听、rAF、计算样式）。DOM 结构与
 * `anchors.test.mjs` 一致，含 HoverCard 那层 `<span>`；面板的滚动口行为（`scrollTop` 夹逼、
 * 祖先滚动带动后代视口坐标）按真实浏览器照做，见 `helpers.mjs` 的 `fakeElement`。
 *
 * 几何取真实量级：面板 757px 高、上内边距 6px、下内边距 6px、底部余量 3px、面板顶在视口
 * 88px 处，于是可视范围是视口的 94–842px（滚动口底边 845px 上方 3px）；任务行 28px 高、
 * 在视口 500px 处，详情紧跟在它下面。下内边距仍按 6px 配置，用来确认底部余量固定为 3px。
 *
 * 对齐的口径是「详情 + 一个任务行」：详情下沿不压在面板底边上，下面那条任务的状态跟着露出来。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { installJobDetailReveal } from '../src/reveal.ts'
import { check, computedStyleOf, connect, fakeElement, finish } from './helpers.mjs'

// ---- 装置 ----------------------------------------------------------------

/** 最小 `window` 替身：rAF 可手动推进，`getComputedStyle` 读替身自己的字段。 */
function fakeWindow() {
  const listeners = new Map()
  const queue = []
  const cancelled = new Set()
  let nextId = 1
  const win = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
    /** 测试用：取出某个监听。 */
    listener(type) { return listeners.get(type) },
    requestAnimationFrame(fn) {
      const id = nextId++
      queue.push({ id, fn })
      return id
    },
    cancelAnimationFrame(id) { cancelled.add(id) },
    getComputedStyle(element) { return computedStyleOf(element) },
    /** 测试用：按顺序推进最多 count 帧，返回实际推进的帧数。 */
    runFrames(count) {
      let ran = 0
      while (ran < count) {
        const index = queue.findIndex(item => !cancelled.has(item.id))
        if (index === -1) break
        const [{ fn }] = queue.splice(index, 1)
        fn(0)
        ran += 1
      }
      return ran
    },
    /** 测试用：还有多少帧在等。 */
    pendingFrames() { return queue.filter(item => !cancelled.has(item.id)).length },
  }
  return win
}

/**
 * 搭一棵「面板 → 列表 → 行 + 详情」的树。
 *
 * 默认：面板顶 88、高 757、内容 1400px；行在视口 500px 处；详情紧接着行下面（530 起）。
 * 可视范围是视口 94–842px（面板顶 + 上内边距 ~ 面板顶 + clientHeight − 底部 3px 余量）。
 *
 * @param {object} options
 * @param {number} [options.panelTop] 面板顶在视口里的位置
 * @param {number} [options.panelHeight] 面板的可视高度（`clientHeight`）
 * @param {string} [options.paddingTop] 面板上内边距
 * @param {string} [options.paddingBottom] 面板下内边距
 * @param {number} [options.contentHeight] 面板内容总高（`scrollHeight`）
 * @param {number} [options.rowTop] 行顶在视口里的位置
 * @param {number} [options.detailTop] 详情顶在视口里的位置
 * @param {number} [options.detailHeight] 详情高度
 */
function buildDom({
  panelTop = 88,
  panelHeight = 757,
  paddingTop = '6px',
  paddingBottom = '6px',
  contentHeight = 1400,
  rowTop = 500,
  detailTop = rowTop + 30,
  detailHeight = 340,
  withNext = true,
} = {}) {
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: panelTop, left: 0, width: 300, height: panelHeight },
    computed: { paddingTop, paddingBottom },
    scroll: { scrollHeight: contentHeight, clientHeight: panelHeight },
  })
  const list = fakeElement({ tag: 'ul' })
  const item = fakeElement({ tag: 'li', rect: { top: rowTop - 10, height: detailHeight + 40 } })
  const wrapper = fakeElement({ tag: 'span' })
  const row = fakeElement({ tag: 'div', attributes: { 'data-activity-row': 'job-1' }, rect: { top: rowTop, left: 0, width: 290, height: 28 } })
  const toggle = fakeElement({ tag: 'button', attributes: { 'aria-expanded': 'false' } })
  const stop = fakeElement({ tag: 'button', attributes: { 'aria-label': '停止任务 bash /tmp/pwa-build/setup.sh' } })
  const detail = fakeElement({ tag: 'div', rect: { top: detailTop, left: 0, width: 290, height: detailHeight } })
  const terminal = fakeElement({ tag: 'div', attributes: { 'data-terminal': '' } })

  connect(panel, list)
  connect(list, item)
  connect(item, wrapper)
  connect(wrapper, row)
  row.attach('button[aria-expanded]', toggle)
  connect(row, stop)
  connect(item, detail)
  connect(detail, terminal)
  // 列表里的下一条任务：详情收起时在 item 正下方（详情块自己有 6px 下边距）。
  const next = withNext
    ? fakeElement({ tag: 'li', rect: { top: detailTop + detailHeight + 6, left: 0, width: 290, height: 28 } })
    : null
  if (next !== null) connect(list, next)

  const dom = { panel, list, item, wrapper, row, toggle, stop, detail, terminal, next }
  /**
   * 模拟上游提交展开状态并挂上详情。
   * @param {object} [geometry]
   * @param {number} [geometry.detailHeight] 详情挂上后的高度（流式变高时再改）
   * @param {number} [geometry.contentHeight] 面板内容总高
   */
  dom.open = ({ detailHeight: grown = detailHeight, contentHeight: content = contentHeight } = {}) => {
    dom.toggle.setAttribute('aria-expanded', 'true')
    item.children['[data-activity-content]'] = detail
    detail.rect.height = grown
    panel.scrollHeight = content
  }
  /** 模拟上游收起：详情卸载、状态回到 false。 */
  dom.close = () => {
    dom.toggle.setAttribute('aria-expanded', 'false')
    delete item.children['[data-activity-content]']
    detail.rect.height = detailHeight
    panel.scrollHeight = contentHeight
  }
  return dom
}

/** 派发一次点击（只经过插件挂在 window 上的捕获监听）。 */
function click(win, target) {
  win.listener('click')({ target })
}

// ---- 场景 ----------------------------------------------------------------

// 详情和下一条任务都整块在可视范围里：一动不动，也不写任何样式。
{
  const win = fakeWindow()
  const dom = buildDom({ detailTop: 400, detailHeight: 340 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('详情和下一条任务都可见时不滚', dom.panel.scrollTop, 0)
  check('不写面板样式', dom.panel.style.size, 0)
  check('几何稳定后停下等待循环', win.pendingFrames(), 0)
  dispose()
}

// 详情下沿露不出来：滚到「详情 + 一个任务行」的下沿（详情 530–870、行高 28，可视下沿 842）。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('把下一条任务整行带进来', dom.panel.scrollTop, 904 - 842)
  check('详情下沿让出一行（含详情块 6px 下边距）', Math.round(dom.detail.getBoundingClientRect().bottom), 842 - 34)
  check('下一条任务整行可见', Math.round(dom.next.getBoundingClientRect().bottom), 842)
  check('下一条任务下沿距滚动口底边 3px', 845 - Math.round(dom.next.getBoundingClientRect().bottom), 3)
  check('下一条任务的顶边也在可视区里', Math.round(dom.next.getBoundingClientRect().top), 842 - 28)
  check('不写面板样式', dom.panel.style.size, 0)
  dispose()
}

// 详情自己明明整块可见、但下沿离面板底边不足一行：仍然多让一行，把下一条任务带出来。
{
  const win = fakeWindow()
  const dom = buildDom({ detailTop: 530, detailHeight: 290 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('详情可见但贴着底边时也补一整行', dom.panel.scrollTop, (826 + 28) - 842)
  check('下一条任务整行可见', Math.round(dom.next.getBoundingClientRect().bottom), 842)
  dispose()
}

// 已经是列表最后一条任务：没有下一行可带，就多让一个行高当留白。
{
  const win = fakeWindow()
  const dom = buildDom({ withNext: false })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('没有下一条时按一个行高留白', dom.panel.scrollTop, 870 + 28 - 842)
  check('详情下沿比可视区下沿高出一行', Math.round(dom.detail.getBoundingClientRect().bottom), 842 - 28)
  dispose()
}

// 详情在可视区上方被盖住：往回滚，把它的顶边放回可视区上沿。
{
  const win = fakeWindow()
  const dom = buildDom({ detailTop: 400, detailHeight: 340 })
  dom.panel.scrollTop = 400
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('往回滚到详情顶边', dom.panel.scrollTop, 400 - 94)
  check('详情顶边落在可视区上沿', Math.round(dom.detail.getBoundingClientRect().top), 94)
  dispose()
}

// 详情比可视区还高（900px）：所有活动行都把标题行顶到面板滚动口上沿下方 3px，详情从行下方开始。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 300, detailHeight: 900 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('装不下时把标题行顶到滚动口上沿下方 3px', dom.panel.scrollTop, 300 - 91)
  check('标题行顶边落在 91px', Math.round(dom.row.getBoundingClientRect().top), 91)
  check('详情从标题行下方开始', Math.round(dom.detail.getBoundingClientRect().top), 121)
  check('校正完成就收手', win.pendingFrames(), 0)
  dispose()
}

// 标题行在内容区上沿（94px）时还能多推 3px，顶到滚动口上沿下方 3px（91px）。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 300, detailHeight: 900 })
  dom.panel.scrollTop = 300 - 94
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('从内容区上沿再往上推到 91px', dom.panel.scrollTop, 300 - 91)
  check('标题行落在 91px', Math.round(dom.row.getBoundingClientRect().top), 91)
  dispose()
}

// 标题行已经在滚动口上沿下方 3px：高详情也不再继续往下顶。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 300, detailHeight: 900 })
  dom.panel.scrollTop = 300 - 91
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('标题行已在 91px 时不继续下滚', dom.panel.scrollTop, 300 - 91)
  check('标题行仍停在 91px', Math.round(dom.row.getBoundingClientRect().top), 91)
  dispose()
}

// 标题行已经被人工滚到 91px 之上：展开时把它收回 91px。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 300, detailHeight: 900 })
  dom.panel.scrollTop = 250
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('标题行被收回 91px', dom.panel.scrollTop, 300 - 91)
  check('收回后标题行顶边落在 91px', Math.round(dom.row.getBoundingClientRect().top), 91)
  dispose()
}

// 详情装得下，但把下一条任务带进来会推走标题行：最多把标题行推到 91px。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 94, detailHeight: 700 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  check('装得下时也只把标题行推到 91px', dom.panel.scrollTop, 94 - 91)
  check('标题行停在 91px', Math.round(dom.row.getBoundingClientRect().top), 91)
  check('详情顶在标题行下方', Math.round(dom.detail.getBoundingClientRect().top), 121)
  dispose()
}

// 详情晚到几帧（展开状态先落定、观察流还没来）：仍然认得出、算得对。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.toggle.setAttribute('aria-expanded', 'true')
  win.runFrames(3)
  check('详情没来时一直等', win.pendingFrames(), 1)
  dom.open()
  win.runFrames(6)
  check('详情晚到也能归位', dom.panel.scrollTop, 904 - 842)
  dispose()
}

// 运行中的任务：详情一边长高，校正一边把下沿留在可视区里。
{
  const win = fakeWindow()
  const dom = buildDom({ detailHeight: 100 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open({ detailHeight: 100 })
  win.runFrames(2)
  check('还装得下时不滚', dom.panel.scrollTop, 0)
  dom.open({ detailHeight: 500 })
  win.runFrames(6)
  check('长高到 500 后补足一行', dom.panel.scrollTop, (530 + 500 + 28) - 842)
  check('详情下沿留出一行', Math.round(dom.detail.getBoundingClientRect().bottom), 842 - 28)
  dispose()
}

// 点收起：不滚，等待循环停下。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(6)
  const scrolled = dom.panel.scrollTop
  click(win, dom.toggle)
  dom.close()
  win.runFrames(5)
  check('收起时滚动位置不动', dom.panel.scrollTop, scrolled)
  check('收起后等待循环停下', win.pendingFrames(), 0)
  dispose()
}

// 点停止按钮：不算展开，什么都不做。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.stop)
  win.runFrames(2)
  check('点停止不排等待帧', win.pendingFrames(), 0)
  check('点停止不滚动', dom.panel.scrollTop, 0)
  dispose()
}

// 点详情里的东西（例如复制按钮）：不是展开按钮，不触发。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.detail)
  win.runFrames(2)
  check('点详情不排等待帧', win.pendingFrames(), 0)
  check('点详情不滚动', dom.panel.scrollTop, 0)
  dispose()
}

// 点开但详情一直没来：等到上限就放弃，不空转。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.toggle.setAttribute('aria-expanded', 'true')
  win.runFrames(120)
  check('等不到详情就停下', win.pendingFrames(), 0)
  check('等不到详情时不动面板', dom.panel.scrollTop, 0)
  dispose()
}

// 读者自己滚了一下：立刻停手，之后内容再长也不去动滚动位置。
{
  const win = fakeWindow()
  const dom = buildDom({ detailHeight: 100 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open({ detailHeight: 100 })
  win.runFrames(1)
  win.listener('wheel')()
  dom.open({ detailHeight: 900 })
  win.runFrames(20)
  check('读者滚过之后不再校正', dom.panel.scrollTop, 0)
  check('读者滚过之后不再排帧', win.pendingFrames(), 0)
  dispose()
}

// 行被上游移除：下一帧收尾，不写滚动位置。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  dom.row.isConnected = false
  win.runFrames(1)
  check('行没了就停下', win.pendingFrames(), 0)
  check('行没了不动面板', dom.panel.scrollTop, 0)
  dispose()
}

// 卸载：撤监听、取消还在等的帧。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dispose()
  check('卸载时取消等待帧', win.runFrames(5), 0)
  check('卸载后不再有监听', win.listener('click'), undefined)
  check('卸载后不再有滚动监听', win.listener('wheel'), undefined)
  check('卸载后不动面板', dom.panel.scrollTop, 0)
}

finish()
