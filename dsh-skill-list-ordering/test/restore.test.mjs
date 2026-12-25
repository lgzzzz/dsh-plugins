/**
 * 真实 Cordis 上下文里的补丁安装 / 还原。
 *
 * 这一条专门守住代理视图的引用语义：`ctx.inject` 拿到的服务是代理，读 `list` 得到的
 * 是再包一层的调用视图，与写进实例的函数不是同一个引用；补丁必须对着原始实例
 * （`Symbol.for('cordis.original')`）判断「是否仍是自己的包装」，否则卸载时不会还原。
 *
 * 运行：`node test/restore.test.mjs`（或 pnpm test 跑全部）。
 */
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { apply } from '../index.ts'

/** 只提供 `list` 的假技能目录服务，名字与真实服务一致。 */
class Catalog extends Service {
  constructor(ctx) {
    super(ctx, 'sessionSkillCatalog')
  }

  async list(request) {
    return { skills: request.skills }
  }
}

/** 取代理背后的原始实例。 */
function rawOf(service) {
  return Reflect.get(service, Symbol.for('cordis.original')) ?? service
}

/** 一条技能摘要。 */
function skillOf(name, modelInvocable) {
  return { name, description: `${name} description`, modelInvocable }
}

const root = new Context()
const hostFiber = await root.plugin(Catalog)
const service = root.sessionSkillCatalog
const raw = rawOf(service)
const prototypeList = raw.list

const pluginFiber = await root.plugin({ apply })
assert.notEqual(raw.list, prototypeList, '插件把包装写进原始实例')

{
  const result = await service.list({
    skills: [skillOf('deploy', false), skillOf('api', true), skillOf('docs', true)],
  })
  assert.deepEqual(
    result.skills.map(skill => skill.name),
    ['api', 'docs', 'deploy'],
    '经代理调用：模型可见的在前、仅用户可触发的在后',
  )
}

await pluginFiber.dispose()
assert.equal(raw.list, prototypeList, '卸载后原始实例恢复原型方法')

{
  const result = await service.list({
    skills: [skillOf('deploy', false), skillOf('api', true)],
  })
  assert.deepEqual(
    result.skills.map(skill => skill.name),
    ['deploy', 'api'],
    '还原后不再分段，顺序回到服务原样',
  )
}

await hostFiber.dispose()
console.log('restore checks passed')
