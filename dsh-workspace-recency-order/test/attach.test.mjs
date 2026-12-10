/**
 * 数据层接线：从 `sidebar.workspaces` 的 slot 注册里找到视图 store，
 * 跟随 slot 表重建重新定位，并在插件卸载时退订。
 *
 * 运行：`node test/attach.test.mjs`
 */
import assert from 'node:assert/strict'
import { apply } from '../src/client.ts'

/** 最小 DOM 替身：只有 `installDomGuards` 会碰到的几个口子。 */
function fakeDocument() {
  return {
    body: {},
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }
}

/** 最小 MutationObserver 替身。 */
class FakeObserver {
  observe() {}
  disconnect() {}
}

/** 工作区视图 store 的实例替身。 */
function fakeInstance(initial = 'updated') {
  const listeners = new Set()
  const state = { orderBy: initial }
  const writes = []
  const notify = () => {
    for (const fn of [...listeners]) fn()
  }
  return {
    state,
    writes,
    instance: {
      getSnapshot: () => state,
      subscribe: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      actions: {
        setOrderBy: (mode, orders) => {
          writes.push({ mode, orders })
          state.orderBy = mode
          notify()
        },
      },
    },
    change(next) {
      state.orderBy = next
      notify()
    },
  }
}

/** 工作区包里那种「create 固定返回同一个实例」的 handle。 */
function fakeHandle(instance) {
  return { create: () => instance }
}

/** 记录 effect 清理函数的 Client Context 替身。 */
function fakeContext() {
  const entries = []
  const slotListeners = new Set()
  const localeListeners = new Set()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      ctx.disposeEffect = dispose
      return dispose
    },
    locale: {
      bind: () => (key) => ({ 'orderBy.manual': '手动排序', 'orderBy.updated': '最近更新' })[key],
      subscribe: (fn) => {
        localeListeners.add(fn)
        return () => localeListeners.delete(fn)
      },
    },
    slots: {
      entries: () => entries,
      subscribe: (_key, fn) => {
        slotListeners.add(fn)
        return () => slotListeners.delete(fn)
      },
    },
    /** 换掉 slot 表里的 store handle，并像框架一样通知订阅者。 */
    setStore(store) {
      entries.length = 0
      if (store !== undefined) entries.push({ store })
      for (const fn of [...slotListeners]) fn()
    },
  }
  return ctx
}

const realDocument = globalThis.document
const realObserver = globalThis.MutationObserver
globalThis.document = fakeDocument()
globalThis.MutationObserver = FakeObserver

try {
  console.log('--- 挂载时排序不是最近更新，写回 ---')
  {
    const ctx = fakeContext()
    const fake = fakeInstance('manual')
    ctx.setStore(fakeHandle(fake.instance))
    apply(ctx)
    assert.deepEqual(fake.writes, [{ mode: 'updated', orders: {} }])
    assert.equal(fake.state.orderBy, 'updated')
    ctx.disposeEffect()
  }

  console.log('--- 挂载后又被改成手动，再次写回 ---')
  {
    const ctx = fakeContext()
    const fake = fakeInstance('updated')
    ctx.setStore(fakeHandle(fake.instance))
    apply(ctx)
    assert.deepEqual(fake.writes, [])
    fake.change('manual')
    assert.equal(fake.state.orderBy, 'updated')
    assert.equal(fake.writes.length, 1)
    ctx.disposeEffect()
  }

  console.log('--- slot 重建换实例后，旧实例不再被拉回 ---')
  {
    const ctx = fakeContext()
    const first = fakeInstance('updated')
    ctx.setStore(fakeHandle(first.instance))
    apply(ctx)
    const second = fakeInstance('manual')
    ctx.setStore(fakeHandle(second.instance))
    assert.equal(second.state.orderBy, 'updated')
    first.change('manual')
    assert.equal(first.state.orderBy, 'manual')
    ctx.disposeEffect()
  }

  console.log('--- 挂载时还没有注册，等 slot 表出现再接管 ---')
  {
    const ctx = fakeContext()
    apply(ctx)
    const fake = fakeInstance('manual')
    ctx.setStore(fakeHandle(fake.instance))
    assert.equal(fake.state.orderBy, 'updated')
    ctx.disposeEffect()
  }

  console.log('--- 卸载后不再写 ---')
  {
    const ctx = fakeContext()
    const fake = fakeInstance('updated')
    ctx.setStore(fakeHandle(fake.instance))
    apply(ctx)
    ctx.disposeEffect()
    fake.change('manual')
    assert.equal(fake.state.orderBy, 'manual')
    assert.deepEqual(fake.writes, [])
  }

  console.log('--- create 抛错时不连累页面层 ---')
  {
    const ctx = fakeContext()
    ctx.setStore({ create: () => { throw new Error('boom') } })
    const warn = console.warn
    console.warn = () => {}
    try {
      assert.doesNotThrow(() => apply(ctx))
    } finally {
      console.warn = warn
    }
    ctx.disposeEffect()
  }

  console.log('\n全部通过')
} finally {
  if (realDocument === undefined) delete globalThis.document
  else globalThis.document = realDocument
  if (realObserver === undefined) delete globalThis.MutationObserver
  else globalThis.MutationObserver = realObserver
}
