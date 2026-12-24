/**
 * 请求者描述：从 agent / session.header / title 投影 / subagents 名字读出会话与代理；
 * 任何一项缺失或抛错都只让对应字段省略，agent 缺失则为 null。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { describeRequester } from '../src/host/requester.ts'

function lookupsWith({ title = 'Session title', name = 'lead' } = {}) {
  const calls = { gets: [], projections: [], names: [] }
  return {
    calls,
    lookups: {
      get(serviceName) {
        calls.gets.push(serviceName)
        if (serviceName === 'sessionProjections') {
          return {
            getProjections(session, keys) {
              calls.projections.push({ session, keys })
              return { values: { title } }
            },
          }
        }
        if (serviceName === 'subagents') {
          return {
            namesOf(agent) {
              calls.names.push(agent)
              return { self: name }
            },
          }
        }
        return undefined
      },
    },
  }
}

test('root 代理：sessionId / sessionTitle / agentName / agentKind 来自 agent 与两个服务', () => {
  const session = { header: { id: 'root-session' }, id: 'root-session' }
  const agent = { id: 'root-session', session }
  const { lookups, calls } = lookupsWith({ title: 'Fix the cards', name: 'lead' })
  const requester = describeRequester(agent, lookups)
  assert.deepEqual(requester, {
    sessionId: 'root-session',
    sessionTitle: 'Fix the cards',
    agentName: 'lead',
    agentKind: 'main',
  })
  assert.ok(!('parentSessionId' in requester))
  assert.deepEqual(calls.gets, ['sessionProjections', 'subagents'])
  assert.deepEqual(calls.projections, [{ session, keys: ['title'] }])
  assert.deepEqual(calls.names, [agent])
})

test('subagent：origin=subagent 时 agentKind=subagent 并带 parentSessionId', () => {
  const agent = {
    id: 'child-1',
    session: { header: { id: 'child-1', origin: 'subagent', parentSession: 'root-1' } },
  }
  const { lookups } = lookupsWith({ title: 'Child task', name: 'lead/worker' })
  assert.deepEqual(describeRequester(agent, lookups), {
    sessionId: 'child-1',
    sessionTitle: 'Child task',
    agentName: 'lead/worker',
    agentKind: 'subagent',
    parentSessionId: 'root-1',
  })
})

test('side / rewind 的 origin 不是 subagent：归为 main，不带 parentSessionId', () => {
  for (const origin of ['side', 'rewind']) {
    const agent = {
      id: `sess-${origin}`,
      session: { header: { id: `sess-${origin}`, origin, parentSession: 'source' } },
    }
    const requester = describeRequester(agent, lookupsWith().lookups)
    assert.equal(requester.agentKind, 'main')
    assert.ok(!('parentSessionId' in requester))
  }
})

test('agent 缺失或没有可识别 id 时返回 null', () => {
  const { lookups } = lookupsWith()
  for (const agent of [undefined, null, false, 0, 'agent', 42, [], () => {}]) {
    assert.equal(describeRequester(agent, lookups), null)
  }
  assert.equal(describeRequester({ session: { header: {} } }, lookups), null)
  assert.equal(describeRequester({ id: '' }, lookups), null)
})

test('agent.id 缺席时退回 session.header.id / session.id', () => {
  const requester = describeRequester({ session: { header: { id: 'from-header' } } }, lookupsWith().lookups)
  assert.deepEqual(requester, {
    sessionId: 'from-header',
    sessionTitle: 'Session title',
    agentName: 'lead',
    agentKind: 'main',
  })
  assert.equal(
    describeRequester({ session: { id: 'from-session' } }, lookupsWith().lookups).sessionId,
    'from-session',
  )
})

test('所有可选字段缺失时的兜底：只剩 sessionId 与 agentKind，不抛错', () => {
  const agent = { id: 'bare' }
  assert.deepEqual(describeRequester(agent, { get: () => undefined }), { sessionId: 'bare', agentKind: 'main' })
  assert.deepEqual(
    describeRequester(agent, { get() { throw new Error('ctx unavailable') } }),
    { sessionId: 'bare', agentKind: 'main' },
  )
  assert.deepEqual(describeRequester(agent, { get: () => null }), { sessionId: 'bare', agentKind: 'main' })
})

test('title 投影缺失、null、空串或抛错时只省略 sessionTitle', () => {
  const agent = { id: 'sess', session: { header: { id: 'sess' } } }
  for (const getProjections of [
    () => undefined,
    () => null,
    () => ({ values: {} }),
    () => ({ values: { title: null } }),
    () => ({ values: { title: '' } }),
    () => { throw new Error('projection failed') },
  ]) {
    const requester = describeRequester(agent, {
      get: serviceName => serviceName === 'sessionProjections' ? { getProjections } : undefined,
    })
    assert.deepEqual(requester, { sessionId: 'sess', agentKind: 'main' })
  }
  for (const service of [null, 'nope', {}, { getProjections: 'not-a-function' }]) {
    const requester = describeRequester(agent, {
      get: serviceName => serviceName === 'sessionProjections' ? service : undefined,
    })
    assert.deepEqual(requester, { sessionId: 'sess', agentKind: 'main' })
  }
})

test('namesOf 抛错或 self 缺席时只省略 agentName', () => {
  const agent = { id: 'sess' }
  for (const namesOf of [
    () => { throw new Error('no runtime owner') },
    () => null,
    () => ({}),
    () => ({ self: '' }),
    () => ({ self: 42 }),
  ]) {
    const requester = describeRequester(agent, {
      get: serviceName => serviceName === 'subagents' ? { namesOf } : undefined,
    })
    assert.deepEqual(requester, { sessionId: 'sess', agentKind: 'main' })
  }
  for (const service of [null, 'nope', {}, { namesOf: 'not-a-function' }]) {
    const requester = describeRequester(agent, {
      get: serviceName => serviceName === 'subagents' ? service : undefined,
    })
    assert.deepEqual(requester, { sessionId: 'sess', agentKind: 'main' })
  }
})

test('agent getter 抛错时不外抛：能取到的字段照常，取不到的就省略', () => {
  const lookups = { get: () => undefined }
  const thrower = {
    get id() { throw new Error('id boom') },
    get session() { throw new Error('session boom') },
  }
  assert.equal(describeRequester(thrower, lookups), null)

  const sessionThrower = {
    id: 'safe-id',
    get session() { throw new Error('session boom') },
  }
  assert.deepEqual(describeRequester(sessionThrower, lookups), { sessionId: 'safe-id', agentKind: 'main' })

  const headerThrower = {
    id: 'hdr',
    session: { get header() { throw new Error('header boom') } },
  }
  assert.deepEqual(describeRequester(headerThrower, lookups), { sessionId: 'hdr', agentKind: 'main' })
})
