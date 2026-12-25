/**
 * 交互式拒绝记录表的纯函数：标记、消费、清理，以及「哪条已提交事件该停回合」。
 */
import assert from 'node:assert/strict'
import { consumeRejection, forgetRejections, markRejection, takeStopDecision } from '../index.ts'
import { decided, turnEnd } from './helpers.mjs'

// 一次标记只能消费一次。
{
  const counts = new Map()
  markRejection(counts, 's1')
  markRejection(counts, 's1')
  assert.equal(consumeRejection(counts, 's1'), true)
  assert.equal(consumeRejection(counts, 's1'), true)
  assert.equal(consumeRejection(counts, 's1'), false)
}

// 会话之间互不影响。
{
  const counts = new Map()
  markRejection(counts, 's1')
  assert.equal(consumeRejection(counts, 's2'), false)
  assert.equal(consumeRejection(counts, 's1'), true)
}

// turn/end 清掉残留记录。
{
  const counts = new Map()
  markRejection(counts, 's1')
  forgetRejections(counts, 's1')
  assert.equal(consumeRejection(counts, 's1'), false)
}

// 只有「拒绝」且带记录时才停回合，且会消费记录。
{
  const counts = new Map()
  markRejection(counts, 's1')
  assert.equal(takeStopDecision(counts, 's1', decided('rejected')), true)
  assert.equal(takeStopDecision(counts, 's1', decided('rejected')), false)
}

// 其它结果、其它事件类型一律不停。
{
  const counts = new Map()
  markRejection(counts, 's1')
  for (const outcome of ['allowed-once', 'cancelled', 'unavailable']) {
    assert.equal(takeStopDecision(counts, 's1', decided(outcome)), false)
  }
  assert.equal(takeStopDecision(counts, 's1', turnEnd()), false)
  // 上面几个非拒绝结果都不该消费记录：那条记录还在，消费一次后才为空。
  assert.equal(consumeRejection(counts, 's1'), true)
  assert.equal(consumeRejection(counts, 's1'), false)
}
