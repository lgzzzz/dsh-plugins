/**
 * shell 命令的路径 / 脚本 / 祖先 / 变更访问祖先补充矩阵（直接驱动 scanShell）：
 *   - 命令本身是受保护路径的可执行文件；裸命令名不按 cwd 解析；
 *   - `.` / `source`、shell 脚本、解释器脚本参数先检查脚本路径本身（空 / 无关内容也拒）；
 *   - 祖先内容访问 / 列目录按 grepAncestor / pathsAncestor 策略，只有已存在目录才做祖先判定；
 *   - 变更访问祖先（显式 paths 与 folder 规则根）无条件拒绝，folder 根内普通文件变更访问放行。
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWorkspace } from './helpers.mjs'
import { resolveFolderRules, resolveProtectedPaths } from '../src/paths.ts'
import { scanShell } from '../src/shell.ts'

const ws = createWorkspace()
// 受保护目录里的脚本：空内容 / 无关内容，用来验证「脚本路径本身」被拦。
const emptyScript = join(ws.secretDir, 'empty.sh')
const benignShell = join(ws.secretDir, 'benign.sh')
const benignPython = join(ws.secretDir, 'benign.py')
const benignJs = join(ws.secretDir, 'benign.js')
writeFileSync(emptyScript, '')
writeFileSync(benignShell, 'echo hello\n')
writeFileSync(benignPython, 'print(1)\n')
writeFileSync(benignJs, 'console.log(1)\n')

const entries = resolveProtectedPaths([ws.secret, ws.secretDir])
const options = { entries, protectMutations: true, pathsAncestor: 'allow' }

const hitOf = (command, cwd = ws.root, extra = {}) => scanShell(command, cwd, { ...options, ...extra })
const denied = (command, why, { cwd = ws.root, extra = {} } = {}) => {
  const hit = hitOf(command, cwd, extra)
  assert.notEqual(hit, undefined, `应命中：${why}（${command}）`)
  return hit
}
const allowed = (command, why, { cwd = ws.root, extra = {} } = {}) => {
  assert.equal(hitOf(command, cwd, extra), undefined, `不应命中：${why}（${command}）`)
}

// ---- 命令本身是路径形态（可执行文件 / 脚本） ----
denied(`${ws.secret}`, '绝对路径形式的命令落在受保护文件上')
denied(`./secret.txt`, '相对路径形式的命令按 cwd 解析到受保护文件')
denied(`${ws.secretDir}/tool`, '受保护目录里的可执行路径（不存在也拦）')
denied(`secrets/inner.txt`, '受保护目录内的相对路径命令')
allowed('secret.txt', '裸命令名不按 cwd 解析为受保护路径')
allowed(`cat ${ws.publicFile}`, '普通文件内容访问命令')
allowed(`${ws.publicFile}`, '路径形态但不在受保护范围的命令')

// ---- `.` / `source`、shell 脚本、解释器脚本参数先检查脚本路径本身 ----
denied(`. ${emptyScript}`, 'source 受保护路径下的空脚本')
denied(`source ${emptyScript}`, 'source 受保护路径下的空脚本（source 关键字）')
denied(`. secrets/empty.sh`, 'source 相对路径到受保护脚本')
denied(`bash ${emptyScript}`, 'bash 执行受保护路径下的空脚本')
denied(`sh ${benignShell}`, 'sh 执行受保护路径下的无关内容脚本')
denied(`bash ${benignShell}`, 'bash 执行受保护路径下的无关内容脚本')
denied(`python3 ${benignPython}`, 'python 解释器脚本路径受保护')
denied(`python3 -u ${benignPython}`, '解释器跳过选项后仍检查脚本路径')
denied(`node ${benignJs}`, 'node 解释器脚本路径受保护')
denied(`ruby ${benignPython}`, 'ruby 解释器脚本路径受保护')
allowed(`python3 -c "print(1)"`, '解释器内联代码不碰受保护路径')
allowed(`bash -c 'echo hi'`, 'bash -c 无关载荷')
allowed(`bash ${ws.publicFile}`, '非受保护脚本路径（内容无关）')
allowed(`echo hi > ${emptyScript}`, 'protectMutations=false：变更访问重定向到受保护脚本放行', { extra: { protectMutations: false } })

// ---- 祖先内容访问 / 列目录策略 ----
const denyAncestor = { pathsAncestor: 'deny' }
denied(`ls ${ws.root}`, 'pathsAncestor=deny：ls 目录祖先', { extra: denyAncestor })
denied(`find ${ws.root} -maxdepth 1`, 'pathsAncestor=deny：find 目录祖先', { extra: denyAncestor })
denied(`cat ${ws.root}`, 'pathsAncestor=deny：内容访问目录祖先', { extra: denyAncestor })
allowed(`ls ${ws.root}`, 'pathsAncestor=allow：ls 目录祖先')
allowed(`cat ${ws.publicFile}`, 'pathsAncestor=deny：普通文件内容访问', { extra: denyAncestor })
allowed(`ls ${ws.publicFile}`, 'pathsAncestor=deny：列普通文件不算祖先', { extra: denyAncestor })
denied(`ls ${ws.root}`, 'grepAncestor=allow + pathsAncestor=deny：显式 paths 祖先仍拒绝', {
  extra: { grepAncestor: 'allow', pathsAncestor: 'deny' },
})
allowed(`ls ${ws.root}`, 'grepAncestor=deny + pathsAncestor=allow：显式 paths 祖先放行', {
  extra: { grepAncestor: 'deny', pathsAncestor: 'allow' },
})
allowed(`ls ${ws.root}`, 'grepAncestor=allow + pathsAncestor=inherit：继承 allow', {
  extra: { grepAncestor: 'allow', pathsAncestor: 'inherit' },
})
denied(`ls ${ws.root}`, 'grepAncestor=deny + pathsAncestor=inherit：继承 deny', {
  extra: { grepAncestor: 'deny', pathsAncestor: 'inherit' },
})

// ---- folder 规则：祖先用 grepAncestor，规则根内普通文件不算祖先 ----
const folderEntries = resolveFolderRules([{ root: ws.repo, names: ['tmp'], listing: 'allow' }])
const folderBase = { entries: folderEntries, protectMutations: true }
const folderDenied = (command, why, extra = {}) => {
  const hit = scanShell(command, ws.root, { ...folderBase, ...extra })
  assert.notEqual(hit, undefined, `应命中：${why}（${command}）`)
  return hit
}
const folderAllowed = (command, why, extra = {}) => {
  assert.equal(scanShell(command, ws.root, { ...folderBase, ...extra }), undefined, `不应命中：${why}（${command}）`)
}

// grepAncestor=deny（默认）：
folderDenied(`ls ${ws.repoSub}`, '默认 deny：列包含 tmp 的目录')
folderDenied(`find ${ws.repoSub} -name '*.txt'`, '默认 deny：find 包含 tmp 的目录')
folderDenied(`ls ${ws.repo}`, '默认 deny：列规则根')
folderAllowed(`cat ${ws.repoNormal}`, '默认 deny：内容访问规则根内普通文件')
folderAllowed(`ls ${ws.repoNormal}`, '默认 deny：列规则根内普通文件')
folderAllowed(`echo hi > ${ws.repoNormal}`, '默认 deny：变更访问规则根内普通文件')
folderAllowed(`mkdir ${join(ws.repoSub, 'fresh')}`, '默认 deny：规则根内建子目录')
folderAllowed(`ls ${ws.repoTmp}`, '默认 deny：listing=allow 可列受保护目录')
folderAllowed(`stat ${ws.repoTmpFile}`, '默认 deny：listing=allow 可 stat 受保护文件')
folderDenied(`cat ${ws.repoTmpFile}`, '默认 deny：内容访问受保护目录内文件内容')
folderDenied(`echo hi > ${ws.repoTmpFile}`, '默认 deny：变更访问受保护目录内文件')

// grepAncestor=allow：祖先放行，但变更访问祖先仍无条件拒绝。
folderAllowed(`ls ${ws.repoSub}`, 'allow：列包含 tmp 的目录', { grepAncestor: 'allow' })
folderAllowed(`ls ${ws.repo}`, 'allow：列规则根', { grepAncestor: 'allow' })
folderAllowed(`ls ${ws.repoSub}`, 'folder 祖先不受 pathsAncestor 影响', { grepAncestor: 'allow', pathsAncestor: 'deny' })
{
  const hit = folderDenied(`rm -rf ${ws.repo}`, 'allow：变更访问 folder 规则根仍拒绝', { grepAncestor: 'allow' })
  assert.equal(hit.kind, 'write', '变更访问规则根按变更访问命中')
  folderDenied(`rm -rf ${ws.root}`, 'allow：变更访问规则根的父目录仍拒绝', { grepAncestor: 'allow' })
  folderAllowed(`echo hi > ${ws.repoNormal}`, 'allow：普通文件变更访问放行', { grepAncestor: 'allow' })
}

// 默认 deny 下变更访问祖先同样拒绝。
{
  const hit = folderDenied(`rm -rf ${ws.repo}`, '默认 deny：变更访问 folder 规则根')
  assert.equal(hit.kind, 'write', '变更访问规则根按变更访问命中')
  folderDenied(`rm -rf ${ws.root}`, '默认 deny：变更访问规则根的父目录')
}

// listing 默认 deny 时目录自身也不可列。
const hiddenFolderEntries = resolveFolderRules([{ root: ws.repo, names: ['tmp'] }])
{
  const hidden = { entries: hiddenFolderEntries, protectMutations: true }
  assert.notEqual(scanShell(`ls ${ws.repoTmp}`, ws.root, hidden), undefined, 'listing=deny：列 tmp 被拒')
  assert.equal(scanShell(`cat ${ws.repoNormal}`, ws.root, hidden), undefined, 'listing=deny：规则根内普通文件内容访问放行')
  assert.equal(scanShell(`echo hi > ${ws.repoNormal}`, ws.root, hidden), undefined, 'listing=deny：规则根内普通文件变更访问放行')
  assert.notEqual(scanShell(`ls ${ws.repoSub}`, ws.root, hidden), undefined, 'listing=deny：列包含 tmp 的目录被拒')
}

// ---- 变更访问祖先无条件拒绝（pathsAncestor=allow 也不例外）与 protectMutations ----
{
  const hit = denied(`rm -rf ${ws.root}`, '变更访问祖先：删除包含受保护目录的父目录')
  assert.equal(hit.kind, 'write', '变更访问祖先命中为 write')
  denied(`touch ${ws.root}`, '变更访问祖先：touch 父目录')
  denied(`echo hi > ${ws.root}`, '变更访问祖先：重定向到父目录')
  denied(`rm -rf ${ws.secretDir}`, '直接变更访问受保护目录')
  allowed(`rm -f ${ws.publicFile}`, '删除普通文件')
  allowed(`echo hi > ${ws.publicFile}`, '变更访问普通文件')
  allowed(`rm -rf ${ws.root}`, 'protectMutations=false：变更访问祖先放行', { extra: { protectMutations: false } })
  allowed(`rm -rf ${ws.secretDir}`, 'protectMutations=false：直接变更访问也放行', { extra: { protectMutations: false } })
  assert.notEqual(scanShell(`cat ${ws.secret}`, ws.root, { ...options, protectMutations: false }), undefined, 'protectMutations=false：内容访问仍命中')
}

console.log('shell-guard.test: ok')
