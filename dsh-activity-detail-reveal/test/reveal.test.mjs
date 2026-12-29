/**
 * `src/reveal.ts` 的时序与几何测试：点击 → 等状态 → 等详情 → 逐帧「量 → 规划 → 写样式与滚动」
 * → 收手。
 *
 * 装置是 `helpers.mjs` 的 {@link buildPanelScene}：它会按插件写到内容元素上的内联 `max-height`
 * 重排整个列表（内容自己保留独立滚动，下面的行随之上移，面板的 `scrollHeight` 与滚动上限同步
 * 变化），因此可以直接从几何与日志验证：
 *
 * - 有真实下一条任务行时，目标行下沿固定在滚动口底边上方 3px（不是「至少 3px」）；
 * - 没有下一条任务行时不设目标块、不占位，内容下沿固定 3px；
 * - 内容放不下时行停在滚动口顶边下方 3px，内容被收成内层滚动视口，目标/内容下沿仍 3px；
 * - 面板已到 `scrollTop = 0` 或浏览器滚动上限时记录实际位置与夹逼原因；
 * - 收起、切换、卸载恢复所有被改过的内联样式；读者自己滚面板后停手但保留约束。
 *
 * 每个场景的插件日志（`frame` / `settle` / `restore` / `relax` 等）都打到 stdout，失败时先看
 * 日志里的 `bottomMargin`、`bottomEdge`、`scrollClamped`、`constrained` 即可定位。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { installJobDetailReveal } from '../src/reveal.ts'
import { buildPanelScene, check, computedStyleOf, finish } from './helpers.mjs'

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

/** 带日志收集器的安装：每条事件既收集也打到 stdout。 */
function installWithLog(win) {
  const logs = []
  const dispose = installJobDetailReveal(win, {
    log(event) {
      logs.push(event)
      console.log(`  log ${JSON.stringify(event)}`)
    },
  })
  return { logs, dispose }
}

/** 最后一次 `frame` 事件（没有时返回 undefined）。 */
function lastFrame(logs) {
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    if (logs[i].event === 'frame') return logs[i]
  }
  return undefined
}

/** 某类事件的条数。 */
function countEvents(logs, event) {
  return logs.filter(item => item.event === event).length
}

/** 派发一次点击（只经过插件挂在 window 上的捕获监听）。 */
function click(win, target) {
  win.listener('click')({ target })
}

// 面板量级：顶 88、高 757、上下内边距 6；底部对齐线是 88 + 757 − 3 = 842。
// 面板滚动口底边（含 6px 下内边距）是 845，所以底边余量 = 845 − 底边。

