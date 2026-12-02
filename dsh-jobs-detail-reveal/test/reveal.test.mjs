/**
 * `src/reveal.ts` 的时序测试：点击 → 等状态 → 等详情 → 滚动，以及收起、停止、详情没来与卸载。
 *
 * `window` 用替身：只实现插件真正调用的那几个成员（监听、rAF、计算样式）。DOM 结构与
 * `anchors.test.mjs` 一致，含 HoverCard 那层 `<span>`。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { installJobDetailReveal } from '../src/reveal.ts'
import { check, finish, fakeElement } from './helpers.mjs'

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
    getComputedStyle(element) {
      return { paddingTop: element.computed?.paddingTop ?? '0px' }
    },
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

/** 让 child 的 parentElement 指向 parent（不登记选择器表）。 */
function connect(parent, child) {
  child.parentElement = parent
  return child
}

/**
 * 搭一棵「面板 → 列表 → 行 + 详情」的树。
 * @param {object} options
 * @param {number} [options.rowTop] 行顶在视口里的位置
 * @param {number} [options.panelTop] 面板顶在视口里的位置
 * @param {string} [options.padding] 面板上内边距
 */
function buildDom({ rowTop = 500, panelTop = 12, padding = '6px' } = {}) {
  const panel = fakeElement({ tag: 'aside', attributes: { 'data-session-panel': 'docked' }, rect: { top: panelTop, height: 600 } })
  panel.computed = { paddingTop: padding }
  const list = fakeElement({ tag: 'ul', attributes: { 'data-jobs-section': '' } })
  const item = fakeElement({ tag: 'li', rect: { top: rowTop - 10, height: 340 } })
  const wrapper = fakeElement({ tag: 'span' })
  const row = fakeElement({ tag: 'div', attributes: { 'data-job-row': '' }, rect: { top: rowTop, height: 28 } })
  const toggle = fakeElement({ tag: 'button', attributes: { 'aria-expanded': 'false' } })
  const stop = fakeElement({ tag: 'button', attributes: { 'aria-label': '停止任务 bash /tmp/pwa-build/setup.sh' } })
  const detail = fakeElement({ tag: 'div', rect: { top: rowTop + 30, height: 310 } })
  const terminal = fakeElement({ tag: 'div', attributes: { 'data-terminal': '' } })

  connect(panel, list)
  connect(list, item)
  connect(item, wrapper)
  connect(wrapper, row)
  row.attach('button[aria-expanded]', toggle)
  connect(row, stop)
  connect(item, detail)
  connect(detail, terminal)

  const dom = { panel, list, item, wrapper, row, toggle, stop, detail, terminal }
  /** 模拟上游提交展开状态并挂上详情。 */
  dom.open = () => {
    dom.toggle.setAttribute('aria-expanded', 'true')
    item.children['[data-terminal]'] = terminal
  }
  /** 模拟上游收起：详情卸载、状态回到 false。 */
  dom.close = () => {
    dom.toggle.setAttribute('aria-expanded', 'false')
    delete item.children['[data-terminal]']
  }
  return dom
}

/** 派发一次点击（只经过插件挂在 window 上的捕获监听）。 */
function click(win, target) {
  win.listener('click')({ target })
}

// ---- 场景 ----------------------------------------------------------------

// 点开：等一帧认出展开，把行顶到内容区起点。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 500 })
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  check('等一帧就认出展开', win.runFrames(1), 1)
  check('行顶到面板内容区起点', dom.panel.scrollTop, 500 - 12 - 6)
  check('不写面板样式', dom.panel.style.size, 0)
  dispose()
}

// 已经滚过一段：换算回内容坐标，目标仍是同一个位置。
{
  const win = fakeWindow()
  const dom = buildDom({ rowTop: 400 })
  dom.panel.scrollTop = 100
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(1)
  check('已滚动时仍把行顶到起点', dom.panel.scrollTop, 482)
  dispose()
}

// 点击只是收起：不滚动。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  dom.open()
  win.runFrames(1)
  const scrollWhileOpen = dom.panel.scrollTop
  click(win, dom.toggle)
  dom.close()
  win.runFrames(3)
  check('收起时滚动位置不动', dom.panel.scrollTop, scrollWhileOpen)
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

// 详情晚到几帧：仍然认得出（前几帧 aria-expanded 还是 false）。
{
  const win = fakeWindow()
  const dom = buildDom()
  const dispose = installJobDetailReveal(win)
  click(win, dom.toggle)
  win.runFrames(1)
  dom.open()
  win.runFrames(1)
  check('晚一帧落定也能归位', dom.panel.scrollTop, 482)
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
  check('卸载后不动面板', dom.panel.scrollTop, 0)
}

finish()
