/**
 * 同级行纯逻辑：认父会话、读父会话目录、含当前会话并标出它、顺序稳定、兜底标题。
 *
 * 运行：`node test/siblings.test.mjs`（或 pnpm test 跑全部）。
 */
import { siblingParentOf, siblingRows } from '../src/siblings.ts'
import { check, finish } from './helpers.mjs'

/**
 * 统一补上状态表（默认空）：各用例只关心自己关心的输入。
 * @param {object} input - `siblingRows` 的输入。
 * @returns {object} 结果。
 */
function rows(input) {
  return siblingRows({ statuses: new Map(), ...input })
}

/**
 * 上游 `ui-subagent` 的 `subagentActivities`（算出每项的 status / time）与会话面板
 * `groupActivityItems`（未结束在前、组内 time 倒序）的复刻，独立于实现，
 * 用来对拍「同级一栏与父会话面板同序」这条契约。
 *
 * @param {Array<object>} entries - 父会话目录行（可含外部执行）。
 * @param {object} summaries - 会话列表行。
 * @param {Map} statuses - 会话状态表。
 * @returns {string[]} 父会话面板里的行序（去掉外部执行，便于与同级栏比较）。
 */
function upstreamOrder(entries, summaries, statuses) {
  const items = entries
    .filter(entry => entry.mode !== 'external')
    .map((entry) => {
      const summary = summaries[entry.id]
      const timing = summary?.projectionValues?.subagentTiming
      const running = (statuses.get(entry.id)?.running ?? summary?.running) === true
      let status = 'inactive'
      let time
      if (running) {
        status = 'running'
        time = timing?.active?.since ?? entry.createdAt
      } else if (summary !== undefined && timing?.lastTurnCompleted === true) {
        status = 'done'
        time = timing?.lastTurnEndedAt ?? summary.updatedAt
      } else {
        time = timing?.lastTurnEndedAt ?? Math.max(summary?.updatedAt ?? 0, entry.createdAt)
      }
      return { id: entry.id, status, time }
    })
  const latestFirst = (left, right) => right.time - left.time
  const ongoing = items.filter(item => item.status === 'running').sort(latestFirst)
  const settled = items.filter(item => item.status !== 'running').sort(latestFirst)
  return [...ongoing, ...settled].map(item => item.id)
}

/** 造一行会话列表。 */
function summary(id, overrides = {}) {
  return {
    id,
    displayTitle: `标题-${id}`,
    title: `标题-${id}`,
    running: false,
    updatedAt: 100,
    origin: 'subagent',
    ...overrides,
  }
}

/** 造一份父会话的目录投影。 */
function catalog(entries) {
  return { state: 'ready', error: null, values: { subagentCatalog: entries } }
}

/** 造一行同级目录项。 */
function entry(id, overrides = {}) {
  return { id, createdAt: 100, mode: 'continuable', label: `任务-${id}`, name: id, ...overrides }
}

const summaries = {
  root: summary('root', { displayTitle: '主会话', origin: 'root' }),
  child: summary('child', { displayTitle: '当前子智能体' }),
  siblingA: summary('siblingA', { displayTitle: '同级甲' }),
  siblingB: summary('siblingB', { displayTitle: '同级乙', running: true, updatedAt: 900 }),
  siblingC: summary('siblingC', { displayTitle: '同级丙', updatedAt: 300 }),
}

const address = { parentSessionId: 'root', childSessionId: 'child', mode: 'continuable' }

console.log('--- S① 根会话：没有父会话，也就没有同级 ---')
const rootOnly = rows({ sessionId: 'root', address: null, summaries: { root: summaries.root }, projections: {} })
check('根会话 parentId', rootOnly.parentId, undefined)
check('根会话 rows', rootOnly.rows, [])

console.log('--- S② 父会话认出来了，但目录投影还没读到 ---')
const unloaded = rows({
  sessionId: 'child',
  address,
  summaries: { child: summaries.child },
  projections: {},
})
check(
  '认得出父会话',
  siblingParentOf({ sessionId: 'child', address, summaries: { child: summaries.child }, projections: {} }),
  'root',
)
check('目录未读 parentId', unloaded.parentId, 'root')
check('目录未读 catalogLoaded', unloaded.catalogLoaded, false)
check('目录未读 rows', unloaded.rows, [])

