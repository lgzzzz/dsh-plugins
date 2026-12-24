/**
 * `src/foreground-source.ts` 的时序测试：真实事件中心 + 替身 roster 与假时钟，走一遍
 * 「1 秒门槛 → 出现 → 结束即消失」，以及「同一会话拿到同一份快照」。
 */
import { createFactsHub } from '../src/facts-index.ts'
import { createForegroundSource } from '../src/foreground-source.ts'
import { check, finish, fakeClock } from './helpers.mjs'

const SHOW = 1_000

const row = (id, status = 'running', extra = {}) => ({
  id,
  status,
  kind: 'bash',
  label: `${id} 的命令`,
  startedAt: 0,
  output: { total: 0, earliest: 0 },
  ...extra,
})

const call = (callId, name, args = {}) => ({
  type: 'tool/call',
  data: { callId, name, arguments: JSON.stringify(args) },
})

const registered = (jobId, callId) => ({
  type: 'job/registered',
  data: { jobId, kind: 'bash', label: `${jobId} 的命令`, startedAt: 0, toolCall: { callId, rootCallId: callId } },
})

const settled = (jobId, callId, finishedAt, extra = {}) => ({
  type: 'job/settled',
  data: {
    jobId,
    kind: 'bash',
    label: `${jobId} 的命令`,
    startedAt: 0,
    toolCall: { callId, rootCallId: callId },
    finishedAt,
    status: 'completed',
    detail: 'exit code: 0',
    ...extra,
  },
})

/** 替身会话服务：一个会话、一份事件窗口。 */
function fakeSessions() {
  const listeners = new Set()
  const window = { entries: [], revision: 0, change: { kind: 'append', entries: [] } }
  let seq = 0
  const source = {
    getSnapshot: () => window,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    binding: () => ({ eventSource: source }),
    push(event) {
      seq += 1
      const entry = { type: 'event', event: { ...event, seq } }
      window.entries = [...window.entries, entry]
      window.revision += 1
      window.change = { kind: 'append', entries: [entry] }
      for (const listener of [...listeners]) listener()
    },
  }
}

/** 替身未过滤 roster。 */
function fakeRaw(rows) {
  const listeners = new Set()
  const state = {
    snapshot: { rows, observed: {} },
    getSnapshot() { return state.snapshot },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setRows(next) {
      state.snapshot = { rows: next, observed: {} }
      for (const listener of [...listeners]) listener()
    },
  }
  return state
}

/** 一次投影出的一栏：会话 → 活动项 id 列表。 */
const ids = (source, sessionId = 's1') => source.observe(sessionId).getSnapshot().map(item => item.id)

const setup = (rows) => {
  const sessions = fakeSessions()
  const facts = createFactsHub({ binding: () => sessions.binding() })
  const raw = fakeRaw(rows)
  const clock = fakeClock()
  const kills = []
  const source = createForegroundSource({
    raw,
    facts,
    killJob: async (sessionId, jobId) => { kills.push(`${sessionId}/${jobId}`); return true },
    now: clock.now,
    schedule: clock.schedule,
  })
  // 面板挂上活动时订阅一次：门槛从此刻起算。
  const stop = source.observe('s1').subscribe(() => {})
  return { sessions, facts, raw, clock, source, stop, kills }
}

// 1. 门槛：1 秒前不出现，满 1 秒出现
{
  const { sessions, clock, source, stop } = setup({ s1: [row('j1')] })
  check('未分类前不出现（订阅时已读一次）', ids(source), [])
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  check('刚出现仍在门槛内', ids(source), [])

  clock.advance(SHOW - 1)
  check('差 1 毫秒仍不出现', ids(source), [])
  clock.advance(1)
  check('满 1 秒出现', ids(source), ['j1'])
  stop()
}