// ---- 1. 短内容 + 下一条任务行：向下滚，目标行下沿固定在 842 ----
{
  console.log('\n# 1 短内容 + 目标行：向下滚动对齐 3px')
  const win = fakeWindow()
  // 第一行在 scrollTop=0 时位于 88 + 6 + 806 = 900px；内容只有 10px。
  const scene = buildPanelScene({
    aboveHeight: 806,
    rows: [{ id: 'task-1', detail: { naturalHeight: 10 } }, { id: 'task-2' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('滚动 132px（900 + 28 + 2 + 10 + 6 + 28 − 842）', m.panelScrollTop, 132)
  check('任务行上移到 768px', m.rowTop, 768)
  check('下一条任务行（目标块）下沿在 842px', m.targetBottom, 842)
  check('目标块下沿距滚动口底边 3px', m.bottomMargin, 3)
  check('目标块是真实的下一条任务行', m.targetKind, 'next-row')
  check('内容放得下，不写内联约束', m.inlineMaxHeight, '')
  check('不改任务行 li 的内联样式（无空白占位）', m.itemInlineStyleSize, 0)
  const frame = lastFrame(logs)
  check('末帧日志显示已对齐', frame.aligned, true)
  check('末帧日志没有被滚动边界夹住', frame.scrollClamped, null)
  check('末帧日志记录 target=next-row', frame.target, 'next-row')
  check('几何稳定后收起循环', win.pendingFrames(), 0)
  check('收手原因是 stable', logs.at(-1).event === 'settle' && logs.at(-1).reason, 'stable')
  dispose()
}

// ---- 2. 短内容 + 目标行、当前已经滚到下方：向上滚，行下移 ----
{
  console.log('\n# 2 短内容 + 目标行：向上滚动对齐 3px（行下移）')
  const win = fakeWindow()
  const scene = buildPanelScene({
    aboveHeight: 806,
    scrollTop: 500,
    rows: [{ id: 'task-1', detail: { naturalHeight: 10 } }, { id: 'task-2' }],
  })
  const { logs, dispose } = installWithLog(win)
  check('展开前任务行在视口 400px', Math.round(scene.metrics(0).rowTop), 400)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  const frames = logs.filter(item => item.event === 'frame')
  check('第一帧读到的滚动位置是 500', frames[0].scrollBefore, 500)
  check('向上滚到 132px', m.panelScrollTop, 132)
  check('任务行下移到 768px', m.rowTop, 768)
  check('目标行下沿仍固定在 842px', m.targetBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  const frame = lastFrame(logs)
  check('首帧日志记录向上滚动（500 → 132）', frames[0].desiredScrollTop - frames[0].scrollBefore, -368)
  check('末帧已对齐', frame.aligned, true)
  dispose()
}

// ---- 3. 长内容（终端输出）+ 目标行：内容内滚动，目标行仍固定 3px ----
{
  console.log('\n# 3 长内容 + 目标行：约束内容视口，目标行固定 3px')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'job-1', detail: { naturalHeight: 900 } }, { id: 'job-2' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('行顶停在滚动口顶边下方 3px（91px）', m.rowTop, 91)
  check('内容视口高度被限制为 687px', m.contentHeight, 687)
  check('下一条任务行下沿仍在 842px', m.targetBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  check('内容元素写入 max-height 687px', m.inlineMaxHeight, '687px')
  check('内容元素开启内部纵向滚动', m.inlineOverflowY, 'auto')
  check('内容元素开启 overscroll-behavior-y: contain', m.inlineOverscroll, 'contain')
  check('内容自己的 scrollHeight 仍是 900px', m.contentScrollHeight, 900)
  check('内容自己的 clientHeight 是 687px', m.contentClientHeight, 687)
  check('任务行 li 没有被改样式', m.itemInlineStyleSize, 0)
  const frame = lastFrame(logs)
  check('末帧日志 constrained=true', frame.constrained, true)
  check('末帧日志 contentLimit=687', frame.contentLimit, 687)
  check('末帧日志 aligned=true', frame.aligned, true)

  // 读者在内容视口里滚动：只改内容自己的 scrollTop，面板、行与目标块都不动。
  scene.rows[0].detail.scrollTop = 200
  const after = scene.metrics(0)
  check('内容内部滚动成功（scrollTop 200）', after.contentScrollTop, 200)
  check('内容内滚动不改面板滚动位置', after.panelScrollTop, m.panelScrollTop)
  check('内容内滚动不改行位置', after.rowTop, m.rowTop)
  check('内容内滚动不改目标块下沿', after.targetBottom, m.targetBottom)
  check('内容内滚动后底边余量仍是 3px', after.bottomMargin, 3)
  dispose()
}

// ---- 4. 最后一行短内容：无目标块，内容下沿固定 3px，不留空白行 ----
{
  console.log('\n# 4 最后一行短内容：无目标块、不占位，内容下沿对齐 3px')
  const win = fakeWindow()
  const scene = buildPanelScene({
    aboveHeight: 806,
    rows: [{ id: 'only-task', detail: { naturalHeight: 10 } }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('滚动 98px（900 + 28 + 2 + 10 − 842）', m.panelScrollTop, 98)
  check('任务行在 802px', m.rowTop, 802)
  check('内容下沿对齐 842px', m.contentBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  check('没有目标块，日志 target=content（对齐内容下沿）', lastFrame(logs).target, 'content')
  check('不写内联约束', m.inlineMaxHeight, '')
  check('任务行 li 高度只含行+内容+边距，没有额外一行（46px）', Math.round(scene.rows[0].item.getBoundingClientRect().height), 46)
  check('面板 scrollHeight 不含占位行（1264px）', scene.panel.scrollHeight, 1264)
  check('末帧已对齐', lastFrame(logs).aligned, true)
  dispose()
}

// ---- 5. 最后一行长内容：内容视口下沿固定 3px，不预留一整行 ----
{
  console.log('\n# 5 最后一行长内容：无目标块仍约束内容，视口下沿固定 3px')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'only-long', detail: { naturalHeight: 900 } }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('行顶停在 91px', m.rowTop, 91)
  check('没有目标块时内容视口高度是 721px（比有目标块多 34px）', m.contentHeight, 721)
  check('内容视口下沿在 842px', m.contentBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  check('内容写入 max-height 721px', m.inlineMaxHeight, '721px')
  check('任务行 li 没有多余占位', m.itemInlineStyleSize, 0)
  check('末帧 target=content 且 aligned=true', `${lastFrame(logs).target}/${lastFrame(logs).aligned}`, 'content/true')
  dispose()
}

// ---- 6. 运行中任务：放得下 → 变长受限 → 变矮解除约束 ----
{
  console.log('\n# 6 内容变长变矮：约束上身与解除')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'streaming', detail: { naturalHeight: 400 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(2)
  // 400px 自然高度放得下：只滚 122px，不约束。
  const fits = scene.metrics(0)
  check('自然 400px 放得下：滚动 122px', fits.panelScrollTop, 122)
  check('放得下时不写 max-height', fits.inlineMaxHeight, '')
  check('放得下时底边余量 3px', fits.bottomMargin, 3)

  // 输出增长到 800px：超过可用 687px，行顶到 91px，内容受限。
  scene.setNaturalHeight(0, 800)
  win.runFrames(2)
  const grown = scene.metrics(0)
  check('增长到 800px 后约束内容为 687px', grown.contentHeight, 687)
  check('增长后滚动到 409px（行顶 91px）', grown.panelScrollTop, 409)
  check('增长后底边仍是 3px', grown.bottomMargin, 3)
  check('增长后写入 max-height 687px', grown.inlineMaxHeight, '687px')

  // 输出缩到 600px：重新放得下，撤销 max-height，底边仍对齐。
  scene.setNaturalHeight(0, 600)
  win.runFrames(6)
  const shrunk = scene.metrics(0)
  check('缩到 600px 后解除约束', shrunk.inlineMaxHeight, '')
  check('解除约束后 overflow-y 也清空', shrunk.inlineOverflowY, '')
  check('解除约束后滚到 322px', shrunk.panelScrollTop, 322)
  check('解除约束后行下移到 178px', shrunk.rowTop, 178)
  check('解除约束后内容下沿在 808px（目标行下沿 842px）', shrunk.contentBottom, 808)
  check('解除约束后目标行下沿仍是 842px', shrunk.targetBottom, 842)
  check('解除约束后底边余量 3px', shrunk.bottomMargin, 3)
  check('日志里有一条 relax（fits）', countEvents(logs, 'relax') >= 1, true)
  check('几何稳定后循环停止', win.pendingFrames(), 0)
  dispose()
}

// ---- 7. 内容刚好等于可用高度：不约束，也不多滚 ----
{
  console.log('\n# 7 内容刚好等于可用高度：不约束')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'exact', detail: { naturalHeight: 687 } }, { id: 'next' }],
  })
  const { dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('刚好 687px 时不写 max-height', m.inlineMaxHeight, '')
  check('内容高度仍是 687px', m.contentHeight, 687)
  check('行顶在 91px', m.rowTop, 91)
  check('目标行下沿 842px', m.targetBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  dispose()
}

// ---- 8. 面板已在滚动顶部：无法继续向下对齐，记录期望值与夹逼原因 ----
{
  console.log('\n# 8 已到 scrollTop=0：无法向下对齐，记录夹逼')
  const win = fakeWindow()
  const scene = buildPanelScene({
    aboveHeight: 206,
    rows: [{ id: 'top-task', detail: { naturalHeight: 100 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('面板保持在 scrollTop=0', m.panelScrollTop, 0)
  check('行仍在 300px，没有被顶出', m.rowTop, 300)
  check('目标行下沿只到 464px', m.targetBottom, 464)
  check('底边余量是 381px（无法达到 3px）', m.bottomMargin, 381)
  const frame = lastFrame(logs)
  check('日志期望 scrollTop 为 -378', frame.desiredScrollTop, -378)
  check('日志记录被 scroll-top 夹住', frame.scrollClamped, 'scroll-top')
  check('日志 aligned=false', frame.aligned, false)
  check('行保护仍成立', frame.rowProtected, true)
  check('不写内联约束', m.inlineMaxHeight, '')
  dispose()
}

// ---- 9. 浏览器滚动上限：期望位置超过 scrollHeight-clientHeight 时记录 browser-limit ----
{
  console.log('\n# 9 浏览器滚动上限：内容下沿停在离底边 3px 差 3px 的位置')
  const win = fakeWindow()
  const scene = buildPanelScene({
    aboveHeight: 206,
    paddingBottom: 0,
    belowHeight: 0,
    rows: [{ id: 'bottom-long', detail: { naturalHeight: 900, gapBelow: 0 } }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('内容被约束为 721px', m.contentHeight, 721)
  check('面板滚到浏览器上限 206px', m.panelScrollTop, 206)
  check('行顶停在 94px（比 91px 少 3px）', m.rowTop, 94)
  check('内容下沿在 845px，底边余量 0px', m.bottomMargin, 0)
  const frame = lastFrame(logs)
  check('日志期望 scrollTop 为 209', frame.desiredScrollTop, 209)
  check('日志记录被 browser-limit 夹住', frame.scrollClamped, 'browser-limit')
  check('日志 aligned=false', frame.aligned, false)
  check('行保护仍成立', frame.rowProtected, true)
  dispose()
}

// ---- 10. 收起：恢复内联样式，滚动位置不动 ----
{
  console.log('\n# 10 收起：恢复内联样式，不主动改滚动位置')
  const win = fakeWindow()
  const scene = buildPanelScene({
    belowHeight: 800,
    rows: [{ id: 'collapse-me', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const opened = scene.metrics(0)
  check('展开时内容受限', opened.inlineMaxHeight, '687px')
  const scrolled = scene.panel.scrollTop
  click(win, scene.rows[0].toggle)
  scene.close(0)
  win.runFrames(5)
  const closed = scene.metrics(0)
  check('收起后 max-height 清空', closed.inlineMaxHeight, '')
  check('收起后 overflow-y 清空', closed.inlineOverflowY, '')
  check('收起后 overscroll 清空', closed.inlineOverscroll, '')
  check('收起后滚动位置保持不变', scene.panel.scrollTop, scrolled)
  check('收起后不再排帧', win.pendingFrames(), 0)
  check('日志记录 restore（row-collapsed）', logs.some(e => e.event === 'restore' && e.reason === 'row-collapsed'), true)
  check('收手原因是 collapsed', logs.some(e => e.event === 'settle' && e.reason === 'collapsed'), true)
  dispose()
}

// ---- 11. 同一列表切换展开项：前一项样式被恢复，新一项受限 ----
{
  console.log('\n# 11 同列表切换：旧项恢复样式，新项接管约束')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [
      { id: 'first', detail: { naturalHeight: 900 } },
      { id: 'second', detail: { naturalHeight: 900 } },
    ],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  check('第一项被约束为 687px', scene.metrics(0).inlineMaxHeight, '687px')

  // 点第二项：上游会先收起第一项，再展开第二项。
  click(win, scene.rows[1].toggle)
  scene.close(0)
  scene.open(1)
  win.runFrames(6)
  const first = scene.metrics(0)
  const second = scene.metrics(1)
  check('切走后第一项 max-height 清空', first.inlineMaxHeight, '')
  check('切走后第一项 overflow-y 清空', first.inlineOverflowY, '')
  check('第一项恢复日志原因 row-collapsed', logs.some(e => e.event === 'restore' && e.row === 'first' && e.reason === 'row-collapsed'), true)
  check('第二项（最后一行）约束为 721px', second.inlineMaxHeight, '721px')
  check('第二项行顶在 91px', second.rowTop, 91)
  check('第二项内容下沿在 842px', second.contentBottom, 842)
  check('第二项底边余量 3px', second.bottomMargin, 3)
  check('第二项滚动到 437px', scene.panel.scrollTop, 437)
  dispose()
}

// ---- 12. 多个分节同时展开：各自保留约束，只滚本次点击的行 ----
{
  console.log('\n# 12 多处同时展开：各自保留约束，只滚本次点击的行')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [
      { id: 'section-a', detail: { naturalHeight: 900 } },
      { id: 'section-b', detail: { naturalHeight: 900 } },
    ],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  check('分节 A 已受限', scene.metrics(0).inlineMaxHeight, '687px')
  const scrollAfterA = scene.panel.scrollTop

  // 分节 B 自己点开，A 保持展开（跨分节不互相关闭）。
  click(win, scene.rows[1].toggle)
  scene.open(1)
  win.runFrames(6)
  const a = scene.metrics(0)
  const b = scene.metrics(1)
  check('A 的 max-height 保持 687px', a.inlineMaxHeight, '687px')
  check('A 的 overflow-y 仍是 auto', a.inlineOverflowY, 'auto')
  check('B 也被约束为 721px（最后一行）', b.inlineMaxHeight, '721px')
  check('B 行顶在 91px', b.rowTop, 91)
  check('B 内容下沿在 842px', b.contentBottom, 842)
  check('B 底边余量 3px', b.bottomMargin, 3)
  check('面板为 B 重新滚动（1132px）', scene.panel.scrollTop, 1132)
  check('滚动是 B 的目标而不影响 A 约束（A 仍展开）', scene.panel.scrollTop !== scrollAfterA, true)
  check('没有把 A 当作收起项恢复', logs.some(e => e.event === 'restore' && e.row === 'section-a'), false)
  dispose()
}

// ---- 13. 读者自己滚：立刻停手，已应用的约束保留到收起 ----
{
  console.log('\n# 13 读者滚轮：停止自动滚动，保留约束')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'reader-stop', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(1)
  const atStop = scene.metrics(0)
  check('第一帧已应用约束并滚到位', atStop.inlineMaxHeight, '687px')
  const framesBeforeWheel = countEvents(logs, 'frame')
  win.listener('wheel')()
  // 读者滚过之后内容变矮：如果插件还在工作，会解除约束并重新滚动。
  scene.setNaturalHeight(0, 500)
  win.runFrames(20)
  const after = scene.metrics(0)
  check('读者滚过后不再排帧', win.pendingFrames(), 0)
  check('不再有新的 frame 日志', countEvents(logs, 'frame'), framesBeforeWheel)
  check('约束保留（max-height 仍 687px）', after.inlineMaxHeight, '687px')
  check('约束保留（overflow-y 仍 auto）', after.inlineOverflowY, 'auto')
  check('面板滚动位置没有被插件再改', after.panelScrollTop, atStop.panelScrollTop)
  check('收手日志原因 user-scroll', logs.some(e => e.event === 'settle' && e.reason === 'user-scroll'), true)
  check('保留的约束让内容可见高度只有 500px（自然高度缩了）', after.contentHeight, 500)
  dispose()
}

// ---- 14. 详情晚到几帧：展开状态先落定也能等到并归位 ----
{
  console.log('\n# 14 详情晚到：状态先落定，详情挂载后再对齐')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'late', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.setExpandedFlag(0, true)
  win.runFrames(3)
  check('详情没来时不滚动', scene.panel.scrollTop, 0)
  check('详情没来时仍在等待', win.pendingFrames(), 1)
  check('详情没来时没有 frame 日志', countEvents(logs, 'frame'), 0)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('详情到达后行顶 91px', m.rowTop, 91)
  check('详情到达后内容受限 687px', m.contentHeight, 687)
  check('详情到达后目标行下沿 842px', m.targetBottom, 842)
  check('详情到达后底边余量 3px', m.bottomMargin, 3)
  dispose()
}

// ---- 15. 点停止按钮 / 点详情内容：不触发 ----
{
  console.log('\n# 15 点停止按钮或详情内部：不触发')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'not-toggle', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].stop)
  win.runFrames(2)
  check('点停止不排等待帧', win.pendingFrames(), 0)
  check('点停止不滚动', scene.panel.scrollTop, 0)
  check('点停止不产生 click 日志', countEvents(logs, 'click'), 0)
  click(win, scene.rows[0].detail)
  win.runFrames(2)
  check('点详情内部不滚动', scene.panel.scrollTop, 0)
  check('点详情内部不产生 click 日志', countEvents(logs, 'click'), 0)
  dispose()
}

// ---- 16. 详情一直没来：等到上限就放弃，不空转 ----
{
  console.log('\n# 16 详情一直没来：等到上限放弃')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'never', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.setExpandedFlag(0, true)
  win.runFrames(120)
  check('等到上限就停下', win.pendingFrames(), 0)
  check('等不到详情时不动面板', scene.panel.scrollTop, 0)
  check('收手原因是 wait-timeout', logs.some(e => e.event === 'settle' && e.reason === 'wait-timeout'), true)
  dispose()
}

// ---- 17. 行被上游移除：下一帧收尾，不滚动 ----
{
  console.log('\n# 17 行被移除：下一帧收尾')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'removed', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  scene.rows[0].row.isConnected = false
  win.runFrames(1)
  check('行没了就停下', win.pendingFrames(), 0)
  check('行没了不动面板', scene.panel.scrollTop, 0)
  check('收手原因是 row-gone', logs.some(e => e.event === 'settle' && e.reason === 'row-gone'), true)
  dispose()
}

// ---- 18. 卸载：恢复内联样式、撤监听、取消等待帧 ----
{
  console.log('\n# 18 卸载：恢复样式、撤监听、取消帧')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{ id: 'dispose-me', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(2)
  const m = scene.metrics(0)
  check('卸载前约束已生效', m.inlineMaxHeight, '687px')
  dispose()
  const afterDispose = scene.metrics(0)
  check('卸载时取消等待帧', win.pendingFrames(), 0)
  check('卸载后 max-height 恢复为空', afterDispose.inlineMaxHeight, '')
  check('卸载后 overflow-y 恢复为空', afterDispose.inlineOverflowY, '')
  check('卸载后 overscroll 恢复为空', afterDispose.inlineOverscroll, '')
  check('卸载后不再有 click 监听', win.listener('click'), undefined)
  check('卸载后不再有 wheel 监听', win.listener('wheel'), undefined)
  check('卸载后不再有 touchstart 监听', win.listener('touchstart'), undefined)
  check('卸载后不再有 keydown 监听', win.listener('keydown'), undefined)
  check('日志记录 restore（disposed）', logs.some(e => e.event === 'restore' && e.reason === 'disposed'), true)
  check('再次推进帧不会执行回调', win.runFrames(5), 0)
}

// ---- 19. 原本就有内联 overflow-y：约束期间临时接管，收起后精确恢复 ----
{
  console.log('\n# 19 原有内联样式：收起后逐项恢复原值')
  const win = fakeWindow()
  const scene = buildPanelScene({
    belowHeight: 800,
    rows: [{ id: 'pre-styled', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  // 插件接手前内容元素上原本就有内联 overflow-y。
  scene.rows[0].detail.style.setProperty('overflow-y', 'scroll')
  check('展开前 overflow-y 是原本的 scroll', scene.rows[0].detail.style.getPropertyValue('overflow-y'), 'scroll')
  const { dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  check('受限时临时改成 auto', scene.metrics(0).inlineOverflowY, 'auto')
  check('受限时 max-height 仍是 687px', scene.metrics(0).inlineMaxHeight, '687px')
  click(win, scene.rows[0].toggle)
  scene.close(0)
  win.runFrames(5)
  const restored = scene.metrics(0)
  check('收起后 overflow-y 恢复为 scroll', restored.inlineOverflowY, 'scroll')
  check('收起后 max-height 恢复为空', restored.inlineMaxHeight, '')
  check('收起后 overscroll 恢复为空', restored.inlineOverscroll, '')
  check('内容元素上只剩原本那一条内联样式', scene.rows[0].detail.style.size, 1)
  dispose()
}

// ---- 20. content-box 内边距/边框：max-height 换算成内容盒高度，总盒高度仍是 687px ----
{
  console.log('\n# 20 content-box + 内边距边框：换算 max-height')
  const win = fakeWindow()
  const scene = buildPanelScene({
    rows: [{
      id: 'padded',
      detail: {
        naturalHeight: 900,
        boxSizing: 'content-box',
        paddingTop: 5,
        paddingBottom: 5,
        borderTop: 1,
        borderBottom: 1,
      },
    }, { id: 'next' }],
  })
  const { dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('内容盒高度写 675px（受 687 − 12 换算）', m.inlineMaxHeight, '675px')
  check('内容总盒高度仍是 687px', m.contentHeight, 687)
  check('行顶停在 91px', m.rowTop, 91)
  check('目标行下沿 842px', m.targetBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  dispose()
}

// ---- 21. 行被人工滚到 91px 之上：展开长内容时收回 91px ----
{
  console.log('\n# 21 行被滚到 91px 之上：展开后收回')
  const win = fakeWindow()
  // 展开前 collapsed 内容也要有足够滚动范围（maxScroll 517），先滚到 450。
  const scene = buildPanelScene({
    belowHeight: 800,
    scrollTop: 450,
    rows: [{ id: 'above-min', detail: { naturalHeight: 900 } }, { id: 'next' }],
  })
  check('展开前行顶在 50px（被滚到 91px 之上）', Math.round(scene.metrics(0).rowTop), 50)
  const { logs, dispose } = installWithLog(win)
  click(win, scene.rows[0].toggle)
  scene.open(0)
  win.runFrames(6)
  const m = scene.metrics(0)
  check('往回滚到 409px', m.panelScrollTop, 409)
  check('行顶收回到 91px', m.rowTop, 91)
  check('内容仍受限 687px', m.contentHeight, 687)
  check('目标行下沿 842px', m.targetBottom, 842)
  check('底边余量 3px', m.bottomMargin, 3)
  const frame = lastFrame(logs)
  check('日志 rowProtected=true', frame.rowProtected, true)
  check('日志 rowInset=3', frame.rowInset, 3)
  dispose()
}

finish()
