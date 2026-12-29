/**
 * 请求者描述：只从 agent / session.header 取会话 id 与（子会话的）父会话 id；
 * 不读取会话标题、代理名或子智能体创建标签，任何一次读取抛错都不外抛。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { describeRequester } from '../src/host/requester.ts'

test('root 会话：只返回 sessionId，不带 parentSessionId', () => {
  const session = { header: { id: 'root-session' }, id: 'root-session' }
  const agent = { id: 'root-session', session }
  const requester = describeRequester(agent)
  assert.deepEqual(requester, { sessionId: 'root-session' })
  assert.ok(!('parentSessionId' in requester))
  assert.deepEqual(Object.keys(requester), ['sessionId'])
})

test('subagent：origin=subagent 时带 parentSessionId', () => {
  const agent = {
    id: 'child-1',
    session: { header: { id: 'child-1', origin: 'subagent', parentSession: 'root-1' } },
  }
  assert.deepEqual(describeRequester(agent), {
    sessionId: 'child-1',
    parentSessionId: 'root-1',
  })
})

test('subagent 缺少 parentSession 时只返回 sessionId，不编造父会话', () => {
  for (const parentSession of [undefined, null, '', 42]) {
    const agent = {
      id: 'child-no-parent',
      session: { header: { id: 'child-no-parent', origin: 'subagent', parentSession } },
    }
    const requester = describeRequester(agent)
    assert.deepEqual(requester, { sessionId: 'child-no-parent' })
    assert.ok(!('parentSessionId' in requester))
  }
  const noHeader = describeRequester({
    id: 'child-no-header',
    session: { header: { id: 'child-no-header', origin: 'subagent' } },
  })
  assert.deepEqual(noHeader, { sessionId: 'child-no-header' })
  assert.ok(!('parentSessionId' in noHeader))
})

test('side / rewind 的 origin 不是 subagent：只返回 sessionId，不带 parentSessionId', () => {
  for (const origin of ['side', 'rewind']) {
    const agent = {
      id: `sess-${origin}`,
      session: { header: { id: `sess-${origin}`, origin, parentSession: 'source' } },
    }
    const requester = describeRequester(agent)
    assert.deepEqual(requester, { sessionId: `sess-${origin}` })
    assert.ok(!('parentSessionId' in requester))
  }
})

test('agent 缺失或没有可识别 id 时返回 null', () => {
  for (const agent of [undefined, null, false, 0, 'agent', 42, [], () => {}]) {
    assert.equal(describeRequester(agent), null)
  }
  assert.equal(describeRequester({ session: { header: {} } }), null)
  assert.equal(describeRequester({ id: '' }), null)
})

test('agent.id 缺席时退回 session.header.id / session.id', () => {
  assert.deepEqual(
    describeRequester({ session: { header: { id: 'from-header' } } }),
    { sessionId: 'from-header' },
  )
  assert.deepEqual(
    describeRequester({ session: { id: 'from-session' } }),
    { sessionId: 'from-session' },
  )
  // 子会话的 parentSession 也只从 header 读取。
  assert.deepEqual(
    describeRequester({
      session: { header: { id: 'child-from-header', origin: 'subagent', parentSession: 'root-from-header' } },
    }),
    { sessionId: 'child-from-header', parentSessionId: 'root-from-header' },
  )
  assert.equal(describeRequester({ session: { header: { id: '' } } }), null)
})

test('所有可选字段缺失时的兜底：只剩 sessionId，不抛错', () => {
  const agent = { id: 'bare' }
  assert.deepEqual(describeRequester(agent), { sessionId: 'bare' })
  assert.deepEqual(describeRequester({ id: 'bare', session: null }), { sessionId: 'bare' })
  assert.deepEqual(describeRequester({ id: 'bare', session: { header: null } }), { sessionId: 'bare' })
  assert.deepEqual(describeRequester({ id: 'bare', session: { header: 'bad' } }), { sessionId: 'bare' })
})

test('agent getter 抛错时不外抛：能取到的字段照常，取不到的就省略', () => {
  const thrower = {
    get id() { throw new Error('id boom') },
    get session() { throw new Error('session boom') },
  }
  assert.equal(describeRequester(thrower), null)

  const sessionThrower = {
    id: 'safe-id',
    get session() { throw new Error('session boom') },
  }
  assert.deepEqual(describeRequester(sessionThrower), { sessionId: 'safe-id' })

  const headerThrower = {
    id: 'hdr',
    session: { get header() { throw new Error('header boom') } },
  }
  assert.deepEqual(describeRequester(headerThrower), { sessionId: 'hdr' })

  const parentThrower = {
    id: 'child-hdr',
    session: {
      header: { id: 'child-hdr', origin: 'subagent', get parentSession() { throw new Error('parent boom') } },
    },
  }
  assert.deepEqual(describeRequester(parentThrower), { sessionId: 'child-hdr' })
})
