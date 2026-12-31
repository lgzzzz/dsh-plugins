/**
 * shell 命令的路径 / 脚本补充矩阵（直接驱动 scanShell）：
 *   - 命令本身是受保护路径的可执行文件；裸命令名不按 cwd 解析；
 *   - `.` / `source`、shell 脚本、解释器脚本参数先检查脚本路径本身（空 / 无关内容也拒）；
 *   - 只拒绝直接命中的受保护路径（目录含子树）；祖先目录 / 范围放行；
 *   - protectMutations=false 时放行变更访问，内容访问仍拒绝。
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
const options = { entries, protectMutations: true }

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

// ---- 祖先目录放行：只拒绝直接命中受保护路径 ----
allowed(`ls ${ws.root}`, 'ls 祖先目录')
allowed(`find ${ws.root} -maxdepth 1`, 'find 祖先目录')
allowed(`cat ${ws.root}`, '内容访问祖先目录（目录本身不在配置里）')
allowed(`ls ${ws.publicFile}`, '列普通文件')
allowed(`rm -rf ${ws.root}`, '变更访问祖先目录')
allowed(`touch ${ws.root}`, 'touch 祖先目录')
allowed(`echo hi > ${ws.root}`, '重定向到祖先目录')
allowed(`cat ${ws.publicFile}`, '普通文件内容访问')
denied(`rm -rf ${ws.secretDir}`, '直接变更访问受保护目录')
denied(`cat ${ws.secret}`, '直接内容访问受保护文件')

// ---- folder 规则：命中 tmp 目录名及其子树才拒，规则根与普通目录放行 ----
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

folderAllowed(`ls ${ws.repoSub}`, '列包含 tmp 的普通目录')
folderAllowed(`find ${ws.repoSub} -name '*.txt'`, 'find 包含 tmp 的普通目录')
folderAllowed(`ls ${ws.repo}`, '列规则根')
folderAllowed(`rm -rf ${ws.repo}`, '变更访问规则根')
folderAllowed(`rm -rf ${ws.root}`, '变更访问规则根的父目录')
folderAllowed(`cat ${ws.repoNormal}`, '内容访问规则根内普通文件')
folderAllowed(`ls ${ws.repoNormal}`, '列规则根内普通文件')
folderAllowed(`echo hi > ${ws.repoNormal}`, '变更访问规则根内普通文件')
folderAllowed(`mkdir ${join(ws.repoSub, 'fresh')}`, '规则根内建子目录')
folderAllowed(`ls ${ws.repoTmp}`, 'listing=allow 可列受保护目录')
folderAllowed(`stat ${ws.repoTmpFile}`, 'listing=allow 可 stat 受保护文件')
folderDenied(`cat ${ws.repoTmpFile}`, '内容访问受保护目录内文件内容')
folderDenied(`echo hi > ${ws.repoTmpFile}`, '变更访问受保护目录内文件')
folderDenied(`rm -rf ${ws.repoTmp}`, '删除受保护目录')

// listing 默认 deny 时命中目录自身也不可列；规则根及其内普通目录照常放行。
const hiddenFolderEntries = resolveFolderRules([{ root: ws.repo, names: ['tmp'] }])
{
  const hidden = { entries: hiddenFolderEntries, protectMutations: true }
  assert.notEqual(scanShell(`ls ${ws.repoTmp}`, ws.root, hidden), undefined, 'listing=deny：列 tmp 被拒')
  assert.equal(scanShell(`cat ${ws.repoNormal}`, ws.root, hidden), undefined, 'listing=deny：规则根内普通文件内容访问放行')
  assert.equal(scanShell(`echo hi > ${ws.repoNormal}`, ws.root, hidden), undefined, 'listing=deny：规则根内普通文件变更访问放行')
  assert.equal(scanShell(`ls ${ws.repoSub}`, ws.root, hidden), undefined, 'listing=deny：列规则根内普通目录放行')
  assert.equal(scanShell(`rm -rf ${ws.repo}`, ws.root, hidden), undefined, 'listing=deny：变更访问规则根放行')
}

// ---- 直接命中与 protectMutations ----
{
  const hit = denied(`rm -rf ${ws.secretDir}`, '直接变更访问受保护目录')
  assert.equal(hit.kind, 'write', '直接变更访问命中为 write')
  denied(`touch ${ws.secret}`, '直接变更访问受保护文件')
  allowed(`rm -f ${ws.publicFile}`, '删除普通文件')
  allowed(`echo hi > ${ws.publicFile}`, '变更访问普通文件')
  allowed(`rm -rf ${ws.root}`, '变更访问祖先目录')
  allowed(`rm -rf ${ws.secretDir}`, 'protectMutations=false：直接变更访问放行', { extra: { protectMutations: false } })
  assert.notEqual(scanShell(`cat ${ws.secret}`, ws.root, { ...options, protectMutations: false }), undefined, 'protectMutations=false：内容访问仍命中')
}

console.log('shell-guard.test: ok')