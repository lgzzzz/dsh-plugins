/** 回合投影：普通结束与中断/未结束的区分，以及最近 turn/end seq 的更新。 */
import assert from 'node:assert/strict'
import { wakeTurnProjection } from '../src/turn.ts'

const init = () => wakeTurnProjection.init({}, 0)
const start = (seq) => ({ type: 'turn/start', seq })
const end = (seq, reason) => ({ type: 'turn/end', seq, data: { reason } })
const apply = (state, event) => wakeTurnProjection.apply(state, event)

assert.deepEqual(init(), { latestTurn: 'none', lastTurnEndSeq: null })
let state = init()
state = apply(state, start(1))
assert.equal(state.latestTurn, 'open')
assert.equal(wakeTurnProjection.stateSchema.parse(state).latestTurn, 'open')

state = apply(state, end(2, { kind: 'completed' }))
assert.equal(state.latestTurn, 'ended')
assert.equal(state.lastTurnEndSeq, 2)

state = apply(state, start(3))
assert.equal(state.latestTurn, 'open')
assert.equal(state.lastTurnEndSeq, 2, '新回合开始保留上一次结束 seq')

assert.equal(apply(state, end(4, { kind: 'interrupted' })).latestTurn, 'interrupted')
assert.equal(apply(state, end(4, { kind: 'aborted', reason: { kind: 'disposed' } })).latestTurn, 'interrupted')
assert.equal(apply(state, end(4, { kind: 'aborted', reason: { kind: 'user' } })).latestTurn, 'ended')
assert.equal(apply(state, end(5, { kind: 'error' })).latestTurn, 'ended')

const unchanged = apply(state, { type: 'message', seq: 6 })
assert.strictEqual(unchanged, state, '无关事件保持同一引用')
const sameEnd = apply({ latestTurn: 'ended', lastTurnEndSeq: 7 }, end(7, { kind: 'completed' }))
assert.equal(sameEnd.lastTurnEndSeq, 7)

console.log('turn projection checks passed')
