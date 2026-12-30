/**
 * 超长参数回归：路径过长（ENAMETOOLONG）、单段超过 NAME_MAX、总长超过 PATH_MAX 的输入
 * 不应让门禁抛错，公共入口对所有工具都只应返回放行或拒绝。
 *
 * 用到的长 token 均为单个参数值、> 5000 字符、含斜杠、且含超过 255 字节的单段，
 * 保证 macOS（PATH_MAX 1024）与 Linux（PATH_MAX 4096 / NAME_MAX 255）都会触发 ENAMETOOLONG。
 */

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createHarness, createWorkspace } from './helpers.mjs'

const ws = createWorkspace()
const guard = createHarness({
  config: { paths: [ws.secret, ws.secretDir] },
  cwd: ws.root,
})

const denied = async (name, args, why) => {
  const { decision, allowed } = await guard.decide(name, args)
  assert.equal(allowed, false, `应拒绝：${why}`)
  assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
  assert.match(decision?.reason ?? '', /dsh-file-read-blocking/, `拒绝原因提到插件：${why}`)
}
const allowed = async (name, args, why) => {
  const { allowed: ok } = await guard.decide(name, args)
  assert.equal(ok, true, `应放行：${why}`)
}

const longSegment = 'x'.repeat(5000) // 单段 5000 字节（> NAME_MAX 255）
const longDir = 'd'.repeat(300) // 单段 300 字节（> NAME_MAX 255）
const longRelative = `${longDir}/${longSegment}` // 相对长路径
const longAbsolute = `${ws.root}/${longSegment}` // 绝对长路径
const longRepeated = 'a/'.repeat(2000) // 2000 段，总长 4000（> macOS PATH_MAX 1024）
const longRepeatedAndSegment = `${longRepeated}${longSegment}` // Linux 上也超过 PATH_MAX 4096
const longMessage = `请处理 ${longSegment}/附件\n第二行 ${longDir}`
const longPattern = `${longSegment}/${longDir}`
const longScript = `${ws.root}/${longSegment}.sh`

// ---- 未知工具：长 message / description / prompt 只当普通文本，放行不抛错 ----
await allowed('send_message', { message: longMessage }, 'send_message 长 message（含斜杠与换行）')
await allowed(
  'team_task_create',
  { subject: '超长参数回归', description: `任务描述 ${longRelative}\n补充 ${longSegment}` },
  'team_task_create 长 description',
)
await allowed(
  'subagent',
  { description: '超长参数回归', prompt: `请检查 ${longAbsolute}\n${longSegment}` },
  'subagent 长 prompt',
)

// ---- 长文本里拼接受保护路径字面量仍然拒绝 ----
await denied('future_tool', { message: `${longMessage} ${ws.secret}` }, '长文本拼接受保护文件字面量')
await denied('future_tool', { path: `${longRelative} ${ws.secret}` }, '长路径键拼接受保护文件字面量')

// ---- 通用门禁：长路径 / 超长单段放行不抛错 ----
await allowed('future_tool', { path: longRepeated }, '通用门禁长路径（a/ 重复 2000 次）')
await allowed('future_tool', { path: longRepeatedAndSegment }, '通用门禁长路径 + 超长单段')
await allowed('future_tool', { path: longSegment }, '通用门禁单段超长（x 重复 5000 次）')
await allowed('future_tool', { file: longRelative }, '通用门禁相对长路径')

// ---- bash：长模式 / 脚本 / 重定向 / 内容访问参数放行，长命令里内容访问受保护文件仍拒绝 ----
await allowed('bash', { command: `grep -E '${longPattern}' public.txt` }, 'bash 长 grep -E 模式（含斜杠）')
await allowed('bash', { command: `bash ${longScript}` }, 'bash 长脚本路径')
await allowed('bash', { command: `source ${longScript}` }, 'source 长脚本路径')
await allowed('bash', { command: `echo hi > ${longAbsolute}` }, 'bash 长重定向目标')
await allowed('bash', { command: `cat ${longAbsolute}` }, 'bash 长内容访问参数')
await denied(
  'bash',
  { command: `grep -E '${longPattern}' public.txt && cat ${ws.secret}` },
  '长命令仍含 cat 受保护文件',
)

// ---- read 工具：长 file_path 放行，受保护文件仍拒绝 ----
await allowed('read', { file_path: longAbsolute }, 'read 长绝对 file_path')
await allowed('read', { file_path: longRelative }, 'read 长相对 file_path')
await denied('read', { file_path: ws.secret }, 'read 受保护文件仍拒绝')

// ---- grep 工具：长 path 放行不抛错 ----
await allowed('grep', { pattern: 'hello', path: longAbsolute }, 'grep 长 path（绝对）')
await allowed('grep', { pattern: 'hello', path: longRelative }, 'grep 长 path（相对）')

// ---- db_connection_create：长 sqlite host / 长 file URL 放行不抛错 ----
await allowed('db_connection_create', { type: 'sqlite', host: longAbsolute }, 'db create sqlite 长 host（绝对）')
await allowed('db_connection_create', { type: 'sqlite', host: longRelative }, 'db create sqlite 长 host（相对）')
const longFileUrl = pathToFileURL(longAbsolute).href
await allowed('db_connection_create', { type: 'sqlite', url: longFileUrl }, 'db create 长 file URL')

console.log('long-input.test: ok')
