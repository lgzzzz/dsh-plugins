/**
 * 审批理由的 description 优先规则:tools/pre-execute 命中 git 操作时,reason 优先取本次工具调用
 * 参数里的 description(字符串,trim 后非空);缺省、非字符串或空白时回退到既有固定文案。
 * 只影响展示给用户的理由,不改变 allow/ask 判定与 destructive 优先级,返回对象仍只含 kind / reason。
 *
 * 运行:`node test/description.test.mjs`(或 pnpm test 跑全部)。
 */
import assert from 'node:assert/strict'
import { createHarness, fullAccessSession, workspaceSession } from './helpers.mjs'

const { decide, decideTool } = createHarness()

const askKeys = ['kind', 'reason']

for (const [label, toolName, toolArguments, expected] of [
  ['bash 的 commit 用 description 作为理由', 'bash', { command: 'git commit -m x', description: 'Record the fix' }, 'Record the fix'],
  ['pwsh 的 push 用 description 作为理由', 'pwsh', { command: 'git push', description: 'Publish the branch' }, 'Publish the branch'],
  ['强推等破坏性操作同样以 description 为理由', 'bash', { command: 'git push --force', description: 'Force-publish the rewritten branch' }, 'Force-publish the rewritten branch'],
  ['多段命令以 description 为理由', 'bash', { command: 'git stash drop; git commit -m x', description: 'Drop stale stash and commit' }, 'Drop stale stash and commit'],
  ['中文 description 作为理由', 'bash', { command: 'git commit -m x', description: '记录本次修复' }, '记录本次修复'],
]) {
  const decision = await decideTool(toolName, toolArguments)
  assert.equal(decision?.kind, 'ask', `ask: ${label}`)
  assert.equal(decision?.reason, expected, `reason 取 description: ${label}`)
  assert.deepEqual(Object.keys(decision).sort(), askKeys, `返回对象只含 kind / reason: ${label}`)
}

// description 生效时首尾空白被 trim,内部空白保留。
for (const [label, description, expected] of [
  ['首尾空格', '  Record the fix  ', 'Record the fix'],
  ['首尾制表符与换行', '\n\t Publish branch \t\n', 'Publish branch'],
  ['内部空白保留', '  Record  the  fix  ', 'Record  the  fix'],
]) {
  const decision = await decideTool('bash', { command: 'git commit -m x', description })
  assert.equal(decision?.kind, 'ask', `ask(trim): ${label}`)
  assert.equal(decision?.reason, expected, `description trim 后作为理由: ${label}`)
  assert.deepEqual(Object.keys(decision).sort(), askKeys, `返回对象只含 kind / reason(trim): ${label}`)
}

// 缺省、非字符串或空白 description 回退到固定兜底文案,判定仍为 ask。
for (const [label, toolArguments] of [
  ['缺省 description', { command: 'git commit -m x' }],
  ['description 为 undefined', { command: 'git commit -m x', description: undefined }],
  ['空字符串', { command: 'git commit -m x', description: '' }],
  ['仅空白', { command: 'git commit -m x', description: '   \t\n  ' }],
  ['数字', { command: 'git commit -m x', description: 42 }],
  ['null', { command: 'git commit -m x', description: null }],
  ['布尔', { command: 'git commit -m x', description: true }],
  ['对象', { command: 'git commit -m x', description: { text: 'Record the fix' } }],
  ['数组', { command: 'git commit -m x', description: ['Record the fix'] }],
]) {
  const decision = await decideTool('bash', toolArguments)
  assert.equal(decision?.kind, 'ask', `ask(兜底): ${label}`)
  assert.match(decision?.reason ?? '', /^git commit .*需要你的许可/, `固定兜底文案: ${label}`)
  assert.match(decision?.reason ?? '', /批准或拒绝/, `固定兜底文案交给用户裁决: ${label}`)
  assert.deepEqual(Object.keys(decision).sort(), askKeys, `返回对象只含 kind / reason(兜底): ${label}`)
}

