/**
 * 宿主侧 `ui-chat.performanceUsage='detailed'` 锁定：纯函数判定、初始回写、事件回写、
 * 冲突重试、失败收敛、清理，以及与 turn-process-control 三字段锁的并存。
 *
 * 用假 settings / 假 ctx 注入，定时器用真实 setTimeout 轮询等待（保持同包其他测试的
 * check 断言风格）。`settings/document-updated` 事件由假 settings 派发给已注册监听。
 */
import {
  EVENT_DEBOUNCE_MS,
  FORCED,
  MAX_RETRIES,
  NS,
  RETRY_BACKOFF_MS,
  installSettingsLock,
  needsForcedWrite,
} from '../settings-lock.ts'
import { check, checkTrue, finish } from './helpers.mjs'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function waitFor(predicate, timeout = 1200) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) return false
    await sleep(5)
  }
  return true
}

/** 替换 console.warn 收集文本，跑完异步流程后恢复。 */
async function captureAsyncWarnings(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    await run(warnings)
  } finally {
    console.warn = original
  }
  return warnings
}

/** 假设置服务：describe 返回单条 ui-chat 描述符；update 可按测试定制。 */
function makeSettings(initialValue, { revision = 1, customUpdate } = {}) {
  const listeners = new Set()
  const settings = {
    calls: [],
    value: { ...initialValue },
    revision,
    listeners,
    describe() {
      return [{ ns: NS, value: settings.value, revision: settings.revision }]
    },
    emit(ns, revision) {
      for (const listener of [...listeners]) listener(ns, revision)
    },
    async update(ns, patch, expectedRevision) {
      settings.calls.push({ ns, patch, expectedRevision })
      if (customUpdate !== undefined) {
        return customUpdate(settings, { ns, patch, expectedRevision, call: settings.calls.length })
      }
      settings.value = { ...settings.value, ...patch }
      settings.revision += 1
      settings.emit(ns, settings.revision)
    },
  }
  return settings
}

/** 假 ctx + 假 scope：记录 inject 依赖、effect 注册的清理器与事件监听。 */
function makeFakeCtx(settings) {
  const disposers = []
  let listener = null
  const scope = {
    settings,
    effect(execute, label) {
      const dispose = execute()
      disposers.push({ dispose, label })
      return dispose
    },
    on(event, fn) {
      listener = fn
      settings.listeners.add(fn)
      return () => {
        if (listener === fn) listener = null
        settings.listeners.delete(fn)
      }
    },
  }
  const ctx = {
    injected: null,
    inject(deps, callback) {
      ctx.injected = deps
      callback(scope)
    },
  }
  return {
    ctx,
    scope,
    disposers,
    dispose() {
      for (const item of disposers.splice(0)) item.dispose?.()
    },
  }
}

const MISMATCH = {
  performanceUsage: 'compact',
  transcriptView: 'standard',
  collapseTiming: 'completion',
  foldedReplies: 'final',
  linkOpening: 'new-tab',
}

const matches = (value) => value.performanceUsage === FORCED.performanceUsage

console.log('--- H1 常量与 needsForcedWrite 纯函数 ---')
{
  check('命名空间是 ui-chat', NS, 'ui-chat')
  check('固定值只有 performanceUsage', FORCED, { performanceUsage: 'detailed' })
  check('重试上限', MAX_RETRIES, 3)
  check('事件去抖', EVENT_DEBOUNCE_MS, 25)
  check('冲突退避', RETRY_BACKOFF_MS, 50)
  check('完全匹配不需要写', needsForcedWrite({ ...FORCED }), false)
  check('带其他字段的匹配不需要写', needsForcedWrite({ ...FORCED, linkOpening: 'sidebar', transcriptView: 'standard' }), false)
  check('performanceUsage compact 需要写', needsForcedWrite({ ...FORCED, performanceUsage: 'compact' }), true)
  check('performanceUsage 非法值需要写', needsForcedWrite({ ...FORCED, performanceUsage: 'verbose' }), true)
  check('缺失 performanceUsage 需要写', needsForcedWrite({ transcriptView: 'detailed' }), true)
  check('null 需要写', needsForcedWrite(null), true)
  check('undefined 需要写', needsForcedWrite(undefined), true)
  check('非对象需要写', needsForcedWrite('ui-chat'), true)
}

