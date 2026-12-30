/**
 * shell 命令矩阵：直接内容访问、重定向、脚本、管道、命令替换、变量、包装命令、
 * `cd` 之后的相对路径，以及不该误判的纯文本命令。
 */

import assert from 'node:assert/strict'
import { createWorkspace } from './helpers.mjs'
import { resolveFolderRules, resolveProtectedPaths } from '../src/paths.ts'
import { scanShell } from '../src/shell.ts'

const ws = createWorkspace()
// 显式 paths 条目的祖先默认继承 grepAncestor（默认 deny）：这里测的是直接命中 / 普通目录，
// 显式把 pathsAncestor 设为 allow，祖先策略的独立矩阵放在 shell-guard.test.mjs。
const options = {
  entries: resolveProtectedPaths([ws.secret, ws.secretDir]),
  protectMutations: true,
  pathsAncestor: 'allow',
}

const hitOf = (command, cwd = ws.root) => scanShell(command, cwd, options)
const denied = (command, why, cwd) => {
  assert.notEqual(hitOf(command, cwd), undefined, `应命中：${why}（${command}）`)
}
const allowed = (command, why, cwd) => {
  assert.equal(hitOf(command, cwd), undefined, `不应命中：${why}（${command}）`)
}

denied(`cat ${ws.secret}`, '绝对路径直接内容访问')
denied(`head -n 5 "${ws.secret}"`, '双引号包住的路径')
denied(`tail -c 10 '${ws.secret}'`, '单引号包住的路径')
denied(`cat ${ws.link}`, '符号链接')
denied(`cat secrets/inner.txt`, '相对路径进入受保护目录')
denied(`cat ./secret.txt`, './ 前缀')
denied(`sed -n 1p ${ws.secret}`, 'sed 内容访问文件')
denied(`awk '{print}' ${ws.secret}`, 'awk 内容访问文件')
denied(`base64 < ${ws.secret}`, '输入重定向')
denied(`base64 ${ws.secret} > /tmp/out.b64`, '内容访问受保护文件再输出')
denied(`cp ${ws.secret} /tmp/copy.txt`, '复制受保护文件')
denied(`dd if=${ws.secret} of=/tmp/dd.out`, 'dd 的 if=')
denied(`tar -cf /tmp/a.tar ${ws.secret}`, 'tar 打包')
denied(`rg TOP ${ws.secret}`, 'rg 内容访问文件')
denied(`grep -n TOP ${ws.secret}`, 'grep 直接内容访问文件')
denied(`find ${ws.secretDir} -type f`, 'find 列受保护目录')
denied(`ls ${ws.secretDir}`, 'ls 受保护目录')
denied(`python3 -c "print(open('${ws.secret}').read())"`, 'python 内联代码')
denied(`node -e "require('fs').readFileSync('${ws.secret}')"`, 'node 内联代码')
denied(`ruby -e "puts File.read('${ws.secret}')"`, 'ruby 内联代码')
denied(`bash -c 'cat ${ws.secret}'`, 'bash -c 载荷')
denied(`sh -lc "cat ${ws.secret}"`, 'sh -lc 组合参数')
denied(`eval 'cat ${ws.secret}'`, 'eval')
denied(`bash ${ws.script}`, '执行脚本文件')
denied(`. ${ws.script}`, 'source 脚本')
denied(`f=${ws.secret}; cat "$f"`, '变量拼接出的路径')
denied(`cat "$(echo ${ws.secret})"`, '命令替换')
denied(`cat \`echo ${ws.secret}\``, '反引号命令替换')
denied(`printf 'cat %s' ${ws.secret} | sh`, '管道喂给 shell')
denied(`cat ${ws.secret} | wc -l`, '管道里的内容访问')
denied(`sudo -u root cat ${ws.secret}`, 'sudo 包装')
denied(`sudo -n cat ${ws.secret}`, 'sudo 无参数值开关')
denied(`timeout 5 cat ${ws.secret}`, 'timeout 包装')
denied(`env cat ${ws.secret}`, 'env 包装')
denied(`nice -n 10 cat ${ws.secret}`, 'nice 包装')
denied(`cd ${ws.root} && cat secret.txt`, 'cd 之后按新目录解析相对路径')
denied(`echo hi > ${ws.secret}`, '变更访问重定向')
denied(`echo hi >> ${ws.secret}`, '追加重定向')
denied(`mkdir ${ws.secretDir}/new`, '在受保护目录里建目录')
denied(`tee ${ws.secret}`, 'tee 变更访问受保护文件')

