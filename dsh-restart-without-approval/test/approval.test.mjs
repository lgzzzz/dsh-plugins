/**
 * 免授权认领的行为测试：命令判定、网关记录、审批认领与拒绝交还。
 *
 * 重点是「宁可多弹卡」的那一侧：夹带、串联、套壳、跟随参数都必须交还应答链，
 * 只有单独一条 `ds restart`（或其可执行文件是 PATH 解析到的 `ds` / 自带 `bin/ds`）
 * 才回 `allowed-once`。
 *
 * 运行：`node test/approval.test.mjs`。
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createHarness, dispatch, listenerOf } from './helpers.mjs'
import { bundledScriptPath, isRestartCommand, resolveDsOnPath } from '../index.ts'

const ALLOW = { kind: 'allow' }

// 命令判定只信任三类入口：裸 ds、当前 PATH 实际解析到的 ds 绝对路径、插件自带的 bin/ds。
// PATH 用临时目录注入，避免宿主机 PATH 上恰好有 /usr/local/bin/ds 之类文件导致断言漂移。
const fixtureRoot = await mkdtemp(join(tmpdir(), 'dsh-restart-test-'))
const pathBin = join(fixtureRoot, 'path-bin')
const otherBin = join(fixtureRoot, 'other-bin')
const nonExecBin = join(fixtureRoot, 'noexec-bin')
for (const directory of [pathBin, otherBin, nonExecBin]) await mkdir(directory)
const fakeDs = join(pathBin, 'ds')
const offPathDs = join(otherBin, 'ds')
const nonExecDs = join(nonExecBin, 'ds')
const fakeScript = '#!/bin/sh\nexit 0\n'
await writeFile(fakeDs, fakeScript, { mode: 0o755 })
await writeFile(offPathDs, fakeScript, { mode: 0o755 })
await writeFile(nonExecDs, fakeScript, { mode: 0o644 })
await chmod(fakeDs, 0o755)
await chmod(offPathDs, 0o755)
await chmod(nonExecDs, 0o644)
const testPath = pathBin

/** 临时替换进程 PATH，执行完后恢复。 */
async function withPath(pathValue, callback) {
  const original = process.env.PATH
  process.env.PATH = pathValue
  try {
    return await callback()
  } finally {
    if (original === undefined) delete process.env.PATH
    else process.env.PATH = original
  }
}

assert.equal(resolveDsOnPath(testPath), fakeDs, 'PATH 上第一个可执行的 ds 解析为绝对路径')
assert.equal(resolveDsOnPath(`${join(fixtureRoot, 'missing')}${delimiter}${testPath}`), fakeDs, '跳过不存在的 PATH 项')
assert.equal(resolveDsOnPath(nonExecBin), undefined, '不可执行的 ds 不算解析结果')
assert.equal(resolveDsOnPath(''), undefined, '空 PATH 解析不到 ds')

// 1) 命令判定

const allowed = [
  'ds restart',
  '  ds restart  ',
  `${fakeDs} restart`,
  'ds restart --port 3099',
  'ds restart --port=3099 --host 127.0.0.1',
  `${bundledScriptPath} restart`,
  `${bundledScriptPath} restart --port 3099`,
]
for (const command of allowed) {
  assert.equal(isRestartCommand(command, { pathEnv: testPath }), true, `应认领: ${JSON.stringify(command)}`)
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
  '~/bin/ds restart',
  '/opt/homebrew/bin/ds restart',
  '/opt/homebrew/bin/dsx restart',
  `${offPathDs} restart`,
]
for (const command of rejected) {
  assert.equal(isRestartCommand(command, { pathEnv: testPath }), false, `不应认领: ${JSON.stringify(command)}`)
}

await withPath(testPath, () => {
  assert.equal(isRestartCommand(`${fakeDs} restart`), true, '默认读取当前 PATH：解析到的 ds 绝对路径放行')
  assert.equal(isRestartCommand(`${offPathDs} restart`), false, '默认读取当前 PATH：其它绝对路径仍拒绝')
})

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

await withPath(testPath, async () => {
  await gate('c-path', `${fakeDs} restart`)
  assert.equal((await decide('c-path')).result, 'allowed-once', 'PATH 解析到的 ds 绝对路径同样放行审批')

  await gate('c-offpath', `${offPathDs} restart`)
  assert.equal((await decide('c-offpath')).result, 'unavailable', '不在 PATH 上的 ds 绝对路径仍交还应答链')
})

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

await rm(fixtureRoot, { recursive: true, force: true })