console.log('--- H2 安装：延迟初始检查、只 merge 写 performanceUsage 且带 revision、保留其它字段 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, { revision: 7 })
  const harness = makeFakeCtx(settings)

  installSettingsLock(harness.ctx)
  check('inject 请求 settings', harness.ctx.injected, ['settings'])
  check('通过 effect 注册清理器', harness.disposers.length, 1)
  check('初始检查延迟到当前任务之后', settings.calls.length, 0)

  await waitFor(() => settings.calls.length >= 1)
  check('写了一次', settings.calls.length, 1)
  const call = settings.calls[0]
  check('写入命名空间 ui-chat', call.ns, NS)
  check('update 只是 performanceUsage 合并写（不是 replace 整份）', call.patch, FORCED)
  check('patch 只有 performanceUsage 这一个键', Object.keys(call.patch), ['performanceUsage'])
  check('带上 describe 读到的 revision', call.expectedRevision, 7)
  check('performanceUsage 已回写为 detailed', settings.value.performanceUsage, 'detailed')
  check('保留 transcriptView', settings.value.transcriptView, 'standard')
  check('保留 collapseTiming', settings.value.collapseTiming, 'completion')
  check('保留 foldedReplies', settings.value.foldedReplies, 'final')
  check('保留 linkOpening', settings.value.linkOpening, 'new-tab')

  // 真实 settings.update 成功后也会发 document-updated；值已匹配，不能再写。
  await sleep(100)
  check('写入触发的事件不再引发第二次写入', settings.calls.length, 1)
  check('全程无告警', warnings.length, 0)
  harness.dispose()
})

console.log('--- H3 已匹配：不写 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings({ ...FORCED, transcriptView: 'standard', linkOpening: 'sidebar' }, { revision: 3 })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await sleep(90)
  check('performanceUsage 已匹配不写', settings.calls.length, 0)
  check('无告警', warnings.length, 0)
  harness.dispose()
})

console.log('--- H4 document-updated：其它命名空间忽略、ui-chat 再写、连续事件合并 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings({ ...FORCED }, { revision: 3 })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await sleep(70)
  check('初始已匹配不写', settings.calls.length, 0)

  // 外部（设置页 / 另一标签页 / 配置重载）改了 performanceUsage，revision 推进。
  settings.value = { ...settings.value, performanceUsage: 'compact' }
  settings.revision = 8
  settings.emit(NS, 8)
  await waitFor(() => settings.calls.length >= 1)
  check('事件触发回写', settings.calls.length, 1)
  check('使用事件后的最新 revision', settings.calls[0].expectedRevision, 8)
  check('回写 FORCED', settings.calls[0].patch, FORCED)
  check('值被改回 detailed', matches(settings.value), true)

  // 其它命名空间的 document-updated 不影响。
  settings.value = { ...settings.value, performanceUsage: 'compact' }
  settings.revision = 9
  settings.emit('ui-other', 9)
  await sleep(90)
  check('其它命名空间事件被忽略', settings.calls.length, 1)

  settings.emit(NS, 9)
  await waitFor(() => settings.calls.length >= 2)
  check('ui-chat 事件重新回写', settings.calls.length, 2)
  check('第二次用 revision 9', settings.calls[1].expectedRevision, 9)
  check('值再次固定', matches(settings.value), true)

  // 连续多个事件（去抖合并）只触发一次写入。
  settings.value = { ...settings.value, performanceUsage: 'compact' }
  settings.revision = 10
  for (let i = 0; i < 6; i += 1) settings.emit(NS, 10)
  await waitFor(() => settings.calls.length >= 3)
  await sleep(90)
  check('连续事件合并成一次写入', settings.calls.length, 3)
  check('值固定', matches(settings.value), true)
  check('无告警', warnings.length, 0)
  harness.dispose()
})

