/**
 * 纯状态层:候选投影(全量、顺序、当前标记)、固定分页、页内循环,以及 store 的
 * 写入/通知行为。不碰 React、不碰 DOM。
 *
 * 运行:`node test/palette.test.mjs`(或 pnpm test 跑全部)。
 */
import {
  clampIndex,
  clampOffset,
  createPaletteStore,
  inRange,
  maxOffset,
  PAGE_SIZE,
  pageCount,
  pageOffset,
  paletteEntries,
  QUICK_SWITCH_ID,
  SESSION_SWITCH_ID,
  stepIndex,
  windowSlice,
} from '../src/palette.ts'
import { check, checkTrue, checkUndefined, finish, workspace } from './helpers.mjs'

console.log('--- A① 候选投影:全量、顺序照抄、当前工作区打标 ---')
{
  const many = Array.from({ length: 14 }, (_, index) => workspace(`ws-${index + 1}`, `工作区 ${index + 1}`))
  const entries = paletteEntries(many, 'ws-3')
  // 候选保留完整长度:截成「前 10 个」会让第 11 个之后的工作区永远翻不到。
  check('投影保留全部工作区', entries.length, 14)
  check('顺序就是传进来的顺序', entries.slice(0, 10).map((entry) => entry.key), [
    'ws-1', 'ws-2', 'ws-3', 'ws-4', 'ws-5', 'ws-6', 'ws-7', 'ws-8', 'ws-9', 'ws-10',
  ])
  check('第 11 个之后也在候选里', entries.slice(10).map((entry) => entry.key), ['ws-11', 'ws-12', 'ws-13', 'ws-14'])
  check('当前工作区打标', entries.filter((entry) => entry.current === true).map((entry) => entry.key), ['ws-3'])
  check('路径与标题透传', [entries[0].title, entries[0].subtitle], ['工作区 1', '/projects/ws-1'])
  check('空输入空输出', paletteEntries([], 'ws-1'), [])
  check('一页 10 行', PAGE_SIZE, 10)
}

console.log('--- A② 没有当前会话 / 当前工作区不在列表里 ---')
{
  const workspaces = [workspace('ws-1', 'A'), workspace('ws-2', 'B')]
  check('没有当前会话就没有标记', paletteEntries(workspaces, undefined).every((entry) => entry.current !== true), true)
  check('空 activeId 不匹配', paletteEntries(workspaces, '').some((entry) => entry.current === true), false)
  check('当前工作区不在候选里就没有标记', paletteEntries(workspaces, 'ws-99').some((entry) => entry.current === true), false)

  const many = Array.from({ length: 12 }, (_, index) => workspace(`ws-${index + 1}`, `W${index + 1}`))
  const entries = paletteEntries(many, 'ws-12')
  check('第 12 个工作区同样在候选里', entries.length, 12)
  check('第 12 个(第二页)带「当前」', entries.filter((entry) => entry.current === true).map((entry) => entry.key), ['ws-12'])
  checkUndefined('没打标的行不是 false 而是缺席', entries[0].current)
}

console.log('--- A③ 下标收敛 ---')
{
  checkTrue('0 在 [0,3) 内', inRange(0, 3))
  checkTrue('2 在 [0,3) 内', inRange(2, 3))
  check('3 不在 [0,3) 内', inRange(3, 3), false)
  check('-1 不在 [0,3) 内', inRange(-1, 3), false)
  check('空候选固定 -1', clampIndex(5, 0), -1)
  check('负数收敛到 0', clampIndex(-4, 3), 0)
  check('越上界收敛到最后一个', clampIndex(9, 3), 2)
  check('非整数收敛到 0', clampIndex(1.5, 3), 0)
}

console.log('--- A④ 选中行步进:页内首尾循环,不跨页 ---')
{
  check('空候选不动', stepIndex(0, 1, 0), -1)
  check('单成员原地', stepIndex(0, 1, 1), 0)
  check('前进', stepIndex(0, 1, 3), 1)
  check('第 1 页第 3 项(pageLength 3)前进绕回第 1 项', stepIndex(2, 1, 3), 0)
  check('第 1 页第 1 项后退绕回本页最后一项', stepIndex(0, -1, 3), 2)
  check('第 1 页第 10 项前进回到本页第 1 项', stepIndex(9, 1, 25), 0)
  check('第 1 页第 1 项后退回到本页第 10 项', stepIndex(0, -1, 25), 9)
  check('第 2 页第 11 项后退绕回第 20 项', stepIndex(10, -1, 25), 19)
  check('第 2 页第 20 项前进绕回第 11 项', stepIndex(19, 1, 25), 10)
  check('末页只有 3 项时在 21–23 之间循环', [stepIndex(22, 1, 23), stepIndex(20, -1, 23)], [20, 22])
  check('越界下标先收敛到页尾,再在本页循环', stepIndex(9, 1, 3), 0)
  check('一次走多步', stepIndex(0, 3, 10), 3)
  check('多步也只绕本页', stepIndex(8, 3, 25), 1)
  check('后退多步也只绕本页', stepIndex(10, -3, 25), 17)
}

