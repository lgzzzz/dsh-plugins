/**
 * 祖先策略矩阵：
 *   - `pathsAncestor`（allow / deny / inherit）× `grepAncestor`（allow / deny）对显式 paths 条目的祖先；
 *   - `folders` 条目的祖先始终用 `grepAncestor`（忽略 pathsAncestor）；
 *   - 多条目命中同一祖先时任一 deny 即拒绝；
 *   - 变更访问祖先（writeAncestorDenial）无条件拒绝，folder 规则根内部的普通文件 / 子目录变更访问不算变更访问祖先；
 *   - 祖先判定只对「已存在的目录候选项」生效：普通文件即使位于 folder 规则根内部也放行。
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHarness, createWorkspace } from './helpers.mjs'

const ws = createWorkspace()
// folder 规则根内另放一个普通受保护文件，用于多条目同祖先的混合用例。
const repoOther = join(ws.repo, 'other-secret.txt')
writeFileSync(repoOther, 'OTHER SECRET\n')

const denied = async (guard, name, args, why) => {
  const { decision, allowed } = await guard.decide(name, args)
  assert.equal(allowed, false, `应拒绝：${why}`)
  assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
  return decision
}
const allowed = async (guard, name, args, why) => {
  const { allowed: ok } = await guard.decide(name, args)
  assert.equal(ok, true, `应放行：${why}`)
}

// ---- 显式 paths 条目的祖先策略矩阵 ----
// 受保护目录 ws.secretDir 位于 ws.root 下，因此 ws.root 是已存在的目录祖先。
const matrix = [
  { grepAncestor: 'allow', pathsAncestor: 'inherit', denyAncestor: false },
  { grepAncestor: 'allow', pathsAncestor: 'allow', denyAncestor: false },
  { grepAncestor: 'allow', pathsAncestor: 'deny', denyAncestor: true },
  { grepAncestor: 'deny', pathsAncestor: 'inherit', denyAncestor: true },
  { grepAncestor: 'deny', pathsAncestor: 'allow', denyAncestor: false },
  { grepAncestor: 'deny', pathsAncestor: 'deny', denyAncestor: true },
]

for (const { grepAncestor, pathsAncestor, denyAncestor } of matrix) {
  const guard = createHarness({
    config: { paths: [ws.secretDir], grepAncestor, pathsAncestor },
    cwd: ws.root,
  })
  const label = `grepAncestor=${grepAncestor} pathsAncestor=${pathsAncestor}`
  const expect = async (name, args, why) => {
    if (denyAncestor) await denied(guard, name, args, `${label}：${why}`)
    else await allowed(guard, name, args, `${label}：${why}`)
  }

  // 各通道都看目录祖先 ws.root。
  await expect('grep', { pattern: 'TOP' }, 'grep 省略 path 按 cwd 目录算范围')
  await expect('grep', { pattern: 'TOP', path: ws.root }, 'grep 显式目录祖先')
  await expect('read', { file_path: ws.root }, 'read 目录祖先')
  await expect('bash', { command: `ls ${ws.root}` }, 'shell ls 目录祖先')
  await expect('mcp__custom__list', { path: ws.root }, '未知工具目录祖先')

  // glob 祖先始终放行（只暴露文件名）。
  await allowed(guard, 'glob', { pattern: '*', path: ws.root }, `${label}：glob 祖先始终放行`)

  // 普通文件（不是目录）不在祖先范围内：即使策略 deny 也放行。
  await allowed(guard, 'read', { file_path: ws.publicFile }, `${label}：普通文件内容访问`)
  await allowed(guard, 'grep', { pattern: 'hello', path: ws.publicFile }, `${label}：grep 显式普通文件跳过祖先`)
  await allowed(guard, 'bash', { command: `cat ${ws.publicFile}` }, `${label}：shell 内容访问普通文件`)
  await allowed(guard, 'bash', { command: `ls ${ws.publicFile}` }, `${label}：shell 列普通文件`)
  await allowed(guard, 'mcp__custom__get', { path: ws.publicFile }, `${label}：未知工具普通文件`)
}

// grep 搜索范围命中（viaScope）：拒绝原因以「访问被拒绝：」开头。
{
  const guard = createHarness({ config: { paths: [ws.secretDir], grepAncestor: 'deny' }, cwd: ws.root })
  const decision = await denied(guard, 'grep', { pattern: 'TOP', path: ws.root }, 'grep 范围含受保护路径（viaScope）')
  assert.ok(
    (decision?.reason ?? '').startsWith('访问被拒绝：'),
    `viaScope 拒绝原因以「访问被拒绝：」开头：${decision?.reason}`,
  )
}

// grep 省略 path 但 cwd 不是目录祖先时（在公共文件旁边）放行，说明目录范围判定按 cwd 做。
{
  const guard = createHarness({
    config: { paths: [ws.secretDir], grepAncestor: 'deny', pathsAncestor: 'deny' },
    cwd: ws.secretDir,
  })
  // cwd 在受保护目录内：省略 path 直接命中受保护目录（不是祖先，而是直接范围）。
  await denied(guard, 'grep', { pattern: 'x' }, 'cwd 在受保护目录内：直接范围命中')
}

// ---- folders 条目的祖先始终用 grepAncestor ----
const folderMatrix = [
  { grepAncestor: 'allow', pathsAncestor: 'deny', denyAncestor: false },
  { grepAncestor: 'allow', pathsAncestor: 'allow', denyAncestor: false },
  { grepAncestor: 'deny', pathsAncestor: 'allow', denyAncestor: true },
  { grepAncestor: 'deny', pathsAncestor: 'deny', denyAncestor: true },
]
for (const { grepAncestor, pathsAncestor, denyAncestor } of folderMatrix) {
  const guard = createHarness({
    config: {
      folders: [{ root: ws.repo, names: ['tmp', '.tmp'], listing: 'allow' }],
      grepAncestor,
      pathsAncestor,
    },
    cwd: ws.root,
  })
  const label = `folders grepAncestor=${grepAncestor} pathsAncestor=${pathsAncestor}`
  const expect = async (name, args, why) => {
    if (denyAncestor) await denied(guard, name, args, `${label}：${why}`)
    else await allowed(guard, name, args, `${label}：${why}`)
  }
  // repo/sub 与 repo 本身都是包含 tmp 的范围目录。
  await expect('grep', { pattern: 'TMP', path: 'repo/sub' }, 'grep 目录祖先')
  await expect('grep', { pattern: 'TMP', path: 'repo' }, 'grep 规则根祖先')
  await expect('read', { file_path: 'repo/sub' }, 'read 目录祖先')
  await expect('bash', { command: `ls ${ws.repoSub}` }, 'shell ls 目录祖先')
  await expect('mcp__custom__list', { path: 'repo/sub' }, '未知工具目录祖先')
  await allowed(guard, 'glob', { pattern: '*', path: 'repo/sub' }, `${label}：glob 祖先始终放行`)
}

// folder 规则根内部的普通文件：默认 grepAncestor=deny 下内容访问 / 变更访问 / grep / shell / 未知工具都放行。
{
  const guard = createHarness({
    config: {
      folders: [{ root: ws.repo, names: ['tmp', '.tmp'], listing: 'allow' }],
      grepAncestor: 'deny',
      pathsAncestor: 'deny',
    },
    cwd: ws.root,
  })
  await allowed(guard, 'read', { file_path: 'repo/sub/normal.txt' }, 'folder 根内普通文件内容访问')
  await allowed(guard, 'write', { file_path: 'repo/sub/normal.txt', content: 'x' }, 'folder 根内普通文件变更访问')
  await allowed(guard, 'edit', { file_path: 'repo/sub/normal.txt', old_string: 'normal', new_string: 'x' }, 'folder 根内普通文件 edit')
  await allowed(guard, 'apply_patch', { input: '*** Begin Patch\n*** Update File: repo/sub/normal.txt\n@@\n-normal\n+x\n*** End Patch' }, 'folder 根内普通文件 apply_patch')
  await allowed(guard, 'apply_patch', { input: '*** Begin Patch\n*** Add File: repo/sub/new.txt\n+hello\n*** End Patch' }, 'folder 根内新文件 apply_patch')
  await allowed(guard, 'apply_patch', { input: '*** Begin Patch\n*** Add File: repo/newdir/new.txt\n+hello\n*** End Patch' }, 'folder 根内子目录新文件 apply_patch')
  await allowed(guard, 'grep', { pattern: 'normal', path: 'repo/sub/normal.txt' }, 'grep 显式普通文件跳过祖先')
  await allowed(guard, 'bash', { command: `cat ${ws.repoNormal}` }, 'shell 内容访问 folder 根内普通文件')
  await allowed(guard, 'bash', { command: `ls ${ws.repoNormal}` }, 'shell 列 folder 根内普通文件')
  await allowed(guard, 'bash', { command: `echo hi > ${ws.repoNormal}` }, 'shell 变更访问 folder 根内普通文件')
  await allowed(guard, 'bash', { command: `mkdir ${join(ws.repoSub, 'newdir')}` }, 'shell 在 folder 根内建子目录')
  await allowed(guard, 'mcp__custom__get', { path: 'repo/sub/normal.txt' }, '未知工具内容访问 folder 根内普通文件')
  await allowed(guard, 'mcp__custom__write', { path: 'repo/sub/new.txt', content: 'x' }, '未知工具变更访问 folder 根内普通文件')

  // 同一批 harness 下目录祖先仍被拒。
  await denied(guard, 'read', { file_path: 'repo/sub' }, 'folder 根内目录祖先（read）')
  await denied(guard, 'grep', { pattern: 'normal', path: 'repo/sub' }, 'folder 根内目录祖先（grep）')
  await denied(guard, 'bash', { command: `ls ${ws.repoSub}` }, 'folder 根内目录祖先（shell）')
  await denied(guard, 'mcp__custom__list', { path: 'repo/sub' }, 'folder 根内目录祖先（未知工具）')
  await denied(guard, 'bash', { command: `cat ${ws.repoTmpFile}` }, 'folder 内受保护文件直接命中')
  await denied(guard, 'read', { file_path: ws.repoTmpFile }, 'folder 内受保护文件直接命中（read）')
  await denied(guard, 'write', { file_path: join(ws.repoTmp, 'new.txt'), content: 'x' }, 'folder 受保护目录内新文件变更访问')
  await denied(guard, 'grep', { pattern: 'TMP', path: ws.repoTmp }, 'grep 受保护目录直接命中')
}

// 默认 grepAncestor=deny + 默认 pathsAncestor=inherit：只配 folders 时规则根内普通文件同样放行。
{
  const guard = createHarness({
    config: { folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }] },
    cwd: ws.root,
  })
  await allowed(guard, 'read', { file_path: ws.repoNormal }, '默认配置：folder 根内普通文件内容访问')
  await allowed(guard, 'write', { file_path: ws.repoNormal, content: 'x' }, '默认配置：folder 根内普通文件变更访问')
  await allowed(guard, 'bash', { command: `cat ${ws.repoNormal}` }, '默认配置：shell 内容访问 folder 根内普通文件')
  await allowed(guard, 'bash', { command: `echo hi > ${ws.repoNormal}` }, '默认配置：shell 变更访问 folder 根内普通文件')
  await denied(guard, 'read', { file_path: ws.repoSub }, '默认配置：folder 目录祖先拒绝')
  await denied(guard, 'grep', { pattern: 'normal', path: ws.repoSub }, '默认配置：grep 目录祖先拒绝')
}

// ---- 多条目命中同一祖先：任一 deny 即拒绝 ----
{
  // folders 允许但显式 paths 拒绝 repo 祖先。
  const folderAllowPathDeny = createHarness({
    config: {
      paths: [repoOther],
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
      grepAncestor: 'allow',
      pathsAncestor: 'deny',
    },
    cwd: ws.root,
  })
  await denied(folderAllowPathDeny, 'grep', { pattern: 'x', path: ws.repo }, 'folders allow + paths deny 同一祖先（grep）')
  await denied(folderAllowPathDeny, 'read', { file_path: ws.repo }, 'folders allow + paths deny 同一祖先（read）')
  await denied(folderAllowPathDeny, 'bash', { command: `ls ${ws.repo}` }, 'folders allow + paths deny 同一祖先（shell）')
  await denied(folderAllowPathDeny, 'mcp__custom__list', { path: ws.repo }, 'folders allow + paths deny 同一祖先（未知工具）')

  // folders 拒绝但显式 paths 允许 repo 祖先。
  const folderDenyPathAllow = createHarness({
    config: {
      paths: [repoOther],
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
      grepAncestor: 'deny',
      pathsAncestor: 'allow',
    },
    cwd: ws.root,
  })
  await denied(folderDenyPathAllow, 'grep', { pattern: 'x', path: ws.repo }, 'folders deny + paths allow 同一祖先（grep）')
  await denied(folderDenyPathAllow, 'read', { file_path: ws.repo }, 'folders deny + paths allow 同一祖先（read）')
  await denied(folderDenyPathAllow, 'bash', { command: `ls ${ws.repo}` }, 'folders deny + paths allow 同一祖先（shell）')

  // 两者都 allow 才放行。
  const bothAllow = createHarness({
    config: {
      paths: [repoOther],
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
      grepAncestor: 'allow',
      pathsAncestor: 'allow',
    },
    cwd: ws.root,
  })
  await allowed(bothAllow, 'grep', { pattern: 'x', path: ws.repo }, '两条目都 allow：grep 祖先放行')
  await allowed(bothAllow, 'bash', { command: `ls ${ws.repo}` }, '两条目都 allow：shell 祖先放行')
}

// 同一路径直接命中多个条目：任一条目不可列就拒绝（glob / shell 列目录）。
{
  const mixed = createHarness({
    config: {
      paths: [ws.repoTmp, ws.repoTmpFile],
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
    },
    cwd: ws.root,
  })
  await denied(mixed, 'glob', { pattern: '*', path: ws.repoTmp }, 'glob 直接命中多个条目，任一不可列即拒绝')
  await denied(mixed, 'bash', { command: `ls ${ws.repoTmp}` }, 'shell 列目录直接命中多个条目，任一不可列即拒绝')
  await denied(mixed, 'bash', { command: `cat ${ws.repoTmpFile}` }, 'shell 内容访问文件直接命中多个条目')
  await denied(mixed, 'read', { file_path: ws.repoTmpFile }, 'read 直接命中多个条目')
}

// ---- 变更访问祖先：无条件拒绝（不看祖先策略）；folder 根内部普通文件 / 子目录不算变更访问祖先 ----
{
  const guard = createHarness({
    config: { paths: [ws.secretDir], pathsAncestor: 'allow', grepAncestor: 'allow' },
    cwd: ws.root,
  })
  let decision = await denied(guard, 'bash', { command: `rm -rf ${ws.root}` }, '显式 paths：变更访问目录祖先（rm）')
  assert.match(decision?.reason ?? '', /访问被拒绝/, '变更访问祖先按访问拒绝')
  await denied(guard, 'bash', { command: `touch ${ws.root}` }, '显式 paths：变更访问目录祖先（touch）')
  await denied(guard, 'write', { file_path: ws.root, content: 'x' }, '显式 paths：write 目录祖先')
  await denied(guard, 'edit', { file_path: ws.root, old_string: 'a', new_string: 'b' }, '显式 paths：edit 目录祖先')
  await denied(guard, 'apply_patch', { input: `*** Begin Patch\n*** Add File: ${ws.root}\n+x\n*** End Patch` }, '显式 paths：apply_patch 目录祖先')
  await denied(guard, 'bash', { command: `rm -rf ${ws.secretDir}` }, '显式 paths：直接变更访问受保护目录')
  await allowed(guard, 'bash', { command: `echo hi > ${ws.publicFile}` }, '显式 paths：变更访问祖先旁边的普通文件')
  await allowed(guard, 'bash', { command: `cat ${ws.publicFile}` }, '显式 paths：内容访问祖先旁边的普通文件')
  await allowed(guard, 'write', { file_path: join(ws.root, 'new.txt'), content: 'x' }, '显式 paths：普通文件变更访问')
  await allowed(guard, 'mcp__custom__write', { path: join(ws.root, 'new2.txt'), content: 'x' }, '显式 paths：未知工具普通文件变更访问')
}

// protectMutations=false：变更访问祖先与直接变更访问都放行，内容访问祖先仍按策略。
{
  const guard = createHarness({
    config: { paths: [ws.secretDir], protectMutations: false, pathsAncestor: 'deny' },
    cwd: ws.root,
  })
  await allowed(guard, 'bash', { command: `rm -rf ${ws.root}` }, 'protectMutations=false：变更访问祖先放行')
  await allowed(guard, 'write', { file_path: ws.root, content: 'x' }, 'protectMutations=false：write 祖先放行')
  await denied(guard, 'read', { file_path: ws.root }, 'protectMutations=false：内容访问祖先仍拒绝')
}

// folder 规则根及其父目录是变更访问祖先：无论 grepAncestor 如何都拒绝；根内普通文件变更访问放行。
for (const grepAncestor of ['allow', 'deny']) {
  const guard = createHarness({
    config: {
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
      grepAncestor,
      pathsAncestor: 'allow',
      protectMutations: true,
    },
    cwd: ws.root,
  })
  const label = `folders grepAncestor=${grepAncestor}`
  let decision = await denied(guard, 'bash', { command: `rm -rf ${ws.repo}` }, `${label}：变更访问 folder 规则根`)
  assert.match(decision?.reason ?? '', /访问被拒绝/, `${label}：变更访问规则根按访问拒绝`)
  await denied(guard, 'write', { file_path: ws.repo, content: 'x' }, `${label}：write folder 规则根`)
  await denied(guard, 'bash', { command: `rm -rf ${ws.root}` }, `${label}：变更访问规则根的父目录`)
  await denied(guard, 'bash', { command: `rm -rf ${ws.repoTmp}` }, `${label}：删受保护子目录`)
  await allowed(guard, 'bash', { command: `echo hi > ${ws.repoNormal}` }, `${label}：变更访问规则根内普通文件`)
  await allowed(guard, 'bash', { command: `mkdir ${join(ws.repoSub, 'fresh')}` }, `${label}：在规则根内建子目录`)
  await allowed(guard, 'write', { file_path: ws.repoNormal, content: 'x' }, `${label}：write 规则根内普通文件`)
  await allowed(guard, 'apply_patch', { input: '*** Begin Patch\n*** Add File: repo/sub/fresh.txt\n+x\n*** End Patch' }, `${label}：apply_patch 规则根内新文件`)
  await denied(guard, 'apply_patch', { input: '*** Begin Patch\n*** Add File: repo/sub/tmp/x.txt\n+x\n*** End Patch' }, `${label}：apply_patch 变更访问受保护目录`)
  await denied(guard, 'bash', { command: `echo hi > ${ws.repoTmpFile}` }, `${label}：shell 变更访问受保护文件`)
}

// 显式 paths 的变更访问祖先在默认 pathsAncestor=inherit（grepAncestor=allow）下同样拒绝。
{
  const guard = createHarness({
    config: { paths: [ws.secretDir], grepAncestor: 'allow' },
    cwd: ws.root,
  })
  await denied(guard, 'bash', { command: `rm -rf ${ws.root}` }, 'inherit 自 allow 时变更访问祖先仍无条件拒绝')
}

console.log('ancestor-policy.test: ok')