console.log('--- H5 冲突重试：SETTINGS_CONFLICT 重新 describe 取最新 revision 后成功 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, {
    revision: 5,
    customUpdate(state, { patch, expectedRevision, call }) {
      if (call === 1) {
        state.revision = 6 // 另一个写入者（例如 turn-process-control）推进了 revision
        throw Object.assign(new Error(`revision ${expectedRevision} is stale; actual 6`), {
          code: 'SETTINGS_CONFLICT',
          expected: expectedRevision,
          actual: 6,
        })
      }
      state.value = { ...state.value, ...patch }
      state.revision += 1
    },
  })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await waitFor(() => settings.calls.length >= 2)
  check('冲突后重试一次', settings.calls.length, 2)
  check('第一次用旧 revision', settings.calls[0].expectedRevision, 5)
  check('重试重新 describe 拿到新 revision', settings.calls[1].expectedRevision, 6)
  check('重试使用同一份 FORCED', settings.calls[1].patch, FORCED)
  check('最终回写成功', matches(settings.value), true)
  check('重试成功不告警', warnings.length, 0)
  harness.dispose()

  // 仅 message 里带 revision 过期信息的错误同样按冲突重试。
  let attempts = 0
  const stale = makeSettings(MISMATCH, {
    revision: 11,
    customUpdate(state, { patch }) {
      attempts += 1
      if (attempts === 1) throw new Error('revision is stale, please re-read the document')
      state.value = { ...state.value, ...patch }
      state.revision += 1
    },
  })
  const harness2 = makeFakeCtx(stale)
  installSettingsLock(harness2.ctx)
  await waitFor(() => stale.calls.length >= 2)
  await sleep(60)
  check('revision 过期消息也重试', stale.calls.length, 2)
  check('重试后带最新 revision', stale.calls[1].expectedRevision, 11)
  check('过期消息重试成功', matches(stale.value), true)
  harness2.dispose()
})

console.log('--- H6 冲突重试上限：耗尽只告警一次；事件重置预算；dispose 后不再写 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, {
    revision: 1,
    customUpdate() {
      throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
    },
  })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await waitFor(() => settings.calls.length >= 1 + MAX_RETRIES)
  await sleep(100)
  check('首次 + 重试达到上限', settings.calls.length, 1 + MAX_RETRIES)
  check('耗尽只告警一次', warnings.length, 1)
  checkTrue('告警带插件前缀', warnings[0].startsWith('[dsh-performance-context-usage]') === true)

  // 后续 document-updated 重置重试预算。
  settings.emit(NS, 99)
  await waitFor(() => settings.calls.length >= 2 * (1 + MAX_RETRIES))
  await sleep(100)
  check('新事件后重置预算再试一轮', settings.calls.length, 2 * (1 + MAX_RETRIES))

  const beforeDispose = settings.calls.length
  harness.dispose()
  settings.emit(NS, 100)
  await sleep(140)
  check('dispose 后事件不再写入', settings.calls.length, beforeDispose)
})

console.log('--- H7 不可恢复错误：只告警一次、不循环、无未处理 rejection ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, {
    customUpdate() {
      throw new Error('schema rejected the patch')
    },
  })
  const harness = makeFakeCtx(settings)
  let unhandled = 0
  const onUnhandled = () => { unhandled += 1 }
  process.on('unhandledRejection', onUnhandled)
  try {
    installSettingsLock(harness.ctx)
    await waitFor(() => settings.calls.length >= 1)
    await sleep(180)
    check('不可恢复错误只写一次', settings.calls.length, 1)
    check('只告警一次', warnings.length, 1)
    checkTrue('告警带插件前缀', warnings[0].startsWith('[dsh-performance-context-usage]') === true)
    check('没有未处理 rejection', unhandled, 0)
    await sleep(20)
    check('等待后仍未再写', settings.calls.length, 1)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    harness.dispose()
  }
})

console.log('--- H8 写入“成功”但读回仍未生效：不自激循环，外部 revision 推进后再试 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, {
    revision: 2,
    customUpdate(state) {
      // 模拟上游接受写入并发事件，但归一化后的值仍是旧的（或读延迟）。
      state.revision += 1
      state.emit(NS, state.revision)
    },
  })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await waitFor(() => settings.calls.length >= 1)
  await sleep(200)
  check('写入未生效时不反复重写', settings.calls.length, 1)
  check('只告警一次', warnings.length, 1)
  checkTrue('告警带前缀', warnings[0].startsWith('[dsh-performance-context-usage]') === true)

  // 外部再次变更（revision 推进）后允许重试。
  settings.revision += 1
  settings.emit(NS, settings.revision)
  await waitFor(() => settings.calls.length >= 2)
  check('外部变更后重新尝试', settings.calls.length, 2)
  harness.dispose()
})