console.log('--- A④ᵃ 分页:页数、页首、最大页首与末页切片 ---')
{
  // 25 个候选、每页 10 项:三页,页首只能是 0 / 10 / 20。
  check('25 个候选分 3 页', pageCount(25), 3)
  check('20 个候选分 2 页', pageCount(20), 2)
  check('11 个候选分 2 页', pageCount(11), 2)
  check('正好一页只算 1 页', pageCount(10), 1)
  check('不足一页也算 1 页', pageCount(4), 1)
  check('空候选没有页', pageCount(0), 0)
  check('25 个候选最大起点 20(第 3 页从 21 起)', maxOffset(25), 20)
  check('20 个候选最大起点 10', maxOffset(20), 10)
  check('23 个候选最大起点 20(末页只剩 21–23)', maxOffset(23), 20)
  check('11 个候选最大起点 10(显示 11)', maxOffset(11), 10)
  check('正好一页时起点只有 0', maxOffset(10), 0)
  check('不足一页时起点只有 0', maxOffset(4), 0)
  check('没有候选时最大起点 0', maxOffset(0), 0)
  check('页大小为 0 时最大起点 0', maxOffset(25, 0), 0)

  check('第 1 项在第 1 页页首', pageOffset(0, 25), 0)
  check('第 10 项仍在第 1 页', pageOffset(9, 25), 0)
  check('第 11 项在第 2 页页首', pageOffset(10, 25), 10)
  check('第 20 项仍在第 2 页', pageOffset(19, 25), 10)
  check('第 21 项在第 3 页页首', pageOffset(20, 25), 20)
  check('第 25 项仍在第 3 页', pageOffset(24, 25), 20)
  check('无效下标回退 0', pageOffset(-1, 25), 0)

  check('非整数起点归 0', clampOffset(1.5, 25), 0)
  check('负起点归 0', clampOffset(-3, 25), 0)
  check('越界起点收到最后一页页首', clampOffset(99, 25), 20)
  check('任意窗口起点对齐到所在页页首', clampOffset(15, 25), 10)
  check('页首原样保留', clampOffset(20, 25), 20)
  check('没有候选时起点固定 0', clampOffset(3, 0), 0)

  const rows = Array.from({ length: 25 }, (_, index) => `r${index}`)
  check('一页 10 行', windowSlice(rows, 0), rows.slice(0, 10))
  check('第二页是 r10..r19(即 11–20)', windowSlice(rows, 10), rows.slice(10, 20))
  check('未对齐的起点按所在页切片', windowSlice(rows, 15), rows.slice(10, 20))
  check('末页只剩余下的 5 项', windowSlice(rows, 20), rows.slice(20))
  check('越界起点按最后一页切片', windowSlice(rows, 99), rows.slice(20))
  check('没有候选时切片为空', windowSlice([], 0), [])
  check('页大小为 0 时切片为空', windowSlice(rows, 0, 0), [])
}

console.log('--- A⑤ store:写入、收敛与批量通知 ---')
{
  const store = createPaletteStore()
  const seen = []
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()))
  const initial = store.getSnapshot()
  check('初始关闭且无候选', [initial.open, initial.entries.length, initial.activeIndex, initial.binding], [false, 0, -1, null])
  checkTrue('getSnapshot 引用稳定', store.getSnapshot() === initial)

  store.sync([{ key: 'ws-1', title: 'A', subtitle: '/a' }, { key: 'ws-2', title: 'B', subtitle: '/b' }])
  let action = 0
  store.open(() => { action += 1 })
  store.move(1)
  await Promise.resolve()
  check('两拍合并成一次通知', seen.length, 1)
  check('读到的是最后一次写入(第 1 行 → 第 2 行)', seen[0].activeIndex, 1)

  store.select(1)
  await Promise.resolve()
  check('选中第 2 行', store.getSnapshot().activeIndex, 1)
  store.select(9)
  await Promise.resolve()
  check('越界选择收敛到最后一行', store.getSnapshot().activeIndex, 1)

  store.close()
  await Promise.resolve()
  check('关闭清掉动作', [store.getSnapshot().open, store.getSnapshot().binding], [false, null])

  store.sync([{ key: 'ws-9', title: 'Z', subtitle: '/z' }])
  store.open(() => { action += 1 })
  await Promise.resolve()
  check('重新打开落在第一行', store.getSnapshot().activeIndex, 0)
  check('动作由容器接上', store.getSnapshot().binding !== null, true)
  store.sync([])
  await Promise.resolve()
  check('候选清空后下标为 -1', store.getSnapshot().activeIndex, -1)

  unsubscribe()
}

