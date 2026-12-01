/**
 * 同级行纯逻辑：认父会话、读父会话目录、含当前会话并标出它、顺序稳定、兜底标题。
 *
 * 运行：`node test/siblings.test.mjs`（或 pnpm test 跑全部）。
 */
import { siblingParentOf, siblingRows } from '../src/siblings.ts'
import { check, finish } from './helpers.mjs'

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
const rootOnly = siblingRows({ sessionId: 'root', address: null, summaries: { root: summaries.root }, projections: {} })
check('根会话 parentId', rootOnly.parentId, undefined)
check('根会话 rows', rootOnly.rows, [])

console.log('--- S② 父会话认出来了，但目录投影还没读到 ---')
const unloaded = siblingRows({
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
const listed = siblingRows({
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
check('含自己、排除外部执行', listed.rows.map(row => row.sessionId), ['child', 'siblingA', 'siblingB'])
check('标出当前会话', listed.rows.map(row => row.current), [true, false, false])
check('标题用创建标签', listed.rows.map(row => row.title), ['当前这个', '同级甲的任务', '同级乙的任务'])

console.log('--- S④ 顺序稳定：不随运行状态 / 最近活跃重排 ---')
// siblingB 在运行且刚刚活跃、siblingC 更新时间更晚：都不能让它们插到前面去。
const stable = siblingRows({
  sessionId: 'child',
  address,
  summaries: { ...summaries, siblingD: summary('siblingD', { updatedAt: 9999 }) },
  projections: {
    root: catalog([entry('child'), entry('siblingA'), entry('siblingC'), entry('siblingD'), entry('siblingB')]),
  },
})
check('行序就是目录顺序', stable.rows.map(row => row.sessionId), ['child', 'siblingA', 'siblingC', 'siblingD', 'siblingB'])

// 再算一次，只把运行状态翻过来：顺序必须逐字相同。
const flipped = siblingRows({
  sessionId: 'child',
  address,
  summaries: {
    ...summaries,
    siblingA: summary('siblingA', { running: true, updatedAt: 10000 }),
    siblingB: summary('siblingB', { running: false, updatedAt: 1 }),
  },
  projections: {
    root: catalog([entry('child'), entry('siblingA'), entry('siblingC'), entry('siblingD'), entry('siblingB')]),
  },
})
check('运行状态翻转后顺序不变', flipped.rows.map(row => row.sessionId), stable.rows.map(row => row.sessionId))

// 新出现的同级只能追加在末尾，已有行的相对位置不动。
const appended = siblingRows({
  sessionId: 'child',
  address,
  summaries,
  projections: {
    root: catalog([entry('child'), entry('siblingA'), entry('siblingC'), entry('siblingD'), entry('siblingB'), entry('newcomer')]),
  },
})
check('新行追加在末尾', appended.rows.map(row => row.sessionId), ['child', 'siblingA', 'siblingC', 'siblingD', 'siblingB', 'newcomer'])
check('已有行相对位置不变', appended.rows.slice(0, 5).map(row => row.sessionId), stable.rows.map(row => row.sessionId))

console.log('--- S⑤ 只读直接父会话的目录：不串到爷爷辈 ---')
const nested = siblingRows({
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
const fallback = siblingRows({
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
const modes = siblingRows({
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
const noSummary = siblingRows({
  sessionId: 'child',
  address,
  summaries: { child: summaries.child },
  projections: { root: catalog([entry('child'), entry('ghost', { label: '没在列表里' })]) },
})
check('缺行按空闲', noSummary.rows[1].running, false)
check('缺行仍有标题', noSummary.rows[1].title, '没在列表里')

console.log('--- S⑨ 目录里重复点名：按 id 去重 ---')
const duplicated = siblingRows({
  sessionId: 'child',
  address,
  summaries,
  projections: { root: catalog([entry('child'), entry('siblingA'), entry('siblingA', { label: '重复' })]) },
})
check('去重后两行', duplicated.rows.map(row => row.sessionId), ['child', 'siblingA'])
check('保留第一次出现的标题', duplicated.rows[1].title, '任务-siblingA')

console.log('--- S⑩ 列表行也能认出父会话：地址缺席时退到 origin/parentId ---')
const fromList = siblingRows({
  sessionId: 'child',
  address: null,
  summaries: { ...summaries, child: summary('child', { origin: 'subagent', parentId: 'root' }) },
  projections: { root: catalog([entry('child'), entry('siblingA')]) },
})
check('列表行认出父会话', fromList.parentId, 'root')
check('列表行也能列同级', fromList.rows.map(row => row.sessionId), ['child', 'siblingA'])

console.log('--- S⑪ 目录里只有自己：一行，组件据此整节隐藏 ---')
const alone = siblingRows({
  sessionId: 'child',
  address,
  summaries,
  projections: { root: catalog([entry('child')]) },
})
check('只有自己一行', alone.rows.length, 1)
check('那一行是当前会话', alone.rows[0].current, true)

finish()