// 同一调用里既有 description 又有固定兜底时,description 优先(即使命中 destructive 操作)。
{
  const decision = await decideTool('bash', { command: 'git commit -m x; git push --force', description: '  Finish the release  ' })
  assert.equal(decision?.kind, 'ask', '混合命令且带 description 仍 ask')
  assert.equal(decision?.reason, 'Finish the release', 'description 优先于破坏性操作的固定文案')
  assert.deepEqual(Object.keys(decision).sort(), askKeys, '返回对象只含 kind / reason(混合命令)')
}

// description 不可用时不改变 destructive 优先级:混合命令仍落在破坏性操作的固定兜底文案上。
for (const [label, toolArguments, pattern] of [
  ['强推固定兜底', { command: 'git push --force' }, /--force/],
  ['混合命令保留 destructive 优先的固定兜底', { command: 'git commit -m x; git push --force' }, /--force/],
  ['混合命令的 stash drop 固定兜底优先', { command: 'git stash drop; git commit -m x', description: '   ' }, /stash drop/],
]) {
  const decision = await decideTool('bash', toolArguments)
  assert.equal(decision?.kind, 'ask', `ask(destructive 兜底): ${label}`)
  assert.match(decision?.reason ?? '', pattern, `destructive 优先级不变: ${label}`)
  assert.deepEqual(Object.keys(decision).sort(), askKeys, `返回对象只含 kind / reason(destructive 兜底): ${label}`)
}

// terminal_send 没有 description 参数,继续使用固定兜底文案。
for (const [label, text, pattern] of [
  ['terminal_send 的 commit', 'git commit -m x', /^git commit .*需要你的许可/],
  ['terminal_send 的强推', 'git push --force', /--force/],
  ['terminal_send 的多行强推', 'echo hi\ngit push --force', /--force/],
]) {
  const decision = await decideTool('terminal_send', { text })
  assert.equal(decision?.kind, 'ask', `ask(terminal_send): ${label}`)
  assert.match(decision?.reason ?? '', pattern, `terminal_send 固定兜底文案: ${label}`)
  assert.deepEqual(Object.keys(decision).sort(), askKeys, `返回对象只含 kind / reason(terminal_send): ${label}`)
}

// description 不参与命令判定:普通命令即使带 description 仍放行。
for (const [label, toolArguments] of [
  ['普通命令附带 description', { command: 'echo hi', description: 'git commit -m x' }],
  ['非 git 命令附带 description', { command: 'git status', description: 'Check status' }],
  ['description 含敏感 git 操作不会单独触发 ask', { command: 'echo hi', description: 'git push --force' }],
  ['普通命令无 description', { command: 'echo hi' }],
]) {
  const decision = await decideTool('bash', toolArguments)
  assert.equal(decision?.kind, 'allow', `allow: ${label}`)
  assert.equal(decision?.passthrough, true, `next() 放行: ${label}`)
}

// 会话语义不变:workspace-write 会话 ask 且理由取 description;完全访问会话仍放行。
{
  const decision = await decideTool(
    'bash',
    { command: 'git commit -m x', description: '  Record the fix  ' },
    { session: workspaceSession },
  )
  assert.equal(decision?.kind, 'ask', 'workspace-write 会话仍 ask')
  assert.equal(decision?.reason, 'Record the fix', 'workspace-write 会话的理由取 trim 后的 description')
  assert.deepEqual(Object.keys(decision).sort(), askKeys, 'workspace-write 返回对象只含 kind / reason')
}
{
  const decision = await decideTool(
    'bash',
    { command: 'git commit -m x', description: 'Record the fix' },
    { session: fullAccessSession },
  )
  assert.equal(decision?.kind, 'allow', '完全访问会话仍放行')
  assert.equal(decision?.passthrough, true, '完全访问会话由 next() 放行')
}

// 默认的 decide() 入口(无 description)保持原有固定兜底文案。
{
  const decision = await decide('git commit -m x')
  assert.equal(decision?.kind, 'ask', '默认 decide 入口仍 ask')
  assert.match(decision?.reason ?? '', /^git commit .*需要你的许可/, '默认 decide 入口使用固定兜底文案')
  assert.deepEqual(Object.keys(decision).sort(), askKeys, '默认 decide 入口返回对象只含 kind / reason')
}

console.log('description checks passed')