console.log('--- A⑥ store.open 可以指定初始行 ---')
{
  const store = createPaletteStore()
  store.sync([1, 2, 3].map((index) => ({ key: `ws-${index}`, title: `W${index}`, subtitle: `/w${index}` })))
  store.open(() => {}, 2)
  check('落在指定行', store.getSnapshot().activeIndex, 2)
  store.open(() => {}, 9)
  check('指定行越界则收敛到最后一行', store.getSnapshot().activeIndex, 2)
  store.open(() => {})
  check('不指定则回到第一行', store.getSnapshot().activeIndex, 0)
}

console.log('--- A⑦ store 分页:页内循环、翻页保留位置、两端停住 ---')
{
  const many = Array.from({ length: 25 }, (_, index) => ({ key: `ws-${index + 1}`, title: `W${index + 1}`, subtitle: `/w${index + 1}` }))
  const store = createPaletteStore()
  store.sync(many)
  check('候选全量进 store', store.getSnapshot().entries.length, 25)

  store.open(() => {})
  check('打开落在第一页第一行', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])

  // ↑/↓:只在当前页内循环。
  store.move(-1)
  check('第一页第一项再 ↑ 绕回第 10 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 9])
  store.move(1)
  check('第一页第 10 项再 ↓ 绕回第 1 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])
  store.select(10)
  store.move(-1)
  check('第二页第 11 项再 ↑ 绕回第 20 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 19])
  store.move(1)
  check('第二页第 20 项再 ↓ 绕回第 11 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 10])

  // ←/→:翻整页,保留页内相对位置。
  store.select(3)
  store.turn(1)
  check('第 1 页第 4 项 → 到第 2 页第 4 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 13])
  store.turn(-1)
  check('第 2 页第 4 项 ← 回到第 1 页第 4 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 3])
  store.select(19)
  store.turn(1)
  check('第 2 页第 10 项 → 到末页第 5 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 24])
  store.turn(-1)
  check('末页第 5 项 ← 回到第 2 页第 5 项(沿用夹后的新位置)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 14])
  store.turn(-1)
  check('第 2 页第 5 项 ← 回到第 1 页第 5 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 4])
  store.turn(1)
  check('第 1 页 → 回到第 2 页第 5 项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 14])
  store.turn(-1)
  check('第 1 页页首再 ← 停住', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 4])
  store.select(24)
  check('选中末项 → 最后一页', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 24])
  store.turn(1)
  check('末页再 → 停住', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 24])

  // 末页不足目标位置时夹到末项,后续翻页从夹后的新位置继续。
  const short = createPaletteStore()
  short.sync(many.slice(0, 23))
  short.open(() => {}, 14)
  check('23 项打开在第 15 项 → 第 2 页', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [10, 14])
  short.turn(1)
  check('第 2 页第 5 项 → 仅 3 项的末页,夹到第 23 项', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [20, 22])
  short.turn(-1)
  check('从夹后的第 3 项 ← 回第 2 页第 3 项', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [10, 12])
  short.select(20)
  short.move(-1)
  check('末页 21–23 内 ↑ 从第 21 项绕到第 23 项', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [20, 22])
  short.move(1)
  check('末页 21–23 内 ↓ 从第 23 项绕到第 21 项', [short.getSnapshot().offset, short.getSnapshot().activeIndex], [20, 20])

  // 打开时直接对齐到选中行所在页,末页不回填。
  store.open(() => {}, 13)
  check('打开在第 14 项 → 第 2 页 11–20', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 13])
  store.open(() => {}, 24)
  check('打开在末项 → 第 3 页 21–25(不回填)', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [20, 24])
  store.open(() => {}, 10)
  check('打开在第 11 项 → 第 2 页页首', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 10])

  // 候选同步:下标仍有效就留在原下标并重新对齐所在页,失效则回到第一项。
  store.sync(many)
  store.open(() => {}, 13)
  store.sync(many.slice(0, 15))
  check('候选变短但选中下标仍有效:留在第 2 页原下标', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [10, 13])
  store.sync(many.slice(0, 3))
  check('候选变短到下标失效:回到第一页第一项', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])

  // 不足两页时翻页不动。
  store.turn(1)
  check('不足两页时 → 不动', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, 0])

  // 空候选。
  store.sync([])
  store.turn(1)
  store.move(1)
  check('没有候选时移动与翻页都不动', [store.getSnapshot().offset, store.getSnapshot().activeIndex], [0, -1])
}

check('工作区固定行 id 是插件命名空间下的', QUICK_SWITCH_ID.startsWith('dsh-workspace-quick-switch.'), true)
check('会话固定行 id 是插件命名空间下的', SESSION_SWITCH_ID.startsWith('dsh-workspace-quick-switch.'), true)
check('两条固定行 id 不撞车', QUICK_SWITCH_ID === SESSION_SWITCH_ID, false)

finish()
