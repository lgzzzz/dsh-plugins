/**
 * 整分钟定时器与页面恢复监听：对齐下一分钟、边界回调传入刷新后的时间、回调后重新对齐、
 * 卸载清理后不再回调也不重排、回调内同步 stop 不重排；页面 visible / focus 立即校准，
 * hidden 不触发，清理后移除监听，没有 document / window 的 SSR 环境安全降级。
 * 用假 `setTimeout` / `clearTimeout`、注入的假时钟与假事件源，不真等。
 *
 * 运行：`node test/minute-ticker.test.mjs`（或 pnpm test 跑全部）。
 */
import { startMinuteTicker, subscribeResumeRefresh } from '../src/minute-ticker.ts'
import { check, finish } from './helpers.mjs'

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

/** 假定时器表：id → { fn, delay }。 */
const timers = new Map()
/** 被清理的定时器 id。 */
const cleared = []
let nextId = 0

/** 假事件源：记录监听并手动派发事件。 */
function fakeEventSource(visibilityState = 'hidden') {
  const listeners = new Map()
  return {
    visibilityState,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(listener)
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener)
    },
    emit(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener({ type })
    },
    count(type) {
      return listeners.get(type)?.size ?? 0
    },
  }
}

try {
  globalThis.setTimeout = (fn, delay) => {
    const id = ++nextId
    timers.set(id, { fn, delay })
    return id
  }
  globalThis.clearTimeout = (id) => {
    cleared.push(id)
    timers.delete(id)
  }

  console.log('--- M① 启动对齐下一分钟，边界回调并重新对齐 ---')
  /** 2026-11-25（周三）11:59:30 UTC，距 12:00 还有 30 秒。 */
  let now = Date.UTC(2026, 10, 25, 11, 59, 30)
  const ticks = []
  const stop = startMinuteTicker((value) => ticks.push(value), () => now)
  check('启动时对齐下一分钟（30 秒）', [...timers.values()].map(timer => timer.delay), [30_000])

  const first = [...timers.entries()][0]
  now = Date.UTC(2026, 10, 25, 12, 0, 0)
  timers.delete(first[0])
  first[1].fn()
  check('边界回调收到刷新后的时间', ticks, [now])
  check('回调后重新对齐下一分钟', [...timers.values()].map(timer => timer.delay), [60_000])

  console.log('--- M② 连续两次边界：每次都重新对齐 ---')
  const second = [...timers.entries()][0]
  now = Date.UTC(2026, 10, 25, 12, 1, 0)
  timers.delete(second[0])
  second[1].fn()
  check('第二次回调', ticks, [Date.UTC(2026, 10, 25, 12, 0, 0), now])
  check('再次对齐下一分钟', [...timers.values()].map(timer => timer.delay), [60_000])

  console.log('--- M③ 卸载清理：当前定时器被清掉，迟到的回调不生效 ---')
  const third = [...timers.entries()][0]
  stop()
  check('清理当前定时器', cleared, [third[0]])
  check('停止后没有剩余定时器', timers.size, 0)
  // 模拟定时器已排队、清理后仍被调用（极端调度）：不得再回调或重排。
  third[1].fn()
  check('停止后不再回调、不再重排', [ticks.length, timers.size], [2, 0])
  stop()
  check('重复清理无副作用', cleared, [third[0]])

  console.log('--- M④ 整分钟时刻启动：对齐到下一分钟而不是立即触发 ---')
  now = Date.UTC(2026, 10, 25, 13, 0, 0)
  const secondTicks = []
  const stopSecond = startMinuteTicker((value) => secondTicks.push(value), () => now)
  check('整分钟启动延迟 60000', [...timers.values()].map(timer => timer.delay), [60_000])
  check('启动时不立即回调', secondTicks, [])
  stopSecond()

  console.log('--- M⑤ 回调内同步 stop：不得再重排 ---')
  now = Date.UTC(2026, 10, 25, 14, 0, 0)
  const callbackStopTicks = []
  let stopFromCallback = () => {}
  stopFromCallback = startMinuteTicker((value) => {
    callbackStopTicks.push(value)
    stopFromCallback()
  }, () => now)
  check('启动时排了一个定时器', timers.size, 1)
  const callbackStopEntry = [...timers.entries()][0]
  timers.delete(callbackStopEntry[0])
  now = Date.UTC(2026, 10, 25, 14, 1, 0)
  callbackStopEntry[1].fn()
  check('回调执行了一次', callbackStopTicks, [now])
  check('回调内 stop 后不再重排', timers.size, 0)
  stopFromCallback()

  console.log('--- M⑥ 页面恢复：visible / focus 立即校准，hidden 不触发，清理后移除监听 ---')
  const doc = fakeEventSource('hidden')
  const win = fakeEventSource()
  const resumed = []
  const stopResume = subscribeResumeRefresh(() => resumed.push('resume'), doc, win)
  check('挂上 visibilitychange 与 focus 监听', [doc.count('visibilitychange'), win.count('focus')], [1, 1])
  doc.emit('visibilitychange')
  check('hidden 不触发校准', resumed, [])
  doc.visibilityState = 'visible'
  doc.emit('visibilitychange')
  check('visible 触发一次校准', resumed, ['resume'])
  win.emit('focus')
  check('focus 触发一次校准', resumed, ['resume', 'resume'])
  stopResume()
  check('清理后移除两个监听', [doc.count('visibilitychange'), win.count('focus')], [0, 0])
  doc.emit('visibilitychange')
  win.emit('focus')
  check('清理后再触发也不回调', resumed, ['resume', 'resume'])
  stopResume()
  check('重复清理无副作用', [doc.count('visibilitychange'), win.count('focus')], [0, 0])

  console.log('--- M⑦ 没有 document / window（SSR）时安全降级 ---')
  const stopWithoutDom = subscribeResumeRefresh(() => {})
  check('返回清理函数且不抛错', typeof stopWithoutDom, 'function')
  stopWithoutDom()
} finally {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}

finish()
