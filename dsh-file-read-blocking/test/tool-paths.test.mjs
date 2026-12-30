/**
 * 文件 / 搜索 / 程序类工具的工具级判定：read、read_image、write、edit、apply_patch、
 * grep、glob、run_code、bash、terminal_send，以及空配置与无会话回退。
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createHarness, createWorkspace } from './helpers.mjs'

const ws = createWorkspace()
const config = { paths: [ws.secret, ws.secretDir] }
const { decide } = createHarness({ config, cwd: ws.root })

const denied = async (name, args, why) => {
  const { decision, allowed } = await decide(name, args)
  assert.equal(allowed, false, `应拒绝：${why}`)
  assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
  assert.match(decision?.reason ?? '', /dsh-file-read-blocking/, `拒绝原因提到插件：${why}`)
}

const allowed = async (name, args, why) => {
  const { allowed: ok } = await decide(name, args)
  assert.equal(ok, true, `应放行：${why}`)
}

// 拒绝文案统一为「访问」：内容访问与变更访问命中都以「访问被拒绝」开头，不再区分旧前缀。
for (const [label, name, args] of [
  ['read', 'read', { file_path: 'secret.txt' }],
  ['write', 'write', { file_path: 'secret.txt', content: 'x' }],
]) {
  const { decision } = await decide(name, args)
  const reason = decision?.reason ?? ''
  assert.equal(decision?.kind, 'deny', `${label} 命中应拒绝`)
  assert.ok(reason.startsWith('访问被拒绝'), `${label} 拒绝原因以「访问被拒绝」开头：${reason}`)
  assert.doesNotMatch(reason, /读取|写入/, `${label} 拒绝原因不含旧前缀：${reason}`)
}

await denied('read', { file_path: 'secret.txt' }, '相对路径内容访问受保护文件')
await denied('read', { file_path: ws.secret }, '绝对路径内容访问受保护文件')
await denied('read', { file_path: 'secrets/inner.txt' }, '内容访问受保护目录里的文件')
await denied('read', { file_path: 'link-to-secret.txt' }, '经符号链接内容访问受保护文件')
await denied('read_image', { file_path: 'secret.txt' }, 'read_image 也走同一条路径')
await denied('edit', { file_path: 'secret.txt', old_string: 'TOP', new_string: 'BOTTOM' }, '编辑受保护文件')
await denied('write', { file_path: 'secret.txt', content: 'x' }, '覆盖受保护文件')
await allowed('read', { file_path: 'public.txt' }, '内容访问普通文件')
await allowed('read', { file_path: 'missing.txt' }, '访问不存在的普通文件')
await allowed('read', { file_path: join(ws.root, 'future.txt') }, '访问不存在的普通文件（配置里没有它）')

// 配置里加入一个尚不存在的受保护路径：内容访问放行，变更访问拦截。
const future = join(ws.root, 'future-secret.txt')
const futureGuard = createHarness({ config: { paths: [future] }, cwd: ws.root })
{
  const read = await futureGuard.decide('read', { file_path: future })
  assert.equal(read.allowed, true, '不存在的受保护目标：内容访问没有内容可拿，放行')
  const write = await futureGuard.decide('write', { file_path: future, content: 'x' })
  assert.equal(write.decision?.kind, 'deny', '不存在的受保护目标：变更访问要拦')
}

// 关掉变更访问保护后只拦内容访问。
const readOnly = createHarness({ config: { paths: [ws.secret], protectMutations: false }, cwd: ws.root })
{
  const write = await readOnly.decide('write', { file_path: ws.secret, content: 'x' })
  assert.equal(write.allowed, true, 'protectMutations=false 时放行变更访问')
  const read = await readOnly.decide('read', { file_path: ws.secret })
  assert.equal(read.decision?.kind, 'deny', 'protectMutations=false 时仍拦内容访问')
}

// apply_patch：更新 / 删除 / 移动涉及内容访问，新增只算变更访问。
const updatePatch = `*** Begin Patch\n*** Update File: secret.txt\n@@\n-TOP SECRET\n+NEW\n*** End Patch`
await denied('apply_patch', { input: updatePatch }, 'apply_patch 更新受保护文件')
const addInSecretDir = `*** Begin Patch\n*** Add File: secrets/new.txt\n+hello\n*** End Patch`
await denied('apply_patch', { input: addInSecretDir }, 'apply_patch 在受保护目录里新增文件')
const addElsewhere = `*** Begin Patch\n*** Add File: notes.txt\n+hello\n*** End Patch`
await allowed('apply_patch', { input: addElsewhere }, 'apply_patch 新增普通文件')
const movePatch = `*** Begin Patch\n*** Update File: public.txt\n*** Move to: secret.txt\n*** End Patch`
await denied('apply_patch', { input: movePatch }, 'apply_patch 把普通文件移动到受保护路径')

// grep / glob。
await denied('grep', { pattern: 'TOP', path: 'secret.txt' }, 'grep 直接搜受保护文件')
await denied('grep', { pattern: 'TOP', path: 'secrets' }, 'grep 搜受保护目录')
await denied('grep', { pattern: 'TOP' }, 'grep 默认范围包含受保护路径（grepAncestor=deny）')
await allowed('grep', { pattern: 'hello', path: 'public.txt' }, 'grep 搜普通文件')
await allowed('grep', { pattern: 'hello', path: join(ws.root, 'public.txt'), include: '*.txt' }, '带 include 的普通搜索')
await denied('glob', { pattern: '*', path: 'secret.txt' }, 'glob 指向受保护文件')
await denied('glob', { pattern: '*', path: 'secrets' }, 'glob 指向受保护目录')
await allowed('glob', { pattern: '**/*.txt', path: ws.root }, 'glob 扫工作区根：只暴露文件名，不算内容访问')

