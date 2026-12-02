/**
 * 间接执行的 git:脚本文件、管道喂给裸 shell、引号里的远端命令、深层嵌套。
 *
 * DSH 先写一个脚本、再用 `bash script.sh` / `./script.sh` 执行时,命令行里没有 git 字样;
 * 本文件验证这类路径会被展开脚本内容后判定。同理覆盖 `printf … | sh`、`ssh host 'git push'`。
 *
 * 脚本一律用绝对路径(临时目录);相对路径解析由会话工作目录提供。
 * 运行:`node test/indirect-paths.test.mjs`(或 pnpm test 跑全部)。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHarness } from './helpers.mjs'

const { decide } = createHarness()
const directory = mkdtempSync(join(tmpdir(), 'dsh-git-guard-'))
const write = (name, text) => {
  const path = join(directory, name)
  writeFileSync(path, text)
  return path
}

try {
  const commitScript = write('commit.sh', '#!/bin/bash\nset -e\ngit add .\ngit commit -m "x"\n')
  const pushScript = write('push.sh', 'git push origin main\n')
  const cleanScript = write('clean.sh', '#!/bin/sh\necho nothing to do\n')
  const batchFile = write('deploy.bat', 'git push\r\n')
  const powerShellFile = write('deploy.ps1', 'git commit -m x\n')
  const pythonScript = write('deploy.py', '#!/usr/bin/env python3\n# git commit -m x\n')
  const cycleA = write('a.sh', `bash ${join(directory, 'b.sh')}\n`)
  write('b.sh', `bash ${join(directory, 'a.sh')}\n`)

  // 脚本文件:shell 参数、带路径的直接执行、本地执行器包装、批处理 / PowerShell 脚本。
  for (const command of [
    `bash ${commitScript}`,
    `sh -e ${commitScript}`,
    `${commitScript}`,
    `timeout 30 ${commitScript}`,
    `timeout 30 bash ${commitScript}`,
    `sudo ${pushScript}`,
    `bash -c "bash ${pushScript}"`,
    `cmd /c ${batchFile}`,
    `pwsh -File ${powerShellFile}`,
  ]) {
    const decision = await decide(command)
    assert.equal(decision?.kind, 'ask', `ask(脚本): ${command}`)
    assert.match(decision?.reason ?? '', /许可/, 'ask reason 告知需用户许可')
  }

  // 脚本里没有 git 时照常放行;读不到的文件、非 shell 脚本、循环引用都不误报、不抛错。
  for (const command of [
    `bash ${cleanScript}`,
    `bash ${join(directory, 'missing.sh')}`,
    `${pythonScript}`,
    `bash ${cycleA}`,
  ]) {
    const decision = await decide(command)
    assert.equal(decision?.kind, 'allow', `allow(脚本): ${command}`)
  }

  // 相对路径按会话工作目录解析(测试进程的 cwd 就是 test/)。
  const relativeName = `relative-${basename(directory)}.sh`
  writeFileSync(join(process.cwd(), relativeName), 'git push\n')
  try {
    const decision = await decide(`bash ./${relativeName}`)
    assert.equal(decision?.kind, 'ask', '相对脚本路径按会话工作目录解析')
  } finally {
    rmSync(join(process.cwd(), relativeName), { force: true })
  }

  // 管道喂给裸 shell:文本生产者写出的命令文本按命令解析。
  for (const command of [
    "printf 'git push\\n' | sh",
    "echo 'git commit -m x' | bash",
    'echo git push | sh',
    `cat ${pushScript} | bash`,
  ]) {
    const decision = await decide(command)
    assert.equal(decision?.kind, 'ask', `ask(管道): ${command}`)
    assert.match(decision?.reason ?? '', /许可/, 'ask reason 告知需用户许可')
  }
  for (const command of ['echo done | sh', `cat ${cleanScript} | bash`]) {
    assert.equal((await decide(command))?.kind, 'allow', `allow(管道): ${command}`)
  }

  // 引号里的远端命令:ssh / docker 把整行当参数传出去时也要识别。
  for (const command of [
    "ssh deploy@example.com 'git push origin main'",
    'ssh deploy@example.com "git commit -m x"',
    'docker exec ci "git push --force"',
  ]) {
    const decision = await decide(command)
    assert.equal(decision?.kind, 'ask', `ask(引号远端): ${command}`)
    assert.match(decision?.reason ?? '', /许可/, 'ask reason 告知需用户许可')
  }

  // 提交说明里出现 git push 字样不会被当成 push:段里已有 git token 时不展开引号内容。
  {
    const decision = await decide('git commit -m "fix git push message"')
    assert.equal(decision?.kind, 'ask')
    assert.match(decision?.reason ?? '', /git commit/, '按 commit 判定,不误判成 push')
  }

  // 深层嵌套:超过过去 5 层的载荷仍能解析(MAX_DEPTH = 32)。
  {
    let nested = 'git push'
    for (let level = 0; level < 10; level += 1) nested = `bash -c ${JSON.stringify(nested)}`
    const decision = await decide(nested)
    assert.equal(decision?.kind, 'ask', '10 层 bash -c 嵌套仍能识别')
  }

  console.log('indirect-paths checks passed')
} finally {
  rmSync(directory, { recursive: true, force: true })
}
