/**
 * 页面层：工作区行目标判定与守卫接线（用最小 DOM 替身，不引入 jsdom）。
 *
 * 运行：`node test/dom.test.mjs`
 */
import assert from 'node:assert/strict'

/**
 * Node 里没有 DOM：先给守卫一个 `Element` 替身，再做动态导入，
 * 让模块里的 `instanceof Element` 判定与浏览器里一致。
 */
class FakeElement {}
globalThis.Element = FakeElement

const { installWorkspaceDragGuard, isWorkspaceRowTarget, WORKSPACE_ROW_SELECTOR } = await import('../src/dom.ts')

console.log('--- 锚点 ---')
assert.equal(WORKSPACE_ROW_SELECTOR, '[data-row-key^="workspace:"]')

console.log('--- 工作区行目标判定 ---')
{
  const row = new FakeElement()
  const child = new FakeElement()
  child.closest = (selector) => (selector === WORKSPACE_ROW_SELECTOR ? row : null)
  assert.equal(isWorkspaceRowTarget(child), true)
  assert.equal(isWorkspaceRowTarget(null), false)
  const outside = new FakeElement()
  outside.closest = () => null
  assert.equal(isWorkspaceRowTarget(outside), false)
}

/** 最小文档替身：记录监听器，供守卫接线断言。 */
function fakeDocument() {
  const listeners = []
  return {
    listeners,
    addEventListener(type, handler, capture) {
      listeners.push({ action: 'add', type, handler, capture })
    },
    removeEventListener(type, handler, capture) {
      listeners.push({ action: 'remove', type, handler, capture })
    },
  }
}

/** 一个落在工作区行内的假事件，记录守卫是否取消。 */
function fakeDragEvent(onRow) {
  const target = new FakeElement()
  target.closest = (selector) => (onRow && selector === WORKSPACE_ROW_SELECTOR ? {} : null)
  const event = {
    target,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true
    },
    stopImmediatePropagation() {
      this.stopped = true
    },
  }
  return event
}

console.log('--- 守卫接线 ---')
{
  const doc = fakeDocument()
  const guard = installWorkspaceDragGuard(doc)
  assert.equal(doc.listeners.length, 1)
  assert.deepEqual(
    { action: doc.listeners[0].action, type: doc.listeners[0].type, capture: doc.listeners[0].capture },
    { action: 'add', type: 'dragstart', capture: true },
  )
  const handler = doc.listeners[0].handler

  const onRow = fakeDragEvent(true)
  handler(onRow)
  assert.equal(onRow.prevented, true)
  assert.equal(onRow.stopped, true)

  const elsewhere = fakeDragEvent(false)
  handler(elsewhere)
  assert.equal(elsewhere.prevented, false)
  assert.equal(elsewhere.stopped, false)

  guard.dispose()
  assert.equal(doc.listeners.length, 2)
  assert.deepEqual(
    { action: doc.listeners[1].action, type: doc.listeners[1].type, capture: doc.listeners[1].capture },
    { action: 'remove', type: 'dragstart', capture: true },
  )
  assert.equal(doc.listeners[1].handler, handler)
}

console.log('\n全部通过')
