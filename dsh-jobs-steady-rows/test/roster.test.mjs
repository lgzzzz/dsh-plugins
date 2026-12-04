/**
 * `src/roster.ts` 的行为测试：共享 roster 的「后台专用」过滤。
 *
 * 用真实的事件中心（`createFactsHub`）+ 替身会话窗口与替身时钟，走一遍「待定 → 分类 → 放行 / 挡住」
 * 的完整时序。
 */
import { createFactsHub } from '../src/facts-index.ts'
import { installBackgroundRoster } from '../src/roster.ts'
import { check, checkTrue, fakeClock, finish } from './helpers.mjs'

const GIVE_UP = 2_000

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

/** 替身会话服务：一个会话、一份事件窗口，`push` 追加事件并通知。 */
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
    /** 往窗口追加一条持久事件。 */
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

/** 替身 roster 源。 */
function fakeState(rows) {
  const listeners = new Set()
  const state = {
    snapshot: { rows, observed: {} },
    getSnapshot() { return state.snapshot },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** 换一份 roster 并通知。 */
    setRows(next) {
      state.snapshot = { rows: next, observed: {} }
      for (const listener of [...listeners]) listener()
    },
  }
  return state
}

/**
 * 装一套完整的装置。
 * @param {Record<string, any[]>} rows 初始 roster
 */
function setup(rows) {
  const sessions = fakeSessions()
  const facts = createFactsHub({ binding: () => sessions.binding() })
  const state = fakeState(rows)
  const clock = fakeClock()
  const raw = { getSnapshot: () => state.getSnapshot(), subscribe: listener => state.subscribe(listener) }
  const dispose = installBackgroundRoster(state, {
    raw,
    facts,
    giveUpMs: GIVE_UP,
    now: clock.now,
    schedule: clock.schedule,
  })
  const stop = state.subscribe(() => {})
  return { sessions, facts, state, clock, dispose, stop }
}

/** 当前快照里某个会话的行 id。 */
const ids = (state, sessionId = 's1') => state.getSnapshot().rows[sessionId]?.map(item => item.id)

// 1. 事件还没到时：待定行先挡住，前台 / 后台都还看不见
{
  const { sessions, state, clock, dispose, stop } = setup({ s1: [row('fg'), row('bg')] })
  check('待定：两行都不出现', ids(state), undefined)
  check('待定：留一个定时器等兜底', clock.pending(), 1)

  sessions.push(call('c1', 'bash'))
  sessions.push(registered('fg', 'c1'))
  sessions.push(call('c2', 'bash', { run_in_background: true }))
  sessions.push(registered('bg', 'c2'))
  check('分类完成后只留后台行', ids(state), ['bg'])
  check('分类完成后不再留兜底定时器', clock.pending(), 0)
  stop()
  dispose()
}

// 2. 前台行被挡住（即使已经满兜底时限）
{
  const { sessions, state, clock, dispose, stop } = setup({ s1: [row('fg')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('fg', 'c1'))
  clock.advance(GIVE_UP * 3)
  check('前台行始终不出现', ids(state), undefined)
  stop()
  dispose()
}

// 3. 判不出来的老任务：等满兜底时限后按后台放行
{
  const { state, clock, dispose, stop } = setup({ s1: [row('old')] })
  check('兜底前不出现', ids(state), undefined)
  clock.advance(GIVE_UP - 1)
  check('差 1 毫秒仍不出现', ids(state), undefined)
  clock.advance(1)
  check('满兜底时限后按后台出现', ids(state), ['old'])
  stop()
  dispose()
}

// 4. 没有需要过滤的行时：直接返回上游那个对象（身份不变）
{
  const { sessions, state, dispose, stop } = setup({ s1: [row('bg')] })
  sessions.push(call('c1', 'bash', { run_in_background: true }))
  sessions.push(registered('bg', 'c1'))
  const raw = state.snapshot
  checkTrue('放行后返回上游对象本身', state.getSnapshot() === raw)
  stop()
  dispose()
}

// 5. 同一版本内快照身份稳定
{
  const { sessions, state, dispose, stop } = setup({ s1: [row('fg')] })
  sessions.push(call('c1', 'bash'))
  sessions.push(registered('fg', 'c1'))
  checkTrue('同一版本内是同一个对象', state.getSnapshot() === state.getSnapshot())
  stop()
  dispose()
}

// 6. 上游 roster 变化会重新过滤
{
  const { sessions, state, dispose, stop } = setup({ s1: [] })
  sessions.push(call('c1', 'bash', { run_in_background: true }))
  sessions.push(registered('bg', 'c1'))
  state.setRows({ s1: [row('bg')] })
  check('上游加进来的后台行出现', ids(state), ['bg'])
  state.setRows({ s1: [row('fg')] })
  sessions.push(call('c2', 'bash'))
  sessions.push(registered('fg', 'c2'))
  check('换成前台行后被挡住', ids(state), undefined)
  stop()
  dispose()
}

// 7. 卸载：复原原方法、退订上游与事实
{
  const { state, clock, dispose, stop } = setup({ s1: [row('old')] })
  stop()
  dispose()
  check('卸载后定时器清掉', clock.pending(), 0)
  check('卸载后不再过滤', state.getSnapshot().rows.s1?.map(item => item.id), ['old'])
}

finish()
