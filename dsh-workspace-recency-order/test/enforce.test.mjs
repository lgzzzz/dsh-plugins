/**
 * 数据层：排序方式被写回「最近更新」。
 *
 * 运行：`node test/enforce.test.mjs`
 */
import assert from 'node:assert/strict'
import { enforceRecency } from '../src/enforce.ts'

function fakeInstance(initial) {
  const listeners = new Set()
  const state = { orderBy: initial }
  const writes = []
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
          for (const fn of [...listeners]) fn()
        },
      },
    },
    change(next) {
      state.orderBy = next
      for (const fn of [...listeners]) fn()
    },
  }
}

console.log('--- 初始就是最近更新时不写 ---')
{
  const fake = fakeInstance('updated')
  const stop = enforceRecency(fake.instance)
  assert.deepEqual(fake.writes, [])
  stop()
}

console.log('--- 初始是手动时写回最近更新 ---')
{
  const fake = fakeInstance('manual')
  const stop = enforceRecency(fake.instance)
  assert.deepEqual(fake.writes, [{ mode: 'updated', orders: {} }])
  assert.equal(fake.state.orderBy, 'updated')
  stop()
}

console.log('--- 之后被改成手动会再次写回 ---')
{
  const fake = fakeInstance('updated')
  const stop = enforceRecency(fake.instance)
  fake.change('manual')
  assert.equal(fake.state.orderBy, 'updated')
  assert.equal(fake.writes.length, 1)
  stop()
}

console.log('--- 退订后不再写 ---')
{
  const fake = fakeInstance('updated')
  const stop = enforceRecency(fake.instance)
  stop()
  fake.change('manual')
  assert.equal(fake.writes.length, 0)
  assert.equal(fake.state.orderBy, 'manual')
}

console.log('\n全部通过')
