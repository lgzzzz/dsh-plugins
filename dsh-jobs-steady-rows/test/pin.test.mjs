/**
 * `src/pin.ts` 的时序测试：替身 DOM + 帧队列 + 手动投递的 mutation。
 *
 * 覆盖「行搬家后补回滚动位置」「读者自己滚就交还镜头」「换了一条行展开不补偿」「输出块消失就不管」
 * 「终端内部流式文本不触发测量」「卸载后一切停手」。
 */
import { installOutputPin } from '../src/pin.ts'
import { check, checkTrue, fakeDocument, fakeElement, fakeFrames, fakeObserver, finish } from './helpers.mjs'

const LABEL = '收起 pnpm build 的实时输出'

/**
 * 搭一棵与上游同构的最小 DOM：document → 面板（滚动口）→ 分区 → li → 行身 → 展开按钮，
 * 以及 li 里的输出块。
 * @param {{ expanded?: boolean }} [options]
 */
function buildDom({ expanded = true } = {}) {
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: 0, height: 800 },
    scroll: { scrollTop: 0, clientHeight: 600, scrollHeight: 1_200 },
  })
  const section = fakeElement({ tag: 'ul', attributes: { 'data-jobs-section': '' } })
  const item = fakeElement({ tag: 'li' })
  const rowLine = fakeElement({ tag: 'div', attributes: { 'data-job-row': '' } })
  const toggle = fakeElement({
    tag: 'button',
    attributes: { 'aria-expanded': expanded ? 'true' : 'false', 'aria-label': LABEL },
  })
  const terminal = fakeElement({ tag: 'div', attributes: { 'data-terminal': '' }, rect: { top: 300, height: 120 } })
  const doc = fakeDocument({ '[data-session-panel]': panel })

  // 两个分区各有一个任务列表：面板上按 [data-jobs-section] 查是一组。
  panel.chain(section)
  panel.register('[data-jobs-section]', [section])
  section.chain(item)
  item.chain(rowLine)
  rowLine.chain(toggle)
  item.attach('[data-terminal]', terminal)
  section.register('button[aria-expanded]', [toggle])

  return { doc, panel, section, item, rowLine, toggle, terminal }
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

// 1. 没有展开的输出：不量、不写
{
  const dom = buildDom({ expanded: false })
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('没有展开输出：不写滚动位置', dom.panel.scrollTop, 0)
  dispose()
}

// 2. 行搬家（输出块在内容里下移 60px）：补回 60px，输出块回到原屏幕位置
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('第一次只是取基线', dom.panel.scrollTop, 0)

  dom.terminal.rect.top += 60
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('行搬家：滚动位置补回同样的位移', dom.panel.scrollTop, 60)
  check('行搬家：输出块回到屏幕原位置', dom.terminal.getBoundingClientRect().top, 300)

  // 3. 又一条行插到上方（再下移 40px）：继续补
  dom.terminal.rect.top += 40
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('上方再插入行：继续补', dom.panel.scrollTop, 100)
  dispose()
}

// 4. 读者自己滚：基线重设为新位置，镜头交还读者
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()

  dom.panel.scrollTop = 120
  dom.doc.emitScroll(dom.panel)
  check('读者滚动：先确认滚动生效', dom.panel.scrollTop, 120)
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('读者滚动后：不再被拽回去', dom.panel.scrollTop, 120)

  // 阅读位置此后仍受保护：内容再下移 30px 时也只补这 30px
  dom.terminal.rect.top += 30
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('读者滚动后：新的位移照样补', dom.panel.scrollTop, 150)
  dispose()
}

// 5. 换了一条行展开：重新取基线，不补偿
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()

  dom.toggle.setAttribute('aria-label', '收起 ls 的实时输出')
  dom.terminal.rect.top += 80
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('换了一行展开：不补偿', dom.panel.scrollTop, 0)
  dispose()
}