console.log('--- S③ 含当前会话并标出它；排除外部执行 ---')
const listed = rows({
  sessionId: 'child',
  address,
  summaries,
  projections: {
    root: catalog([
      entry('child', { label: '当前这个' }),
      entry('siblingA', { label: '同级甲的任务' }),
      entry('externalTask', { mode: 'external', label: '外部任务' }),
      entry('siblingB', { label: '同级乙的任务' }),
    ]),
  },
})
check('目录已读 catalogLoaded', listed.catalogLoaded, true)
// 父会话面板：运行中的排前面（siblingB），其余按最近活跃倒序；child 与 siblingA 都停在
// 100，并列时保持目录顺序（child 在目录里更靠前）。
check('含自己、排除外部执行', listed.rows.map(row => row.sessionId), ['siblingB', 'child', 'siblingA'])
check('标出当前会话', listed.rows.map(row => row.current), [false, true, false])
check('标题用创建标签', listed.rows.map(row => row.title), ['同级乙的任务', '当前这个', '同级甲的任务'])

console.log('--- S④ 顺序与父会话面板「子智能体」一栏一致 ---')
const orderingEntries = [
  entry('child'),
  entry('siblingA'),
  entry('siblingC'),
  entry('siblingD'),
  entry('siblingB'),
]
const orderingSummaries = {
  ...summaries,
  siblingD: summary('siblingD', { updatedAt: 9999 }),
  siblingB: summary('siblingB', { running: true, updatedAt: 900 }),
}
const ordered = rows({
  sessionId: 'child',
  address,
  summaries: orderingSummaries,
  projections: { root: catalog(orderingEntries) },
})
// siblingB 在运行 → 第一；其余按更新时间：siblingD 9999 → siblingC 300；child 与 siblingA
// 都是 100，并列时保持目录顺序（child 在目录里更靠前）。
check('运行中优先，其余按最近活跃倒序', ordered.rows.map(row => row.sessionId), ['siblingB', 'siblingD', 'siblingC', 'child', 'siblingA'])
check(
  '与上游活动分栏逐行同序',
  ordered.rows.map(row => row.sessionId),
  upstreamOrder(orderingEntries, orderingSummaries, new Map()),
)

// 运行状态一翻转，两处必须一起翻：同一份输入，同一套规则。
const flippedSummaries = {
  ...orderingSummaries,
  siblingA: summary('siblingA', { running: true, updatedAt: 10000 }),
  siblingB: summary('siblingB', { running: false, updatedAt: 1 }),
}
const flipped = rows({
  sessionId: 'child',
  address,
  summaries: flippedSummaries,
  projections: { root: catalog(orderingEntries) },
})
check('翻转后运行中的同级甲排第一', flipped.rows[0].sessionId, 'siblingA')
check(
  '翻转后仍与上游同序',
  flipped.rows.map(row => row.sessionId),
  upstreamOrder(orderingEntries, flippedSummaries, new Map()),
)

// 状态表比列表行新：父会话面板用状态表判运行中，这一栏也必须用同一份。
const statusAhead = new Map([['siblingC', { running: true }]])
const statusDriven = rows({
  sessionId: 'child',
  address,
  summaries: orderingSummaries,
  statuses: statusAhead,
  projections: { root: catalog(orderingEntries) },
})
check('状态表说在运行就排前面', statusDriven.rows[0].sessionId, 'siblingC')
check(
  '状态表优先时仍与上游同序',
  statusDriven.rows.map(row => row.sessionId),
  upstreamOrder(orderingEntries, orderingSummaries, statusAhead),
)

