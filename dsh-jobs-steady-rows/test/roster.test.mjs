/**
 * `src/roster.ts` 的行为测试：替身快照源 + 可推进的假时钟，覆盖「短命行不出现、满门槛自己叫醒、
 * 快照身份稳定、卸载复原」。
 */
import { installRosterGate } from '../src/roster.ts'
import { check, checkTrue, fakeClock, finish } from './helpers.mjs'

const HOLD = 3_000

/**
 * 上游快照源替身：`getSnapshot` 返回身份稳定的对象，`emit` 模拟一次上游推送。
 * @param {Record<string, Array<{ id: string, status: string }>>} rows 初始 roster
 */
function fakeState(rows) {
  const listeners = new Set()
  const state = {
    snapshot: { rows, observed: {} },
    getSnapshot() { return state.snapshot },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** 模拟上游推来一份新 roster 并通知。 */
    emit(nextRows) {
      state.snapshot = { rows: nextRows, observed: {} }
      for (const listener of [...listeners]) listener()
    },
    /** 当前上游订阅数。 */
    upstreamListeners() { return listeners.size },
  }
  return state
}

// 1. 短命行不出现；满门槛后自行叫醒订阅者（只叫一次）
{
  const state = fakeState({ s1: [{ id: 'a', status: 'running' }] })
  const clock = fakeClock()
  const dispose = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  let notifications = 0
  const stop = state.subscribe(() => { notifications += 1 })

  check('刚出现：不在快照里', state.getSnapshot().rows.s1, undefined)
  check('刚出现：留着一个定时器等它到期', clock.pending(), 1)
  clock.advance(HOLD - 1)
  check('差 1 毫秒：仍不出现', state.getSnapshot().rows.s1, undefined)
  check('差 1 毫秒：没有打扰订阅者', notifications, 0)
  clock.advance(1)
  check('满门槛：出现', state.getSnapshot().rows.s1.map(row => row.id), ['a'])
  check('满门槛：只叫醒一次', notifications, 1)
  check('满门槛：定时器用完就清掉', clock.pending(), 0)

  stop()
  dispose()
}

// 2. 已结束的行立即出现，不留定时器
{
  const state = fakeState({ s1: [{ id: 'a', status: 'completed' }] })
  const clock = fakeClock()
  const dispose = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  check('已结束：立即在快照里', state.getSnapshot().rows.s1.map(row => row.id), ['a'])
  check('已结束：不留定时器', clock.pending(), 0)
  dispose()
}

// 3. 同一版本内快照身份稳定
{
  const state = fakeState({ s1: [{ id: 'a', status: 'running' }, { id: 'b', status: 'completed' }] })
  const clock = fakeClock()
  const dispose = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  const first = state.getSnapshot()
  const second = state.getSnapshot()
  checkTrue('同一版本内两次读取是同一个对象', first === second)
  check('只剩已结束的那一行', first.rows.s1.map(row => row.id), ['b'])
  dispose()
}

// 4. 上游推新 roster：通知订阅者，新行照常过门
{
  const state = fakeState({ s1: [{ id: 'a', status: 'running' }] })
  const clock = fakeClock()
  const dispose = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  let notifications = 0
  const stop = state.subscribe(() => { notifications += 1 })
  state.emit({ s1: [{ id: 'a', status: 'completed' }] })
  check('上游推送：订阅者被叫到一次', notifications, 1)
  check('上游推送：已结束的行出现', state.getSnapshot().rows.s1.map(row => row.id), ['a'])
  check('上游推送：门住的定时器被撤掉', clock.pending(), 0)
  stop()
  dispose()
}

// 5. 卸载：复原原方法、退订上游、清定时器
{
  const state = fakeState({ s1: [{ id: 'a', status: 'running' }] })
  const clock = fakeClock()
  const originalGet = state.getSnapshot
  const originalSubscribe = state.subscribe
  const dispose = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  const stop = state.subscribe(() => {})
  checkTrue('装上后换成了包装实现', state.getSnapshot !== originalGet)
  check('上游被订阅一次', state.upstreamListeners(), 1)
  dispose()
  stop()
  checkTrue('卸载后 getSnapshot 复原', state.getSnapshot === originalGet)
  checkTrue('卸载后 subscribe 复原', state.subscribe === originalSubscribe)
  check('卸载后退订上游', state.upstreamListeners(), 0)
  check('卸载后清掉定时器', clock.pending(), 0)
}

// 6. 重复安装被忽略：第一次的卸载仍然复原
{
  const state = fakeState({ s1: [{ id: 'a', status: 'completed' }] })
  const clock = fakeClock()
  const originalGet = state.getSnapshot
  const disposeFirst = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  const disposeSecond = installRosterGate(state, { holdMs: HOLD, now: clock.now, schedule: clock.schedule })
  disposeSecond()
  checkTrue('第二次安装没有把包装套两层', state.getSnapshot !== originalGet)
  disposeFirst()
  checkTrue('第一次卸载后复原', state.getSnapshot === originalGet)
}

finish()