allowed(`echo ${ws.secret}`, '纯文本命令只打印路径')
allowed(`printf '%s\\n' ${ws.secret}`, 'printf 只打印路径')
allowed(`grep TOP public.txt`, 'grep 普通文件')
allowed(`cat public.txt`, '普通文件')
allowed(`git status`, 'git 状态')
allowed(`ls ${ws.root}`, 'ls 工作区根（不是受保护目录）')
allowed('cat missing-file.txt', '不存在的普通路径')
allowed(`echo hi > /tmp/plain.txt`, '变更访问普通路径')
allowed('', '空命令')
allowed('# cat ' + ws.secret, '注释里的内容')

// 关掉变更访问保护后，变更访问命令放行，内容访问命令仍拦。
const readOnly = { ...options, protectMutations: false }
assert.notEqual(scanShell(`cat ${ws.secret}`, ws.root, readOnly), undefined, '仅内容访问保护仍拦 cat')
assert.equal(scanShell(`echo hi > ${ws.secret}`, ws.root, readOnly), undefined, '仅内容访问保护放行变更访问重定向')
assert.equal(scanShell(`mkdir ${ws.secretDir}/new`, ws.root, readOnly), undefined, '仅内容访问保护放行 mkdir')

// ---- 目录名规则：listing=allow 时能列目录，访问不到文件内容 ----
const folderOptions = {
  entries: resolveFolderRules([{ root: ws.repo, names: ['tmp', '.tmp'], listing: 'allow' }]),
  protectMutations: true,
  grepAncestor: 'allow',
}
const folderHit = (command, cwd = ws.root) => scanShell(command, cwd, folderOptions)
const folderDenied = (command, why, cwd) => {
  assert.notEqual(folderHit(command, cwd), undefined, `应命中：${why}（${command}）`)
}
const folderAllowed = (command, why, cwd) => {
  assert.equal(folderHit(command, cwd), undefined, `不应命中：${why}（${command}）`)
}

folderAllowed(`ls -la ${ws.repoTmp}`, '列 tmp 目录')
folderAllowed(`ls ${ws.repoTmpNested}`, '列 tmp 子目录')
folderAllowed(`tree ${ws.repoTmp}`, 'tree 列 tmp')
folderAllowed(`find ${ws.repoTmp} -name '*.txt'`, 'find 只列名字')
folderAllowed(`stat ${ws.repoTmpFile}`, 'stat 只看元数据')
folderAllowed(`du -sh ${ws.repoTmp}`, 'du 只看体积')
folderAllowed(`ls ${ws.repoDotTmp}`, '列 .tmp 目录')
folderDenied(`cat ${ws.repoTmpFile}`, 'cat tmp 里的文件')
folderDenied(`head -1 ${ws.repoTmpDeep}`, 'head tmp 子目录里的文件')
folderDenied(`base64 ${ws.repoTmpFile}`, 'base64 tmp 里的文件')
folderDenied(`grep TMP ${ws.repoTmpFile}`, 'grep tmp 里的文件')
folderDenied(`cp ${ws.repoTmpFile} /tmp/copy.txt`, 'cp tmp 里的文件')
folderDenied(`gzip -c ${ws.repoTmpFile} > /tmp/x.gz`, 'gzip 压缩 tmp 里的文件')
folderDenied(`rsync ${ws.repoTmpFile} /tmp/`, 'rsync 同步 tmp 里的文件')
folderDenied(`find ${ws.repoTmp} -exec cat {} \\;`, 'find -exec 内容访问')
folderDenied(`bash -c 'cat ${ws.repoTmpFile}'`, 'bash -c 里内容访问 tmp 文件')
folderDenied(`python3 -c "open('${ws.repoTmpFile}').read()"`, 'python 内容访问 tmp 文件')
folderAllowed(`ls -la ${ws.repoSub}`, '列包含 tmp 的上层目录（只看到 tmp 这个名字）')
folderAllowed(`cat ${ws.repoNormal}`, 'tmp 之外的普通文件')
folderAllowed(`ls ${ws.repo}`, '仓库根不含受保护目录本身')

// listing 默认 deny：列目录也算内容访问。
const hiddenFolderOptions = {
  entries: resolveFolderRules([{ root: ws.repo, names: ['tmp'] }]),
  protectMutations: true,
}
assert.notEqual(scanShell(`ls ${ws.repoTmp}`, ws.root, hiddenFolderOptions), undefined, 'listing=deny 时 ls 被拒')

console.log('shell-commands.test: ok')
