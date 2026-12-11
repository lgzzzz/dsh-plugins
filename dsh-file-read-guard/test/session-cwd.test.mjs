/**
 * 会话工作目录：相对路径按会话目录解析；没有会话（例如无 agent 的调用）时退回进程工作目录。
 */

import assert from 'node:assert/strict'
import { createHarness, createWorkspace } from './helpers.mjs'

const ws = createWorkspace()
const config = { paths: [ws.secret] }

// 会话目录 = 临时工作区：相对路径命中。
{
  const { decide } = createHarness({ config, cwd: ws.root })
  const { decision } = await decide('read', { file_path: 'secret.txt' })
  assert.equal(decision?.kind, 'deny', '相对路径按会话工作目录解析')
}

// 会话目录在别处：同一个相对路径不再命中。
{
  const { decide } = createHarness({ config, cwd: '/' })
  const { allowed } = await decide('read', { file_path: 'secret.txt' })
  assert.equal(allowed, true, '会话目录不同时相对路径不命中')
  const absolute = await decide('read', { file_path: ws.secret })
  assert.equal(absolute.decision?.kind, 'deny', '绝对路径仍命中')
}

// 没有 agent：退回 dsh 进程的当前目录（仓库根），不命中临时工作区里的相对路径。
{
  const { decide } = createHarness({ config })
  const { allowed } = await decide('read', { file_path: 'secret.txt' })
  assert.equal(allowed, true, '无会话时按进程工作目录解析')
}

console.log('session-cwd.test: ok')
