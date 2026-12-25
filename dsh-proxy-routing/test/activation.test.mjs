/**
 * 工具暴露策略：常驻五个只读工具，另外六个等 `proxy-routing` 技能加载。
 *
 * 暴露机制：把受控组注册进 `AgentToolRegistry`、用 `ctx.tools.include()` 挂载，
 * 再按 Agent `set()` 可见名字。覆盖的路径：
 *   1. 模型调用 `skill` 成功；
 *   2. 用户以 `/proxy-routing` 显式调用（`session/event` 里的 `skill-invocation`）；
 *   3. resume / fork：请求头里已经声明过受控工具（经 `agent/created` 落到注册表）；
 *   4. `toolExposure: 'always'` 完全不设条件。
 * 反例：
 *   5. 加载别的技能不解锁；
 *   6. 锁定的 Agent 即使加载成功也不影响另一个 Agent。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeHost } from './fake-host.mjs'
import { check, checkEqual, finish } from './helpers.mjs'

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-activation-'))
process.env.DSH_HOME = home

const { apply } = await import('../index.ts')
const { SKILL_GATED_TOOLS, ALWAYS_ON_TOOLS } = await import('../src/tools.ts')
const { routingSkill } = await import('../src/skill.ts')

/* ------------------------------------------------------------- 替身 */

/**
 * 造一个替身 Agent：`requestHeader()` 返回给定值，`session.id` 用于 `/proxy-routing` 那条路径。
 * @param options - `tools` 是请求头里的工具声明，省略等于没有历史请求头。
 */
function fakeAgent(options = {}) {
  const id = `sess-${Math.random().toString(36).slice(2)}`
  const session = {
    id,
    requestHeader: () => (options.tools === undefined ? undefined : { config: {}, tools: options.tools.map((name) => ({ name, description: '', parameters: {} })) }),
  }
  return { id, session }
}

/** 一次成功的 `skill` 工具调用事件。 */
function skillLoaded(agent, name) {
  return [{ name: 'skill', arguments: { name }, agent }, { isError: false }]
}

/* ------------------------------------------------------------ 断言 */

console.log('activation: 默认策略')

const host = createFakeHost()
await apply(host.ctx, { socksPort: 18082, httpPort: 18083, geoDir: join(home, 'geo') })
const { tools, visible, included, agents, emit } = host

checkEqual(
  [...ALWAYS_ON_TOOLS].sort(),
  ['proxy_latency_test', 'proxy_nodes_list', 'proxy_routing_read', 'proxy_status', 'proxy_traffic_read'],
  '常驻组是五个只读工具',
)
checkEqual(
  [...SKILL_GATED_TOOLS].sort(),
  ['proxy_route_explain', 'proxy_routing_check', 'proxy_routing_temp', 'proxy_routing_write', 'proxy_subscription_add', 'proxy_subscription_remove'],
  '受控组是校验 / 解释 / 写入 / 临时规则 / 订阅添加 / 订阅移除',
)
checkEqual(included.length, 1, '受控组通过一个 AgentToolRegistry 挂进 ctx.tools')
checkEqual(ALWAYS_ON_TOOLS.length + SKILL_GATED_TOOLS.length, tools.size, '两组之和就是全部 11 个工具')

console.log('activation: 新 Agent 默认看不到受控工具')

const fresh = fakeAgent()
checkEqual(visible(fresh).size, 0, '没有解锁、也没有历史请求头的新 Agent 看不到受控工具')
for (const name of ALWAYS_ON_TOOLS) check(tools.has(name), `常驻工具 ${name} 不经过条件`)

console.log('activation: 模型加载技能后解锁')

emit('tools/result', ...skillLoaded(fresh, routingSkill.name))
for (const name of SKILL_GATED_TOOLS) check(visible(fresh).has(name), `加载技能后能看到 ${name}`)

console.log('activation: 加载别的技能不解锁')

const other = fakeAgent()
emit('tools/result', ...skillLoaded(other, 'office'))
checkEqual(visible(other).size, 0, '别的技能不解锁')

console.log('activation: 失败的技能加载不解锁')

const failed = fakeAgent()
emit('tools/result', { name: 'skill', arguments: { name: routingSkill.name }, agent: failed }, { isError: true })
checkEqual(visible(failed).size, 0, '失败结果不解锁')

console.log('activation: 用户 /proxy-routing 显式调用')

const invoked = fakeAgent()
agents.set(invoked.id, invoked)
emit('session/event', invoked.session, {
  type: 'user/message',
  data: { id: 'm1', role: 'user', content: [], source: { kind: 'skill-invocation', name: routingSkill.name, form: 'instructions' } },
})
check(visible(invoked).has('proxy_routing_write'), '显式调用后解锁')

console.log('activation: resume / fork 靠请求头解锁')

const resumed = fakeAgent({ tools: ['proxy_status', 'proxy_routing_write', 'proxy_routing_check', 'proxy_route_explain', 'proxy_subscription_add', 'proxy_subscription_remove'] })
emit('agent/created', { agent: resumed })
check(visible(resumed).has('proxy_routing_write'), '请求头声明过受控工具就解锁')

const ptcResumed = fakeAgent({ tools: ['run_code'] })
emit('agent/created', { agent: ptcResumed })
checkEqual(visible(ptcResumed).size, 0, 'PTC 的请求头只有 run_code，不解锁')

console.log('activation: Agent 释放后标记清除')

const disposed = fakeAgent()
emit('tools/result', ...skillLoaded(disposed, routingSkill.name))
check(visible(disposed).has('proxy_routing_write'), '释放前解锁')
emit('agent/disposed', { agent: disposed })
// 真实宿主里 Agent 对象随释放消失；这里用同一对象再走一次创建流程，验证内存标记已清。
emit('agent/created', { agent: disposed })
checkEqual(visible(disposed).size, 0, '释放后标记清掉，重新创建时不再自动解锁')

console.log('activation: toolExposure=always 全部常驻')

const alwaysHost = createFakeHost()
await apply(alwaysHost.ctx, { toolExposure: 'always', geoDir: join(home, 'geo') })
checkEqual(alwaysHost.included.length, 0, 'always 策略下没有按 Agent 注册表')
checkEqual(alwaysHost.tools.size, 11, 'always 策略下仍是 11 个工具')
checkEqual(alwaysHost.skills.length, 1, 'always 策略下技能照常注册')

rmSync(home, { recursive: true, force: true })
finish('activation')
