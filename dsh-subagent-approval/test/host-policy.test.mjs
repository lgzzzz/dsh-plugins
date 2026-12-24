/**
 * `src/host/policy.ts` 的纯逻辑测试：effective policy 的计算、最后一条策略事件、
 * continuable 判定、恢复决策，以及两份委派提示词文案。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  APPROVAL_DELEGATION_CONTEXT_TEXT,
  DELEGATION_CONTEXT_TEXT,
  decideApprovalRestore,
  effectiveApprovalPolicy,
  isContinuableSubagent,
  lastApprovalPolicyEvent,
} from '../src/host/policy.ts'

const delegatedNever = { type: 'approval/policy', seq: 2, data: { policy: 'never', source: 'delegation' } }
const userNever = { type: 'approval/policy', seq: 3, data: { policy: 'never' } }
const userAsk = { type: 'approval/policy', seq: 3, data: { policy: 'ask' } }
const descriptor = { type: 'subagent/descriptor', seq: 1, data: { version: 3, mode: 'continuable', provider: 'subagent', label: 'x' } }
const oneShot = { type: 'subagent/descriptor', seq: 1, data: { version: 3, mode: 'one-shot', provider: 'subagent' } }

test('effectiveApprovalPolicy：override 优先，其次 config，最后 ask', () => {
  const session = {}
  const make = (override, policy) => ({
    config: policy === undefined ? {} : { policy },
    overrideOf: () => override,
  })

  assert.equal(effectiveApprovalPolicy(make('ask', 'never'), session), 'ask')
  assert.equal(effectiveApprovalPolicy(make('never', 'ask'), session), 'never')
  assert.equal(effectiveApprovalPolicy(make(undefined, 'never'), session), 'never')
  assert.equal(effectiveApprovalPolicy(make(undefined, 'ask'), session), 'ask')
  assert.equal(effectiveApprovalPolicy(make(undefined, undefined), session), 'ask')
})

test('lastApprovalPolicyEvent：取最后一条 approval/policy，忽略其它事件', () => {
  assert.equal(lastApprovalPolicyEvent([]), undefined)
  assert.equal(lastApprovalPolicyEvent([descriptor]), undefined)
  assert.equal(lastApprovalPolicyEvent([delegatedNever]), delegatedNever)
  assert.equal(lastApprovalPolicyEvent([delegatedNever, userNever]), userNever)
  assert.equal(lastApprovalPolicyEvent([delegatedNever, userAsk, userNever]), userNever)
})

test('isContinuableSubagent：只认第一条 descriptor 的 continuable 模式', () => {
  assert.equal(isContinuableSubagent([descriptor]), true)
  assert.equal(isContinuableSubagent([descriptor, oneShot, userNever]), true, '第一条 descriptor 才是权威')
  assert.equal(isContinuableSubagent([oneShot]), false)
  assert.equal(isContinuableSubagent([oneShot, descriptor]), false)
  assert.equal(isContinuableSubagent([delegatedNever]), false, '没有 descriptor 就是未知')
  assert.equal(isContinuableSubagent([]), false)
  assert.equal(isContinuableSubagent([{ type: 'turn/start', seq: 1, data: {} }]), false)
})

test('decideApprovalRestore：只有子 never + 最后一条是委派 never 才 restore', () => {
  assert.equal(decideApprovalRestore('ask', []), 'include', '已经是 ask：只纳入')
  assert.equal(decideApprovalRestore('ask', [delegatedNever]), 'include')
  assert.equal(decideApprovalRestore('never', []), 'skip', '没有策略事件：默认 never，不恢复')
  assert.equal(decideApprovalRestore('never', [delegatedNever]), 'restore')
  assert.equal(decideApprovalRestore('never', [descriptor, delegatedNever]), 'restore')
  assert.equal(decideApprovalRestore('never', [delegatedNever, userNever]), 'skip', '用户显式 never 优先')
  assert.equal(decideApprovalRestore('never', [delegatedNever, userAsk]), 'skip', '最后一条不是 never')
  assert.equal(decideApprovalRestore('never', [userNever]), 'skip')
  assert.equal(decideApprovalRestore('never', [userAsk]), 'skip')
})

test('文案：原文保留旧句，新文案只把审批那句换成审批卡片与不重试', () => {
  assert.ok(DELEGATION_CONTEXT_TEXT.includes('operations that require approval are rejected automatically.'))
  assert.notEqual(APPROVAL_DELEGATION_CONTEXT_TEXT, DELEGATION_CONTEXT_TEXT)
  assert.ok(!APPROVAL_DELEGATION_CONTEXT_TEXT.includes('rejected automatically'))
  assert.ok(APPROVAL_DELEGATION_CONTEXT_TEXT.includes(
    'operations that require approval go through the user approval cards; '
    + 'if an approval is rejected or cancelled, do not retry the operation and report the limitation back to the delegating agent.',
  ))
  // 消息归属说明与其余原句逐字保留。
  for (const sentence of [
    'You are a delegated subagent: your permission scope was fixed when you were started and cannot be widened from inside this session',
    'When the task needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it.',
    'Messages from other agents begin with "Agent <name> sent a message:".',
    'Other user messages come from the human user, who reads this conversation directly.',
    'You can still message other agents to coordinate, but answer the human user in your reply.',
  ]) {
    assert.ok(APPROVAL_DELEGATION_CONTEXT_TEXT.includes(sentence), `新文案缺原句：${sentence}`)
  }
})
