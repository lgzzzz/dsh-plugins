/**
 * `src/foreground-source.ts` 的时序测试：真实事件中心 + 替身 roster 与假时钟，走一遍
 * 「1 秒门槛 → 出现 → 结束 → 停留 1 秒 → 消失」。
 */
import { createFactsHub } from '../src/facts-index.ts'
import { createForegroundSource } from '../src/foreground-source.ts'
import { check, finish, fakeClock } from './helpers.mjs'

const SHOW = 1_000
const KEEP = 1_000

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

const ids = (source, sessionId = 's1') => source.getSnapshot().rows[sessionId]?.map(item => item.id)

const setup = (rows) => {
  const sessions = fakeSessions()
  const facts = createFactsHub({ binding: () => sessions.binding() })
  const raw = fakeRaw(rows)
  const clock = fakeClock()
  const source = createForegroundSource({ raw, facts, now: clock.now, schedule: clock.schedule })
  const stop = source.subscribe(() => {})
  return { sessions, facts, raw, clock, source, stop }
}

// 1. 门槛：1 秒前不出现，满 1 秒出现
{
  const { sessions, clock, source, stop } = setup({ s1: [row('j1')] })
  check('未分类前不出现（订阅时已读一次）', ids(source), undefined)
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  check('刚出现仍在门槛内', ids(source), undefined)

  clock.advance(SHOW - 1)
  check('差 1 毫秒仍不出现', ids(source), undefined)
  clock.advance(1)
  check('满 1 秒出现', ids(source), ['j1'])
  stop()
}

// 2. 结束：用真实终态合成，停留到「结束 + 1 秒」
{
  const { sessions, raw, clock, source, stop } = setup({ s1: [row('j1')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('j1', 'c1'))
  clock.advance(SHOW)
  check('出现', ids(source), ['j1'])

  // 前台 job 结束时上游会删掉记录：先删行，再补终态事件。
  raw.setRows({ s1: [] })
  sessions.push(settled('j1', 'c1', 5_000))
  check('结束后仍显示', ids(source), ['j1'])
  check('显示的是真实终态', source.getSnapshot().rows.s1[0].status, 'completed')
  check('合成行带真实的宿主结束时刻', source.getSnapshot().rows.s1[0].finishedAt, 5_000)

  clock.advance(KEEP - 1)
  check('停留到期前还在', ids(source), ['j1'])
  clock.advance(1)
  check('停留到期后消失', ids(source), undefined)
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
  check('短命任务从不出现', ids(source), undefined)
  stop()
}

// 4. 后台任务不进前台任务分区
{
  const { sessions, clock, source, stop } = setup({ s1: [row('bg')] })
  sessions.push(call('c1', 'bash', { run_in_background: true }))
  sessions.push(registered('bg', 'c1'))
  clock.advance(SHOW * 2)
  check('后台任务不出现', ids(source), undefined)
  stop()
}

// 5. 多个前台任务各自计时
{
  const { sessions, raw, clock, source, stop } = setup({ s1: [row('early')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('early', 'c1'))
  check('第一个也还在门槛内', ids(source), undefined)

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

finish()
