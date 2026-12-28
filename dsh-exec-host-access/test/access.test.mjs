/**
 * 授予行为：只扩写仍为纯本机的顶层、非 seeded 工作区会话，覆盖新会话、resume、
 * seeded / 普通 fork、已有 live agents、子代理 / 派生会话、远程工作区、用户切换与异常不阻断。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../index.ts'
import { grantIfLocalOnly, targetHosts } from '../src/access.ts'
import { createHarness, makeAgent } from './helpers.mjs'

/** 默认配置写入的完整列表。 */
const DEFAULT_ALLOWED = [
  { kind: 'local' },
  { kind: 'exec-host', id: 'ssh-lgz', cwd: '/home/lgz' },
]

test('新本机工作区顶层会话写入 [local, ssh-lgz]，不调用 setCurrentHost', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-new')
  h.emit('agent/created', { agent, source: 'startup' })

  assert.equal(h.records.length, 1)
  assert.equal(h.records[0].sessionId, 's-new')
  assert.deepEqual(h.records[0].hosts, DEFAULT_ALLOWED)
  assert.equal(h.setCurrentHostCalls.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('同一会话再次 agent/created 不重复写入（幂等）', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-idem')
  h.emit('agent/created', { agent })
  h.emit('agent/created', { agent })

  assert.equal(h.records.length, 1)
})

test('resume 已有 [local, ssh-lgz] 列表不重写', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-resume')
  h.allowedBySession.set('s-resume', DEFAULT_ALLOWED)
  h.emit('agent/created', { agent, source: 'resume' })

  assert.equal(h.records.length, 0)
  assert.equal(h.setCurrentHostCalls.length, 0)
})

test('fork 继承两项列表（isSeeded）不重写', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-fork-enhanced', { header: { isSeeded: true } })
  h.allowedBySession.set('s-fork-enhanced', DEFAULT_ALLOWED)
  h.emit('agent/created', { agent, source: 'startup' })

  assert.equal(h.records.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('seeded fork（继承前缀仍为纯 local、没有 allowed-hosts 记录）跳过', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-fork-seeded', { header: { isSeeded: true } })
  h.emit('agent/created', { agent, source: 'startup' })

  assert.equal(h.records.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('seeded fork 直接返回 skipped/seeded，不调用写入', () => {
  const { agent } = makeAgent('s-fork-reason', { header: { isSeeded: true } })
  const policy = {
    allowedHosts: () => [{ kind: 'local' }],
    setAllowedHosts: () => { throw new Error('seeded fork 不应写入') },
  }
  const result = grantIfLocalOnly(policy, agent, targetHosts([{ id: 'ssh-lgz', cwd: '/home/lgz' }]))
  assert.deepEqual(result, { status: 'skipped', reason: 'seeded' })
})

test('resume 纯 local 的旧会话仍补写', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-old-resume')
  h.emit('agent/created', { agent, source: 'resume' })

  assert.equal(h.records.length, 1)
  assert.deepEqual(h.records[0].hosts, DEFAULT_ALLOWED)
})

test('子代理与带 parentSession 的派生会话跳过', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const sub = makeAgent('s-sub', { header: { parentSession: 's-parent', origin: 'subagent' } })
  const side = makeAgent('s-side', { header: { parentSession: 's-parent', origin: 'side', isSeeded: true } })
  const rewind = makeAgent('s-rewind', { header: { parentSession: 's-parent', origin: 'rewind' } })
  for (const { agent } of [sub, side, rewind]) h.emit('agent/created', { agent })

  assert.equal(h.records.length, 0)
})

test('远程工作区单主机列表跳过', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-remote')
  h.allowedBySession.set('s-remote', [{ kind: 'exec-host', id: 'ssh-lgz', cwd: '/home/lgz' }])
  h.emit('agent/created', { agent, source: 'resume' })

  assert.equal(h.records.length, 0)
})

test('用户/其它插件写入的多主机列表与切换不覆盖、不改当前主机', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-switched')
  h.allowedBySession.set('s-switched', [
    { kind: 'local' },
    { kind: 'exec-host', id: 'ssh-lgz', cwd: '/home/lgz' },
    { kind: 'exec-host', id: 'ssh-other', cwd: '/srv' },
  ])
  h.emit('agent/created', { agent })

  assert.equal(h.records.length, 0)
  assert.equal(h.setCurrentHostCalls.length, 0)
})

test('没有 header.cwd 的会话跳过', () => {
  const h = createHarness()
  apply(h.ctx, {})
  const { agent } = makeAgent('s-no-cwd', { header: { cwd: undefined } })
  h.emit('agent/created', { agent })

  assert.equal(h.records.length, 0)
})

