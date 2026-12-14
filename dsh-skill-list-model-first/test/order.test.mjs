/**
 * 序号解析、分段规则与补丁的安装 / 还原：
 *   - frontmatter 的 `order:` 解析成整数，其它写法一律视为没写；
 *   - 混合列表：模型可见的稳定在前，仅用户可触发的稳定在后；
 *   - 显式序号优先；没写序号的按调用面分段（模型可见 0、仅用户 1）；
 *   - 键相同（含都没写序号）保持宿主顺序；
 *   - 单段列表且顺序未变：原样返回，不制造新数组；
 *   - 补丁只改 skills 的次序，描述、名字、modelInvocable 与值对象的其它字段都不动；
 *   - 卸载时还原原方法，且不覆盖别的插件后装的补丁。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectOrders, orderOfSkillFile, orderSkills } from '../index.ts'
import { createHarness, skillOf } from './helpers.mjs'

// ---- orderOfSkillFile ----

assert.equal(orderOfSkillFile('---\nname: alpha\ndescription: x\norder: 999\n---\nbody'), 999)
assert.equal(orderOfSkillFile('---\nname: alpha\norder: "7"  # 说明\n---\n'), 7)
assert.equal(orderOfSkillFile('---\r\nname: alpha\r\norder: -3\r\n---\r\n'), -3, 'CRLF 与负数')
assert.equal(orderOfSkillFile('---\nname: alpha\n---\n'), undefined, '没写序号')
assert.equal(orderOfSkillFile('---\norder: 1.5\n---\n'), undefined, '非整数不认')
assert.equal(orderOfSkillFile('name: alpha\norder: 3\n'), undefined, '没有 frontmatter 不认')

// ---- orderSkills ----

{
  const skills = [
    skillOf('alpha', true),
    skillOf('beta', false),
    skillOf('gamma', true),
    skillOf('delta', false),
    skillOf('epsilon', false),
  ]
  const ordered = orderSkills(skills)
  assert.deepEqual(
    ordered.map(skill => skill.name),
    ['alpha', 'gamma', 'beta', 'delta', 'epsilon'],
    '模型可见的在前、仅用户可触发的在后，两段内部保持原顺序',
  )
  assert.equal(ordered.length, skills.length, '不丢技能')
  assert.equal(skills[0].name, 'alpha', '不改动入参数组')
}

{
  const onlyModel = [skillOf('alpha', true), skillOf('beta', true)]
  assert.equal(orderSkills(onlyModel), onlyModel, '全部模型可见：原样返回')
}

{
  const onlyUser = [skillOf('api', false), skillOf('deploy', false)]
  assert.equal(orderSkills(onlyUser), onlyUser, '全部仅用户可触发：原样返回')
}

{
  // 全局序号：小的在前；没写序号的模型可见记 0、仅用户记 1。
  const skills = [
    skillOf('alpha', true),
    skillOf('gamma', true),
    skillOf('beta', false),
    skillOf('dsh-plugins-install', false),
  ]
  const orders = new Map([['gamma', -1], ['dsh-plugins-install', 999]])
  const ordered = orderSkills(skills, orders)
  assert.deepEqual(
    ordered.map(skill => skill.name),
    ['gamma', 'alpha', 'beta', 'dsh-plugins-install'],
    '模型可见段内按序号排好，仅用户段内的大序号排在最后',
  )
  assert.equal(skills[0].name, 'alpha', '不改动入参数组')
}

{
  // 同键保持宿主顺序：显式 0 与默认的模型可见 0 同键，按入参先后排。
  const skills = [skillOf('alpha', true), skillOf('beta', true), skillOf('api', false)]
  const orders = new Map([['beta', 0]])
  assert.deepEqual(
    orderSkills(skills, orders).map(skill => skill.name),
    ['alpha', 'beta', 'api'],
    '同键按宿主顺序；未写序号的仅用户技能仍在后面',
  )
}

{
  // 显式序号优先：小序号能把仅用户技能提到模型可见技能前面。
  const skills = [skillOf('alpha', true), skillOf('api', false)]
  const orders = new Map([['api', -1]])
  assert.deepEqual(
    orderSkills(skills, orders).map(skill => skill.name),
    ['api', 'alpha'],
    '小序号跨过调用面分段',
  )
}

{
  // 大序号落到所有没写序号的技能之后。
  const skills = [skillOf('alpha', true), skillOf('api', false), skillOf('gamma', true)]
  const orders = new Map([['gamma', 2]])
  assert.deepEqual(
    orderSkills(skills, orders).map(skill => skill.name),
    ['alpha', 'api', 'gamma'],
    '序号 2 排在默认键 0 / 1 之后',
  )
}

{
  // 序号从技能文件读：只收 frontmatter 里有序号的条目，读失败 / 没有 path 的跳过。
  const directory = await mkdtemp(join(tmpdir(), 'dsh-skill-order-'))
  try {
    const withOrder = join(directory, 'with-order.md')
    await writeFile(withOrder, '---\nname: with-order\norder: -2\n---\n', 'utf8')
    const withoutOrder = join(directory, 'without-order.md')
    await writeFile(withoutOrder, '---\nname: without-order\n---\n', 'utf8')
    const plainText = join(directory, 'plain.md')
    await writeFile(plainText, 'order: 9\n', 'utf8')
    const orders = await collectOrders([
      { name: 'with-order', modelInvocable: false, path: withOrder },
      { name: 'without-order', modelInvocable: false, path: withoutOrder },
      { name: 'plain', modelInvocable: false, path: plainText },
      { name: 'detached', modelInvocable: false },
      { name: 'missing', modelInvocable: false, path: join(directory, 'missing.md') },
    ])
    assert.deepEqual([...orders], [['with-order', -2]], '只收 frontmatter 里真正有序号的条目')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

{
  const empty = []
  assert.equal(orderSkills(empty), empty, '空列表：原样返回')
}

// ---- 补丁行为 ----

{
  const skills = [skillOf('api', true), skillOf('deploy', false)]
  const original = async () => ({
    skills,
    // 模拟未来多出的字段：补丁必须原样带出去。
    revision: 7,
  })
  const service = { list: original }
  const harness = createHarness(service)
  assert.deepEqual(harness.injected, [['sessionSkillCatalog']], '只现取 sessionSkillCatalog 服务')
  assert.notEqual(service.list, original, 'list 已被补丁包住')

  const result = await service.list({ sessionId: 'session-1' }, new AbortController().signal)
  assert.deepEqual(result.skills.map(skill => skill.name), ['api', 'deploy'], '宿主顺序已是分段：结果不变')
  assert.equal(result.revision, 7, '值对象的其它字段原样保留')
  assert.equal(result.skills[0].description, 'api description', '条目的描述不被改写')
  assert.equal(result.skills[0].modelInvocable, true, '条目的调用面不被改写')

  harness.dispose()
  assert.equal(service.list, original, '卸载后还原原方法')

  // 单段目录：包装仍然生效，但不换数组。
  const mono = [skillOf('alpha', true), skillOf('beta', true)]
  const monoService = { list: async () => ({ skills: mono }) }
  const monoHarness = createHarness(monoService)
  const monoResult = await monoService.list({ sessionId: 'session-2' }, new AbortController().signal)
  assert.equal(monoResult.skills, mono, '单段列表原样返回，不制造新数组')
  monoHarness.dispose()
}

{
  // 后装的补丁优先：卸载本插件时不得覆盖它。
  const service = { list: async () => ({ skills: [] }) }
  const harness = createHarness(service)
  const later = async () => ({ skills: [] })
  service.list = later
  const logged = []
  const originalError = console.error
  console.error = message => { logged.push(String(message)) }
  try {
    harness.dispose()
  } finally {
    console.error = originalError
  }
  assert.equal(service.list, later, '当前方法不是本插件的包装：跳过还原')
  assert.equal(logged.length, 1, '跳过还原时打一行诊断')
  assert.match(logged[0], /list 已被其它补丁替换/, '诊断点明原因')
}

console.log('order checks passed')
