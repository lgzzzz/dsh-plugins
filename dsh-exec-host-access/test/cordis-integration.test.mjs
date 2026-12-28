/**
 * 真实 Cordis 装配：插件声明 `inject: ['execHostPolicy']`，等服务出现才激活；
 * 默认配置生效；`agent/created` 监听写入允许列表；插件卸载后新会话不再写入。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'

import * as plugin from '../index.ts'

const settle = async () => {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

test('真实 Cordis：等待 execHostPolicy、默认配置授予、卸载后停止授予', async () => {
  const records = []
  const allowedBySession = new Map()
  const service = {
    localAlias: 'local',
    allowedHosts(session) { return allowedBySession.get(session.id) ?? [{ kind: 'local' }] },
    setAllowedHosts(session, hosts) {
      records.push({ sessionId: session.id, hosts })
      allowedBySession.set(session.id, hosts)
    },
  }
  const root = new Context()
  const fiber = root.plugin(plugin)
  await settle()
  assert.equal(records.length, 0, 'execHostPolicy 缺席时插件尚未激活')

  root.provide('execHostPolicy', service)
  await settle()

  const session = { id: 's-cordis', header: { id: 's-cordis', cwd: '/work', isSeeded: false } }
  root.emit('agent/created', { agent: { session }, source: 'startup' })
  await settle()
  assert.deepEqual(records, [{
    sessionId: 's-cordis',
    hosts: [
      { kind: 'local' },
      { kind: 'exec-host', id: 'ssh-lgz', cwd: '/home/lgz' },
    ],
  }])

  await fiber.dispose()
  await settle()
  const second = { id: 's-after-dispose', header: { id: 's-after-dispose', cwd: '/work', isSeeded: false } }
  root.emit('agent/created', { agent: { session: second }, source: 'startup' })
  await settle()
  assert.equal(records.length, 1, '插件卸载后不再监听 agent/created')

  await root.fiber.dispose()
})
