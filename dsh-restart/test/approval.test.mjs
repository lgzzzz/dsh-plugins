/**
 * 免授权认领的行为测试：命令判定、网关记录、审批认领与拒绝交还。
 *
 * 重点是「宁可多弹卡」的那一侧：夹带、串联、套壳、跟随参数都必须交还应答链，
 * 只有单独一条 `ds restart` 才回 `allowed-once`。
 *
 * 运行：`node test/approval.test.mjs`。
 */
import assert from 'node:assert/strict'
import { createHarness, dispatch, listenerOf } from './helpers.mjs'
import { bundledScriptPath, isRestartCommand } from '../index.ts'

const ALLOW = { kind: 'allow' }

// 1) 命令判定

const allowed = [
  'ds restart',
  '  ds restart  ',
  '/opt/homebrew/bin/ds restart',
  'ds restart --port 3099',
  'ds restart --port=3099 --host 127.0.0.1',
  `${bundledScriptPath} restart`,
  `${bundledScriptPath} restart --port 3099`,
]
for (const command of allowed) {
  assert.equal(isRestartCommand(command), true, `应认领: ${JSON.stringify(command)}`)
}

const rejected = [
  '',
  '   ',
  'ds stop',
  'ds start',
  'ds restart -f',
  'ds restart --follow',
  'sudo ds restart',
  'cd /tmp && ds restart',
  'ds restart && rm -rf ~',
  'ds restart; rm -rf ~',
  'ds restart || true',
  'ds restart | tee /tmp/log',
  'ds restart > /tmp/log',
  'ds restart $(whoami)',
  'ds restart `whoami`',
  'ds restart\nrm -rf ~',
  'ds restart \\\n rm -rf ~',
  'bash -c "ds restart"',
  'echo ds restart',
  'dsr restart',
  '/usr/local/bin/ds restart',
  '/Users/lz/bin/ds restart',
  '/opt/homebrew/bin/dsx restart',
]
for (const command of rejected) {
  assert.equal(isRestartCommand(command), false, `不应认领: ${JSON.stringify(command)}`)
}

// 2) 装配与注册

const harness = createHarness()
const preExecute = listenerOf(harness, 'tools/pre-execute')
assert.equal(preExecute.options?.prepend, undefined, '网关按普通顺序注册：先让其它网关表态')
const approval = listenerOf(harness, 'approval/request')
assert.equal(approval.options?.prepend, true, '审批认领必须 prepend，才排在上游授权卡之前')

assert.equal(harness.providers.length, 1, 'apply 恰好注册一个技能 provider')
assert.equal(harness.sections.length, 0, '不占系统提示词：这条约定写在技能正文里')

/** 走一遍网关：把命令记进待认领表。 */
async function gate(callId, command) {
  const { result, delegated } = await dispatch(
    harness,
    'tools/pre-execute',
    { name: 'bash', callId, arguments: { command, sandbox_permissions: 'danger-full-access' } },
    ALLOW,
  )
  assert.equal(result, ALLOW, '网关永远原样放行，不改决策')
  assert.equal(delegated, true, '网关必须把决策交还给上游')
}

/** 直接调用审批监听器。 */
function decide(callId, reason = 'escalate sandbox to danger-full-access: 重启 dsh web') {
  return dispatch(harness, 'approval/request', { toolName: 'bash', callId, reason }, 'unavailable')
}

// 3) 命中：网关记录 + 审批认领

await gate('c1', 'ds restart')
{
  const { result, delegated } = await decide('c1')
  assert.equal(result, 'allowed-once', '单条 ds restart 的升级审批直接放行')
  assert.equal(delegated, false, '不往下问应答者，授权卡不会出现')
  assert.equal(harness.logs.length, 1, '放行时留一条日志便于排查')
}
{
  const { result, delegated } = await decide('c1')
  assert.equal(result, 'unavailable', '同一条 callId 只认领一次，之后交还应答链')
  assert.equal(delegated, true, '已消费的记录不再放行')
}

await gate('c2', 'ds restart --port 3099')
assert.equal((await decide('c2')).result, 'allowed-once', '带透传参数的 ds restart 同样放行')

// 4) 不命中：一律交还应答链

await gate('c3', 'ds restart && rm -rf ~')
{
  const { result, delegated } = await decide('c3')
  assert.equal(result, 'unavailable', '夹带命令不放行')
  assert.equal(delegated, true, '夹带命令交还应答链')
}

await gate('c4', 'ds stop')
assert.equal((await decide('c4')).result, 'unavailable', 'ds stop 不放行')

await gate('c5', 'ds restart -f')
assert.equal((await decide('c5')).result, 'unavailable', '跟随模式不放行')

{
  const { result, delegated } = await decide('c6')
  assert.equal(result, 'unavailable', '没有记录的命令不放行')
  assert.equal(delegated, true, '没有记录交还应答链')
}

{
  const { result, delegated } = await dispatch(
    harness,
    'approval/request',
    { toolName: 'bash', callId: 'c1', reason: 'the tool asked for something else' },
    'unavailable',
  )
  assert.equal(result, 'unavailable', '不是沙箱升级的 bash 审批不放行')
  assert.equal(delegated, true, '其它 bash 审批交还应答链')
}

{
  const { result, delegated } = await dispatch(
    harness,
    'approval/request',
    { toolName: 'terminal_send', callId: 'c1', reason: 'escalate sandbox to danger-full-access: x' },
    'unavailable',
  )
  assert.equal(result, 'unavailable', '只管 bash')
  assert.equal(delegated, true, '其它工具交还应答链')
}

// 5) 非 bash 调用不写表、也不影响后续认领

{
  const { result } = await dispatch(
    harness,
    'tools/pre-execute',
    { name: 'write', callId: 'c7', arguments: { file_path: 'ds restart' } },
    ALLOW,
  )
  assert.equal(result, ALLOW, '其它工具的网关调用原样放行')
  assert.equal((await decide('c7')).result, 'unavailable', '非 bash 调用不会进待认领表')
}

// 6) 记录有上限，不随会话无限增长

for (let index = 0; index < 300; index += 1) await gate(`bulk-${index}`, 'ds restart')
assert.equal((await decide('bulk-0')).result, 'unavailable', '最早的记录已被淘汰')
assert.equal((await decide('bulk-299')).result, 'allowed-once', '最新的记录仍在表里')
