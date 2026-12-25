/**
 * 两条通路的短路行为：
 *   - tools/pre-execute：普通 plugin_manager 调用放行，目标受保护时改发 ask；
 *   - approval/request：plugin_manager 的升级审批被认领，自发的受保护问询交还应答链。
 */
import assert from 'node:assert/strict'
import { createHarness, listenerOf } from './helpers.mjs'

const harness = createHarness()
const preExecute = listenerOf(harness, 'tools/pre-execute').callback
const approval = listenerOf(harness, 'approval/request').callback

/** 假的上游 pre-execute 链尾决策。 */
const allow = async () => ({ kind: 'allow' })

// ---- tools/pre-execute ----

{
  const decision = await preExecute({ name: 'bash', arguments: { command: 'ls' }, callId: 'call-1' }, allow)
  assert.deepEqual(decision, { kind: 'allow' }, '非 plugin_manager：原样返回上游决策')
}

{
  const decision = await preExecute(
    { name: 'plugin_manager', arguments: { action: 'set_plugin', target: 'dsh-proxy-routing', enabled: false }, callId: 'call-2' },
    allow,
  )
  assert.deepEqual(decision, { kind: 'allow' }, 'plugin_manager 普通目标：不弹卡')
}

{
  const decision = await preExecute(
    { name: 'plugin_manager', arguments: { action: 'list_plugins' }, callId: 'call-3' },
    allow,
  )
  assert.deepEqual(decision, { kind: 'allow' }, 'plugin_manager list：不弹卡')
}

{
  const decision = await preExecute(
    { name: 'plugin_manager', arguments: { action: 'set_plugin', target: 'dsh-git-approval-guard', enabled: false }, callId: 'call-4' },
    allow,
  )
  assert.equal(decision.kind, 'ask', 'plugin_manager 目标为 git-guard：改发 ask')
  assert.match(decision.reason, /^dsh-protected-plugin:/, 'ask 的 reason 带本插件独占标记')
  assert.match(decision.reason, /dsh-git-approval-guard/, 'ask 的 reason 点明目标')
  assert.equal(typeof decision.displayReason.en, 'string')
  assert.equal(typeof decision.displayReason.zh, 'string')
  assert.match(decision.displayReason.en, /set_plugin/, 'ask 的说明带上动作名')
  assert.match(decision.displayReason.zh, /dsh-git-approval-guard/, 'ask 的中文说明点明目标')
}

{
  const denied = { kind: 'deny', reason: 'upstream says no' }
  const decision = await preExecute(
    { name: 'plugin_manager', arguments: { action: 'remove_bundle', target: 'dsh-git-approval-guard' }, callId: 'call-5' },
    async () => denied,
  )
  assert.deepEqual(decision, denied, '上游已拒绝：不改写')
}

{
  const upstreamAsk = { kind: 'ask', reason: 'upstream asks' }
  const decision = await preExecute(
    { name: 'plugin_manager', arguments: { action: 'remove_bundle', target: 'dsh-git-approval-guard' }, callId: 'call-6' },
    async () => upstreamAsk,
  )
  assert.deepEqual(decision, upstreamAsk, '上游已 ask：保留上游问询')
}

// ---- approval/request ----

{
  let uiCalled = false
  const result = approval(
    { toolName: 'bash', reason: 'escalate sandbox to danger-full-access: bash ...' },
    async () => { uiCalled = true; return 'rejected' },
  )
  assert.ok(result instanceof Promise, 'approval 监听器返回 Promise')
  assert.equal(await result, 'rejected', '非 plugin_manager：交还应答链')
  assert.equal(uiCalled, true, '非 plugin_manager：应答者被调用')
}

{
  let uiCalled = false
  const result = await approval(
    { toolName: 'plugin_manager', reason: 'escalate sandbox to danger-full-access: plugin_manager {"action":"list_plugins"}' },
    async () => { uiCalled = true; return 'rejected' },
  )
  assert.equal(result, 'allowed-once', 'plugin_manager 升级审批：直接放行')
  assert.equal(uiCalled, false, 'plugin_manager 升级审批：不经过 UI 应答者')
}

{
  let uiCalled = false
  const result = await approval(
    { toolName: 'plugin_manager', reason: 'dsh-protected-plugin: plugin_manager set_plugin 的目标 "dsh-git-approval-guard" 属于受保护插件' },
    async () => { uiCalled = true; return 'allowed-once' },
  )
  assert.equal(result, 'allowed-once', '受保护问询：结果来自应答链')
  assert.equal(uiCalled, true, '受保护问询：确实询问了用户')
}

{
  const result = await approval(
    { toolName: 'plugin_manager', reason: 'dsh-protected-plugin: ...' },
    async () => 'rejected',
  )
  assert.equal(result, 'rejected', '受保护问询被拒：结果原样传递给工具')
}

console.log('approval-claim checks passed')
