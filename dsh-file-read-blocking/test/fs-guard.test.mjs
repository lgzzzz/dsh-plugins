/**
 * ctx.fs 守卫（假 fs 服务，方法都在原型上）：
 *   - 工具执行内 / 外；内容访问、元数据 / 列目录（listing allow/deny）、变更访问、移动；
 *   - 祖先判定只对已存在目录生效，`pathsAncestor` / `grepAncestor`、`protectMutations`；
 *   - 相对路径按 store.cwd 与 `opts.cwd` / `fs.config.cwd`；
 *   - `processPath` / displayPath 目标解析；restore / dispose / 服务替换；
 *   - 空 entries / 没有 ctx.inject 时的防御。
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createFakeFs, createHarness, createWorkspace } from './helpers.mjs'
import { installFsGuard } from '../src/fs-guard.ts'
import { resolveProtectedPaths } from '../src/paths.ts'

const ws = createWorkspace()

const GUARDED = [
  'stat', 'lstat', 'listDir', 'watch',
  'readText', 'streamText', 'readBytes', 'readByteRange', 'readRegular',
  'writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile', 'moveFile',
]
const CONTENT_READS = ['readText', 'streamText', 'readBytes', 'readByteRange', 'readRegular']
const WRITE_METHODS = ['writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile']

const methodCalled = (fake, name) => fake.calls.some(call => call.name === name)

const expectReject = async (guard, fn, pattern, why) => {
  await assert.rejects(
    () => guard.runInTool(fn),
    (error) => {
      assert.ok(error instanceof Error, `应抛 Error：${why}`)
      assert.match(error.message, /dsh-file-read-blocking/, `拒绝消息含插件名：${why}`)
      assert.match(error.message, pattern, `拒绝消息匹配 ${pattern}：${why}`)
      return true
    },
  )
}
const expectAllowInTool = async (guard, fn, why) => {
  try {
    return await guard.runInTool(fn)
  } catch (error) {
    assert.fail(`应放行：${why}，实际拒绝：${error?.message}`)
  }
}
const expectAllowOutside = async (guard, fn, why) => {
  try {
    return await guard.outsideTool(fn)
  } catch (error) {
    assert.fail(`工具外应放行：${why}，实际拒绝：${error?.message}`)
  }
}

// ---- 基本挂载：假 fs 的原型方法都装上自有 wrapper，effect 带标签 ----
const baseFake = createFakeFs({ config: { cwd: ws.root } })
const base = createHarness({
  config: { paths: [ws.secret, ws.secretDir], protectMutations: true },
  cwd: ws.root,
  fs: baseFake.fs,
})
assert.equal(base.ctx.get('fs'), baseFake.fs, 'ctx.get(fs) 返回假服务')
for (const name of GUARDED) {
  assert.equal(Object.hasOwn(baseFake.fs, name), true, `守卫为 ${name} 安装自有 wrapper`)
  assert.notEqual(baseFake.fs[name], baseFake.proto[name], `${name} 当前是 wrapper`)
}
assert.equal(Object.hasOwn(baseFake.fs, 'processPath'), false, 'processPath 不被包装')
assert.equal(baseFake.fs.processPath, baseFake.proto.processPath, 'processPath 保持原型方法')
assert.ok(base.effects.some(entry => entry.active && entry.label === 'dsh-file-read-blocking fs guard'), 'effect 记录了守卫清理标签')

// ---- 内容访问：工具内直接命中即拒绝，工具外放行 ----
for (const method of CONTENT_READS) {
  baseFake.calls.length = 0
  await expectReject(base, () => baseFake.fs[method](ws.secret), /访问被拒绝/, `${method} 内容访问受保护文件`)
  assert.equal(methodCalled(baseFake, method), false, `${method} 直接拒绝时不调用原方法`)
  await expectReject(base, () => baseFake.fs[method](ws.nested), /访问被拒绝/, `${method} 内容访问受保护目录内文件`)
  await expectReject(base, () => baseFake.fs[method](ws.link), /访问被拒绝/, `${method} 经符号链接内容访问受保护文件`)
  await expectReject(base, () => baseFake.fs[method]('secret.txt'), /访问被拒绝/, `${method} 相对路径按 store.cwd`)
  await expectReject(base, () => baseFake.fs[method]({ displayPath: 'secret.txt' }), /访问被拒绝/, `${method} FsTarget displayPath`)

  baseFake.calls.length = 0
  const inside = await expectAllowInTool(base, () => baseFake.fs[method](ws.publicFile), `${method} 内容访问普通文件`)
  assert.notEqual(inside, undefined, `${method} 放行返回原结果`)
  assert.equal(methodCalled(baseFake, method), true, `${method} 放行调用原方法`)

  baseFake.calls.length = 0
  const outside = await expectAllowOutside(base, () => baseFake.fs[method](ws.secret), `${method} 工具外放行`)
  assert.notEqual(outside, undefined, `${method} 工具外放行返回原结果`)
  assert.equal(methodCalled(baseFake, method), true, `${method} 工具外放行调用原方法`)
}

// ---- 目标解析：优先 fs.processPath，失败退回 displayPath ----
{
  const customFake = createFakeFs({
    config: { cwd: ws.root },
    processPath: (target) => (target?.handle === 'secret' ? ws.secret : target?.displayPath),
  })
  const custom = createHarness({ config: { paths: [ws.secret] }, cwd: ws.root, fs: customFake.fs })
  await expectReject(custom, () => customFake.fs.readText({ handle: 'secret' }), /访问被拒绝/, 'processPath 把 handle 映射到受保护文件')
  assert.equal(customFake.calls.some(call => call.name === 'processPath'), true, '守卫调用了 processPath')
  await expectAllowInTool(custom, () => customFake.fs.readText({ handle: 'public' }), 'processPath 返回普通目标放行')
}
{
  const fallbackFake = createFakeFs({
    config: { cwd: ws.root },
    processPath: () => {
      throw new Error('unsupported target')
    },
  })
  const fallback = createHarness({ config: { paths: [ws.secret] }, cwd: ws.root, fs: fallbackFake.fs })
  await expectReject(fallback, () => fallbackFake.fs.readText({ displayPath: 'secret.txt' }), /访问被拒绝/, 'processPath 抛错时退回 displayPath')
}
{
  const targetKeyFake = createFakeFs({
    config: { cwd: ws.root },
    processPath: () => {
      throw new Error('unsupported target')
    },
  })
  const targetKey = createHarness({ config: { paths: [ws.secret] }, cwd: ws.root, fs: targetKeyFake.fs })
  await expectReject(targetKey, () => targetKeyFake.fs.readText({ targetKey: 'secret.txt' }), /访问被拒绝/, 'processPath 抛错时退回 targetKey')
}

// ---- 元数据 / 列目录：显式 paths 条目不可列，目录祖先按 pathsAncestor ----
for (const name of ['stat', 'listDir', 'watch']) {
  baseFake.calls.length = 0
  await expectReject(base, () => baseFake.fs[name](ws.secretDir), /访问被拒绝/, `${name} 直接命中受保护目录`)
  assert.equal(methodCalled(baseFake, name), false, `${name} 直接拒绝不调用原方法`)
}
baseFake.calls.length = 0
await expectReject(base, () => baseFake.fs.lstat(ws.secretDir, { cwd: ws.root }), /访问被拒绝/, 'lstat 直接命中受保护目录')
assert.equal(methodCalled(baseFake, 'lstat'), false, 'lstat 直接拒绝不调用原方法')
await expectReject(base, () => baseFake.fs.stat(ws.secret), /访问被拒绝/, 'stat 直接命中受保护文件')

baseFake.calls.length = 0
await expectReject(base, () => baseFake.fs.stat(ws.root), /访问被拒绝/, 'stat 目录祖先按 pathsAncestor=deny')
assert.equal(methodCalled(baseFake, 'stat'), true, 'stat 目录祖先先调原方法判断目录类型')
baseFake.calls.length = 0
await expectReject(base, () => baseFake.fs.listDir(ws.root), /访问被拒绝/, 'listDir 目录祖先按 pathsAncestor=deny')
assert.equal(methodCalled(baseFake, 'listDir'), false, 'listDir 祖先在调用前拒绝')
await expectReject(base, () => baseFake.fs.watch(ws.root), /访问被拒绝/, 'watch 目录祖先按 pathsAncestor=deny')
await expectReject(base, () => baseFake.fs.lstat(ws.root), /访问被拒绝/, 'lstat 目录祖先按 pathsAncestor=deny')

// denyList 两个分支的拒绝消息都以「访问被拒绝：」开头。
for (const [label, call] of [
  ['直接命中', () => baseFake.fs.listDir(ws.secretDir)],
  ['目录祖先', () => baseFake.fs.listDir(ws.root)],
]) {
  await assert.rejects(
    () => base.runInTool(call),
    (error) => {
      assert.ok(error.message.startsWith('访问被拒绝：'), `denyList ${label} 拒绝消息以「访问被拒绝：」开头：${error.message}`)
      return true
    },
  )
}

// 普通文件不是祖先范围：stat / lstat / listDir / watch 都放行。
await expectAllowInTool(base, () => baseFake.fs.stat(ws.publicFile), 'stat 普通文件（非目录祖先）')
await expectAllowInTool(base, () => baseFake.fs.lstat(ws.publicFile), 'lstat 普通文件（非目录祖先）')
await expectAllowInTool(base, () => baseFake.fs.listDir(ws.publicFile), 'listDir 普通文件（非目录祖先）')
await expectAllowInTool(base, () => baseFake.fs.watch(ws.publicFile), 'watch 普通文件（非目录祖先）')

// pathsAncestor 组合。
{
  const allowFake = createFakeFs({ config: { cwd: ws.root } })
  const allowGuard = createHarness({
    config: { paths: [ws.secret], grepAncestor: 'allow', pathsAncestor: 'allow' },
    cwd: ws.root,
    fs: allowFake.fs,
  })
  await expectAllowInTool(allowGuard, () => allowFake.fs.stat(ws.root), 'pathsAncestor=allow：stat 目录祖先放行')
  await expectAllowInTool(allowGuard, () => allowFake.fs.listDir(ws.root), 'pathsAncestor=allow：listDir 目录祖先放行')
  await expectAllowInTool(allowGuard, () => allowFake.fs.watch(ws.root), 'pathsAncestor=allow：watch 目录祖先放行')
  await expectAllowInTool(allowGuard, () => allowFake.fs.lstat(ws.root), 'pathsAncestor=allow：lstat 目录祖先放行')
}
{
  const denyFake = createFakeFs({ config: { cwd: ws.root } })
  const denyGuard = createHarness({
    config: { paths: [ws.secret], grepAncestor: 'allow', pathsAncestor: 'deny' },
    cwd: ws.root,
    fs: denyFake.fs,
  })
  await expectReject(denyGuard, () => denyFake.fs.stat(ws.root), /访问被拒绝/, 'grepAncestor=allow + pathsAncestor=deny：目录祖先拒绝')
}
{
  const allowFake = createFakeFs({ config: { cwd: ws.root } })
  const allowGuard = createHarness({
    config: { paths: [ws.secret], grepAncestor: 'deny', pathsAncestor: 'allow' },
    cwd: ws.root,
    fs: allowFake.fs,
  })
  await expectAllowInTool(allowGuard, () => allowFake.fs.stat(ws.root), 'grepAncestor=deny + pathsAncestor=allow：目录祖先放行')
}

// ---- folder 规则：listing=allow / deny、grepAncestor 祖先、规则根内普通文件 ----
{
  const folderFake = createFakeFs({ config: { cwd: ws.root } })
  const folder = createHarness({
    config: {
      folders: [{ root: ws.repo, names: ['tmp', '.tmp'], listing: 'allow' }],
      grepAncestor: 'deny',
    },
    cwd: ws.root,
    fs: folderFake.fs,
  })
  // listing=allow：直接命中可列 / stat，但内容访问仍拒绝。
  await expectAllowInTool(folder, () => folderFake.fs.stat(ws.repoTmp), 'listing=allow：stat tmp 目录')
  await expectAllowInTool(folder, () => folderFake.fs.listDir(ws.repoTmp), 'listing=allow：listDir tmp 目录')
  await expectAllowInTool(folder, () => folderFake.fs.watch(ws.repoTmp), 'listing=allow：watch tmp 目录')
  await expectAllowInTool(folder, () => folderFake.fs.lstat(ws.repoTmp, { cwd: ws.root }), 'listing=allow：lstat tmp 目录')
  await expectAllowInTool(folder, () => folderFake.fs.stat(ws.repoTmpFile), 'listing=allow：stat tmp 内文件')
  await expectAllowInTool(folder, () => folderFake.fs.listDir(ws.repoTmpNested), 'listing=allow：listDir tmp 子目录')
  await expectReject(folder, () => folderFake.fs.readText(ws.repoTmpFile), /访问被拒绝/, 'listing=allow：仍拒绝内容访问 tmp')

  // grepAncestor=deny：目录祖先拒绝；规则根内普通文件放行。
  await expectReject(folder, () => folderFake.fs.stat(ws.repoSub), /访问被拒绝/, 'folder 目录祖先 stat 拒绝')
  await expectReject(folder, () => folderFake.fs.listDir(ws.repoSub), /访问被拒绝/, 'folder 目录祖先 listDir 拒绝')
  await expectReject(folder, () => folderFake.fs.watch(ws.repoSub), /访问被拒绝/, 'folder 目录祖先 watch 拒绝')
  await expectReject(folder, () => folderFake.fs.stat(ws.repo), /访问被拒绝/, 'folder 规则根 stat 拒绝')
  await expectReject(folder, () => folderFake.fs.listDir(ws.repo), /访问被拒绝/, 'folder 规则根 listDir 拒绝')
  await expectAllowInTool(folder, () => folderFake.fs.stat(ws.repoNormal), 'folder 根内普通文件 stat 放行')
  await expectAllowInTool(folder, () => folderFake.fs.lstat(ws.repoNormal, { cwd: ws.root }), 'folder 根内普通文件 lstat 放行')
  await expectAllowInTool(folder, () => folderFake.fs.listDir(ws.repoNormal), 'folder 根内普通文件 listDir 放行')
  await expectAllowInTool(folder, () => folderFake.fs.watch(ws.repoNormal), 'folder 根内普通文件 watch 放行')
  await expectAllowInTool(folder, () => folderFake.fs.readText(ws.repoNormal), 'folder 根内普通文件内容访问放行')

  // moveFile 在 folder 规则下：source 按内容访问、destination 按变更访问。
  await expectReject(folder, () => folderFake.fs.moveFile(ws.repoTmpFile, ws.publicFile), /访问被拒绝/, 'folder moveFile source tmp 文件')
  await expectReject(folder, () => folderFake.fs.moveFile(ws.publicFile, ws.repoTmpFile), /访问被拒绝/, 'folder moveFile destination tmp 文件')
  await expectReject(folder, () => folderFake.fs.moveFile(ws.publicFile, ws.repo), /访问被拒绝/, 'folder moveFile destination 规则根变更访问祖先')
  await expectAllowInTool(folder, () => folderFake.fs.moveFile(ws.repoNormal, join(ws.repoSub, 'moved.txt')), 'folder moveFile 规则根内普通文件放行')
}
{
  // listing 默认 deny：目录自身连 stat / listDir / watch 都拒绝。
  const hiddenFake = createFakeFs({ config: { cwd: ws.root } })
  const hidden = createHarness({
    config: { folders: [{ root: ws.repo, names: ['tmp'] }] },
    cwd: ws.root,
    fs: hiddenFake.fs,
  })
  await expectReject(hidden, () => hiddenFake.fs.stat(ws.repoTmp), /访问被拒绝/, 'listing=deny：stat tmp 拒绝')
  await expectReject(hidden, () => hiddenFake.fs.listDir(ws.repoTmp), /访问被拒绝/, 'listing=deny：listDir tmp 拒绝')
  await expectReject(hidden, () => hiddenFake.fs.watch(ws.repoTmp), /访问被拒绝/, 'listing=deny：watch tmp 拒绝')
  await expectAllowInTool(hidden, () => hiddenFake.fs.stat(ws.repoNormal), 'listing=deny：规则根内普通文件 stat 放行')
  await expectAllowInTool(hidden, () => hiddenFake.fs.listDir(ws.repoNormal), 'listing=deny：规则根内普通文件 listDir 放行')
  await expectAllowInTool(hidden, () => hiddenFake.fs.readText(ws.repoNormal), 'listing=deny：规则根内普通文件内容访问放行')
  await expectAllowInTool(hidden, () => hiddenFake.fs.writeText(ws.repoNormal), 'listing=deny：规则根内普通文件变更访问放行')
  await expectAllowInTool(hidden, () => hiddenFake.fs.writeText(join(ws.repoSub, 'fresh.txt')), 'listing=deny：规则根内子目录新文件变更访问放行')
  await expectReject(hidden, () => hiddenFake.fs.stat(ws.repoSub), /访问被拒绝/, 'listing=deny：目录祖先 stat 拒绝')
  await expectReject(hidden, () => hiddenFake.fs.readText(ws.repoTmpFile), /访问被拒绝/, 'listing=deny：内容访问 tmp 拒绝')
}
{
  // 同一路径直接命中多个条目：只有全部 listable 才放行，否则拒绝。
  const mixedFake = createFakeFs({ config: { cwd: ws.root } })
  const mixed = createHarness({
    config: {
      paths: [ws.repoTmp],
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
    },
    cwd: ws.root,
    fs: mixedFake.fs,
  })
  await expectReject(mixed, () => mixedFake.fs.stat(ws.repoTmp), /访问被拒绝/, '直接命中多个条目，任一不可列即拒绝（stat）')
  await expectReject(mixed, () => mixedFake.fs.listDir(ws.repoTmp), /访问被拒绝/, '直接命中多个条目，任一不可列即拒绝（listDir）')
  await expectReject(mixed, () => mixedFake.fs.readText(ws.repoTmpFile), /访问被拒绝/, '直接命中多个条目内容访问仍拒绝')
}
{
  // folder 祖先用 grepAncestor；同一 harness 里的显式 paths 用 pathsAncestor。
  const mixedFake = createFakeFs({ config: { cwd: ws.root } })
  const mixed = createHarness({
    config: {
      paths: [ws.secret],
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
      grepAncestor: 'allow',
      pathsAncestor: 'deny',
    },
    cwd: ws.root,
    fs: mixedFake.fs,
  })
  await expectAllowInTool(mixed, () => mixedFake.fs.listDir(ws.repoSub), 'folder 祖先跟随 grepAncestor=allow')
  await expectAllowInTool(mixed, () => mixedFake.fs.stat(ws.repoSub), 'folder 祖先 stat 跟随 grepAncestor=allow')
  await expectReject(mixed, () => mixedFake.fs.listDir(ws.root), /访问被拒绝/, '显式 paths 祖先跟随 pathsAncestor=deny')
  await expectReject(mixed, () => mixedFake.fs.stat(ws.root), /访问被拒绝/, '显式 paths 目录祖先 stat 拒绝')
}

// ---- 变更访问：protectMutations 时直接命中与变更访问祖先都拒绝；folder 根内普通文件变更访问放行 ----
for (const method of WRITE_METHODS) {
  baseFake.calls.length = 0
  await expectReject(base, () => baseFake.fs[method](ws.secret), /访问被拒绝/, `${method} 变更访问受保护文件`)
  assert.equal(methodCalled(baseFake, method), false, `${method} 直接拒绝不调用原方法`)
  await expectReject(base, () => baseFake.fs[method](join(ws.secretDir, 'new.txt')), /访问被拒绝/, `${method} 在受保护目录内新建`)
  await expectReject(base, () => baseFake.fs[method](ws.root), /访问被拒绝/, `${method} 变更访问目录祖先`)
  await expectReject(base, () => baseFake.fs[method]('secret.txt'), /访问被拒绝/, `${method} 相对路径变更访问`)
  await expectReject(base, () => baseFake.fs[method]({ displayPath: 'secrets/new.txt' }), /访问被拒绝/, `${method} FsTarget`)

  baseFake.calls.length = 0
  const result = await expectAllowInTool(base, () => baseFake.fs[method](ws.publicFile), `${method} 变更访问普通文件`)
  assert.notEqual(result, undefined, `${method} 变更访问普通文件返回原结果`)
  assert.equal(methodCalled(baseFake, method), true, `${method} 变更访问普通文件调用原方法`)
}
{
  // protectMutations=false：变更访问与变更访问祖先放行，内容访问 / moveFile source 仍拒绝。
  const readOnlyFake = createFakeFs({ config: { cwd: ws.root } })
  const readOnly = createHarness({
    config: { paths: [ws.secret, ws.secretDir], protectMutations: false },
    cwd: ws.root,
    fs: readOnlyFake.fs,
  })
  await expectAllowInTool(readOnly, () => readOnlyFake.fs.writeText(ws.secret), 'protectMutations=false：变更访问受保护文件放行')
  await expectAllowInTool(readOnly, () => readOnlyFake.fs.deleteFile(ws.secret), 'protectMutations=false：删受保护文件放行')
  await expectAllowInTool(readOnly, () => readOnlyFake.fs.writeText(ws.root), 'protectMutations=false：变更访问祖先放行')
  await expectReject(readOnly, () => readOnlyFake.fs.readText(ws.secret), /访问被拒绝/, 'protectMutations=false：内容访问仍拒绝')
  await expectReject(readOnly, () => readOnlyFake.fs.moveFile(ws.secret, ws.publicFile), /访问被拒绝/, 'protectMutations=false：moveFile source 仍拒绝')
  await expectAllowInTool(readOnly, () => readOnlyFake.fs.moveFile(ws.publicFile, ws.secret), 'protectMutations=false：moveFile destination 变更访问放行')
}
{
  // folder 规则根内普通文件 / 子目录变更访问不算变更访问祖先；规则根及其父目录变更访问拒绝。
  const folderFake = createFakeFs({ config: { cwd: ws.root } })
  const folder = createHarness({
    config: {
      folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
      grepAncestor: 'allow',
      protectMutations: true,
    },
    cwd: ws.root,
    fs: folderFake.fs,
  })
  await expectAllowInTool(folder, () => folderFake.fs.writeText(ws.repoNormal), 'folder 根内普通文件变更访问放行')
  await expectAllowInTool(folder, () => folderFake.fs.editText(ws.repoNormal), 'folder 根内普通文件 editText 放行')
  await expectAllowInTool(folder, () => folderFake.fs.writeBytes(join(ws.repoSub, 'fresh.bin')), 'folder 根内子目录新文件变更访问放行')
  await expectAllowInTool(folder, () => folderFake.fs.deleteFile(join(ws.repoSub, 'fresh.txt')), 'folder 根内普通文件 deleteFile 放行')
  await expectReject(folder, () => folderFake.fs.writeText(ws.repoTmpFile), /访问被拒绝/, 'folder 受保护文件变更访问拒绝')
  await expectReject(folder, () => folderFake.fs.writeText(join(ws.repoTmp, 'new.txt')), /访问被拒绝/, 'folder 受保护目录内新建拒绝')
  await expectReject(folder, () => folderFake.fs.writeText(ws.repo), /访问被拒绝/, 'folder 规则根变更访问祖先拒绝')
  await expectReject(folder, () => folderFake.fs.writeText(ws.root), /访问被拒绝/, 'folder 规则根父目录变更访问祖先拒绝')
  await expectReject(folder, () => folderFake.fs.deleteFile(ws.repo), /访问被拒绝/, 'folder 规则根 deleteFile 拒绝')
}

// ---- 相对路径解析：store.cwd、opts.cwd、fs.config.cwd ----
{
  // fs.config.cwd 在另一个目录：非 lstat 方法仍按 store.cwd；lstat 优先 opts.cwd / fs.config.cwd。
  const elsewhereFake = createFakeFs({ config: { cwd: ws.repo } })
  const elsewhere = createHarness({
    config: { paths: [ws.secret] },
    cwd: ws.root,
    fs: elsewhereFake.fs,
  })
  await expectReject(elsewhere, () => elsewhereFake.fs.readText('secret.txt'), /访问被拒绝/, 'readText 相对路径按 store.cwd（不是 fs.config.cwd）')
  await expectReject(elsewhere, () => elsewhereFake.fs.writeText('secret.txt'), /访问被拒绝/, 'writeText 相对路径按 store.cwd')
  await expectReject(elsewhere, () => elsewhereFake.fs.stat('secret.txt'), /访问被拒绝/, 'stat 相对路径按 store.cwd 直接命中')
  await expectAllowInTool(elsewhere, () => elsewhereFake.fs.lstat('secret.txt'), 'lstat 相对路径优先 fs.config.cwd')
  await expectReject(elsewhere, () => elsewhereFake.fs.lstat('secret.txt', { cwd: ws.root }), /访问被拒绝/, 'lstat opts.cwd 覆盖 fs.config.cwd')
}
{
  // 没有 fs.config.cwd 时 lstat 退回 store.cwd。
  const noConfigFake = createFakeFs()
  const noConfig = createHarness({
    config: { paths: [ws.secret] },
    cwd: ws.root,
    fs: noConfigFake.fs,
  })
  await expectReject(noConfig, () => noConfigFake.fs.lstat('secret.txt'), /访问被拒绝/, 'lstat 无 config.cwd 时退回 store.cwd')
  await expectReject(noConfig, () => noConfigFake.fs.readText('secret.txt'), /访问被拒绝/, 'readText 无 config.cwd 时按 store.cwd')
}

// ---- 工具执行之外：所有方法都放行并调用原方法 ----
{
  const outsideCalls = [
    ['stat', [ws.secretDir]],
    ['lstat', [ws.secretDir, { cwd: ws.root }]],
    ['listDir', [ws.secretDir]],
    ['watch', [ws.secretDir]],
    ...CONTENT_READS.map(method => [method, [ws.secret]]),
    ...WRITE_METHODS.map(method => [method, [ws.secret]]),
    ['moveFile', [ws.secret, ws.publicFile]],
  ]
  for (const [method, args] of outsideCalls) {
    baseFake.calls.length = 0
    const result = await expectAllowOutside(base, () => baseFake.fs[method](...args), `${method} 工具外放行`)
    assert.notEqual(result, undefined, `${method} 工具外放行返回原结果`)
    assert.equal(methodCalled(baseFake, method), true, `${method} 工具外放行调用原方法`)
  }
}

// ---- dispose / restore / 服务替换 ----
{
  const fakeA = createFakeFs({ config: { cwd: ws.root } })
  const fakeB = createFakeFs({ config: { cwd: ws.root } })
  const swap = createHarness({ config: { paths: [ws.secret] }, cwd: ws.root, fs: fakeA.fs })
  assert.equal(Object.hasOwn(fakeA.fs, 'readText'), true, '替换前旧服务被包装')
  swap.replaceFs(fakeB.fs)
  assert.equal(swap.getFs(), fakeB.fs, 'getFs 返回新服务')
  assert.equal(Object.hasOwn(fakeA.fs, 'readText'), false, '替换后旧服务删除自有 wrapper')
  assert.equal(fakeA.fs.readText, fakeA.proto.readText, '替换后旧服务露出原型方法')
  assert.equal(Object.hasOwn(fakeB.fs, 'readText'), true, '替换后新服务被包装')
  await expectReject(swap, () => fakeB.fs.readText(ws.secret), /访问被拒绝/, '替换后新服务受守卫')
  const oldResult = await swap.outsideTool(() => fakeA.fs.readText(ws.secret))
  assert.equal(oldResult, 'TEXT', '替换后旧服务不再受守卫')
  swap.dispose()
  for (const name of GUARDED) {
    assert.equal(Object.hasOwn(fakeB.fs, name), false, `dispose 后新服务删除自有 wrapper：${name}`)
    assert.equal(fakeB.fs[name], fakeB.proto[name], `dispose 后新服务露出原型方法：${name}`)
  }
}
{
  // 后来装上的自有方法不被 dispose 覆盖。
  const overrideFake = createFakeFs({ config: { cwd: ws.root } })
  const override = createHarness({ config: { paths: [ws.secret] }, cwd: ws.root, fs: overrideFake.fs })
  const custom = async () => 'CUSTOM'
  overrideFake.fs.readText = custom
  override.dispose()
  assert.equal(overrideFake.fs.readText, custom, 'dispose 不覆盖之后装上的自有方法')
  assert.equal(Object.hasOwn(overrideFake.fs, 'readText'), true, '之后装上的自有方法保留')
  assert.equal(Object.hasOwn(overrideFake.fs, 'writeText'), false, '其它方法的 wrapper 被还原')
  assert.equal(override.getCleanupCount(), 0, 'dispose 后没有活跃清理')
}
{
  // 直接调用 installFsGuard：返回还原函数；entries 为空时 no-op。
  const directFake = createFakeFs({ config: { cwd: ws.root } })
  const restore = installFsGuard(directFake.fs, {
    entries: resolveProtectedPaths([ws.secret]),
    protectMutations: true,
    grepAncestor: 'deny',
    pathsAncestor: 'inherit',
  })
  assert.equal(Object.hasOwn(directFake.fs, 'readText'), true, 'installFsGuard 安装 wrapper')
  restore()
  assert.equal(Object.hasOwn(directFake.fs, 'readText'), false, '还原函数删除自有 wrapper')
  assert.equal(directFake.fs.readText, directFake.proto.readText, '还原函数露出原型方法')

  const noopFake = createFakeFs({ config: { cwd: ws.root } })
  const noop = installFsGuard(noopFake.fs, {
    entries: [],
    protectMutations: true,
    grepAncestor: 'deny',
    pathsAncestor: 'inherit',
  })
  for (const name of GUARDED) {
    assert.equal(Object.hasOwn(noopFake.fs, name), false, `entries 为空时 installFsGuard 不包装：${name}`)
  }
  noop()
}

// ---- 空配置 / 没有 ctx.inject 时的防御 ----
{
  const emptyFake = createFakeFs({ config: { cwd: ws.root } })
  const empty = createHarness({ config: {}, cwd: ws.root, fs: emptyFake.fs })
  for (const name of GUARDED) {
    assert.equal(Object.hasOwn(emptyFake.fs, name), false, `空配置不安装守卫：${name}`)
  }
  assert.equal(empty.effects.length, 0, '空配置不注册 effect')
}
{
  const noInjectFake = createFakeFs({ config: { cwd: ws.root } })
  const noInject = createHarness({
    config: { paths: [ws.secret] },
    cwd: ws.root,
    fs: noInjectFake.fs,
    inject: false,
  })
  for (const name of GUARDED) {
    assert.equal(Object.hasOwn(noInjectFake.fs, name), false, `没有 ctx.inject 时不安装守卫：${name}`)
  }
  const { decision } = await noInject.decide('read', { file_path: ws.secret })
  assert.equal(decision?.kind, 'deny', '没有 ctx.inject 时 tools/pre-execute 仍工作')
  assert.equal(noInject.getCleanupCount(), 0, '没有 ctx.inject 时没有 effect 清理')
}

// 基础守卫最后 dispose：所有自有 wrapper 删除，原型方法重新可见。
base.dispose()
for (const name of GUARDED) {
  assert.equal(Object.hasOwn(baseFake.fs, name), false, `dispose 后删除自有 wrapper：${name}`)
  assert.equal(baseFake.fs[name], baseFake.proto[name], `dispose 后露出原型方法：${name}`)
}
assert.equal(base.getCleanupCount(), 0, 'base dispose 后没有活跃清理')
assert.ok(base.effects.some(entry => entry.label === 'dsh-file-read-blocking fs guard' && entry.active === false), 'effect 标签记录且已清理')
const afterDispose = await base.runInTool(() => baseFake.fs.readText(ws.secret))
assert.equal(afterDispose, 'TEXT', 'dispose 后原方法可直接调用')

console.log('fs-guard.test: ok')
