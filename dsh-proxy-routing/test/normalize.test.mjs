/**
 * 旧库多订阅启动归一化：保留最新订阅、清理其余订阅节点与孤儿节点、保留独立节点、
 * 失效关联规则、改写 default、清理受影响临时规则并取消定时器、修正 nodeCount / 悬空选中，
 * 以及重复启动幂等。
 *
 * 先往替身存储里直接写旧数据，再调真实 `apply()` 走启动归一化路径。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.ts'
import { ProxyStore } from '../src/store.ts'
import { createFakeHost, createFakeStorageDomain } from './fake-host.mjs'
import { check, checkEqual, checkNoError, finish } from './helpers.mjs'
import { installTimerProbe } from './timer-probe.mjs'

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-normalize-'))
process.env.DSH_HOME = home

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timerProbe = installTimerProbe()
const hosts = []
const unloaded = new WeakSet()
let nextPort = 18500

function makeNode({ id, tag, subscriptionId, port = 1443 }) {
  return {
    id,
    name: tag,
    tag,
    protocol: 'vless',
    server: '127.0.0.1',
    port,
    uuid: '11111111-2222-3333-4444-555555555555',
    addedAt: 1000,
    ...(subscriptionId === undefined ? {} : { subscriptionId }),
  }
}

/** 直接往替身存储写一份旧库状态（模拟旧版本留下的多条订阅/孤儿节点）。 */
async function seedState(storage, state) {
  const host = createFakeHost({ storageDomain: storage })
  const store = await ProxyStore.open(host.ctx)
  for (const node of state.nodes ?? []) await store.putNode(node)
  for (const record of state.subscriptions ?? []) await store.putSubscription(record)
  if (state.routing !== undefined) await store.setRouting(state.routing)
  await store.selectNode(state.selectedNode ?? null)
  if (state.temporaryRule !== undefined && state.temporaryRule !== null) {
    await store.putTemporaryRule(state.temporaryRule)
  }
  await store.close()
}

async function waitForBoot(host) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const logs = await host.call('GET', '/logs?limit=200')
    if (logs.json.lines.some((line) => (
      line.text.includes('启动流程异常') || line.text.includes('自动启动已关闭')
    ))) return true
    await sleep(10)
  }
  return false
}

async function load(storage, options = {}) {
  const host = createFakeHost({ storageDomain: storage })
  const socksPort = nextPort
  const httpPort = nextPort + 1
  nextPort += 2
  await apply(host.ctx, {
    autoStart: false,
    watchdogIntervalMs: 0,
    accessLog: false,
    geoDir: join(home, 'geo'),
    socksPort,
    httpPort,
  })
  hosts.push(host)
  if (options.waitBoot !== false) await waitForBoot(host)
  return host
}

async function unload(host) {
  if (unloaded.has(host)) return
  unloaded.add(host)
  for (const dispose of host.disposers.reverse()) {
    try {
      await dispose()
    } catch (error) {
      console.error(`  ✗ 清理时出错：${error.message}`)
    }
  }
}