// 运行中的行按这一回合的开始时间倒序，而不是创建时间。
const timingEntries = [entry('early', { createdAt: 1 }), entry('late', { createdAt: 2 })]
const timingSummaries = {
  early: summary('early', { running: true, projectionValues: { subagentTiming: { settledMs: 0, active: { since: 500 } } } }),
  late: summary('late', { running: true, projectionValues: { subagentTiming: { settledMs: 0, active: { since: 300 } } } }),
}
const timed = rows({
  sessionId: 'early',
  address,
  summaries: timingSummaries,
  projections: { root: catalog(timingEntries) },
})
check('运行中按回合开始时间倒序', timed.rows.map(row => row.sessionId), ['early', 'late'])
check(
  '回合时间排序与上游同序',
  timed.rows.map(row => row.sessionId),
  upstreamOrder(timingEntries, timingSummaries, new Map()),
)

// 新出现的同级按同一套规则落位：它与已有行之间没有「只能追加在末尾」的例外。
const appended = rows({
  sessionId: 'child',
  address,
  summaries: { ...summaries, newcomer: summary('newcomer', { updatedAt: 5000 }) },
  projections: {
    root: catalog([...orderingEntries, entry('newcomer')]),
  },
})
check('新行按活跃度落位', appended.rows.map(row => row.sessionId).slice(0, 2), ['siblingB', 'newcomer'])
check(
  '新行落位仍与上游同序',
  appended.rows.map(row => row.sessionId),
  upstreamOrder([...orderingEntries, entry('newcomer')], { ...summaries, newcomer: summary('newcomer', { updatedAt: 5000 }) }, new Map()),
)

console.log('--- S⑤ 只读直接父会话的目录：不串到爷爷辈 ---')
const nested = rows({
  sessionId: 'child',
  address,
  summaries,
  projections: {
    grandparent: catalog([entry('child'), entry('uncle')]),
    root: catalog([entry('child'), entry('siblingA')]),
  },
})
check('只取直接父的目录', nested.rows.map(row => row.sessionId), ['child', 'siblingA'])

console.log('--- S⑥ 标题兜底：创建标签 → 会话标题 → 名字 → id ---')
const fallback = rows({
  sessionId: 'child',
  address,
  summaries: {
    child: summaries.child,
    fromTitle: summary('fromTitle', { title: '会话标题', displayTitle: '会话标题' }),
  },
  projections: {
    root: catalog([
      entry('child'),
      entry('fromTitle', { label: undefined, name: 'fromTitle' }),
      entry('fromName', { label: '', name: '名字甲' }),
      entry('nothing', { label: undefined, name: undefined }),
    ]),
  },
})
const titleOf = Object.fromEntries(fallback.rows.map(row => [row.sessionId, row.title]))
check('退回会话标题', titleOf.fromTitle, '会话标题')
check('退回名字', titleOf.fromName, '名字甲')
check('退回 id', titleOf.nothing, 'nothing')

console.log('--- S⑦ 模式未知与一次性：照样列出来，模式如实带出 ---')
const modes = rows({
  sessionId: 'child',
  address,
  summaries: { child: summaries.child },
  projections: {
    root: catalog([
      entry('child'),
      entry('oneShot', { mode: 'one-shot', label: '一次活' }),
      entry('unknown', { mode: 'unknown' }),
    ]),
  },
})
check('模式带出', modes.rows.map(row => row.mode), ['continuable', 'one-shot', 'unknown'])
check('模式行标题', modes.rows.map(row => row.title), ['任务-child', '一次活', '任务-unknown'])

console.log('--- S⑧ 没有列表行：按空闲、标题仍可取目录标签 ---')
const noSummary = rows({
  sessionId: 'child',
  address,
  summaries: { child: summaries.child },
  projections: { root: catalog([entry('child'), entry('ghost', { label: '没在列表里' })]) },
})
check('缺行按空闲', noSummary.rows[1].running, false)
check('缺行仍有标题', noSummary.rows[1].title, '没在列表里')

console.log('--- S⑨ 目录里重复点名：按 id 去重 ---')
const duplicated = rows({
  sessionId: 'child',
  address,
  summaries,
  projections: { root: catalog([entry('child'), entry('siblingA'), entry('siblingA', { label: '重复' })]) },
})
check('去重后两行', duplicated.rows.map(row => row.sessionId), ['child', 'siblingA'])
check('保留第一次出现的标题', duplicated.rows[1].title, '任务-siblingA')