console.log('--- H8b 写入期间的并发外部改写：按新 revision 重试；持续被改写时预算耗尽停止 ---')
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, {
    revision: 20,
    customUpdate(state, { patch, call }) {
      state.value = { ...state.value, ...patch }
      state.revision += 1
      state.emit(NS, state.revision)
      if (call === 1) {
        // 模拟写入刚落地、验证还没跑时，另一入口把 performanceUsage 改成另一个非法值。
        state.value = { ...state.value, performanceUsage: 'verbose' }
        state.revision += 1
      }
    },
  })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await waitFor(() => settings.calls.length >= 2)
  await sleep(80)
  check('并发改写后按新 revision 重试', settings.calls.length, 2)
  check('第二次用并发改写后的 revision', settings.calls[1].expectedRevision, 22)
  check('最终回写为固定值', matches(settings.value), true)
  check('并发改写重试成功不告警', warnings.length, 0)
  harness.dispose()
})
await captureAsyncWarnings(async (warnings) => {
  const settings = makeSettings(MISMATCH, {
    revision: 30,
    customUpdate(state, { patch, call }) {
      state.value = { ...state.value, ...patch }
      state.revision += 1
      state.emit(NS, state.revision)
      // 每次写入后都立刻被外部改成另一个不等于本次写入前读到的值：
      // 重试预算必须封顶，不能无限写。
      state.value = { ...state.value, performanceUsage: call % 2 === 1 ? 'verbose' : 'compact' }
      state.revision += 1
    },
  })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await waitFor(() => settings.calls.length >= 1 + MAX_RETRIES)
  await sleep(200)
  check('持续并发改写仍受重试上限约束', settings.calls.length, 1 + MAX_RETRIES)
  check('预算耗尽只告警一次', warnings.length, 1)
  checkTrue('告警带插件前缀', warnings[0].startsWith('[dsh-performance-context-usage]') === true)
  harness.dispose()
})

console.log('--- H9 描述符暂时不存在：不报错，后续事件重试 ---')
await captureAsyncWarnings(async (warnings) => {
  let descriptors = []
  let value = { ...MISMATCH }
  let revision = 4
  const calls = []
  const listeners = new Set()
  const settings = {
    describe() {
      return descriptors
    },
    async update(ns, patch, expectedRevision) {
      calls.push({ ns, patch, expectedRevision })
      value = { ...value, ...patch }
      revision += 1
    },
    listeners,
    emit(ns, nextRevision) {
      for (const listener of [...listeners]) listener(ns, nextRevision)
    },
  }
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await sleep(90)
  check('没有描述符时不写', calls.length, 0)
  check('没有描述符时不告警', warnings.length, 0)

  descriptors = [{ ns: NS, value, revision }]
  settings.emit(NS, revision)
  await waitFor(() => calls.length >= 1)
  check('后续事件重试写入', calls.length, 1)
  check('使用重新读到的 revision', calls[0].expectedRevision, 4)
  harness.dispose()
})

console.log('--- H10 dispose：取消初始定时器与冲突重试定时器 ---')
{
  const settings = makeSettings(MISMATCH, { revision: 1 })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  harness.dispose()
  await sleep(90)
  check('初始检查前 dispose 不写', settings.calls.length, 0)
}
{
  const settings = makeSettings(MISMATCH, {
    revision: 1,
    customUpdate() {
      throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
    },
  })
  const harness = makeFakeCtx(settings)
  installSettingsLock(harness.ctx)
  await waitFor(() => settings.calls.length >= 1)
  harness.dispose()
  await sleep(180)
  check('冲突重试定时器被取消', settings.calls.length, 1)
}