// 6. 输出块收起：基线清空，不补偿；再次展开只重新取基线
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()

  dom.toggle.setAttribute('aria-expanded', 'false')
  dom.terminal.rect.top += 60
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('输出块收起：不写滚动位置', dom.panel.scrollTop, 0)

  dom.toggle.setAttribute('aria-expanded', 'true')
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('再次展开：重新取基线而不是补上一次的位移', dom.panel.scrollTop, 0)
  dispose()
}

// 7. 终端内部的流式文本不触发测量
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  const line = fakeElement({ tag: 'span' })
  dom.terminal.chain(line)
  observer.fire([{ target: line }])
  check('终端内部变化：不排帧', frames.pending(), 0)
  dispose()
}

// 8. 别的滚动口滚动不重设基线
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()

  dom.doc.emitScroll({ tag: 'main' })
  dom.terminal.rect.top += 60
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('非面板滚动：仍按原基线补偿', dom.panel.scrollTop, 60)
  dispose()
}

// 9. 输出块不在面板可视范围里：不补，也不把镜头拽回去
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()

  // 内容把输出块推到面板可视范围（0–800）之外
  dom.terminal.rect.top = 1_200
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('读者已经滚开：不补滚动位置', dom.panel.scrollTop, 0)

  // 再回到可视范围时，按新位置重新取基线，不去补那段「看不见的位移」
  dom.terminal.rect.top = 300
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('回到可视范围：只重新取基线', dom.panel.scrollTop, 0)
  dispose()
}

// 10. 卸载：断开观察器、退订滚动、之后不再写
{
  const dom = buildDom()
  const { env, frames, observer } = environmentOf(dom.doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: dom.section }])
  frames.flush()
  dispose()
  checkTrue('卸载：断开观察器', observer.disconnected === true)
  check('卸载：撤掉滚动监听', dom.doc.scrollListenerCount(), 0)

  dom.terminal.rect.top += 60
  observer.fire([{ target: dom.section }])
  frames.flush()
  check('卸载后：不再写滚动位置', dom.panel.scrollTop, 0)
}

// 11. 两个分区：展开的输出在前台任务那一栏也要被锚定
{
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: 0, height: 800 },
    scroll: { scrollTop: 0, clientHeight: 600, scrollHeight: 1_200 },
  })
  const backgroundList = fakeElement({ tag: 'ul', attributes: { 'data-jobs-section': '' } })
  const foregroundList = fakeElement({ tag: 'ul', attributes: { 'data-jobs-section': '' } })
  const item = fakeElement({ tag: 'li' })
  const rowLine = fakeElement({ tag: 'div', attributes: { 'data-job-row': '' } })
  const toggle = fakeElement({
    tag: 'button',
    attributes: { 'aria-expanded': 'true', 'aria-label': '收起 sleep 3 的实时输出' },
  })
  const terminal = fakeElement({ tag: 'div', attributes: { 'data-terminal': '' }, rect: { top: 300, height: 120 } })
  const doc = fakeDocument({ '[data-session-panel]': panel })

  panel.chain(backgroundList)
  panel.chain(foregroundList)
  panel.register('[data-jobs-section]', [backgroundList, foregroundList])
  foregroundList.chain(item)
  item.chain(rowLine)
  rowLine.chain(toggle)
  item.attach('[data-terminal]', terminal)
  foregroundList.register('button[aria-expanded]', [toggle])
  // 后台那一栏里有个「已结束 N」分组开关，也带 aria-expanded：不能被误认成展开的任务行。
  const groupToggle = fakeElement({ tag: 'button', attributes: { 'aria-expanded': 'true' } })
  backgroundList.register('button[aria-expanded]', [groupToggle])

  const { env, frames, observer } = environmentOf(doc)
  const dispose = installOutputPin(env)
  observer.fire([{ target: foregroundList }])
  frames.flush()
  check('第二个分区：先取基线', panel.scrollTop, 0)

  terminal.rect.top += 44
  observer.fire([{ target: foregroundList }])
  frames.flush()
  check('第二个分区里的展开输出同样被锚定', panel.scrollTop, 44)
  check('输出块回到屏幕原位置', terminal.getBoundingClientRect().top, 300)
  dispose()
}

finish()