const allowAncestor = createHarness({ config: { paths: [ws.secret], grepAncestor: 'allow' }, cwd: ws.root })
{
  const { allowed: ok } = await allowAncestor.decide('grep', { pattern: 'TOP' })
  assert.equal(ok, true, 'grepAncestor=allow 时放行祖先目录搜索')
}

// bash / terminal_send。
await denied('bash', { command: `cat ${ws.secret}` }, 'bash 内容访问受保护文件')
await denied('terminal_send', { text: `cat ${ws.secret}`, sessionId: 't1' }, 'terminal_send 内容访问受保护文件')

// run_code：程序文本里的字面路径。
await denied('run_code', { code: `const fs = await import('node:fs')\nfs.readFileSync('${ws.secret}')` }, 'run_code 直接内容访问文件')
await allowed('run_code', { code: 'const answer = 42' }, 'run_code 不碰文件')

// 其它工具与空配置不介入。
await allowed('todo_write', { todos: [] }, '无关工具')
const none = createHarness({ config: {}, cwd: ws.root })
{
  const { allowed: ok } = await none.decide('read', { file_path: ws.secret })
  assert.equal(ok, true, '没有配置受保护路径时插件不拦截')
}

// ---- 目录名规则：可以列目录 / 看文件名，但访问不到文件内容 ----
const folderGuard = createHarness({
  config: {
    folders: [{ root: ws.repo, names: ['tmp', '.tmp'], listing: 'allow' }],
  },
  cwd: ws.root,
})
const folderDenied = async (name, args, why) => {
  const { decision, allowed: ok } = await folderGuard.decide(name, args)
  assert.equal(ok, false, `应拒绝：${why}`)
  assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
}
const folderAllowed = async (name, args, why) => {
  const { allowed: ok } = await folderGuard.decide(name, args)
  assert.equal(ok, true, `应放行：${why}`)
}

await folderDenied('read', { file_path: 'repo/sub/tmp/secret.txt' }, '内容访问 tmp 目录里的文件内容')
await folderDenied('read', { file_path: ws.repoTmpDeep }, '内容访问 tmp 子目录里的文件内容')
await folderDenied('read', { file_path: ws.repoDotTmpFile }, '内容访问 .tmp 目录里的文件内容')
await folderDenied('read_image', { file_path: ws.repoTmpFile }, 'read_image 内容访问 tmp 里的文件')
await folderDenied('edit', { file_path: ws.repoTmpFile, old_string: 'TMP', new_string: 'X' }, '改 tmp 里的文件')
await folderDenied('write', { file_path: join(ws.repoTmp, 'new.txt'), content: 'x' }, '变更访问 tmp 里的文件')
await folderDenied('apply_patch', { input: `*** Begin Patch\n*** Update File: repo/sub/tmp/secret.txt\n@@\n-TMP SECRET\n+X\n*** End Patch` }, 'apply_patch 内容访问 tmp 里的文件')
await folderDenied('grep', { pattern: 'TMP', path: 'repo/sub/tmp' }, 'grep 搜 tmp 目录')
await folderDenied('grep', { pattern: 'TMP', path: 'repo/sub' }, 'grep 的范围包含 tmp 目录')
await folderAllowed('read', { file_path: 'repo/sub/normal.txt' }, '内容访问 tmp 之外的普通文件')
await folderAllowed('glob', { pattern: '*', path: 'repo/sub/tmp' }, 'glob 列 tmp 目录：只有文件名')
await folderAllowed('glob', { pattern: '**/*.txt', path: ws.repo }, 'glob 扫仓库根：只有文件名')
await folderAllowed('bash', { command: `ls -la ${ws.repoTmp}` }, 'bash 列 tmp 目录')
await folderAllowed('bash', { command: `find ${ws.repoTmp} -name '*.txt'` }, 'bash find 只列名字')
await folderAllowed('bash', { command: `stat ${ws.repoTmpFile}` }, 'bash stat 只看元数据')
await folderDenied('bash', { command: `cat ${ws.repoTmpFile}` }, 'bash 内容访问 tmp 里的文件内容')
await folderDenied('bash', { command: `head -1 ${ws.repoTmpDeep}` }, 'bash 内容访问 tmp 子目录里的文件内容')
await folderDenied('bash', { command: `find ${ws.repoTmp} -exec cat {} \\;` }, 'find -exec 会内容访问')

// 目录名规则默认不可列：整棵子树都算受保护。
const hiddenFolderGuard = createHarness({
  config: { folders: [{ root: ws.repo, names: ['tmp'] }] },
  cwd: ws.root,
})
{
  const { decision } = await hiddenFolderGuard.decide('bash', { command: `ls ${ws.repoTmp}` })
  assert.equal(decision?.kind, 'deny', '默认 listing=deny 时连列目录也拒绝')
}

console.log('tool-paths.test: ok')
