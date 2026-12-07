/**
 * provider 契约测试：直接调用 index.ts 导出的 provider，不经过技能注册表。
 *
 * 锁住三件不看代码就看不出来的事：候选的 rank 必须落在 bundled 兜底档（同名技能被用户目录覆盖），
 * 正文只有资产这一处来源（取回的字节与资产逐字相同、且不含 frontmatter），
 * 以及 `get()` 会把调用方的 signal 透给磁盘读取。
 *
 * 运行：`node test/provider.test.mjs`。
 */
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import * as plugin from '../index.ts'

const { apply, inject, name, provider } = plugin

assert.equal(name, 'dsh-restart', '导出 name 与包名一致')
assert.deepEqual(inject, ['skills'], '声明依赖技能注册表')
assert.equal(typeof apply, 'function', '导出 apply')
assert.equal(plugin.default.name, name, '默认导出的 name 与具名导出一致')
assert.equal(plugin.default.apply, apply, '默认导出的 apply 与具名导出一致')
assert.deepEqual(plugin.default.inject, inject, '默认导出带 inject')

assert.equal(provider.name, name, 'provider 名与插件名一致（注册表按它查重）')

const candidates = await provider.list({})
assert.equal(candidates.length, 2, '提供两条候选：重启技能与本地适配技能')

/** 按名字取候选，缺失时直接失败。 */
function candidateOf(skillName) {
  const found = candidates.find(entry => entry.name === skillName)
  if (found === undefined) throw new Error(`缺少候选: ${skillName}`)
  return found
}

for (const candidate of candidates) {
  assert.equal(candidate.provider, provider.name, '候选的 provider 字段必须等于 provider 名，否则注册表拒收')
  assert.equal(candidate.source, 'bundled', '来源记为 bundled')
  assert.ok(candidate.description.length > 0, '描述非空：注册表把空描述当错误')
  assert.equal(candidate.rank, BUNDLED_SKILL_RANK, 'rank 取 BUNDLED_SKILL_RANK，不自己编数字')
  assert.equal(candidate.resourceBase?.kind, 'directory', '相对资源指向插件自带的 assets/ 目录')
}

const restart = candidateOf('dsh-restart')
assert.deepEqual(restart.invocation, { modelInvocable: true, userInvocable: true }, '重启技能：模型与用户都可调用')

const adapt = candidateOf('ds-local-adapt')
assert.deepEqual(
  adapt.invocation,
  { modelInvocable: false, userInvocable: true },
  '本地适配技能只给用户：模型目录里不可见，唯一入口是 /ds-local-adapt',
)

/** 读一条候选的正文资产，并核对与候选身份一致。 */
async function bodyOf(candidate, assetName) {
  const assetPath = fileURLToPath(new URL(`../assets/${assetName}`, import.meta.url))
  const assetBytes = await readFile(assetPath, 'utf8')
  assert.ok((await stat(assetPath)).size > 0, `正文资产存在且非空: ${assetName}`)
  const skill = await provider.get(candidate, {})
  assert.equal(skill.name, candidate.name, '取回的技能名与候选一致')
  assert.equal(skill.provider, provider.name, '取回的 provider 名与候选一致')
  assert.deepEqual(skill.invocation, candidate.invocation, '调用策略原样带回')
  assert.equal(skill.content, assetBytes, '正文逐字来自资产，没有第二份副本')
  assert.equal(skill.content.startsWith('---'), false, '正文不带 frontmatter')
  return skill.content
}

assert.ok((await bodyOf(restart, 'dsh-restart.md')).startsWith('# 重启 DSH Web'), '重启技能正文标题')
assert.ok((await bodyOf(adapt, 'ds-local-adapt.md')).startsWith('# 把 ds 脚本适配到本机'), '适配技能正文标题')

await assert.rejects(
  provider.get(candidateOf('dsh-restart'), { signal: AbortSignal.abort() }),
  { name: 'AbortError' },
  '已中止的查询中止在磁盘读取上，不照常返回正文',
)

await assert.rejects(
  provider.get({ ...restart, name: 'unknown-skill' }, {}),
  /未知技能/,
  '未声明的技能名直接报错，不回落到第一条正文',
)