try {
  console.log('normalize: 多订阅、孤儿节点、悬空选中与临时规则')

  const storage1 = createFakeStorageDomain()
  const now = Date.now()
  await seedState(storage1, {
    subscriptions: [
      { id: 'sub-old', name: '旧订阅', source: 'https://old.example/***', addedAt: 100, updatedAt: 100, nodeCount: 9 },
      { id: 'sub-late', name: '晚一点', source: 'https://late.example/***', addedAt: 50, updatedAt: 200, nodeCount: 9 },
      { id: 'sub-a', name: '保留候选A', source: 'https://a.example/***', addedAt: 70, updatedAt: 300, nodeCount: 9 },
      { id: 'sub-z', name: '保留候选Z', source: 'https://z.example/***', addedAt: 70, updatedAt: 300, nodeCount: 9 },
    ],
    nodes: [
      makeNode({ id: 'kept-1', tag: 'kept-one', subscriptionId: 'sub-a', port: 3001 }),
      makeNode({ id: 'old-1', tag: 'old-node', subscriptionId: 'sub-old', port: 3002 }),
      makeNode({ id: 'standalone-1', tag: 'standalone-node', port: 3003 }),
      makeNode({ id: 'kept-2', tag: 'kept-two', subscriptionId: 'sub-a', port: 3004 }),
      makeNode({ id: 'late-1', tag: 'late-node', subscriptionId: 'sub-late', port: 3005 }),
      makeNode({ id: 'orphan-1', tag: 'orphan-node', subscriptionId: 'sub-gone', port: 3006 }),
      makeNode({ id: 'z-1', tag: 'z-node', subscriptionId: 'sub-z', port: 3007 }),
    ],
    routing: {
      default: 'old-node',
      rules: [
        { id: 'r-old', name: '旧规则', enabled: false, match: { domain: ['domain:old.example'] }, out: 'old-node' },
        { id: 'r-orphan', match: { domain: ['domain:orphan.example'] }, out: 'orphan-node' },
        { id: 'r-late', enabled: true, match: { domain: ['domain:late.example'] }, out: 'late-node' },
        { id: 'r-z', match: { domain: ['domain:z.example'] }, out: 'z-node' },
        { id: 'r-kept', match: { domain: ['domain:kept.example'] }, out: 'kept-one' },
        { id: 'r-standalone', enabled: false, match: { domain: ['domain:standalone.example'] }, out: 'standalone-node' },
        { id: 'r-builtin', match: { domain: ['domain:direct.example'] }, out: 'direct' },
        { id: 'r-kept-two', match: { domain: ['domain:kept2.example'] }, out: 'kept-two' },
      ],
    },
    selectedNode: 'old-1',
    temporaryRule: {
      id: 'tmp-old',
      name: '旧临时',
      match: { domain: ['domain:tmp-old.example'] },
      out: 'old-node',
      createdAt: now,
      expiresAt: now + 60_000,
    },
  })
  const timerIndex = timerProbe.records.length
  const host1 = await load(storage1, { waitBoot: false })

  const state1 = (await host1.call('GET', '/state')).json
  checkEqual(
    state1.nodes.subscriptions.map((record) => record.id),
    ['sub-a'],
    '多订阅按 updatedAt / addedAt / id 排序后只保留一条（sub-a 胜出并列）',
  )
  checkEqual(state1.nodes.subscriptions[0].name, '保留候选A', '保留的是排序后的最新订阅')
  checkEqual(state1.nodes.subscriptions[0].nodeCount, 2, '保留订阅的 nodeCount 重算为实际节点数')
  checkEqual(
    state1.nodes.nodes.map((node) => node.tag),
    ['kept-one', 'standalone-node', 'kept-two'],
    '删除其余订阅节点与孤儿节点，保留独立节点',
  )
  checkEqual(
    state1.nodes.nodes.find((node) => node.tag === 'standalone-node').subscriptionId,
    undefined,
    '独立节点仍不属于任何订阅',
  )
  checkEqual(
    state1.nodes.nodes.find((node) => node.tag === 'kept-one').subscriptionId,
    'sub-a',
    '保留订阅的节点归属不变',
  )
  checkEqual(state1.status.selectedNode?.id, 'kept-1', '悬空选中修正为剩余第一个节点')
  checkEqual(state1.status.nodeCount, 3, '状态节点数同步为 3')
  checkEqual(state1.routing.default, 'proxy', '被删节点作为 default 时，仍有剩余节点与选中则改写为 proxy')
  checkEqual(state1.routing.temporaryRule, null, '指向被删节点的临时规则已清除')

  const rules1 = Object.fromEntries(state1.routing.rules.map((rule) => [rule.id, rule]))
  for (const [id, out] of [
    ['r-old', 'old-node'],
    ['r-orphan', 'orphan-node'],
    ['r-late', 'late-node'],
    ['r-z', 'z-node'],
  ]) {
    checkEqual(rules1[id].invalid, true, `被删出口规则 ${id} 标记 invalid:true`)
    checkEqual(rules1[id].out, out, `被删出口规则 ${id} 保留原 out`)
  }
  checkEqual(rules1['r-old'].enabled, false, '失效规则 r-old 保留 enabled:false')
  checkEqual(rules1['r-old'].name, '旧规则', '失效规则 r-old 保留 name')
  checkEqual(rules1['r-kept'].invalid, undefined, '引用保留节点的规则不受影响')
  checkEqual(rules1['r-standalone'].invalid, undefined, '引用独立节点的规则不受影响')
  checkEqual(rules1['r-standalone'].enabled, false, '引用独立节点的规则保留 enabled:false')
  checkEqual(rules1['r-builtin'].invalid, undefined, '内置出口规则不受影响')
  checkEqual(rules1['r-kept-two'].invalid, undefined, '引用保留订阅第二个节点的规则不受影响')
  checkNoError(state1.routing.diagnostics, '归一化后规则集没有 error 诊断')
  checkEqual(
    state1.routing.diagnostics.filter((entry) => entry.code === 'rule/invalid').length,
    4,
    '归一化后给出 4 条 rule/invalid warning',
  )
  checkEqual(state1.status.invalidRuleCount, 4, 'status.invalidRuleCount 为 4')
  checkEqual(state1.status.enabledRuleCount, 3, 'status.enabledRuleCount 只统计有效且启用的规则')
  checkEqual(state1.status.ruleCount, 8, 'status.ruleCount 为全部永久规则数')

  const timer1 = timerProbe.timersBetween(timerIndex, 30000, 60000)[0]
  check(timer1 !== undefined, '旧库临时规则在构造服务时安排了到期定时器')
  checkEqual(timer1?.cleared, true, '启动归一化取消受影响临时规则的定时器')
  checkEqual(timer1?.fired, false, '启动归一化取消的定时器没有触发')
  const rawStore1 = await ProxyStore.open(host1.ctx)
  checkEqual(rawStore1.temporaryRule(), null, '启动归一化后临时规则落盘记录已删除')
  await rawStore1.close()

  const logs1 = (await host1.call('GET', '/logs?limit=200')).json.lines
  check(
    logs1.some((line) => line.text.includes('启动归一化') && line.text.includes('保留订阅「保留候选A」')),
    '启动归一化写入日志',
  )
  await waitForBoot(host1)
  await unload(host1)

  const host1Again = await load(storage1)
  const state1Again = (await host1Again.call('GET', '/state')).json
  checkEqual(state1Again.nodes.subscriptions, state1.nodes.subscriptions, '重复启动不改写订阅记录')
  checkEqual(state1Again.nodes.nodes, state1.nodes.nodes, '重复启动不改写节点')
  checkEqual(state1Again.routing, state1.routing, '重复启动不改写规则 / default')
  checkEqual(state1Again.status.selectedNode, state1.status.selectedNode, '重复启动不改写选中节点')
  const logs1Again = (await host1Again.call('GET', '/logs?limit=200')).json.lines
  check(
    !logs1Again.some((line) => line.text.includes('启动归一化')),
    '已归一化的库再次启动不再执行改写',
  )
  await unload(host1Again)

  console.log('normalize: 没有剩余节点时 default 落到 direct')

  const storage2 = createFakeStorageDomain()
  await seedState(storage2, {
    subscriptions: [
      { id: 'sub-drop', name: '将被删除', source: 'https://drop.example/***', addedAt: 100, updatedAt: 100, nodeCount: 1 },
      { id: 'sub-keep', name: '保留空订阅', source: 'https://keep.example/***', addedAt: 80, updatedAt: 200, nodeCount: 0 },
    ],
    nodes: [makeNode({ id: 'drop-node-id', tag: 'drop-node', subscriptionId: 'sub-drop', port: 3101 })],
    routing: {
      default: 'drop-node',
      rules: [{ id: 'r-drop', enabled: false, match: { domain: ['domain:drop.example'] }, out: 'drop-node' }],
    },
    selectedNode: null,
    temporaryRule: null,
  })
  const host2 = await load(storage2)
  const state2 = (await host2.call('GET', '/state')).json
  checkEqual(state2.nodes.subscriptions.map((record) => record.id), ['sub-keep'], '没有节点时仍保留最新订阅记录')
  checkEqual(state2.nodes.nodes, [], '删除被淘汰订阅的唯一节点')
  checkEqual(state2.routing.default, 'direct', '没有任何剩余节点时 default 落到 direct')
  checkEqual(state2.status.selectedNode, null, '原本为 null 的选中保持 null')
  checkEqual(state2.routing.rules[0].invalid, true, '被删节点的规则标记失效')
  checkEqual(state2.routing.rules[0].out, 'drop-node', '失效规则保留原 out')
  checkEqual(state2.routing.rules[0].enabled, false, '失效规则保留 enabled:false')
  await unload(host2)

  console.log('normalize: 有剩余节点但选中为 null 时 default 仍落到 direct')

  const storage3 = createFakeStorageDomain()
  await seedState(storage3, {
    subscriptions: [
      { id: 'sub-old', name: '旧', source: 'https://old2.example/***', addedAt: 100, updatedAt: 100, nodeCount: 1 },
      { id: 'sub-new', name: '新', source: 'https://new2.example/***', addedAt: 90, updatedAt: 200, nodeCount: 1 },
    ],
    nodes: [
      makeNode({ id: 'keep-node-id', tag: 'keep-node', subscriptionId: 'sub-new', port: 3201 }),
      makeNode({ id: 'gone-node-id', tag: 'gone-node', subscriptionId: 'sub-old', port: 3202 }),
    ],
    routing: { default: 'gone-node', rules: [] },
    selectedNode: null,
    temporaryRule: null,
  })
  const host3 = await load(storage3)
  const state3 = (await host3.call('GET', '/state')).json
  checkEqual(state3.nodes.subscriptions.map((record) => record.id), ['sub-new'], '保留最新订阅')
  checkEqual(state3.nodes.nodes.map((node) => node.tag), ['keep-node'], '保留最新订阅节点')
  checkEqual(state3.routing.default, 'direct', '仍有剩余节点但选中为 null 时 default 落到 direct')
  checkEqual(state3.status.selectedNode, null, '选中为 null 时不会被虚构选中节点')
  await unload(host3)
} finally {
  for (const host of hosts.reverse()) await unload(host)
  timerProbe.restore()
  rmSync(home, { recursive: true, force: true })
}

finish('normalize')