test('装配时扫描已在运行的 live agents，只补写符合条件的会话', () => {
  const live = makeAgent('s-live')
  const enhanced = makeAgent('s-live-enhanced')
  const sub = makeAgent('s-live-sub', { header: { parentSession: 's-parent' } })
  const h = createHarness({ agents: [live, enhanced, sub] })
  h.allowedBySession.set('s-live-enhanced', DEFAULT_ALLOWED)
  h.allowedBySession.set('s-live-sub', [{ kind: 'local' }])
  apply(h.ctx, {})

  assert.deepEqual(h.records.map(record => record.sessionId), ['s-live'])
  assert.deepEqual(h.records[0].hosts, DEFAULT_ALLOWED)
  assert.equal(h.setCurrentHostCalls.length, 0)
})

test('setAllowedHosts 抛错只记 warn，不向上抛也不影响后续会话', () => {
  const h = createHarness({ failSetFor: new Set(['s-fail']) })
  apply(h.ctx, {})
  const failing = makeAgent('s-fail')
  assert.doesNotThrow(() => h.emit('agent/created', { agent: failing.agent }))
  assert.equal(h.records.length, 0)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /s-fail/)
  assert.match(h.warnings[0], /setAllowedHosts failed/)

  const ok = makeAgent('s-ok')
  h.emit('agent/created', { agent: ok.agent })
  assert.equal(h.records.length, 1)
  assert.equal(h.records[0].sessionId, 's-ok')
})

test('装配扫描时 setAllowedHosts 抛错不阻断装配，后续 agent/created 仍生效', () => {
  const h = createHarness({ agents: [makeAgent('s-live-fail')], failSetFor: new Set(['s-live-fail']) })
  assert.doesNotThrow(() => apply(h.ctx, {}))
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /s-live-fail/)

  const { agent } = makeAgent('s-after-scan-fail')
  h.emit('agent/created', { agent })
  assert.equal(h.records.length, 1)
})

test('allowedHosts 读取出错只记 warn，不阻断会话', () => {
  const h = createHarness({ failAllowedFor: new Set(['s-read-fail']) })
  apply(h.ctx, {})
  const { agent } = makeAgent('s-read-fail')
  assert.doesNotThrow(() => h.emit('agent/created', { agent }))
  assert.equal(h.records.length, 0)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /allowedHosts failed/)
})

test('agents.list() 抛错只记 warn，监听仍注册', () => {
  const h = createHarness({ listError: new Error('agents list failed') })
  assert.doesNotThrow(() => apply(h.ctx, {}))
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /agents list failed/)

  const { agent } = makeAgent('s-after-list-fail')
  h.emit('agent/created', { agent })
  assert.equal(h.records.length, 1)
})

test('config.hosts 覆盖默认值，多主机按配置顺序追加', () => {
  const h = createHarness()
  apply(h.ctx, {
    hosts: [
      { id: 'ssh-build', cwd: '/srv/build' },
      { id: 'ssh-win', cwd: 'C:\\work' },
    ],
  })
  const { agent } = makeAgent('s-multi')
  h.emit('agent/created', { agent })

  assert.deepEqual(h.records[0].hosts, [
    { kind: 'local' },
    { kind: 'exec-host', id: 'ssh-build', cwd: '/srv/build' },
    { kind: 'exec-host', id: 'ssh-win', cwd: 'C:\\work' },
  ])
})

test('config.hosts 为空时不授予，也不注册 agent/created 监听', () => {
  const h = createHarness()
  apply(h.ctx, { hosts: [] })
  const { agent } = makeAgent('s-empty-config')
  h.emit('agent/created', { agent })

  assert.equal(h.records.length, 0)
  assert.equal(h.handlers.get('agent/created'), undefined)
})

test('配置不合法时 apply 抛错且不注册 agent/created 监听', () => {
  const h = createHarness()
  assert.throws(
    () => apply(h.ctx, { hosts: [{ id: 'ssh-x', cwd: '/a' }, { id: 'ssh-x', cwd: '/b' }] }),
    /重复/,
  )
  assert.equal(h.records.length, 0)
  assert.equal(h.handlers.get('agent/created'), undefined)
})

test('logger.warn 抛错不阻断会话创建', () => {
  const h = createHarness({ failSetFor: new Set(['s-log-fail']) })
  h.ctx.logger.warn = () => { throw new Error('logger failed') }
  apply(h.ctx, {})
  const { agent } = makeAgent('s-log-fail')
  assert.doesNotThrow(() => h.emit('agent/created', { agent }))
  assert.equal(h.records.length, 0)
})