console.log('--- H11 与 turn-process-control 三字段锁并存：各自只写自己的字段并收敛 ---')
{
  /**
   * 模拟 turn-process-control 的宿主锁：只提交 transcriptView / collapseTiming /
   * foldedReplies 三项，revision 冲突时退避重试。不 import 该插件的代码。
   */
  const PEER = {
    transcriptView: 'detailed',
    collapseTiming: 'next-input',
    foldedReplies: 'all',
  }
  const peerMatches = (value) =>
    value.transcriptView === PEER.transcriptView
    && value.collapseTiming === PEER.collapseTiming
    && value.foldedReplies === PEER.foldedReplies

  function installPeerLock(settings) {
    let disposed = false
    let timer
    let queued = false
    const schedule = (delay) => {
      if (disposed || queued) return
      queued = true
      timer = setTimeout(() => {
        queued = false
        timer = undefined
        void pass()
      }, delay)
    }
    const pass = async () => {
      if (disposed) return
      const descriptor = settings.describe().find((item) => item.ns === NS)
      if (descriptor === undefined) return
      if (peerMatches(descriptor.value)) return
      try {
        await settings.update(NS, { ...PEER }, descriptor.revision)
      } catch (error) {
        if (disposed) return
        if (error?.code === 'SETTINGS_CONFLICT' || /conflict|revision|stale/i.test(String(error?.message))) {
          schedule(50)
        }
      }
    }
    const listener = (ns) => {
      if (ns === NS) schedule(25)
    }
    settings.listeners.add(listener)
    schedule(0)
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      settings.listeners.delete(listener)
    }
  }

  await captureAsyncWarnings(async (warnings) => {
    const settings = makeSettings({
      performanceUsage: 'compact',
      transcriptView: 'standard',
      collapseTiming: 'completion',
      foldedReplies: 'final',
      linkOpening: 'new-tab',
      other: 'keep-me',
    }, { revision: 41 })
    const harness = makeFakeCtx(settings)
    installSettingsLock(harness.ctx)
    const disposePeer = installPeerLock(settings)

    await waitFor(() => matches(settings.value) && peerMatches(settings.value))
    check('两把锁都收敛到固定值', [
      settings.value.performanceUsage,
      settings.value.transcriptView,
      settings.value.collapseTiming,
      settings.value.foldedReplies,
    ], ['detailed', 'detailed', 'next-input', 'all'])
    check('其它字段保持', [settings.value.linkOpening, settings.value.other], ['new-tab', 'keep-me'])
    checkTrue('我们的 update 只提交 performanceUsage',
      settings.calls.some((call) => Object.keys(call.patch).length === 1 && call.patch.performanceUsage === 'detailed'))
    checkTrue('对端 update 只提交三项',
      settings.calls.some((call) => Object.keys(call.patch).sort().join(',') === 'collapseTiming,foldedReplies,transcriptView'))

    const settledCalls = settings.calls.length
    await sleep(200)
    check('收敛后不再互相触发写入', settings.calls.length, settledCalls)
    check('并存收敛无告警', warnings.length, 0)

    // 同时从外部改两项：双方各自回写、revision 冲突后重试，最终同时固定。
    settings.value = { ...settings.value, performanceUsage: 'compact', transcriptView: 'standard' }
    settings.revision += 1
    settings.emit(NS, settings.revision)
    await waitFor(() => matches(settings.value) && peerMatches(settings.value))
    check('外部同时改两项后双方再次收敛', [
      settings.value.performanceUsage,
      settings.value.transcriptView,
    ], ['detailed', 'detailed'])
    check('另一方的 transcriptView 回写未覆盖 performanceUsage', settings.value.performanceUsage, 'detailed')
    check('保留 linkOpening', settings.value.linkOpening, 'new-tab')
    await sleep(200)
    check('二次收敛后稳定', settings.calls.length, settledCalls + 2)
    check('二次收敛无告警', warnings.length, 0)

    const beforeDispose = settings.calls.length
    disposePeer()
    harness.dispose()
    settings.value = { ...settings.value, performanceUsage: 'compact', transcriptView: 'standard' }
    settings.revision += 1
    settings.emit(NS, settings.revision)
    await sleep(150)
    check('两把锁都 dispose 后外部改动不再回写', settings.calls.length, beforeDispose)
  })
}

finish()