// 2. 结束：立刻消失，不合成结束行
{
  const { sessions, raw, clock, source, stop } = setup({ s1: [row('j1')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  clock.advance(SHOW)
  check('出现', ids(source), ['j1'])

  // 前台 job 结束时上游会删掉记录：先删行，再补终态事件。
  raw.setRows({ s1: [] })
  sessions.push(settled('j1', 'c1', 5_000))
  check('结束后立刻消失', ids(source), [])

  clock.advance(60_000)
  check('再等也不会冒出来', ids(source), [])
  stop()
}

// 3. 不到 1 秒就结束的任务：从不出现
{
  const { sessions, raw, clock, source, stop } = setup({ s1: [row('j1')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  clock.advance(200)
  raw.setRows({ s1: [] })
  sessions.push(settled('j1', 'c1', 250))
  clock.advance(10_000)
  check('短命任务从不出现', ids(source), [])
  stop()
}

// 4. 后台任务不进前台任务活动
{
  const { sessions, clock, source, stop } = setup({ s1: [row('bg')] })
  sessions.push(call('c1', 'bash', { run_in_background: true }))
  sessions.push(registered('bg', 'c1'))
  clock.advance(SHOW * 2)
  check('后台任务不出现', ids(source), [])
  stop()
}

// 5. 多个前台任务各自计时
{
  const { sessions, raw, clock, source, stop } = setup({ s1: [row('early')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('early', 'c1'))
  check('第一个也还在门槛内', ids(source), [])

  clock.advance(SHOW)
  check('第一个出现', ids(source), ['early'])

  // 第二个任务在第一秒之后才出现：它自己的门槛从头算。
  raw.setRows({ s1: [row('early'), row('late')] })
  sessions.push(call('c2', 'bash'))
  sessions.push(registered('late', 'c2'))
  check('第二个刚出现，还在自己的门槛内', ids(source), ['early'])

  clock.advance(SHOW)
  check('第二个满 1 秒后一起显示', ids(source), ['early', 'late'])
  stop()
}

// 6. 同一会话反复取到同一份快照源，没变化时快照引用也不变
{
  const { clock, source, stop } = setup({ s1: [row('j1')] })
  const first = source.observe('s1')
  check('同一会话的快照源身份稳定', source.observe('s1'), first)
  clock.advance(SHOW)
  const snapshot = first.getSnapshot()
  check('没有变化时快照引用稳定', first.getSnapshot(), snapshot)
  check('不同会话各自一份', source.observe('s2') === first, false)
  check('没有前台任务的会话是空表', source.observe('s2').getSnapshot(), [])
  stop()
}

// 7. 活动项带的停止入口落到对应会话的那条任务上
{
  const { sessions, clock, source, stop, kills } = setup({ s1: [row('j1')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  clock.advance(SHOW)
  const item = source.observe('s1').getSnapshot()[0]
  check('活动项带停止入口', typeof item.onStop, 'function')
  await item.onStop()
  check('停止落到会话与任务上', kills, ['s1/j1'])
  stop()
}

// 8. 0.4 attached：前台任务被 job.list 过滤，roster 里完全没有它，前台栏仍要靠会话事件出现
{
  const { sessions, raw, clock, source, stop } = setup({})
  check('订阅时 roster 还是空的', raw.getSnapshot().rows, {})

  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  // 另一条后台任务也不在 roster 里（模拟 job.list 帧还没到），它不能因此被合成进前台栏。
  sessions.push(call('c2', 'bash', { run_in_background: true }))
  sessions.push(registered('bg', 'c2'))
  check('attached 前台任务在门槛内', ids(source), [])

  clock.advance(SHOW)
  const items = source.observe('s1').getSnapshot()
  check('roster 没有键时 attached 前台任务仍然出现', items.map(item => item.id), ['j1'])
  check('合成行带登记文字与登记时刻', [items[0]?.text, items[0]?.time], ['j1 的命令', 0])
  check('合成行可点击展开输出', items[0]?.action, { kind: 'expand' })
  check('roster 全程没有这条前台行', raw.getSnapshot().rows, {})

  sessions.push(settled('j1', 'c1', 3_000))
  check('job/settled 到达后立刻消失', ids(source), [])
  clock.advance(60_000)
  check('结束后再等也不会冒出来', ids(source), [])
  stop()
}

finish()
