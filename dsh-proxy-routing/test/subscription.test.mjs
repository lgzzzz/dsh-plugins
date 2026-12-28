/**
 * 单订阅替换与手动移除：导入 A→B、失败/取消保留旧状态、并发导入、keepNodes、force 失效语义。
 *
 * 用替身宿主走真实插件装配与业务路径（HTTP + 工具），不启动内核；定时器探针验证
 * 受影响临时规则的到期定时器确实被取消。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.ts'
import { ProxyStore } from '../src/store.ts'
import { createFakeHost, createFakeStorageDomain } from './fake-host.mjs'
import { check, checkEqual, checkHasCode, checkNoError, finish } from './helpers.mjs'
import { installTimerProbe } from './timer-probe.mjs'

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-subscription-'))
process.env.DSH_HOME = home

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timerProbe = installTimerProbe()
const hosts = []
const unloaded = new WeakSet()
let nextPort = 18300

const vless = (uuid, port, name) => (
  `vless://${uuid}@127.0.0.1:${port}?security=tls&sni=example.com#${encodeURIComponent(name)}`
)

function makeNode({ id, tag, port = 1443, subscriptionId }) {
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

/** 等 boot 的异步定位流程落定，避免测试断言与启动日志交错。 */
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

/** 建一套宿主并加载插件（不自动启动内核、没有可用 xray）。 */
async function load() {
  const storage = createFakeStorageDomain()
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
  await waitForBoot(host)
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

async function addStandalone(host, node) {
  const store = await ProxyStore.open(host.ctx)
  await store.putNode(node)
  await store.close()
}

async function storedTempRule(host) {
  const store = await ProxyStore.open(host.ctx)
  const record = store.temporaryRule()
  await store.close()
  return record
}

/** 记录失败/取消前后要对比的完整旧状态（不含随时间变化的倒计时）。 */
async function failureSnapshot(host) {
  const state = (await host.call('GET', '/state')).json
  const temp = await storedTempRule(host)
  return {
    subscriptions: state.nodes.subscriptions,
    nodes: state.nodes.nodes,
    default: state.routing.default,
    rules: state.routing.rules,
    temporaryRule: state.routing.temporaryRule?.id ?? null,
    temporaryRecord: temp?.id ?? null,
    selectedNode: state.status.selectedNode,
  }
}

try {
  console.log('subscription: A→B 替换导入')
  const hostA = await load()

  const importA = await hostA.call('POST', '/subscription', {
    name: 'sub-a',
    text: [
      vless('11111111-2222-3333-4444-555555555501', 443, 'node-a'),
      vless('11111111-2222-3333-4444-555555555502', 444, 'node-b-2'),
    ].join('\n'),
  })
  checkEqual(importA.status, 200, '导入 A 返回 200')
  checkEqual(importA.json.added, 2, '导入 A 的两个节点')
  const subA = importA.json.subscription
  const tagA1 = importA.json.sample[0].tag
  const tagA2 = importA.json.sample[1].tag
  checkEqual([tagA1, tagA2], ['node-a', 'node-b-2'], 'A 的节点 tag 来自名字')
  await addStandalone(hostA, makeNode({ id: 'standalone-id', tag: 'standalone-a', port: 1450 }))

  const writtenA = await hostA.call('POST', '/write', {
    mode: 'replace',
    apply: false,
    routing: {
      default: tagA1,
      rules: [
        { id: 'old-a', name: '旧规则', enabled: false, match: { domain: ['domain:old-a.example'] }, out: tagA1 },
        { id: 'old-a2', match: { domain: ['domain:old-a2.example'] }, out: tagA2 },
        { id: 'old-standalone', match: { domain: ['domain:standalone.example'] }, out: 'standalone-a' },
        { id: 'builtin-block', match: { domain: ['domain:block.example'] }, out: 'block' },
        { id: 'builtin-direct', enabled: false, match: { domain: ['domain:direct.example'] }, out: 'direct' },
        { id: 'builtin-proxy', match: { domain: ['domain:proxy.example'] }, out: 'proxy' },
      ],
    },
  })
  checkEqual(writtenA.json.saved, true, '写入引用旧节点的规则与 default')
  check(!writtenA.json.routing.rules.some((rule) => rule.invalid === true), '导入替换前规则都正常')

  const tempToolA = hostA.tools.get('proxy_routing_temp')
  const tempIndexA = timerProbe.records.length
  const tempSetA = await tempToolA.execute({
    action: 'set',
    name: '旧临时',
    match: { domain: ['domain:old-temp.example'] },
    out: tagA1,
    ttlSeconds: 60,
  })
  checkEqual(tempSetA.ok, true, '设置指向旧节点的临时规则')
  const tempTimerA = timerProbe.timersBetween(tempIndexA, 59000, 60000)[0]
  check(tempTimerA !== undefined, '临时规则有 60 秒到期定时器')

  const importB = await hostA.call('POST', '/subscription', {
    name: 'sub-b',
    text: [
      vless('11111111-2222-3333-4444-555555555503', 1443, 'node-a'),
      vless('11111111-2222-3333-4444-555555555504', 1444, 'node-b'),
      vless('11111111-2222-3333-4444-555555555505', 1445, 'node-b'),
    ].join('\n'),
  })
  checkEqual(importB.status, 200, '替换导入 B 返回 200')
  const resultB = importB.json
  checkEqual(resultB.added, 3, 'B 新增 3 个节点')
  checkEqual(resultB.updated, 0, '替换导入 updated 恒为 0')
  checkEqual(resultB.skipped, 0, '没有解析失败的行')
  checkEqual(resultB.errors, [], 'errors 为空')
  checkEqual(resultB.subscription?.name, 'sub-b', '返回新订阅记录')
  checkEqual(resultB.subscription?.nodeCount, 3, '新订阅 nodeCount 为 3')
  checkEqual(
    resultB.sample.map((node) => node.tag),
    ['node-a', 'node-b', 'node-b-2'],
    '新订阅以空库存分配 tag：忽略旧库存的 node-b-2，重复名字从 -2 开始',
  )
  checkEqual(resultB.removedSubscriptions.map((record) => record.id), [subA.id], '返回被替换的旧订阅 A')
  checkEqual(resultB.removedNodeCount, 3, '删除旧订阅的 2 个节点与 1 个独立节点')
  checkEqual(resultB.invalidatedRules, ['old-a', 'old-a2', 'old-standalone'], '返回被标记失效的规则 id')
  checkEqual(resultB.previousDefault, tagA1, '返回被改写的原 default')
  checkEqual(resultB.temporaryRuleAffected, true, '报告临时规则受影响')
  checkEqual(resultB.temporaryRuleCleared, true, '报告临时规则已清除')
  checkEqual(resultB.selectedNode?.tag, 'node-a', '选中新订阅第一个节点')
  checkEqual(resultB.selectedNode?.label, 'node-a', '选中节点视图带 label')
  const addFields = [
    'added', 'updated', 'skipped', 'errors', 'subscription', 'sample',
    'removedSubscriptions', 'removedNodeCount', 'invalidatedRules', 'previousDefault',
    'temporaryRuleAffected', 'temporaryRuleCleared', 'selectedNode', 'diagnostics', 'message',
  ]
  for (const key of addFields) check(key in resultB, `替换导入结果包含字段 ${key}`)
  checkEqual(
    resultB.diagnostics.filter((entry) => entry.code === 'subscription/rule-invalidated').length,
    3,
    '返回 3 条 subscription/rule-invalidated 诊断',
  )
  checkEqual(
    resultB.diagnostics.filter((entry) => entry.code === 'subscription/temporary-rule-cleared').length,
    1,
    '返回 1 条 subscription/temporary-rule-cleared 诊断',
  )
  check(resultB.diagnostics.every((entry) => entry.severity === 'warning'), '替换诊断都是 warning')
  check(resultB.message.includes('替换'), '消息说明发生了什么替换')
  check(resultB.message.includes('不自动重启'), '消息说明不自动重启内核')
  checkEqual(tempTimerA?.cleared, true, '替换导入取消旧临时规则的到期定时器')
  checkEqual(tempTimerA?.fired, false, '被取消的定时器没有触发')
  checkEqual((await storedTempRule(hostA))?.id, undefined, '临时规则落盘记录已删除')

  const stateB = (await hostA.call('GET', '/state')).json
  checkEqual(stateB.nodes.subscriptions.map((record) => record.id), [resultB.subscription.id], '库存只剩一条订阅 B')
  checkEqual(stateB.nodes.nodes.map((node) => node.tag), ['node-a', 'node-b', 'node-b-2'], '库存只剩 B 的节点')
  check(
    stateB.nodes.nodes.every((node) => node.subscriptionId === resultB.subscription.id),
    '全部新节点归入新订阅 B',
  )
  checkEqual(stateB.status.selectedNode?.id, stateB.nodes.nodes[0].id, '状态里选中新订阅第一个节点')
  checkEqual(stateB.status.nodeCount, 3, '状态节点数同步为 3')
  checkEqual(stateB.routing.default, 'proxy', 'default 指向被删节点时兜底到 proxy')
  checkEqual(stateB.routing.temporaryRule, null, '受影响的临时规则已从生效规则移除')
  checkEqual(stateB.status.core.state, 'stopped', '替换导入不会自动启动或重启内核')
  checkEqual(stateB.status.ruleCount, 6, '永久规则数仍为 6')
  checkEqual(stateB.status.invalidRuleCount, 3, '3 条失效规则计入 invalidRuleCount')
  checkEqual(stateB.status.enabledRuleCount, 2, 'invalidRuleCount 与 enabledRuleCount 相互独立')

  const rulesB = Object.fromEntries(stateB.routing.rules.map((rule) => [rule.id, rule]))
  checkEqual(rulesB['old-a'].out, tagA1, '旧规则保留原 out')
  checkEqual(rulesB['old-a'].enabled, false, '旧规则保留原 enabled:false')
  checkEqual(rulesB['old-a'].name, '旧规则', '旧规则保留 name')
  checkEqual(rulesB['old-a'].invalid, true, '旧规则标记 invalid:true')
  checkEqual(rulesB['old-a2'].out, tagA2, '第二条旧规则保留原 out')
  checkEqual(rulesB['old-a2'].invalid, true, '第二条旧规则标记失效')
  checkEqual(rulesB['old-standalone'].out, 'standalone-a', '独立节点规则保留原 out')
  checkEqual(rulesB['old-standalone'].invalid, true, '独立节点规则也标记失效')
  checkEqual(rulesB['builtin-block'].out, 'block', '内置 block 规则不变')
  checkEqual(rulesB['builtin-block'].invalid, undefined, '内置 block 规则不受影响')
  checkEqual(rulesB['builtin-direct'].out, 'direct', '内置 direct 规则不变')
  checkEqual(rulesB['builtin-direct'].enabled, false, '内置 direct 规则保留 enabled:false')
  checkEqual(rulesB['builtin-direct'].invalid, undefined, '内置 direct 规则不受影响')
  checkEqual(rulesB['builtin-proxy'].out, 'proxy', '内置 proxy 规则不变')
  checkEqual(rulesB['builtin-proxy'].invalid, undefined, '内置 proxy 规则不受影响')
  checkNoError(stateB.routing.diagnostics, '替换后规则集没有 error 诊断')
  checkEqual(
    stateB.routing.diagnostics.filter((entry) => entry.code === 'rule/invalid').length,
    3,
    '替换后规则集给出 3 条 rule/invalid warning',
  )

  const readB = await hostA.tools.get('proxy_routing_read').execute({})
  checkEqual(readB.rules.find((rule) => rule.id === 'old-a').invalid, true, 'read 返回失效规则 invalid:true')
  check(
    readB.compiled.skipped.some((entry) => entry.id === 'old-a' && entry.reason.includes('invalid')),
    'read 的编译摘要记录失效规则跳过',
  )
  checkEqual(
    readB.compiled.skipped.filter((entry) => ['old-a', 'old-a2', 'old-standalone'].includes(entry.id)).length,
    3,
    '3 条失效规则都不参与编译',
  )
  checkEqual(
    readB.rules.find((rule) => rule.id === 'old-a').out,
    tagA1,
    '同 tag 新节点存在时旧规则仍保留原 out 且不自动恢复',
  )

  const explainOld = await hostA.tools.get('proxy_route_explain').execute({
    domain: 'x.old-a.example',
    port: 443,
  })
  checkEqual(explainOld.matched, null, '失效规则不参与仿真')
  checkEqual(explainOld.fallbackOut, 'proxy', '仿真回落到新 default')
  check(
    explainOld.warnings.some((line) => line.includes('old-a') && line.includes(tagA1)),
    'explain 的 warning 提示失效规则与原出口',
  )
  await unload(hostA)

  console.log('subscription: 导入失败/取消保留旧状态')
  const hostB = await load()
  const importHold = await hostB.call('POST', '/subscription', {
    name: 'hold-a',
    text: vless('11111111-2222-3333-4444-555555555506', 1500, 'hold-a'),
  })
  checkEqual(importHold.json.added, 1, '准备保留测试的订阅 A')
  const holdTag = importHold.json.sample[0].tag
  const holdWrite = await hostB.call('POST', '/write', {
    mode: 'replace',
    apply: false,
    routing: {
      default: holdTag,
      rules: [
        { id: 'hold-rule', name: '保留规则', enabled: false, match: { domain: ['domain:hold.example'] }, out: holdTag },
        { id: 'hold-proxy', match: { domain: ['domain:hold2.example'] }, out: 'proxy' },
      ],
    },
  })
  checkEqual(holdWrite.json.saved, true, '准备引用 A 节点的规则与 default')
  const holdTempIndex = timerProbe.records.length
  const holdTemp = await hostB.tools.get('proxy_routing_temp').execute({
    action: 'set',
    name: '保留临时',
    match: { domain: ['domain:hold-temp.example'] },
    out: holdTag,
    ttlSeconds: 60,
  })
  checkEqual(holdTemp.ok, true, '设置指向 A 节点的临时规则')
  const holdTimer = timerProbe.timersBetween(holdTempIndex, 59000, 60000)[0]
  check(holdTimer !== undefined, '保留测试的临时规则有到期定时器')
  const beforeFailures = await failureSnapshot(hostB)
  const addTool = hostB.tools.get('proxy_subscription_add')

  const badText = await addTool.execute({ text: 'hysteria2://x@y:443', name: 'bad-text' })
  checkEqual(badText.added, 0, '不支持的协议不导入节点')
  checkEqual(badText.updated, 0, '不支持的协议 updated 为 0')
  checkEqual(badText.subscription, null, '解析失败返回 subscription:null')
  checkEqual(badText.removedSubscriptions, [], '解析失败不报告删除订阅')
  checkEqual(badText.removedNodeCount, 0, '解析失败不报告删除节点')
  checkEqual(badText.invalidatedRules, [], '解析失败不失效规则')
  checkEqual(badText.previousDefault, null, '解析失败不改写 default')
  checkEqual(badText.temporaryRuleAffected, false, '解析失败不标记临时规则受影响')
  checkEqual(badText.temporaryRuleCleared, false, '解析失败不清除临时规则')
  checkEqual(badText.selectedNode?.tag, holdTag, '失败结果仍报告当前选中节点')
  check(badText.message.includes('没有解析到节点'), '解析失败说明没有解析到节点')
  for (const key of addFields) check(key in badText, `失败结果仍包含字段 ${key}`)

  const emptyText = await addTool.execute({ text: '   ', name: 'empty-text' })
  checkEqual(emptyText.subscription, null, '空内容返回失败')
  check(emptyText.message.includes('没有可解析的内容'), '空内容说明原因')

  const failServer = createServer((_req, res) => {
    res.statusCode = 500
    res.end('nope')
  })
  await new Promise((resolve) => failServer.listen(0, '127.0.0.1', resolve))
  const failPort = failServer.address().port
  const failedFetch = await addTool.execute({ url: `http://127.0.0.1:${failPort}/sub`, name: 'fail-fetch' })
  checkEqual(failedFetch.subscription, null, '下载失败返回 subscription:null')
  check(failedFetch.message.includes('取订阅失败') && failedFetch.message.includes('500'), '下载失败说明 HTTP 状态')
  failServer.closeAllConnections()
  await new Promise((resolve) => failServer.close(resolve))

  const afterFailures = await failureSnapshot(hostB)
  checkEqual(afterFailures, beforeFailures, '解析/空内容/下载失败都完整保留旧订阅、节点、规则、default 与临时规则')

  const slowServer = createServer(() => {})
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve))
  const slowPort = slowServer.address().port
  const controller = new AbortController()
  const cancelPending = addTool.execute(
    { url: `http://127.0.0.1:${slowPort}/sub`, name: 'cancel-fetch' },
    { signal: controller.signal },
  )
  setTimeout(() => controller.abort(new Error('取消导入')), 50)
  let cancelMessage
  try {
    await cancelPending
  } catch (error) {
    cancelMessage = error.message
  }
  checkEqual(cancelMessage, '取消导入', '下载取消时按取消原因拒绝')
  slowServer.closeAllConnections()
  await new Promise((resolve) => slowServer.close(resolve))

  const afterCancel = await failureSnapshot(hostB)
  checkEqual(afterCancel, beforeFailures, '取消下载保留旧订阅与旧状态')
  checkEqual(holdTimer?.cleared, false, '失败/取消不会取消旧临时规则的到期定时器')
  checkEqual(holdTimer?.fired, false, '失败/取消后旧定时器仍在等待')
  checkEqual((await storedTempRule(hostB))?.id, holdTemp.temporaryRule.id, '失败/取消后临时规则记录仍在')

  const rawB = await ProxyStore.open(hostB.ctx)
  const currentRouting = rawB.routing()
  await rawB.setRouting({
    default: currentRouting.default,
    rules: [
      ...currentRouting.rules,
      { id: 'ghost', match: { domain: ['domain:ghost.example'] }, out: 'ghost-exit' },
    ],
  })
  await rawB.close()
  const beforeRejected = await failureSnapshot(hostB)
  const rejectedReplace = await addTool.execute({
    text: vless('11111111-2222-3333-4444-555555555507', 1501, 'replace-fail'),
    name: 'replace-fail',
  })
  checkEqual(rejectedReplace.added, 0, '预校验失败的替换不报告新增')
  checkEqual(rejectedReplace.subscription, null, '预校验失败返回 subscription:null')
  check(rejectedReplace.message.includes('订阅未替换'), '预校验失败说明订阅未替换')
  checkHasCode(rejectedReplace.diagnostics, 'rule/exit-unknown', '预校验失败返回 rule/exit-unknown 诊断')
  const afterRejected = await failureSnapshot(hostB)
  checkEqual(afterRejected, beforeRejected, '预校验失败保留旧订阅、节点、规则、default 与临时规则')
  checkEqual(holdTimer?.cleared, false, '预校验失败也不取消旧临时规则定时器')
  await unload(hostB)

  console.log('subscription: 并发导入最终单订阅')
  const hostC = await load()
  const importC0 = await hostC.call('POST', '/subscription', {
    name: 'sub-c0',
    text: vless('11111111-2222-3333-4444-555555555508', 1600, 'node-c0'),
  })
  checkEqual(importC0.json.added, 1, '准备并发导入前的订阅')
  const c0Tag = importC0.json.sample[0].tag
  await hostC.call('POST', '/write', {
    mode: 'replace',
    apply: false,
    routing: {
      default: 'proxy',
      rules: [{ id: 'old-c0', match: { domain: ['domain:c0.example'] }, out: c0Tag }],
    },
  })

  const [resultC1, resultC2] = await Promise.all([
    hostC.call('POST', '/subscription', {
      name: 'sub-c1',
      text: vless('11111111-2222-3333-4444-555555555509', 1601, 'node-c1'),
    }),
    hostC.call('POST', '/subscription', {
      name: 'sub-c2',
      text: [
        vless('11111111-2222-3333-4444-555555555510', 1602, 'node-c2-a'),
        vless('11111111-2222-3333-4444-555555555511', 1603, 'node-c2-b'),
      ].join('\n'),
    }),
  ])
  checkEqual(resultC1.status, 200, '并发导入一返回 200')
  checkEqual(resultC2.status, 200, '并发导入二返回 200')
  checkEqual(resultC1.json.added, 1, '并发导入一各自解析出 1 个节点')
  checkEqual(resultC2.json.added, 2, '并发导入二各自解析出 2 个节点')
  checkEqual(resultC1.json.subscription?.name, 'sub-c1', '并发导入一返回自己的订阅')
  checkEqual(resultC2.json.subscription?.name, 'sub-c2', '并发导入二返回自己的订阅')
  check(
    [resultC1.json, resultC2.json].every((result) => result.removedSubscriptions.length === 1),
    '并发两次替换依次删除上一份订阅',
  )
  check(
    [resultC1.json, resultC2.json].some((result) => result.removedSubscriptions[0]?.name === 'sub-c0'),
    '旧订阅 c0 被其中一次替换删除',
  )

  const stateC = (await hostC.call('GET', '/state')).json
  checkEqual(stateC.nodes.subscriptions.length, 1, '并发导入后最终只剩一条订阅')
  const finalSub = stateC.nodes.subscriptions[0]
  const expectedTags = finalSub.name === 'sub-c1' ? ['node-c1'] : ['node-c2-a', 'node-c2-b']
  checkEqual(stateC.nodes.nodes.map((node) => node.tag), expectedTags, '最终节点只属于最终订阅')
  check(
    stateC.nodes.nodes.every((node) => node.subscriptionId === finalSub.id),
    '没有其它订阅或孤儿节点残留',
  )
  checkEqual(finalSub.nodeCount, stateC.nodes.nodes.length, '最终订阅 nodeCount 与实际节点数一致')
  checkEqual(stateC.status.nodeCount, stateC.nodes.nodes.length, '状态节点数一致')
  checkEqual(stateC.status.selectedNode?.id, stateC.nodes.nodes[0].id, '最终选中订阅第一个节点')
  const oldRuleC = stateC.routing.rules.find((rule) => rule.id === 'old-c0')
  checkEqual(oldRuleC.invalid, true, '并发替换后旧规则仍为失效')
  checkEqual(oldRuleC.out, c0Tag, '并发替换后旧规则保留原 out')
  await unload(hostC)

  console.log('subscription: keepNodes 与 force 失效语义')
  const keepHost = await load()
  const keepImport = await keepHost.call('POST', '/subscription', {
    name: 'sub-k',
    text: [
      vless('11111111-2222-3333-4444-555555555512', 1701, 'node-k1'),
      vless('11111111-2222-3333-4444-555555555513', 1702, 'node-k2'),
    ].join('\n'),
  })
  checkEqual(keepImport.json.added, 2, '准备 keepNodes 测试的订阅')
  const keepTag = keepImport.json.sample[0].tag
  const keepWrite = await keepHost.call('POST', '/write', {
    mode: 'replace',
    apply: false,
    routing: {
      default: keepTag,
      rules: [
        { id: 'keep-rule', name: '保留规则', enabled: false, match: { domain: ['domain:keep.example'] }, out: keepTag },
        { id: 'keep-other', match: { domain: ['domain:keep2.example'] }, out: 'direct' },
      ],
    },
  })
  checkEqual(keepWrite.json.saved, true, '写入 keepNodes 规则')
  const keepTempIndex = timerProbe.records.length
  const keepTemp = await keepHost.tools.get('proxy_routing_temp').execute({
    action: 'set',
    name: '保留临时',
    match: { domain: ['domain:keep-temp.example'] },
    out: keepTag,
    ttlSeconds: 60,
  })
  checkEqual(keepTemp.ok, true, '设置 keepNodes 测试临时规则')
  const keepTimer = timerProbe.timersBetween(keepTempIndex, 59000, 60000)[0]

  const keptRemoval = await keepHost.tools.get('proxy_subscription_remove').execute({
    id: keepImport.json.subscription.id,
    keepNodes: true,
  })
  checkEqual(keptRemoval.removed, true, 'keepNodes 移除订阅记录成功')
  checkEqual(keptRemoval.nodeCount, 0, 'keepNodes 不删除节点')
  checkEqual(keptRemoval.keptNodeCount, 2, 'keepNodes 保留两个节点')
  checkEqual(keptRemoval.remainingNodeCount, 2, 'keepNodes 后节点仍在库存')
  checkEqual(keptRemoval.exits, [], 'keepNodes 不影响任何出口')
  checkEqual(keptRemoval.affectedRules, [], 'keepNodes 不报告受影响规则')
  checkEqual(keptRemoval.defaultAffected, false, 'keepNodes 不改写 default')
  checkEqual(keptRemoval.invalidatedRules, [], 'keepNodes 不失效规则')
  checkEqual(keptRemoval.previousDefault, null, 'keepNodes 不报告 default 改写')
  checkEqual(keptRemoval.temporaryRuleAffected, false, 'keepNodes 不影响临时规则')
  checkEqual(keptRemoval.temporaryRuleCleared, false, 'keepNodes 不清除临时规则')
  checkEqual(keptRemoval.selectedNode?.tag, keepTag, 'keepNodes 不改选中节点')
  checkEqual(keptRemoval.diagnostics, [], 'keepNodes 没有诊断')

  const keepState = (await keepHost.call('GET', '/state')).json
  checkEqual(keepState.nodes.subscriptions, [], 'keepNodes 后订阅记录已删除')
  checkEqual(keepState.nodes.nodes.length, 2, 'keepNodes 后两个节点保留')
  check(keepState.nodes.nodes.every((node) => node.subscriptionId === undefined), '保留节点成为独立节点')
  const keepRule = keepState.routing.rules.find((rule) => rule.id === 'keep-rule')
  checkEqual(keepRule.invalid, undefined, 'keepNodes 不把规则标记失效')
  checkEqual(keepRule.enabled, false, 'keepNodes 保留规则 enabled:false')
  checkEqual(keepState.routing.default, keepTag, 'keepNodes 保留 default')
  checkEqual(keepState.routing.temporaryRule?.id, keepTemp.temporaryRule.id, 'keepNodes 保留临时规则')
  checkEqual(keepTimer?.cleared, false, 'keepNodes 不取消临时规则到期定时器')
  checkEqual(keepState.status.selectedNode?.tag, keepTag, 'keepNodes 保留选中节点')
  await unload(keepHost)

  const forceHost = await load()
  const forceImport = await forceHost.call('POST', '/subscription', {
    name: 'sub-f',
    text: vless('11111111-2222-3333-4444-555555555514', 1801, 'node-f'),
  })
  checkEqual(forceImport.json.added, 1, '准备 force 测试的订阅')
  const forceTag = forceImport.json.sample[0].tag
  const forceSubId = forceImport.json.subscription.id
  await addStandalone(forceHost, makeNode({ id: 'standalone-f-id', tag: 'standalone-f', port: 1802 }))
  const forceWrite = await forceHost.call('POST', '/write', {
    mode: 'replace',
    apply: false,
    routing: {
      default: forceTag,
      rules: [
        { id: 'rule-off', name: '停用规则', enabled: false, match: { domain: ['domain:off.example'] }, out: forceTag },
        { id: 'rule-on', enabled: true, match: { domain: ['domain:on.example'] }, out: forceTag },
        { id: 'rule-proxy', match: { domain: ['domain:proxy.example'] }, out: 'proxy' },
      ],
    },
  })
  checkEqual(forceWrite.json.saved, true, '写入 force 测试的规则与 default')
  const forceTempIndex = timerProbe.records.length
  const forceTemp = await forceHost.tools.get('proxy_routing_temp').execute({
    action: 'set',
    name: '强制临时',
    match: { domain: ['domain:ftemp.example'] },
    out: forceTag,
    ttlSeconds: 60,
  })
  checkEqual(forceTemp.ok, true, '设置 force 测试的临时规则')
  const forceTimer = timerProbe.timersBetween(forceTempIndex, 59000, 60000)[0]
  check(forceTimer !== undefined, 'force 测试的临时规则有到期定时器')
  const removeTool = forceHost.tools.get('proxy_subscription_remove')

  const refused = await removeTool.execute({ id: forceSubId })
  checkEqual(refused.removed, false, '规则/default/临时规则引用出口时不带 force 拒绝移除')
  checkEqual(refused.subscription?.id, forceSubId, '拒绝结果带回订阅记录')
  checkEqual(refused.exits, [forceTag], '拒绝结果报告会消失的出口')
  checkEqual(refused.affectedRules, ['rule-off', 'rule-on'], '拒绝结果列出受影响的规则')
  checkEqual(refused.defaultAffected, true, '拒绝结果标记 default 受影响')
  checkEqual(refused.invalidatedRules, [], '拒绝结果不失效任何规则')
  checkEqual(refused.previousDefault, null, '拒绝结果不改写 default')
  checkEqual(refused.temporaryRuleAffected, true, '拒绝结果标记临时规则受影响')
  checkEqual(refused.temporaryRuleCleared, false, '拒绝结果不清除临时规则')
  checkEqual(refused.remainingNodeCount, 2, '拒绝结果报告当前剩余节点数')
  checkEqual(
    refused.diagnostics.filter((entry) => entry.code === 'subscription/exit-in-use').length,
    2,
    '拒绝结果给出每条受影响规则的 error 诊断',
  )
  checkHasCode(refused.diagnostics, 'subscription/temporary-rule-exit-in-use', '拒绝结果标记临时规则出口被占用')
  check(refused.message.includes('force'), '拒绝消息提示 force')

  const afterRefuse = (await forceHost.call('GET', '/state')).json
  checkEqual(afterRefuse.nodes.subscriptions.length, 1, '拒绝后订阅仍在')
  checkEqual(afterRefuse.routing.default, forceTag, '拒绝后 default 未变')
  checkEqual(afterRefuse.routing.rules.find((rule) => rule.id === 'rule-off').invalid, undefined, '拒绝后规则不失效')
  checkEqual(afterRefuse.routing.temporaryRule?.id, forceTemp.temporaryRule.id, '拒绝后临时规则仍在')
  checkEqual(forceTimer?.cleared, false, '拒绝后定时器未被取消')

  const forced = await removeTool.execute({ id: forceSubId, force: true })
  checkEqual(forced.removed, true, 'force 后移除成功')
  checkEqual(forced.subscription?.id, forceSubId, 'force 结果带回被移除的订阅')
  checkEqual(forced.nodeCount, 1, 'force 删除该订阅的节点')
  checkEqual(forced.keptNodeCount, 0, 'force 未开启 keepNodes 时不保留订阅节点')
  checkEqual(forced.remainingNodeCount, 1, 'force 后独立节点保留在库存')
  checkEqual(forced.exits, [forceTag], 'force 报告随订阅删除的出口')
  checkEqual(forced.affectedRules, ['rule-off', 'rule-on'], 'force 仍报告受影响规则 id')
  checkEqual(forced.defaultAffected, true, 'force 报告 default 受影响')
  checkEqual(forced.invalidatedRules, ['rule-off', 'rule-on'], 'force 返回 invalidatedRules')
  checkEqual(forced.previousDefault, forceTag, 'force 报告被改写的原 default')
  checkEqual(forced.temporaryRuleAffected, true, 'force 报告临时规则受影响')
  checkEqual(forced.temporaryRuleCleared, true, 'force 报告临时规则已清除')
  checkEqual(forced.selectedNode?.tag, 'standalone-f', 'force 后选中节点切到剩余独立节点')
  checkEqual(
    forced.diagnostics.filter((entry) => entry.code === 'subscription/rule-invalidated').length,
    2,
    'force 给出每条失效规则的 subscription/rule-invalidated 诊断',
  )
  check(
    forced.diagnostics.filter((entry) => entry.code === 'subscription/rule-invalidated')
      .every((entry) => entry.severity === 'warning'),
    'force 的规则失效诊断是 warning',
  )
  checkHasCode(forced.diagnostics, 'subscription/temporary-rule-cleared', 'force 给出临时规则清除诊断')
  check(forced.message.includes('标记为失效') && forced.message.includes('保留原出口'), 'force 消息说明只标记失效并保留原出口')
  check(forced.message.includes('不自动重启'), 'force 消息说明不自动重启内核')
  const removeFields = [
    'removed', 'subscription', 'nodeCount', 'keptNodeCount', 'remainingNodeCount', 'exits',
    'affectedRules', 'defaultAffected', 'invalidatedRules', 'previousDefault',
    'temporaryRuleAffected', 'temporaryRuleCleared', 'selectedNode', 'diagnostics', 'message',
  ]
  for (const key of removeFields) check(key in forced, `移除结果包含字段 ${key}`)
  checkEqual(forceTimer?.cleared, true, 'force 取消临时规则到期定时器')
  checkEqual(forceTimer?.fired, false, 'force 取消的定时器没有触发')
  checkEqual((await storedTempRule(forceHost))?.id, undefined, 'force 后临时规则落盘记录已删除')

  const afterForce = (await forceHost.call('GET', '/state')).json
  checkEqual(afterForce.nodes.subscriptions, [], 'force 后订阅记录已删除')
  checkEqual(afterForce.nodes.nodes.map((node) => node.tag), ['standalone-f'], 'force 只删除订阅节点')
  checkEqual(afterForce.nodes.nodes[0].subscriptionId, undefined, '剩余节点仍是独立节点')
  checkEqual(afterForce.routing.default, 'proxy', '仍有剩余节点时 default 改到 proxy')
  const forceOff = afterForce.routing.rules.find((rule) => rule.id === 'rule-off')
  const forceOn = afterForce.routing.rules.find((rule) => rule.id === 'rule-on')
  const forceProxy = afterForce.routing.rules.find((rule) => rule.id === 'rule-proxy')
  checkEqual(forceOff.out, forceTag, 'force 保留停用规则原 out')
  checkEqual(forceOff.enabled, false, 'force 保留停用规则 enabled:false')
  checkEqual(forceOff.name, '停用规则', 'force 保留规则 name')
  checkEqual(forceOff.invalid, true, 'force 把停用规则标记为失效')
  checkEqual(forceOn.out, forceTag, 'force 保留启用规则原 out')
  checkEqual(forceOn.enabled, true, 'force 保留启用规则 enabled:true')
  checkEqual(forceOn.invalid, true, 'force 把启用规则标记为失效')
  checkEqual(forceProxy.out, 'proxy', 'force 不影响内置出口规则')
  checkEqual(forceProxy.invalid, undefined, 'force 不给内置出口规则加失效标记')
  checkEqual(afterForce.routing.temporaryRule, null, 'force 后临时规则不可见')
  checkEqual(afterForce.status.invalidRuleCount, 2, 'force 后 invalidRuleCount 为 2')
  checkEqual(afterForce.status.enabledRuleCount, 1, '失效规则不计入 enabledRuleCount')
  checkEqual(afterForce.status.ruleCount, 3, 'force 后规则数仍为 3')
  checkEqual(afterForce.status.selectedNode?.tag, 'standalone-f', '状态选中剩余独立节点')
  checkNoError(afterForce.routing.diagnostics, 'force 后规则集没有 error 诊断')
  checkEqual(
    afterForce.routing.diagnostics.filter((entry) => entry.code === 'rule/invalid').length,
    2,
    'force 后规则集给出 2 条 rule/invalid warning',
  )

  const repairWrite = await forceHost.tools.get('proxy_routing_write').execute({
    mode: 'replace',
    apply: false,
    routing: {
      default: afterForce.routing.default,
      rules: [
        {
          id: 'rule-off',
          name: '停用规则',
          enabled: false,
          match: { domain: ['domain:off.example'] },
          out: 'direct',
          invalid: false,
        },
        {
          id: 'rule-on',
          enabled: true,
          match: { domain: ['domain:on.example'] },
          out: 'standalone-f',
          invalid: false,
        },
        { id: 'rule-proxy', match: { domain: ['domain:proxy.example'] }, out: 'proxy' },
      ],
    },
  })
  checkEqual(repairWrite.saved, true, '把失效规则改到可用出口并显式 invalid:false 后修复成功')
  const afterRepair = (await forceHost.call('GET', '/state')).json
  const repairedOff = afterRepair.routing.rules.find((rule) => rule.id === 'rule-off')
  const repairedOn = afterRepair.routing.rules.find((rule) => rule.id === 'rule-on')
  check(!('invalid' in repairedOff), '修复停用规则后清除 invalid 标记')
  checkEqual(repairedOff.enabled, false, '停用规则修复后仍保持停用')
  checkEqual(repairedOff.out, 'direct', '停用规则修复到可用出口')
  check(!('invalid' in repairedOn), '修复启用规则后清除 invalid 标记')
  checkEqual(repairedOn.enabled, true, '启用规则修复后仍保持启用')
  checkEqual(repairedOn.out, 'standalone-f', '启用规则修复到剩余节点')
  checkNoError(afterRepair.routing.diagnostics, '修复后规则集没有 error')
  check(
    !afterRepair.routing.diagnostics.some((entry) => entry.code === 'rule/invalid'),
    '修复后规则集不再有 rule/invalid warning',
  )
  await unload(forceHost)
} finally {
  for (const host of hosts.reverse()) await unload(host)
  timerProbe.restore()
  rmSync(home, { recursive: true, force: true })
}

finish('subscription')
