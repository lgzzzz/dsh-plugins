/**
 * 分段规则与补丁的安装 / 还原：
 *   - 混合列表：模型可见的稳定在前，仅用户可触发的稳定在后；
 *   - 单段列表：原样返回，不制造新数组；
 *   - 补丁只改 skills 的次序，描述、名字、modelInvocable 与值对象的其它字段都不动；
 *   - 卸载时还原原方法，且不覆盖别的插件后装的补丁。
 */
import assert from 'node:assert/strict'
import { orderSkills } from '../index.ts'
import { createHarness, skillOf } from './helpers.mjs'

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
