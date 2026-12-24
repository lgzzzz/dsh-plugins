/**
 * 宿主处理器的行为：三类通知各自的 decide、queued/resuming 不动、同一帧不重复 decide、
 * decide 失败退避重试、watch 流结束/抛错重开、dispose 清理。
 *
 * 运行：`node test/handler.test.mjs`（或 `npm test` 跑全部）。
 */
import assert from 'node:assert/strict'
import { planDecision, watchAutoResume } from '../src/handler.ts'

/** 等所有微任务与异步迭代器跑完。 */
const flush = () => new Promise(resolve => setImmediate(resolve))

/** 挂起直到 watch 的 signal 被中止；dispose 后让 for-await 退出。 */
const waitAbort = signal => new Promise((resolve) => {
  if (signal.aborted) resolve()
  else signal.addEventListener('abort', resolve, { once: true })
})

/** 手动推进的定时器：记下每次 setTimeout 的延迟，fireNext 触发最早的一个。 */
function createTimers() {
  let nextId = 1
  const pending = new Map()
  const api = {
    setTimeout(callback, ms) {
      const id = nextId++
      pending.set(id, { callback, ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
  }
  return {
    api,
    delays: () => [...pending.values()].map(task => task.ms),
    count: () => pending.size,
    fireNext() {
      const first = pending.entries().next().value
      if (first === undefined) throw new Error('没有可触发的定时器')
      const [id, task] = first
      pending.delete(id)
      task.callback()
    },
  }
}

/** 收集 info/warn 日志。 */
function createLogger() {
  return {
    infoCalls: [],
    warnCalls: [],
    info(...args) { this.infoCalls.push(args) },
    warn(...args) { this.warnCalls.push(args) },
  }
}

// ---------------------------------------------------------------------------
// planDecision：纯函数，三类状态与等待状态
// ---------------------------------------------------------------------------
{
  const view = {
    previousRun: 'unsettled',
    selectionLimit: 10,
    items: [
      { sessionId: 'awaiting', status: 'awaiting-decision' },
      { sessionId: 'queued', status: 'queued' },
      { sessionId: 'resuming', status: 'resuming' },
      { sessionId: 'resumed', status: 'resumed' },
      { sessionId: 'failed', status: 'failed' },
    ],
    earlierRuns: [{ runId: 'run-1' }, { runId: 'run-2' }],
  }
  const frozen = JSON.stringify(view)
  assert.deepEqual(planDecision(view), {
    resume: ['awaiting'],
    dismiss: ['resumed', 'failed'],
    acknowledge: ['run-1', 'run-2'],
  }, 'awaiting-decision→resume；当前 run 的 resumed/failed→dismiss；earlierRuns→acknowledge；queued/resuming 不动')
  assert.equal(JSON.stringify(view), frozen, 'planDecision 不修改 view')
  assert.equal(planDecision({
    items: [{ sessionId: 'q', status: 'queued' }, { sessionId: 'r', status: 'resuming' }],
    earlierRuns: [],
  }), undefined, '只有 queued/resuming 时不产生决定')
  assert.equal(planDecision({ items: [], earlierRuns: [] }), undefined, '空 view 不产生决定')
}

// ---------------------------------------------------------------------------
// 三类通知在一帧里一次性处理
// ---------------------------------------------------------------------------
{
  const view = {
    previousRun: 'settled',
    selectionLimit: 10,
    items: [
      { sessionId: 'a', status: 'awaiting-decision' },
      { sessionId: 'b', status: 'queued' },
      { sessionId: 'c', status: 'resuming' },
      { sessionId: 'd', status: 'resumed' },
      { sessionId: 'e', status: 'failed' },
    ],
    earlierRuns: [{ runId: 'r1' }, { runId: 'r2' }],
  }
  const decisions = []
  const logs = createLogger()
  const timers = createTimers()
  const service = {
    watch: signal => (async function* () { yield view; await waitAbort(signal) })(),
    decide: decision => decisions.push(decision),
  }
  const handle = watchAutoResume(service, {
    logger: logs,
    timers: timers.api,
    retryBaseMs: 10,
    retryMaxMs: 40,
  })
  await flush()
  assert.equal(decisions.length, 1, '一帧只发一次 decide')
  assert.deepEqual(decisions[0], {
    resume: ['a'],
    dismiss: ['d', 'e'],
    acknowledge: ['r1', 'r2'],
  }, '三类列表合并进同一次官方 decide；queued/resuming 不在任何列表里')
  assert.equal(logs.infoCalls.length, 1, '成功处理记一条 info 日志')
  assert.equal(logs.warnCalls.length, 0)
  handle.dispose()
  await handle.done
}

// ---------------------------------------------------------------------------
// 重复帧幂等；等状态变化后才发下一份决定
// ---------------------------------------------------------------------------
{
  const v1 = {
    items: [
      { sessionId: 'a', status: 'awaiting-decision' },
      { sessionId: 'c', status: 'resumed' },
    ],
    earlierRuns: [{ runId: 'r1' }],
  }
  const frames = [
    v1,
    structuredClone(v1), // 同一组 id 再来一帧：不能再 decide（否则决定→publish→同一帧 会循环）
    { items: [{ sessionId: 'a', status: 'queued' }], earlierRuns: [] },
    { items: [{ sessionId: 'a', status: 'resumed' }], earlierRuns: [] },
  ]
  const decisions = []
  const logs = createLogger()
  const service = {
    watch: signal => (async function* () {
      for (const frame of frames) yield frame
      await waitAbort(signal)
    })(),
    decide: decision => decisions.push(decision),
  }
  const handle = watchAutoResume(service, { logger: logs, timers: createTimers().api })
  await flush()
  assert.equal(decisions.length, 2, '重复帧只发一次，状态变化后的新通知才再发')
  assert.deepEqual(decisions[0], { resume: ['a'], dismiss: ['c'], acknowledge: ['r1'] })
  assert.deepEqual(decisions[1], { resume: [], dismiss: ['a'], acknowledge: [] }, 'a 已落定为 resumed 后 dismiss 掉报告')
  assert.equal(logs.infoCalls.length, 2)
  handle.dispose()
  await handle.done
}

// ---------------------------------------------------------------------------
// 只有 queued/resuming 或空 view 时不 decide
// ---------------------------------------------------------------------------
{
  const frames = [
    { items: [{ sessionId: 'q', status: 'queued' }, { sessionId: 'r', status: 'resuming' }], earlierRuns: [] },
    { items: [], earlierRuns: [] },
  ]
  const decisions = []
  const service = {
    watch: signal => (async function* () {
      for (const frame of frames) yield frame
      await waitAbort(signal)
    })(),
    decide: decision => decisions.push(decision),
  }
  const handle = watchAutoResume(service, { logger: createLogger(), timers: createTimers().api })
  await flush()
  assert.equal(decisions.length, 0, '等待中的会话与空 view 不触发 decide')
  handle.dispose()
  await handle.done
}

// ---------------------------------------------------------------------------
// decide 失败：按指数退避重试直到成功；同一份决定不丢
// ---------------------------------------------------------------------------
{
  const view = { items: [{ sessionId: 'a', status: 'awaiting-decision' }], earlierRuns: [] }
  const calls = []
  let failuresLeft = 3
  const logs = createLogger()
  const timers = createTimers()
  const service = {
    watch: signal => (async function* () { yield view; await waitAbort(signal) })(),
    decide(decision) {
      calls.push(decision)
      if (failuresLeft-- > 0) throw new Error('decide exploded')
    },
  }
  const handle = watchAutoResume(service, {
    logger: logs,
    timers: timers.api,
    retryBaseMs: 10,
    retryMaxMs: 40,
  })
  await flush()
  assert.equal(calls.length, 1)
  assert.deepEqual(timers.delays(), [10], '第一次失败后等 10ms')
  assert.equal(logs.warnCalls.length, 1)
  assert.match(String(logs.warnCalls[0][0]), /decide failed/)
  timers.fireNext()
  assert.equal(calls.length, 2)
  assert.deepEqual(timers.delays(), [20], '第二次失败后等 20ms')
  timers.fireNext()
  assert.equal(calls.length, 3)
  assert.deepEqual(timers.delays(), [40], '第三次失败后等 40ms（封顶）')
  timers.fireNext()
  assert.equal(calls.length, 4)
  assert.equal(timers.count(), 0, '成功后不再安排重试')
  assert.equal(logs.infoCalls.length, 1, '重试成功记一条 info')
  assert.deepEqual(calls[3], calls[0], '每次重试发的是同一份决定')
  handle.dispose()
  await handle.done
}

// ---------------------------------------------------------------------------
// dispose：中止 watch、清掉待执行的重试定时器、不再 decide；重复调用安全
// ---------------------------------------------------------------------------
{
  const view = { items: [{ sessionId: 'a', status: 'awaiting-decision' }], earlierRuns: [] }
  let attempts = 0
  let signal
  const timers = createTimers()
  const service = {
    watch(s) {
      signal = s
      return (async function* () { yield view; await waitAbort(s) })()
    },
    decide() {
      attempts += 1
      throw new Error('decide exploded')
    },
  }
  const handle = watchAutoResume(service, {
    logger: createLogger(),
    timers: timers.api,
    retryBaseMs: 10,
    retryMaxMs: 40,
  })
  await flush()
  assert.equal(attempts, 1)
  assert.equal(timers.count(), 1, '失败后有一个待执行的重试定时器')
  assert.equal(signal.aborted, false)
  handle.dispose()
  assert.equal(signal.aborted, true, 'dispose 中止 watch 流')
  assert.equal(timers.count(), 0, 'dispose 清掉待执行的重试定时器')
  await handle.done
  assert.equal(attempts, 1, 'dispose 之后不再 decide')
  handle.dispose()
  handle.dispose()
  assert.equal(attempts, 1, '重复 dispose 安全')
}

// ---------------------------------------------------------------------------
// 流结束时退避重开；dispose 唤醒等待并清掉定时器
// ---------------------------------------------------------------------------
{
  let watches = 0
  let decisions = 0
  const timers = createTimers()
  const logs = createLogger()
  const view = { items: [{ sessionId: 'a', status: 'awaiting-decision' }], earlierRuns: [] }
  const service = {
    watch(signal) {
      watches += 1
      if (watches === 1) {
        return (async function* () { yield view; throw new Error('stream broke') })()
      }
      return (async function* () { await waitAbort(signal) })()
    },
    decide() { decisions += 1 },
  }
  const handle = watchAutoResume(service, {
    logger: logs,
    timers: timers.api,
    retryBaseMs: 10,
    retryMaxMs: 40,
  })
  await flush()
  assert.equal(watches, 1)
  assert.equal(decisions, 1, '抛错前的帧仍被处理')
  assert.deepEqual(timers.delays(), [10], '流抛错后等 10ms 再重开')
  assert.equal(logs.warnCalls.length, 1)
  assert.match(String(logs.warnCalls[0][0]), /view stream stopped/)
  timers.fireNext()
  await flush()
  assert.equal(watches, 2, '退避后重新调用 watch')
  handle.dispose()
  await handle.done
}

// 流正常结束也重开；在等待期间 dispose 能唤醒并退出
{
  const timers = createTimers()
  let watches = 0
  const service = {
    watch() {
      watches += 1
      return (async function* () { /* 立刻结束 */ })()
    },
    decide() {},
  }
  const handle = watchAutoResume(service, {
    logger: createLogger(),
    timers: timers.api,
    retryBaseMs: 10,
    retryMaxMs: 40,
  })
  await flush()
  assert.equal(watches, 1)
  assert.equal(timers.count(), 1)
  handle.dispose()
  assert.equal(timers.count(), 0)
  await handle.done
  assert.equal(watches, 1, 'dispose 后不再重开 watch')
}

// ---------------------------------------------------------------------------
// 整个 view 被清空：只用本独立插件（不加载 card-off），假服务按官方公开语义更新状态
// ---------------------------------------------------------------------------
{
  let state = {
    items: [
      { sessionId: 'a', status: 'awaiting-decision' },
      { sessionId: 'b', status: 'resumed' },
      { sessionId: 'c', status: 'failed' },
    ],
    earlierRuns: [{ runId: 'old' }],
  }
  const frames = []
  let waiting
  const publish = () => {
    const frame = structuredClone(state)
    if (waiting !== undefined) {
      const resolve = waiting
      waiting = undefined
      resolve(frame)
    } else {
      frames.push(frame)
    }
  }
  const service = {
    watch(signal) {
      return (async function* () {
        publish() // 初次打开就给出当前 view（此时 frames 为空，进入队列）
        while (!signal.aborted) {
          const frame = frames.length > 0
            ? frames.shift()
            : await new Promise((resolve) => {
              const onAbort = () => { waiting = undefined; resolve(undefined) }
              signal.addEventListener('abort', onAbort, { once: true })
              waiting = (next) => { signal.removeEventListener('abort', onAbort); resolve(next) }
            })
          if (frame === undefined || signal.aborted) return
          yield frame
        }
      })()
    },
    decide(decision) {
      // 按官方 SessionAutoResume.decide 的公开语义更新内存中的 view 并发布下一帧。
      const resume = new Set(decision.resume)
      state.items = state.items.map(item => (
        resume.has(item.sessionId) && item.status === 'awaiting-decision'
          ? { ...item, status: 'queued' }
          : item
      ))
      const dismiss = new Set(decision.dismiss)
      state.items = state.items.filter(item => !(
        dismiss.has(item.sessionId) && (item.status === 'resumed' || item.status === 'failed')
      ))
      const acknowledge = new Set(decision.acknowledge ?? [])
      state.earlierRuns = state.earlierRuns.filter(run => !acknowledge.has(run.runId))
      publish()
    },
  }
  const handle = watchAutoResume(service, { logger: createLogger(), timers: createTimers().api })
  await flush()
  assert.deepEqual(state.items, [{ sessionId: 'a', status: 'queued' }], 'awaiting→queued；resumed/failed 从当前 run 报告移除')
  assert.deepEqual(state.earlierRuns, [], 'earlierRuns 被 acknowledge 删除')

  // 官方续跑落定后的下一帧：a 变成 resumed → handler dismiss，view 彻底为空。
  state.items = [{ sessionId: 'a', status: 'resumed' }]
  publish()
  await flush()
  assert.deepEqual(state.items, [], '当前 run 的 settled 项被 dismiss，view 的 items 为空')
  assert.deepEqual(state.earlierRuns, [], 'view 的 earlierRuns 为空')
  handle.dispose()
  await handle.done
}

console.log('handler checks passed')