console.log('--- S⑩ 列表行也能认出父会话：地址缺席时退到 origin/parentId ---')
const fromList = rows({
  sessionId: 'child',
  address: null,
  summaries: { ...summaries, child: summary('child', { origin: 'subagent', parentId: 'root' }) },
  projections: { root: catalog([entry('child'), entry('siblingA')]) },
})
check('列表行认出父会话', fromList.parentId, 'root')
check('列表行也能列同级', fromList.rows.map(row => row.sessionId), ['child', 'siblingA'])

console.log('--- S⑪ 目录里只有自己：一行，组件据此整节隐藏 ---')
const alone = rows({
  sessionId: 'child',
  address,
  summaries,
  projections: { root: catalog([entry('child')]) },
})
check('只有自己一行', alone.rows.length, 1)
check('那一行是当前会话', alone.rows[0].current, true)

console.log('--- S⑫ 已结束的行：最后一回合的结束时间优先于最近更新时间 ---')
// 两行都没有在运行，`lastTurnEndedAt` 一有值就盖过列表行的最近更新时间；
// 仅按最近更新时间比会判成并列、退回目录顺序，于是这一条能区分新旧规则。
const endedEntries = [entry('finished', { createdAt: 10 }), entry('stopped', { createdAt: 10 })]
const endedSummaries = {
  finished: summary('finished', { updatedAt: 5000, projectionValues: { subagentTiming: { settledMs: 0, lastTurnCompleted: true, lastTurnEndedAt: 100 } } }),
  stopped: summary('stopped', { updatedAt: 5000, projectionValues: { subagentTiming: { settledMs: 0, lastTurnEndedAt: 900 } } }),
}
const ended = rows({
  sessionId: 'finished',
  address,
  summaries: endedSummaries,
  projections: { root: catalog(endedEntries) },
})
check('按最后一回合结束时间倒序', ended.rows.map(row => row.sessionId), ['stopped', 'finished'])
check(
  '结束时间排序与上游同序',
  ended.rows.map(row => row.sessionId),
  upstreamOrder(endedEntries, endedSummaries, new Map()),
)

console.log('--- S⑬ 没有结束时间：正常关闭的用最近更新时间，其余取它与创建时间较晚者 ---')
// `done` 的最后一回合正常关闭，取列表行的最近更新时间 40；`pending` 还没跑过，
// 取 max(40, 创建时间 900) = 900。旧规则两行都取 max，会把顺序反过来。
const mixedEntries = [entry('done', { createdAt: 1000 }), entry('pending', { createdAt: 900 })]
const mixedSummaries = {
  done: summary('done', { updatedAt: 40, projectionValues: { subagentTiming: { settledMs: 0, lastTurnCompleted: true } } }),
  pending: summary('pending', { updatedAt: 40, projectionValues: { subagentTiming: { settledMs: 0 } } }),
}
const mixed = rows({
  sessionId: 'done',
  address,
  summaries: mixedSummaries,
  projections: { root: catalog(mixedEntries) },
})
check('正常关闭的让位于更晚创建的未跑行', mixed.rows.map(row => row.sessionId), ['pending', 'done'])
check(
  '兜底取键与上游同序',
  mixed.rows.map(row => row.sessionId),
  upstreamOrder(mixedEntries, mixedSummaries, new Map()),
)

console.log('--- S⑭ 运行中拿不到回合开始时间：退回目录创建时间 ---')
const noTimingEntries = [entry('runEarly', { createdAt: 100 }), entry('runLate', { createdAt: 300 })]
const noTimingSummaries = {
  runEarly: summary('runEarly', { running: true }),
  runLate: summary('runLate', { running: true }),
}
const noTiming = rows({
  sessionId: 'runEarly',
  address,
  summaries: noTimingSummaries,
  projections: { root: catalog(noTimingEntries) },
})
check('运行中按创建时间倒序', noTiming.rows.map(row => row.sessionId), ['runLate', 'runEarly'])
check(
  '运行中兜底与上游同序',
  noTiming.rows.map(row => row.sessionId),
  upstreamOrder(noTimingEntries, noTimingSummaries, new Map()),
)

finish()
