/**
 * `src/pin.ts` 的时序测试：替身 DOM + 帧队列 + 手动投递的 mutation。
 *
 * 覆盖「行搬家后补回滚动位置」「读者自己滚就交还镜头」「换了一条行展开不补偿」「内容块消失就不管」
 * 「内容块内部流式文本不触发测量」「卸载后一切停手」「两个活动分栏都成立」。
 */
import { installOutputPin } from '../src/pin.ts'
import { check, checkTrue, fakeDocument, fakeElement, fakeFrames, fakeObserver, finish } from './helpers.mjs'

/**
 * 搭一棵与上游同构的最小 DOM：document → 面板（滚动口）→ li → 行身（带 data-expanded），
 * 以及同一个 li 下的展开内容块。
 * @param {{ expanded?: boolean, itemId?: string }} [options]
 */
function buildDom({ expanded = true, itemId = 'j1' } = {}) {
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: 0, height: 800 },
    scroll: { scrollTop: 0, clientHeight: 600, scrollHeight: 1_200 },
  })
  const item = fakeElement({ tag: 'li', attributes: { 'data-activity-item': itemId } })
  const rowLine = fakeElement({
    tag: 'div',
    attributes: { 'data-activity-row': itemId, 'data-expanded': expanded ? 'true' : 'false' },
  })
  const content = fakeElement({
    tag: 'div',
    attributes: { 'data-activity-content': itemId },
    rect: { top: 300, height: 120 },
  })
  const doc = fakeDocument({ '[data-session-panel]': panel })

  panel.chain(item)
  panel.register('[data-activity-row]', [rowLine])
  item.chain(rowLine)
  item.attach('[data-activity-content]', content)

  return { doc, panel, item, rowLine, content }
}

/**
 * 把替身接成 `installOutputPin` 的环境。
 * @param {any} doc 替身 document
 */
function environmentOf(doc) {
  const frames = fakeFrames()
  const observer = fakeObserver()
  const env = {
    query: doc,
    root: doc.body,
    requestFrame: callback => frames.requestFrame(callback),
    cancelFrame: handle => frames.cancelFrame(handle),
    createObserver: (callback) => {
      observer.callback = callback
      return observer
    },
    addScrollListener: (listener) => {
      const handler = event => listener(event.target)
      doc.addEventListener('scroll', handler)
      return () => doc.removeEventListener('scroll', handler)
    },
  }
  return { env, frames, observer }
}

// 1. 没有展开的行：不量、不写
{
  const dom = buildDom({ expanded: false })
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('没有展开的行：不写滚动位置', dom.panel.scrollTop, 0)
  dispose()
}

// 2. 行搬家（内容块在内容里下移 60px）：补回 60px，输出回到原屏幕位置
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('第一次只是取基线', dom.panel.scrollTop, 0)

  dom.content.rect.top += 60
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('行搬家：滚动位置补回同样的位移', dom.panel.scrollTop, 60)
  check('行搬家：输出块回到屏幕原位置', dom.content.getBoundingClientRect().top, 300)

  // 3. 又一条行插到上方（再下移 40px）：继续补
  dom.content.rect.top += 40
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('上方再插入行：继续补', dom.panel.scrollTop, 100)
  dispose()
}

// 4. 读者自己滚：基线重设为新位置，镜头交还读者
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()

  dom.panel.scrollTop = 120
  dom.doc.emitScroll(dom.panel)
  check('读者滚动：先确认滚动生效', dom.panel.scrollTop, 120)
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('读者滚动后：不再被拽回去', dom.panel.scrollTop, 120)

  // 阅读位置此后仍受保护：内容再下移 30px 时也只补这 30px
  dom.content.rect.top += 30
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('读者滚动后：新的位移照样补', dom.panel.scrollTop, 150)
  dispose()
}

// 5. 换了一条行展开：重新取基线，不补偿
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()

  dom.rowLine.setAttribute('data-activity-row', 'j2')
  dom.content.rect.top += 80
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('换了一行展开：不补偿', dom.panel.scrollTop, 0)
  dispose()
}

