/**
 * 未知 / 未来工具的通用门禁：
 *   - 工具名不依赖白名单；嵌套对象 / 数组、路径键、相对路径、file URL、百分号编码、字面量；
 *   - 对象 key 里的受保护路径字面量；`command` / `cmd` / `shell` / `script` 字段交给 shell 解析；
 *   - 无关未知工具 / 非文件 URL 放行；祖先判定只对已存在目录生效。
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHarness, createWorkspace } from './helpers.mjs'

const ws = createWorkspace()
// 带空格的受保护文件，用于 file URL 与百分号编码形式。
const spaceDir = join(ws.root, 'secret folder')
const spaceFile = join(spaceDir, 's p.txt')
mkdirSync(spaceDir, { recursive: true })
writeFileSync(spaceFile, 'SPACE SECRET\n')

const guard = createHarness({
  config: { paths: [ws.secret, ws.secretDir, spaceFile] },
  cwd: ws.root,
})

const denied = async (name, args, why) => {
  const { decision, allowed } = await guard.decide(name, args)
  assert.equal(allowed, false, `应拒绝：${why}`)
  assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
  assert.match(decision?.reason ?? '', /dsh-file-read-blocking/, `拒绝原因提到插件：${why}`)
  return decision
}
const allowed = async (name, args, why) => {
  const { allowed: ok } = await guard.decide(name, args)
  assert.equal(ok, true, `应放行：${why}`)
}

// ---- 未知工具名 + 嵌套对象 / 数组 / 路径键 / 相对路径 ----
await denied('mcp__ext__tool', { input: { file: 'secret.txt' } }, '嵌套对象 + 路径键 + 相对路径')
await denied('future_tool', { payload: { items: [{ location: ws.secret }] } }, '嵌套数组 + 绝对路径字面量')
await denied('future_tool', { paths: ['public.txt', 'secret.txt'] }, '数组元素继承 paths 路径键')
await denied('future_tool', { filePath: 'secrets/../secret.txt' }, '../ 归一后命中')
await denied('future_tool', { outputPath: ws.secret }, '驼峰 outputPath 路径键')
await denied('future_tool', { target: 'secrets/inner.txt' }, 'target 路径键进入受保护目录')
await denied('future_tool', { source: 'link-to-secret.txt' }, 'symlink 相对路径')
await denied('future_tool', { metadata: { deeper: { path: 'secret.txt' } } }, '深层嵌套 path')
await allowed('future_tool', { query: 'hello', limit: 5, tags: ['a', 'b'] }, '无关参数')
await allowed('future_tool', { url: 'https://example.com/a/b' }, 'http URL 不当文件路径')
await allowed('future_tool', { query: 'secret.txt' }, '非路径键里的普通文件名不解析')
await allowed('future_tool', { path: 'public.txt' }, '路径键指向普通文件')

// ---- file:// URL 与百分号编码 ----
const secretUrl = pathToFileURL(ws.secret).href
const spaceUrl = pathToFileURL(spaceFile).href
const spaceEncoded = spaceFile.replaceAll(' ', '%20')
await denied('future_tool', { resource: secretUrl }, 'file:// URL 字面量')
await denied('future_tool', { path: secretUrl }, 'file:// URL 按路径解析')
await denied('future_tool', { input: spaceUrl }, 'file URL 含百分号编码（字面量）')
await denied('future_tool', { path: spaceUrl }, 'file URL 含百分号编码（路径解析）')
await denied('future_tool', { input: spaceEncoded }, '百分号编码绝对路径字面量')
await denied('future_tool', { path: 'secret%20folder/s%20p.txt' }, '百分号编码相对路径解析')
await allowed('future_tool', { path: 'public%ZZ.txt' }, '非法百分号序列不崩溃且不误报')
await allowed('future_tool', { path: 'public%20file.txt' }, '百分号编码指向普通路径')

// ---- `~` / `$HOME` / `${HOME}`（临时把 HOME 指到工作区，不碰真实 home） ----
{
  const originalHome = process.env.HOME
  process.env.HOME = ws.root
  try {
    const homeGuard = createHarness({
      config: { paths: [ws.secret], pathsAncestor: 'deny' },
      cwd: '/nonexistent-cwd',
    })
    const homeDenied = async (args, why) => {
      const { allowed: ok, decision } = await homeGuard.decide('future_tool', args)
      assert.equal(ok, false, `应拒绝：${why}`)
      assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
    }
    const homeAllowed = async (args, why) => {
      const { allowed: ok } = await homeGuard.decide('future_tool', args)
      assert.equal(ok, true, `应放行：${why}`)
    }
    await homeDenied({ path: '~/./secret.txt' }, '~ 路径展开后命中')
    await homeDenied({ path: '$HOME/./secret.txt' }, '$HOME 路径展开后命中')
    await homeDenied({ path: '${HOME}/./secret.txt' }, '${HOME} 路径展开后命中')
    await homeDenied({ input: '~/secret.txt' }, '~ 字面量命中')
    await homeDenied({ input: '$HOME/secret.txt' }, '$HOME 字面量命中')
    await homeDenied({ input: '${HOME}/secret.txt' }, '${HOME} 字面量命中')
    await homeAllowed({ path: '~/./missing.txt' }, '~ 展开到普通路径')
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  }
}

// ---- 对象 key 里的受保护路径字面量 ----
await denied('future_tool', { [ws.secret]: 'value' }, '对象 key 含受保护文件字面量')
await denied('future_tool', { outer: { [ws.secretDir]: true } }, '嵌套对象 key 含受保护目录字面量')
await denied('future_tool', { [spaceEncoded]: 'value' }, '对象 key 含百分号编码字面量')

// ---- command / cmd / shell / script 字段走 shell 解析 ----
await denied('future_tool', { command: `cat ${ws.secret}` }, 'command 字段走 shell 内容访问')
await denied('future_tool', { nested: { cmd: `cat ${ws.secret}` } }, '嵌套 cmd 字段走 shell 内容访问')
await denied('future_tool', { shell: `rm -rf ${ws.root}` }, 'shell 字段走 shell 变更访问祖先')
await denied('future_tool', { script: `cat ${ws.secretDir}/inner.txt` }, 'script 字段走 shell 内容访问受保护目录')
await denied('future_tool', { command: ['cat', ws.secret] }, 'command 数组元素继承 shell 语义')
await allowed('future_tool', { command: `echo ${ws.secret}` }, 'command 字段只走 shell，不做字面量扫描')
await allowed('future_tool', { command: 'echo hello' }, '普通命令')
await allowed('future_tool', { script: 'echo hello' }, '普通脚本内容')

// ---- 祖先：只有已存在的目录才按策略拒绝，普通文件放行 ----
{
  const pathGuard = createHarness({
    config: { paths: [ws.secretDir], pathsAncestor: 'deny' },
    cwd: ws.root,
  })
  const deny = async (args, why) => {
    const { allowed: ok, decision } = await pathGuard.decide('future_tool', args)
    assert.equal(ok, false, `应拒绝：${why}`)
    assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
  }
  const allow = async (args, why) => {
    const { allowed: ok } = await pathGuard.decide('future_tool', args)
    assert.equal(ok, true, `应放行：${why}`)
  }
  await deny({ path: ws.root }, '目录祖先命中 pathsAncestor=deny')
  await allow({ path: ws.publicFile }, '祖先目录里的普通文件放行')
  await allow({ path: 'public.txt' }, '相对普通文件放行')
  await deny({ path: ws.secretDir }, '直接命中受保护目录拒绝')
}

// 未知工具不依赖工具名：随便起的名字同样生效。
await denied('totally_unknown_tool_name', { file: 'secret.txt' }, '任意未知工具名')
await allowed('totally_unknown_tool_name', { message: 'hello' }, '任意未知工具的无关参数')

console.log('generic-tools.test: ok')
