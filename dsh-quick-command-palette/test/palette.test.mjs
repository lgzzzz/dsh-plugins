/**
 * 纯状态层与按键规则：固定分页、页内循环、翻页保留页内位置、滚轮方向、浮层六键、固定行组合的平台展开。
 * 不碰 React、不碰 DOM 服务。
 *
 * 运行：`node test/palette.test.mjs`（或 pnpm test 跑全部）。
 */
import {
  MODEL_SWITCH_BINDING,
  MODEL_SWITCH_ID,
  PAGE_SIZE,
  clampIndex,
  clampOffset,
  createPaletteStore,
  inRange,
  maxOffset,
  modelSwitchKeys,
  modelSwitchPress,
  pageCount,
  pageOffset,
  paletteAction,
  stepIndex,
  wheelPixels,
  wheelStep,
  windowSlice,
} from '../src/palette.ts'
import { check, checkTrue, checkUndefined, finish } from './helpers.mjs'

console.log('--- A① 固定行:逻辑 primary+alt+U 与按平台展开的键帽 ---')
{
  check('浮层 id', MODEL_SWITCH_ID, 'dsh-quick-menu.model-switch')
  check('逻辑组合是 primary+alt+U', [MODEL_SWITCH_BINDING.code, MODEL_SWITCH_BINDING.modifiers], ['KeyU', ['primary', 'alt']])
  check('macOS 键帽是 ⌘⌥U', modelSwitchKeys('macos'), ['⌘', '⌥', 'U'])
  check('Windows 键帽是 Ctrl+Alt+U', modelSwitchKeys('windows'), ['Ctrl', 'Alt', 'U'])
  check('Linux 键帽是 Ctrl+Alt+U', modelSwitchKeys('linux'), ['Ctrl', 'Alt', 'U'])

  checkTrue('macOS 认 ⌘⌥U', modelSwitchPress('macos', { code: 'KeyU', meta: true, alt: true }))
  check('macOS 不认 Ctrl+Alt+U', modelSwitchPress('macos', { code: 'KeyU', control: true, alt: true }), false)
  checkTrue('Windows 认 Ctrl+Alt+U', modelSwitchPress('windows', { code: 'KeyU', control: true, alt: true }))
  check('Windows 不认 ⌘⌥U', modelSwitchPress('windows', { code: 'KeyU', meta: true, alt: true }), false)
  checkTrue('Linux 认 Ctrl+Alt+U', modelSwitchPress('linux', { code: 'KeyU', control: true, alt: true }))
  check('多按 Shift 不认', modelSwitchPress('windows', { code: 'KeyU', control: true, alt: true, shift: true }), false)
  check('缺 Alt 不认', modelSwitchPress('windows', { code: 'KeyU', control: true }), false)
  check('按键不对不认', modelSwitchPress('windows', { code: 'KeyM', control: true, alt: true }), false)
  check('不抢工作区的 ⌘⌥M', modelSwitchPress('macos', { code: 'KeyM', meta: true, alt: true }), false)
  check('不抢会话的 ⌘⌥I', modelSwitchPress('macos', { code: 'KeyI', meta: true, alt: true }), false)
}

console.log('--- A② 下标收敛与页内步进 ---')
{
  checkTrue('0 在 [0,3) 内', inRange(0, 3))
  check('3 不在 [0,3) 内', inRange(3, 3), false)
  check('空候选固定 -1', clampIndex(5, 0), -1)
  check('负数收敛到 0', clampIndex(-4, 3), 0)
  check('越上界收敛到最后一个', clampIndex(9, 3), 2)
  check('非整数收敛到 0', clampIndex(1.5, 3), 0)

  check('空候选不动', stepIndex(0, 1, 0), -1)
  check('页内前进', stepIndex(2, 1, 25), 3)
  check('第一页末尾前进绕回本页开头', stepIndex(9, 1, 25), 0)
  check('第一页开头后退绕回本页末尾', stepIndex(0, -1, 25), 9)
  check('第二页开头后退绕回本页末尾', stepIndex(10, -1, 25), 19)
  check('第二页末尾前进绕回本页开头', stepIndex(19, 1, 25), 10)
  check('末页(23 项)末尾前进绕回末页开头', stepIndex(22, 1, 23), 20)
  check('末页(23 项)开头后退绕回末页末尾', stepIndex(20, -1, 23), 22)
  check('一次走多步也只在页内绕回', stepIndex(8, 3, 25), 1)
  check('一次退多步也只在页内绕回', stepIndex(1, -3, 25), 8)
  check('走满一页回到原位', stepIndex(14, 10, 25), 14)
  check('页大小可定制', stepIndex(9, 1, 25, 5), 5)
  check('越界下标先收敛再页内步进', stepIndex(99, 1, 25), 20)
}

