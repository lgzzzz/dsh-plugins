/**
 * 只拒直接命中的受保护路径：
 *   - 显式 `paths` 条目：目标自身及其目录子树拒绝；父目录 / 祖先目录的读取、列目录、
 *     搜索、变更访问全部放行；
 *   - `folders` 条目：命中的 `tmp` / `.tmp` 目录及其子树拒绝；规则根与规则根内其它目录 /
 *     文件放行（包括对规则根及其父目录的变更访问）；
 *   - 各通道（工具、shell、未知工具、ctx.fs、db_*）同一口径；多条目直接命中仍按最严处理。
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHarness, createWorkspace } from './helpers.mjs'

const ws = createWorkspace()
// folder 规则根内另放一个普通受保护文件，用于多条目直接命中的混合用例。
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

// ---- 显式 paths 条目：自身的祖先目录全部放行，直接命中才拒绝 ----
{
  const guard = createHarness({ config: { paths: [ws.secret, ws.secretDir] }, cwd: ws.root })
  // ws.root 是受保护文件 / 目录的父目录，但不在配置里：读取、列目录、搜索、写入都放行。
  await allowed(guard, 'read', { file_path: ws.root }, '读取祖先目录')
  await allowed(guard, 'read_image', { file_path: ws.root }, 'read_image 读祖先目录')
  await allowed(guard, 'grep', { pattern: 'TOP' }, 'grep 省略 path 按 cwd（祖先目录）搜索')
  await allowed(guard, 'grep', { pattern: 'TOP', path: ws.root }, 'grep 显式祖先目录')
  await allowed(guard, 'bash', { command: `ls ${ws.root}` }, 'shell ls 祖先目录')
  await allowed(guard, 'bash', { command: `find ${ws.root} -maxdepth 1` }, 'shell find 祖先目录')
  await allowed(guard, 'bash', { command: `rm -rf ${ws.root}` }, 'shell 变更访问祖先目录')
  await allowed(guard, 'write', { file_path: ws.root, content: 'x' }, 'write 祖先目录')
  await allowed(guard, 'edit', { file_path: ws.root, old_string: 'a', new_string: 'b' }, 'edit 祖先目录')
  await allowed(guard, 'apply_patch', { input: `*** Begin Patch\n*** Add File: ${join(ws.root, 'new.txt')}\n+x\n*** End Patch` }, 'apply_patch 在祖先目录新增')
  await allowed(guard, 'mcp__custom__list', { path: ws.root }, '未知工具路径为祖先目录')
  await allowed(guard, 'mcp__custom__write', { path: ws.root, content: 'x' }, '未知工具变更访问祖先目录')
  await allowed(guard, 'bash', { command: `ls ${ws.root} && cat ${ws.publicFile}` }, '祖先目录里的普通文件')
  await allowed(guard, 'glob', { pattern: '*', path: ws.root }, 'glob 扫祖先目录')

  // 直接命中：文件自身、目录自身及其子树、目录内的新文件。
  await denied(guard, 'read', { file_path: ws.secret }, '直接读取受保护文件')
  await denied(guard, 'read', { file_path: ws.secretDir }, '直接读取受保护目录')
  await denied(guard, 'read', { file_path: ws.nested }, '读取受保护目录里的文件')
  await denied(guard, 'write', { file_path: ws.secret, content: 'x' }, '变更访问受保护文件')
  await denied(guard, 'write', { file_path: join(ws.secretDir, 'new.txt'), content: 'x' }, '在受保护目录里新建')
  await denied(guard, 'edit', { file_path: ws.secretDir, old_string: 'a', new_string: 'b' }, 'edit 直接命中受保护目录')
  await denied(guard, 'apply_patch', { input: `*** Begin Patch\n*** Add File: ${join(ws.secretDir, 'new.txt')}\n+x\n*** End Patch` }, 'apply_patch 直接命中受保护目录')
  await denied(guard, 'grep', { pattern: 'TOP', path: ws.secret }, 'grep 直接搜受保护文件')
  await denied(guard, 'grep', { pattern: 'TOP', path: ws.secretDir }, 'grep 直接搜受保护目录')
  await denied(guard, 'bash', { command: `ls ${ws.secretDir}` }, 'shell 列受保护目录')
  await denied(guard, 'bash', { command: `cat ${ws.secret}` }, 'shell 读受保护文件')
  await denied(guard, 'bash', { command: `cat ${ws.nested}` }, 'shell 读受保护目录里的文件')
  await denied(guard, 'bash', { command: `rm -rf ${ws.secretDir}` }, 'shell 删受保护目录')
  await denied(guard, 'bash', { command: `touch ${ws.secret}` }, 'shell 变更访问受保护文件')
  await denied(guard, 'mcp__custom__get', { path: ws.secret }, '未知工具直接访问受保护文件')
  await denied(guard, 'mcp__custom__write', { path: ws.nested, content: 'x' }, '未知工具直接变更访问受保护目录内文件')
  await denied(guard, 'glob', { pattern: '*', path: ws.secretDir }, 'glob 指向受保护目录')
}

// ---- folders 条目：命中的 tmp / .tmp 子树拒绝，规则根及其祖先放行 ----
{
  const guard = createHarness({
    config: { folders: [{ root: ws.repo, names: ['tmp', '.tmp'], listing: 'allow' }] },
    cwd: ws.root,
  })
  // 规则根、规则根内目录 / 普通文件都不在配置的目录名里：读、搜、列、写全部放行。
  await allowed(guard, 'read', { file_path: ws.repoSub }, '读取规则根内普通目录')
  await allowed(guard, 'read', { file_path: ws.repo }, '读取规则根')
  await allowed(guard, 'write', { file_path: ws.repoSub, content: 'x' }, '变更访问规则根内普通目录')
  await allowed(guard, 'write', { file_path: ws.repo, content: 'x' }, '变更访问规则根')
  await allowed(guard, 'bash', { command: `rm -rf ${ws.repo}` }, 'shell 删规则根')
  await allowed(guard, 'bash', { command: `rm -rf ${ws.repoSub}` }, 'shell 删规则根内普通目录')
  await allowed(guard, 'grep', { pattern: 'TMP', path: 'repo/sub' }, 'grep 规则根内目录')
  await allowed(guard, 'grep', { pattern: 'TMP', path: 'repo' }, 'grep 规则根')
  await allowed(guard, 'bash', { command: `ls ${ws.repoSub}` }, 'shell ls 规则根内目录')
  await allowed(guard, 'mcp__custom__list', { path: 'repo/sub' }, '未知工具路径为规则根内目录')
  await allowed(guard, 'read', { file_path: 'repo/sub/normal.txt' }, '读取规则根内普通文件')
  await allowed(guard, 'write', { file_path: 'repo/sub/normal.txt', content: 'x' }, '变更访问规则根内普通文件')
  await allowed(guard, 'bash', { command: `echo hi > ${ws.repoNormal}` }, 'shell 变更访问规则根内普通文件')
  await allowed(guard, 'apply_patch', { input: '*** Begin Patch\n*** Add File: repo/sub/new.txt\n+hello\n*** End Patch' }, 'apply_patch 在规则根内新增')
  await allowed(guard, 'glob', { pattern: '*', path: 'repo/sub' }, 'glob 扫规则根内目录')

  // 命中 tmp / .tmp 目录名及其子树：拒绝。
  await denied(guard, 'read', { file_path: ws.repoTmpFile }, '读取 tmp 目录里的文件')
  await denied(guard, 'read', { file_path: ws.repoTmpDeep }, '读取 tmp 子目录里的文件')
  await denied(guard, 'read', { file_path: ws.repoDotTmpFile }, '读取 .tmp 目录里的文件')
  await denied(guard, 'write', { file_path: join(ws.repoTmp, 'new.txt'), content: 'x' }, '在 tmp 目录里新建')
  await denied(guard, 'write', { file_path: ws.repoTmpFile, content: 'x' }, '变更访问 tmp 目录里的文件')
  await denied(guard, 'grep', { pattern: 'TMP', path: 'repo/sub/tmp' }, 'grep tmp 目录')
  await denied(guard, 'bash', { command: `cat ${ws.repoTmpFile}` }, 'shell 读 tmp 目录里的文件')
  await denied(guard, 'bash', { command: `echo hi > ${ws.repoTmpFile}` }, 'shell 写 tmp 目录里的文件')
  await denied(guard, 'bash', { command: `rm -rf ${ws.repoTmp}` }, 'shell 删 tmp 目录')
  await denied(guard, 'mcp__custom__get', { path: ws.repoTmpFile }, '未知工具读取 tmp 目录里的文件')
  await denied(guard, 'apply_patch', { input: '*** Begin Patch\n*** Add File: repo/sub/tmp/x.txt\n+x\n*** End Patch' }, 'apply_patch 在 tmp 目录内新增')
}

// ---- 默认配置（无祖先策略）：规则根及其祖先、规则根内普通目录同样放行 ----
{
  const guard = createHarness({
    config: { folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }] },
    cwd: ws.root,
  })
  await allowed(guard, 'read', { file_path: ws.repoNormal }, '默认配置：规则根内普通文件内容访问')
  await allowed(guard, 'write', { file_path: ws.repoNormal, content: 'x' }, '默认配置：规则根内普通文件变更访问')
  await allowed(guard, 'bash', { command: `cat ${ws.repoNormal}` }, '默认配置：shell 内容访问规则根内普通文件')
  await allowed(guard, 'bash', { command: `echo hi > ${ws.repoNormal}` }, '默认配置：shell 变更访问规则根内普通文件')
  await allowed(guard, 'read', { file_path: ws.repoSub }, '默认配置：读取规则根内普通目录')
  await allowed(guard, 'grep', { pattern: 'normal', path: ws.repoSub }, '默认配置：grep 规则根内普通目录')
  await allowed(guard, 'bash', { command: `ls ${ws.repo}` }, '默认配置：shell 列规则根')
  await allowed(guard, 'bash', { command: `rm -rf ${ws.repo}` }, '默认配置：shell 删规则根')
  await denied(guard, 'read', { file_path: ws.repoTmpFile }, '默认配置：直接命中 tmp 目录内文件仍拒绝')
  await denied(guard, 'bash', { command: `rm -rf ${ws.repoTmp}` }, '默认配置：直接命中 tmp 目录仍拒绝')
}

// ---- 同一路径直接命中多个条目：任一条目不可列就拒绝（glob / shell 列目录） ----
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

// ---- protectMutations=false：直接变更访问放行，内容访问仍拒绝 ----
{
  const guard = createHarness({
    config: { paths: [ws.secretDir], protectMutations: false },
    cwd: ws.root,
  })
  await allowed(guard, 'bash', { command: `rm -rf ${ws.secretDir}` }, 'protectMutations=false：变更访问受保护目录放行')
  await allowed(guard, 'write', { file_path: ws.secretDir, content: 'x' }, 'protectMutations=false：write 受保护目录放行')
  await denied(guard, 'read', { file_path: ws.secretDir }, 'protectMutations=false：内容访问受保护目录仍拒绝')
}

console.log('ancestor-policy.test: ok')