// 6. 行收起：基线清空，不补偿；再次展开只重新取基线
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()

  dom.rowLine.setAttribute('data-expanded', 'false')
  dom.content.rect.top += 60
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('行收起：不写滚动位置', dom.panel.scrollTop, 0)

  dom.rowLine.setAttribute('data-expanded', 'true')
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('再次展开：重新取基线而不是补上一次的位移', dom.panel.scrollTop, 0)
  dispose()
}

// 7. 内容块内部的流式文本不触发测量
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  const line = fakeElement({ tag: 'span' })
  dom.content.chain(line)
  observer.fire([{ target: line }])
  check('内容块内部变化：不排帧', frames.pending(), 0)
  dispose()
}

// 8. 别的滚动口滚动不重设基线
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()

  dom.doc.emitScroll({ tag: 'main' })
  dom.content.rect.top += 60
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('非面板滚动：仍按原基线补偿', dom.panel.scrollTop, 60)
  dispose()
}

// 9. 内容块不在面板可视范围里：不补，也不把镜头拽回去
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()

  // 内容把输出块推到面板可视范围（0–800）之外
  dom.content.rect.top = 1_200
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('读者已经滚开：不补滚动位置', dom.panel.scrollTop, 0)

  // 再回到可视范围时，按新位置重新取基线，不去补那段「看不见的位移」
  dom.content.rect.top = 300
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('回到可视范围：只重新取基线', dom.panel.scrollTop, 0)
  dispose()
}

// 10. 卸载：断开观察器、退订滚动、之后不再写
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.item }])
  frames.flush()
  dispose()
  checkTrue('卸载：断开观察器', observer.disconnected === true)
  check('卸载：撤掉滚动监听', dom.doc.scrollListenerCount(), 0)

  dom.content.rect.top += 60
  observer.fire([{ target: dom.item }])
  frames.flush()
  check('卸载后：不再写滚动位置', dom.panel.scrollTop, 0)
}

// 11. 两个活动分栏：不管行在哪个活动的分栏里，展开的输出都被锚定
{
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: 0, height: 800 },
    scroll: { scrollTop: 0, clientHeight: 600, scrollHeight: 1_200 },
  })
  const doc = fakeDocument({ '[data-session-panel]': panel })

  // 上游「后台任务」那一栏：一行没展开（只有 data-expanded="false" 的行身）。
  const backgroundSection = fakeElement({ tag: 'div', attributes: { 'data-session-panel-activities': 'background-jobs' } })
  const backgroundItem = fakeElement({ tag: 'li', attributes: { 'data-activity-item': 'bg' } })
  const backgroundRow = fakeElement({ tag: 'div', attributes: { 'data-activity-row': 'bg', 'data-expanded': 'false' } })

  // 本插件「前台任务」那一栏：一行展开着。
  const foregroundSection = fakeElement({ tag: 'div', attributes: { 'data-session-panel-activities': 'foreground-jobs' } })
  const foregroundItem = fakeElement({ tag: 'li', attributes: { 'data-activity-item': 'fg' } })
  const foregroundRow = fakeElement({ tag: 'div', attributes: { 'data-activity-row': 'fg', 'data-expanded': 'true' } })
  const foregroundContent = fakeElement({
    tag: 'div',
    attributes: { 'data-activity-content': 'fg' },
    rect: { top: 300, height: 120 },
  })

  panel.chain(backgroundSection)
  panel.chain(foregroundSection)
  panel.register('[data-activity-row]', [backgroundRow, foregroundRow])
  backgroundSection.chain(backgroundItem)
  backgroundItem.chain(backgroundRow)
  foregroundSection.chain(foregroundItem)
  foregroundItem.chain(foregroundRow)
  foregroundItem.attach('[data-activity-content]', foregroundContent)

  const { env, frames, observer } = environmentOf(doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: foregroundSection }])
  frames.flush()
  check('第二个活动分栏：先取基线', panel.scrollTop, 0)

  foregroundContent.rect.top += 44
  observer.fire([{ target: foregroundSection }])
  frames.flush()
  check('前台分栏里的展开输出同样被锚定', panel.scrollTop, 44)
  check('输出块回到屏幕原位置', foregroundContent.getBoundingClientRect().top, 300)
  dispose()
}

finish()