console.log('--- A③ 分页:页数、页首、末页余数、页内切片 ---')
{
  check('一页 10 项', PAGE_SIZE, 10)
  check('页数', [pageCount(0), pageCount(1), pageCount(10), pageCount(11), pageCount(20), pageCount(21)], [0, 1, 1, 2, 2, 3])
  check('非法页大小没有页', pageCount(25, 0), 0)
  check('第 1 项在第 1 页', pageOffset(0, 25), 0)
  check('第 10 项在第 1 页', pageOffset(9, 25), 0)
  check('第 11 项在第 2 页', pageOffset(10, 25), 10)
  check('第 20 项在第 2 页', pageOffset(19, 25), 10)
  check('第 21 项在第 3 页', pageOffset(20, 25), 20)
  check('第 25 项在第 3 页', pageOffset(24, 25), 20)
  check('页起点按自定义页大小对齐', pageOffset(6, 25, 5), 5)
  check('空候选页起点为 0', pageOffset(0, 0), 0)
  check('最大起点是最后一页页首(25 项)', maxOffset(25), 20)
  check('最大起点是最后一页页首(23 项)', maxOffset(23), 20)
  check('11 项时最大起点是 10', maxOffset(11), 10)
  check('正好两页时最大起点是 10', maxOffset(20), 10)
  check('正好一页时起点只有 0', maxOffset(10), 0)
  check('不足一页时起点只有 0', maxOffset(4), 0)
  check('没有候选时最大起点 0', maxOffset(0), 0)

  check('非整数起点归 0', clampOffset(1.5, 25), 0)
  check('负起点归 0', clampOffset(-3, 25), 0)
  check('页内位置对齐到该页页首(1 → 0)', clampOffset(1, 25), 0)
  check('页内位置对齐到该页页首(15 → 10)', clampOffset(15, 25), 10)
  check('越界起点收到最后一页页首', clampOffset(99, 25), 20)
  check('没有候选时起点固定 0', clampOffset(3, 0), 0)

  const rows = Array.from({ length: 25 }, (_, index) => `r${index}`)
  check('一页 10 行', windowSlice(rows, 0).length, 10)
  check('第 1 页是 r0..r9(第 1–10 项)', windowSlice(rows, 0), rows.slice(0, 10))
  check('第 2 页是 r10..r19(第 11–20 项)', windowSlice(rows, 10), rows.slice(10, 20))
  check('第 3 页只剩 5 行(第 21–25 项)', windowSlice(rows, 20), rows.slice(20))
  check('未对齐起点落到所在页页首', windowSlice(rows, 15).slice(0, 2), ['r10', 'r11'])
  check('越界起点按最后一页切片', windowSlice(rows, 99)[0], 'r20')
  check('末页不会回填前一项', windowSlice(rows, 20).includes('r19'), false)
  check('自定义页大小切片', windowSlice(rows, 5, 5), rows.slice(5, 10))
  check('没有候选时切片为空', windowSlice([], 0), [])
  check('页大小为 0 时切片为空', windowSlice(rows, 0, 0), [])
}

console.log('--- A④ store:写入、批量通知、页内循环、翻页保留页内位置 ---')
{
  const store = createPaletteStore()
  const seen = []
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()))
  const initial = store.getSnapshot()
  check('初始关闭且无候选', [initial.open, initial.entries.length, initial.activeIndex, initial.binding], [false, 0, -1, null])
  checkTrue('getSnapshot 引用稳定', store.getSnapshot() === initial)
  check('不再提供逐行 slide', 'slide' in store, false)

  const many = Array.from({ length: 25 }, (_, index) => ({
    key: `k${index + 1}`,
    title: `M${index + 1}`,
    subtitle: `/m${index + 1}`,
  }))
  store.sync(many)
  let action = 0
  store.open(() => { action += 1 })
  store.move(1)
  await Promise.resolve()
  check('两拍合并成一次通知', seen.length, 1)
  check('读到的是最后一次写入(第 2 项)', seen[0].activeIndex, 1)

  // ↑/↓:只在当前页内首尾循环。
  store.open(() => {}, 0)
  store.move(-1)
  check('第 1 页第 1 项再 ↑ → 第 10 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 9])
  store.move(1)
  check('第 1 页第 10 项再 ↓ → 第 1 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])
  store.open(() => {}, 10)
  store.move(-1)
  check('第 2 页第 1 项再 ↑ → 第 20 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 19])
  store.move(1)
  check('第 2 页第 20 项再 ↓ → 第 11 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 10])

  // 打开 / 程序化选中:直接对齐到该行所在页，末页不再贴底回填。
  store.open(() => {}, 13)
  check('打开在第 14 项 → 第 2 页并选中它', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 13])
  store.open(() => {}, 24)
  check('打开在第 25 项 → 第 3 页并选中它', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 24])
  store.open(() => {}, 0)
  store.select(12)
  check('选中第 13 项会跳到第 2 页', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 12])
  check('第 2 页切片是第 11–20 项', windowSlice(store.getSnapshot().entries, store.getSnapshot().offset).map((entry) => entry.title)[0], 'M11')

  // ←/→:保留页内相对位置。
  store.open(() => {}, 2)
  store.turn(1)
  check('第 1 页第 3 项 → 第 2 页第 3 项(第 13 项)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 12])
  store.turn(-1)
  check('第 2 页第 3 项 ← 第 1 页第 3 项(第 3 项)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 2])
  store.select(19)
  store.turn(-1)
  check('第 2 页第 10 项 ← 第 1 页第 10 项(第 10 项)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 9])
  store.select(14)
  store.turn(1)
  check('第 2 页第 5 项 → 25 项末页第 5 项(第 25 项)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 24])
  store.turn(-1)
  check('再 ← 回到第 2 页第 5 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 14])

  // 首页 / 末页继续翻页绕回另一端，同样保留页内位置。
  store.open(() => {}, 2)
  store.turn(-1)
  check('第 1 页第 3 项 ← 绕到末页第 3 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 22])
  store.turn(1)
  check('末页第 3 项 → 绕回第 1 页第 3 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 2])
  store.select(24)
  store.turn(1)
  check('末页第 5 项 → 绕回第 1 页第 5 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 4])

  // 目标页不足原位置:夹到末项，后续翻页从这个夹后的位置继续。
  const short = createPaletteStore()
  short.sync(many.slice(0, 23))
  short.open(() => {}, 14)
  check('23 项时打开第 15 项在第 2 页第 5 项', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [10, 14])
  short.turn(1)
  check('→ 目标末页只有 3 项，夹到第 23 项(页内第 3 项)', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [20, 22])
  check('23 项末页只切片 21–23', windowSlice(short.getSnapshot().entries, short.getSnapshot().offset).map((entry) => entry.title), ['M21', 'M22', 'M23'])
  short.turn(-1)
  check('再从夹后的第 3 项 ←，落在第 2 页第 3 项(第 13 项)', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [10, 12])

  // 候选变短:选中下标失效回到第一项；仍有效则保留并重新对齐所在页。
  store.open(() => {}, 12)
  store.sync(many.slice(0, 15))
  check('候选变短但下标仍有效:保留选中项与所在页', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 12])
  store.sync(many.slice(0, 3))
  check('候选变短到装不下:回到第一页第一项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])

  // 单页 / 空候选翻页不动。
  const one = createPaletteStore()
  one.sync(many.slice(0, 3))
  one.open(() => {}, 2)
  one.turn(1)
  one.turn(-1)
  check('只有一页时翻页不动', [one.getSnapshot().offset, one.getSnapshot().activeIndex], [0, 2])
  store.sync([])
  store.turn(1)
  check('候选清空后下标为 -1 且翻页不动', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, -1])
  store.close()
  check('关闭清掉动作', [store.getSnapshot().open, store.getSnapshot().binding], [false, null])
  check('动作能被调用', action, 0)
  unsubscribe()
}

console.log('--- A⑤ 滚轮折算:一格一页，只取方向 ---')
{
  check('像素模式原样', wheelPixels({ deltaY: 12 }), 12)
  check('行模式按 16px 折算', wheelPixels({ deltaY: 1, deltaMode: 1 }), 16)
  check('页模式按 400px 折算', wheelPixels({ deltaY: 1, deltaMode: 2 }), 400)
  check('1px 也算一格', wheelStep(1), 1)
  check('300px 也只算一格', wheelStep(300), 1)
  check('向上是 -1', wheelStep(-5), -1)
  check('零不动', wheelStep(0), 0)
  check('NaN 不动', wheelStep(Number.NaN), 0)
}

console.log('--- A⑥ 浮层内六个键 ---')
{
  const key = (name, overrides = {}) => ({ key: name, ...overrides })
  check('Escape 关闭', paletteAction(key('Escape')), 'close')
  check('Enter 确认', paletteAction(key('Enter')), 'confirm')
  check('ArrowDown 下一行', paletteAction(key('ArrowDown')), 'next')
  check('ArrowUp 上一行', paletteAction(key('ArrowUp')), 'previous')
  check('ArrowRight 下一页', paletteAction(key('ArrowRight')), 'page-next')
  check('ArrowLeft 上一页', paletteAction(key('ArrowLeft')), 'page-previous')
  checkUndefined('Ctrl+ArrowUp 放行', paletteAction(key('ArrowUp', { ctrlKey: true })))
  checkUndefined('Shift+ArrowLeft 放行', paletteAction(key('ArrowLeft', { shiftKey: true })))
  checkUndefined('Meta+Escape 放行', paletteAction(key('Escape', { metaKey: true })))
  checkUndefined('输入法组合中放行', paletteAction(key('Enter', { isComposing: true })))
  checkUndefined('已被消费放行', paletteAction(key('Escape', { defaultPrevented: true })))
  checkUndefined('长按 Enter 不确认', paletteAction(key('Enter', { repeat: true })))
  check('长按 ↓ 仍可连移', paletteAction(key('ArrowDown', { repeat: true })), 'next')
  checkUndefined('普通字符不归它', paletteAction(key('u')))
  checkUndefined('Ctrl+Alt+U 本身不归浮层', paletteAction(key('u', { ctrlKey: true, altKey: true })))
  checkUndefined('Tab 不归它', paletteAction(key('Tab')))
}

finish()
