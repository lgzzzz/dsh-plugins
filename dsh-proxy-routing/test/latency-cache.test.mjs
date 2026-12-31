/**
 * 延迟缓存：持久化、全量替换/子集合并、testedAt、/state.latency 与 proxy_nodes_list.latency、
 * 取消/异常不写缓存、库存变化裁剪/清空、插件重载后仍在、损坏记录按无缓存处理。
 */

import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROBE_CONFIG_FILENAME } from '../src/probe.ts'
import { ProxyStore, proxyDomainSpec } from '../src/store.ts'
import { createFakeHost, createFakeStorageDomain } from './fake-host.mjs'
import { check, checkEqual, finish } from './helpers.mjs'
import { localSubprocess } from './local-subprocess.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await sleep(25)
  }
  return false
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

/** 包一层共享存储：可让下一次 nodes.put 失败，用来验证订阅替换失败回滚不影响缓存。 */
function wrapStorage(base) {
  let failNextNodePut = false
  let failNextLatencySet = false
  const storage = {
    async open(spec) {
      const domain = await base.open(spec)
      return {
        name: domain.name,
        global: {
          get: domain.global.get,
          set: async (value) => {
            if (failNextLatencySet && value !== null && typeof value === 'object' && 'latency' in value) {
              failNextLatencySet = false
              throw new Error('synthetic latency write failure')
            }
            return await domain.global.set(value)
          },
        },
        close: domain.close,
        table(name) {
          const table = domain.table(name)
          if (name !== 'nodes') return table
          return {
            get: table.get,
            put: async (key, value) => {
              if (failNextNodePut) {
                failNextNodePut = false
                throw new Error('synthetic storage failure')
              }
              return await table.put(key, value)
            },
            delete: table.delete,
            deleteMany: table.deleteMany,
            update: table.update,
            entries: table.entries,
            keys: table.keys,
            get size() {
              return table.size
            },
          }
        },
      }
    },
  }
  return {
    storage,
    failNextNodePut: () => {
      failNextNodePut = true
    },
    failNextLatencySet: () => {
      failNextLatencySet = true
    },
  }
}

/**
 * 延迟提交的存储域替身：global.set 排队后先等 delayMs 再更新内存，
 * 复现真实 storage-domain「先落盘、成功后更新内存」的语义（并发 get→set 会互相覆盖）。
 */
function makeDelayedStorage(delayMs) {
  const base = createFakeStorageDomain()
  let failNextGlobalSet = false
  const storage = {
    async open(spec) {
      const domain = await base.open(spec)
      let chain = Promise.resolve()
      const global = {
        get: domain.global.get,
        set: (value) => {
          const run = chain.then(async () => {
            await sleep(delayMs)
            if (failNextGlobalSet) {
              failNextGlobalSet = false
              throw new Error('synthetic global set failure')
            }
            await domain.global.set(value)
          })
          chain = run.then(
            () => undefined,
            () => undefined,
          )
          return run
        },
      }
      return { ...domain, global }
    },
  }
  return {
    storage,
    failNextGlobalSet: () => {
      failNextGlobalSet = true
    },
  }
}

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-latency-cache-'))
process.env.DSH_HOME = home
const fakeBinary = join(home, 'fake-probe-xray')
copyFileSync(new URL('./fixtures/fake-probe-xray.mjs', import.meta.url), fakeBinary)
chmodSync(fakeBinary, 0o755)

const target = createServer((req, res) => {
  res.writeHead(204, { connection: 'close' })
  res.end()
})
const targetPort = await listen(target)
const probeUrl = 'http://127.0.0.1:' + targetPort + '/cache-probe'
const configPath = join(home, 'proxy', PROBE_CONFIG_FILENAME)

const { apply } = await import('../index.ts')
const baseStorage = createFakeStorageDomain()
const wrapped = wrapStorage(baseStorage)
const storage = wrapped.storage
const rawDomain = await storage.open(proxyDomainSpec)

const UUID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const UUID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const UUID_C = 'cccccccc-3333-4333-8333-333333333333'
const UUID_D = 'dddddddd-4444-4444-8444-444444444444'
const UUID_E = 'eeeeeeee-5555-4555-8555-555555555555'
const uri = (uuid, server, name) => 'vless://' + uuid + '@' + server + ':443?security=tls&sni=example.com#' + name
const lineA = uri(UUID_A, 'ok.test', 'cache-a')
const lineB = uri(UUID_B, 'close.test', 'cache-b')
const lineC = uri(UUID_C, 'ok.test', 'cache-c')
const lineD = uri(UUID_D, 'ok.test', 'cache-d')
const lineE = uri(UUID_E, 'ok.test', 'cache-e')
const defaultEmptyView = { url: probeUrl, testedAt: null, results: [] }

async function createHost() {
  const host = createFakeHost({ subprocess: localSubprocess(), storageDomain: storage })
  await apply(host.ctx, {
    coreBinary: fakeBinary,
    socksPort: 18190,
    httpPort: 18191,
    autoStart: false,
    watchdogIntervalMs: 0,
    probeUrl,
  })
  await waitUntil(async () => {
    const logs = await host.call('GET', '/logs?limit=100')
    return logs.json.lines.some((line) => line.text.includes('内核：'))
  })
  return host
}

async function disposeHost(host) {
  for (const dispose of host.disposers.reverse()) {
    try {
      await dispose()
    } catch (error) {
      console.error('  ✗ 清理时出错：' + error.message)
    }
  }
}

let host = await createHost()
try {
  console.log('latency-cache: 初始空视图与文案')

  const emptyState = (await host.call('GET', '/state')).json
  checkEqual(emptyState.latency, defaultEmptyView, '初始 /state.latency 是空视图且带当前 probeUrl')
  checkEqual(emptyState.nodes.nodes, [], '初始没有节点')
  const emptyTool = await host.tools.get('proxy_latency_test').execute({})
  checkEqual(emptyTool.results, [], '空库存返回空结果')
  checkEqual(emptyTool.message, '还没有节点', '空库存提示还没有节点')
  checkEqual(emptyTool.url, probeUrl, '空库存返回当前 probeUrl')
  checkEqual(emptyTool.testedAt, null, '空库存 testedAt 为 null')
  const emptyHttp = await host.call('POST', '/latency', {})
  checkEqual(emptyHttp.json.testedAt, null, 'HTTP 空库存 testedAt 为 null')
  checkEqual(rawDomain.global.get().latency, undefined, '空库存不写缓存字段')
  const emptyNodesTool = await host.tools.get('proxy_nodes_list').execute({})
  checkEqual(emptyNodesTool.latency, defaultEmptyView, 'proxy_nodes_list.latency 空视图')
  check(host.tools.get('proxy_latency_test').description.includes('testedAt'), '延迟工具描述提到 testedAt')
  check(host.tools.get('proxy_latency_test').description.includes('缓存'), '延迟工具描述提到缓存')
  check(host.tools.get('proxy_nodes_list').description.includes('latency'), '节点工具描述提到 latency')
  check(host.tools.get('proxy_nodes_list').description.includes('testedAt'), '节点工具描述提到 testedAt')
  const skill = host.skills[0]
  check(skill.content.includes('/state.latency'), '技能说明提到 /state.latency')
  check(skill.content.includes('proxy_nodes_list'), '技能说明提到 proxy_nodes_list')
  check(skill.content.includes('testedAt'), '技能说明提到 testedAt')

  console.log('latency-cache: 导入与损坏缓存')

  const imported = await host.call('POST', '/subscription', { text: [lineA, lineB, lineC].join('\n'), name: 'cache' })
  checkEqual(imported.json.added, 3, '导入三个节点')
  const state0 = (await host.call('GET', '/state')).json
  const [nodeA, nodeB, nodeC] = state0.nodes.nodes
  checkEqual(state0.nodes.nodes.map((node) => node.name), ['cache-a', 'cache-b', 'cache-c'], '库存顺序确定')

  const global0 = rawDomain.global.get()
  await rawDomain.global.set({ ...global0, latency: { url: 123, testedAt: 'bad', results: [{ nodeId: 9 }] } })
  checkEqual((await host.call('GET', '/state')).json.latency, defaultEmptyView, '损坏缓存按无缓存处理')

  await rawDomain.global.set({
    ...global0,
    latency: {
      url: 'http://old.example/probe',
      testedAt: 42,
      results: [{ nodeId: 'ghost', tag: 'ghost', name: 'ghost', ok: true, ms: 5 }],
    },
  })
  checkEqual(
    (await host.call('GET', '/state')).json.latency,
    defaultEmptyView,
    '只有已不存在节点的缓存退回当前 probeUrl 与 testedAt:null',
  )

  console.log('latency-cache: 全量测速写入缓存')

  const full = await host.tools.get('proxy_latency_test').execute({})
  checkEqual(full.results.length, 3, '全量测速返回三个结果')
  checkEqual(full.results.map((entry) => entry.name), ['cache-a', 'cache-b', 'cache-c'], '结果保持库存顺序')
  checkEqual(full.results.map((entry) => entry.ok), [true, false, true], '全量测速缓存包含逐节点失败结果')
  check(typeof full.testedAt === 'number' && Number.isFinite(full.testedAt), 'testedAt 是数字')
  checkEqual(full.url, probeUrl, '返回当前测试网址')

  const stateAfterFull = (await host.call('GET', '/state')).json
  checkEqual(stateAfterFull.latency.url, probeUrl, '/state.latency.url 为本次测试网址')
  checkEqual(stateAfterFull.latency.testedAt, full.testedAt, '/state.latency.testedAt 与响应一致')
  checkEqual(stateAfterFull.latency.results, full.results, '/state.latency.results 与响应一致')
  const nodesToolFull = await host.tools.get('proxy_nodes_list').execute({})
  checkEqual(nodesToolFull.latency, stateAfterFull.latency, 'proxy_nodes_list.latency 同视图')

  const stored = rawDomain.global.get().latency
  checkEqual(stored.url, probeUrl, '持久化记录带 url')
  checkEqual(stored.testedAt, full.testedAt, '持久化记录带 testedAt')
  checkEqual(stored.results, full.results, '持久化记录带 results')
  const allowedKeys = ['nodeId', 'tag', 'name', 'ok', 'ms', 'error']
  check(
    stored.results.every((entry) => Object.keys(entry).every((key) => allowedKeys.includes(key))),
    '缓存结果只含脱敏字段',
  )
  const storedText = JSON.stringify(stored)
  check(!storedText.includes(UUID_A) && !storedText.includes(UUID_B) && !storedText.includes(UUID_C), '缓存不包含节点凭据')
  check(!storedText.includes('uuid') && !storedText.includes('password'), '缓存没有凭据字段')

  // 即使落盘缓存里的 tag/name 与当前节点不一致（如历史脏数据），视图也按当前库存刷新。
  const staleGlobal = rawDomain.global.get()
  await rawDomain.global.set({
    ...staleGlobal,
    latency: {
      ...staleGlobal.latency,
      results: staleGlobal.latency.results.map((entry, index) =>
        index === 0 ? { ...entry, tag: 'stale-tag', name: 'stale-name' } : entry,
      ),
    },
  })
  const refreshedView = (await host.call('GET', '/state')).json.latency
  checkEqual(refreshedView.results[0].tag, nodeA.tag, '视图用当前库存 tag 刷新缓存条目')
  checkEqual(refreshedView.results[0].name, nodeA.name, '视图用当前库存 name 刷新缓存条目')
  checkEqual(refreshedView.results[0].ok, full.results[0].ok, '视图刷新保留 ok')
  checkEqual(refreshedView.results[0].ms, full.results[0].ms, '视图刷新保留 ms')

  console.log('latency-cache: 子集测速合并与更新')

  const seedGlobal = rawDomain.global.get()
  await rawDomain.global.set({
    ...seedGlobal,
    latency: {
      url: 'http://old.example/probe',
      testedAt: 111,
      results: [
        { nodeId: nodeB.id, tag: 'old-b', name: 'old-b', ok: true, ms: 1 },
        { nodeId: nodeA.id, tag: 'old-a', name: 'old-a', ok: false, error: '旧错误' },
        { nodeId: nodeC.id, tag: 'old-c', name: 'old-c', ok: true, ms: 99 },
      ],
    },
  })
  const subsetA = await host.tools.get('proxy_latency_test').execute({ nodes: ['cache-a'] })
  checkEqual(subsetA.results.length, 1, '子集测速只返回被测节点')
  checkEqual(subsetA.results[0].ok, true, '子集测速被测节点得到新结果')
  check(typeof subsetA.testedAt === 'number' && subsetA.testedAt > 111, '子集测速 testedAt 为新时间')
  const viewAfterA = (await host.call('GET', '/state')).json.latency
  checkEqual(viewAfterA.url, probeUrl, '子集合并后 url 为本次 probeUrl')
  checkEqual(viewAfterA.testedAt, subsetA.testedAt, '子集合并后 testedAt 为本次时间')
  checkEqual(viewAfterA.results.map((entry) => entry.nodeId), [nodeA.id, nodeB.id, nodeC.id], '合并后按当前库存顺序')
  checkEqual(viewAfterA.results[0], subsetA.results[0], '被测节点替换为新结果')
  checkEqual(
    viewAfterA.results[1],
    { nodeId: nodeB.id, tag: nodeB.tag, name: nodeB.name, ok: true, ms: 1 },
    '未测节点保留旧结果并按当前库存刷新 tag/name（B）',
  )
  checkEqual(
    viewAfterA.results[2],
    { nodeId: nodeC.id, tag: nodeC.tag, name: nodeC.name, ok: true, ms: 99 },
    '未测节点保留旧结果并按当前库存刷新 tag/name（C）',
  )
  const mergedStored = rawDomain.global.get().latency
  checkEqual(mergedStored.results.map((entry) => entry.tag), ['cache-a', 'cache-b', 'cache-c'], '合并写盘时按当前库存 tag 归一化')
  checkEqual(mergedStored.results.map((entry) => entry.name), ['cache-a', 'cache-b', 'cache-c'], '合并写盘时按当前库存 name 归一化')

  await sleep(5)
  const subsetB = await host.tools.get('proxy_latency_test').execute({ nodes: ['cache-b'] })
  checkEqual(subsetB.results[0].ok, false, '子集测速失败节点也返回结果')
  const viewAfterB = (await host.call('GET', '/state')).json.latency
  checkEqual(viewAfterB.results.map((entry) => entry.nodeId), [nodeA.id, nodeB.id, nodeC.id], '再次子集合并保持库存顺序')
  checkEqual(viewAfterB.results[0], viewAfterA.results[0], '未测节点 A 保留上次新结果')
  checkEqual(viewAfterB.results[1], subsetB.results[0], '被测节点 B 更新为新的失败结果')
  checkEqual(viewAfterB.results[2], viewAfterA.results[2], '未测节点 C 继续保留旧结果')
  const expectedCache = viewAfterB

  console.log('latency-cache: 取消不改缓存')

  const preAborted = new AbortController()
  preAborted.abort(new Error('缓存测试已取消'))
  let preError
  try {
    await host.tools.get('proxy_latency_test').execute({}, { signal: preAborted.signal })
  } catch (error) {
    preError = error
  }
  checkEqual(preError?.message, '缓存测试已取消', '预取消测速按原因拒绝')
  checkEqual((await host.call('GET', '/state')).json.latency, expectedCache, '预取消不改缓存')

  process.env.FAKE_PROBE_XRAY_START_DELAY_MS = '800'
  const cancelController = new AbortController()
  const pending = host.tools.get('proxy_latency_test').execute({ nodes: ['cache-a'] }, { signal: cancelController.signal })
  let cancelError
  const settled = pending.then(
    () => undefined,
    (error) => {
      cancelError = error
    },
  )
  const configSeen = await waitUntil(() => existsSync(configPath), 2000)
  check(configSeen, '在途测速写好了临时配置')
  cancelController.abort(new Error('在途缓存测速已取消'))
  await settled
  delete process.env.FAKE_PROBE_XRAY_START_DELAY_MS
  checkEqual(cancelError?.message, '在途缓存测速已取消', '在途取消按原因拒绝')
  await waitUntil(() => !existsSync(configPath), 1000)
  checkEqual((await host.call('GET', '/state')).json.latency, expectedCache, '取消不写入部分结果、不改缓存')

  console.log('latency-cache: 未知节点不改缓存')

  console.log('latency-cache: 写缓存失败不影响测速响应')

  wrapped.failNextLatencySet()
  const writeFail = await host.tools.get('proxy_latency_test').execute({ nodes: ['cache-a'] })
  checkEqual(writeFail.results[0].ok, true, '缓存写入失败不影响测速结果')
  check(typeof writeFail.testedAt === 'number', '缓存写入失败仍返回 testedAt')
  checkEqual((await host.call('GET', '/state')).json.latency, expectedCache, '缓存写入失败时保留旧缓存')
  const failLogs = await host.call('GET', '/logs?limit=100')
  check(failLogs.json.lines.some((line) => line.text.includes('写入延迟缓存失败')), '缓存写入失败写入日志')

  const unknownTool = await host.tools.get('proxy_latency_test').execute({ nodes: ['不存在的节点'] })
  checkEqual(unknownTool.results, [], '未知节点返回空结果')
  checkEqual(unknownTool.message, '没有匹配的节点', '未知节点说明原因')
  checkEqual(unknownTool.testedAt, null, '未知节点 testedAt 为 null')
  checkEqual(unknownTool.url, probeUrl, '未知节点返回当前测试网址')
  const unknownHttp = await host.call('POST', '/latency', { nodes: ['不存在的节点'] })
  checkEqual(unknownHttp.json.testedAt, null, 'HTTP 未知节点 testedAt 为 null')
  checkEqual((await host.call('GET', '/state')).json.latency, expectedCache, '未知节点不改缓存')

  console.log('latency-cache: 移除订阅 keepNodes 保留缓存')

  const subId = state0.nodes.subscriptions[0].id
  const keepRemove = await host.tools.get('proxy_subscription_remove').execute({ id: subId, keepNodes: true })
  checkEqual(keepRemove.removed, true, 'keepNodes 移除订阅成功')
  checkEqual(keepRemove.keptNodeCount, 3, 'keepNodes 保留三个节点')
  const stateAfterKeep = (await host.call('GET', '/state')).json
  checkEqual(stateAfterKeep.nodes.nodes.length, 3, '节点仍在库存')
  checkEqual(stateAfterKeep.latency, expectedCache, 'keepNodes 不移除节点、缓存保持不变')

  console.log('latency-cache: 重载后缓存仍在与归一化裁剪')

  const seedGlobal2 = rawDomain.global.get()
  await rawDomain.global.set({
    ...seedGlobal2,
    latency: {
      ...seedGlobal2.latency,
      results: [...seedGlobal2.latency.results, { nodeId: 'ghost-node', tag: 'ghost', name: 'ghost', ok: true, ms: 7 }],
    },
  })
  checkEqual((await host.call('GET', '/state')).json.latency, expectedCache, '视图过滤已不存在节点的缓存条目')
  checkEqual(rawDomain.global.get().latency.results.length, 4, '原始缓存里暂时有 4 条（含孤儿条目）')
  await disposeHost(host)
  host = await createHost()
  const afterReload = (await host.call('GET', '/state')).json
  checkEqual(afterReload.latency, expectedCache, '插件重载后缓存视图仍在')
  checkEqual(rawDomain.global.get().latency.results.length, 3, '启动归一化裁剪掉不存在节点的缓存条目')
  checkEqual(
    rawDomain.global.get().latency.results.map((entry) => entry.nodeId),
    [nodeA.id, nodeB.id, nodeC.id],
    '归一化后缓存保持库存顺序',
  )
  checkEqual((await host.tools.get('proxy_nodes_list').execute({})).latency, expectedCache, '重载后 proxy_nodes_list.latency 仍命中')

  console.log('latency-cache: 订阅替换裁剪（同 id 保留）')

  const replace1 = await host.call('POST', '/subscription', { text: [lineA, lineD].join('\n'), name: 'cache-new' })
  checkEqual(replace1.json.added, 2, '替换导入两个节点')
  const stateReplace1 = (await host.call('GET', '/state')).json
  checkEqual(stateReplace1.nodes.nodes.map((node) => node.name), ['cache-a', 'cache-d'], '替换后库存为新节点')
  checkEqual(stateReplace1.nodes.nodes[0].id, nodeA.id, '同协议/服务器/凭据的新节点复用旧 id')
  checkEqual(stateReplace1.latency.url, expectedCache.url, '同 id 保留缓存 url')
  checkEqual(stateReplace1.latency.testedAt, expectedCache.testedAt, '同 id 保留缓存 testedAt')
  checkEqual(stateReplace1.latency.results, [expectedCache.results[0]], '替换后只保留同 id 节点的缓存')
  checkEqual(rawDomain.global.get().latency.results.length, 1, '持久化缓存已裁剪为一条')

  console.log('latency-cache: 失败替换与回滚不改缓存')

  const failedParse = await host.call('POST', '/subscription', { text: 'not-a-valid-link', name: 'bad' })
  checkEqual(failedParse.status, 200, '解析失败返回 200 与失败结果')
  checkEqual(failedParse.json.added, 0, '解析失败不新增节点')
  checkEqual((await host.call('GET', '/state')).json.latency, stateReplace1.latency, '解析失败不改缓存')

  const beforeRollback = rawDomain.global.get().latency
  wrapped.failNextNodePut()
  const rollbackResponse = await host.call('POST', '/subscription', { text: lineE, name: 'rollback' })
  checkEqual(rollbackResponse.status, 500, '写库失败返回 500')
  const stateRollback = (await host.call('GET', '/state')).json
  checkEqual(stateRollback.nodes.nodes.map((node) => node.name), ['cache-a', 'cache-d'], '回滚恢复旧节点')
  checkEqual(stateRollback.latency, stateReplace1.latency, '回滚后缓存视图与之前一致')
  checkEqual(rawDomain.global.get().latency, beforeRollback, '回滚不留下错误裁剪的持久化缓存')

  console.log('latency-cache: 不同 id 替换清空与移除订阅清空')

  const replace2 = await host.call('POST', '/subscription', { text: lineE, name: 'cache-e' })
  checkEqual(replace2.json.added, 1, '替换为全新节点')
  const stateReplace2 = (await host.call('GET', '/state')).json
  checkEqual(stateReplace2.nodes.nodes.map((node) => node.name), ['cache-e'], '库存只剩新节点')
  checkEqual(stateReplace2.latency, defaultEmptyView, '不同 id 替换后缓存清空并退回空视图')
  checkEqual(rawDomain.global.get().latency, undefined, '缓存为空时清除 latency 字段')

  const fullE = await host.tools.get('proxy_latency_test').execute({})
  checkEqual(fullE.results.map((entry) => entry.name), ['cache-e'], '新节点重新测速成功')
  const viewE = (await host.call('GET', '/state')).json.latency
  checkEqual(viewE.results, fullE.results, '新节点测速写入缓存')
  checkEqual(viewE.testedAt, fullE.testedAt, '新节点测速 testedAt 一致')
  const subE = stateReplace2.nodes.subscriptions[0].id
  const removed = await host.tools.get('proxy_subscription_remove').execute({ id: subE, force: true })
  checkEqual(removed.removed, true, '移除订阅成功')
  const stateCleared = (await host.call('GET', '/state')).json
  checkEqual(stateCleared.nodes.nodes, [], '节点全部移除')
  checkEqual(stateCleared.latency, defaultEmptyView, '节点清空后缓存视图退回空视图')
  checkEqual(rawDomain.global.get().latency, undefined, '移除节点后清除 latency 字段')

  console.log('latency-cache: 同 id 改名重导入后 tag/name 刷新')

  const importForRename = await host.call('POST', '/subscription', { text: lineA, name: 'rename-a' })
  checkEqual(importForRename.json.added, 1, '导入待改名节点')
  const fullBeforeRename = await host.tools.get('proxy_latency_test').execute({})
  const beforeRenameMs = fullBeforeRename.results[0].ms
  const beforeRenameState = (await host.call('GET', '/state')).json
  const renamedId = beforeRenameState.nodes.nodes[0].id
  checkEqual(renamedId, nodeA.id, '重新导入原节点复用 id')
  checkEqual(beforeRenameState.latency.results[0].tag, 'cache-a', '改名前的缓存 tag 为旧值')

  const renamedImport = await host.call('POST', '/subscription', {
    text: uri(UUID_A, 'ok.test', 'cache-a-renamed'),
    name: 'rename-b',
  })
  checkEqual(renamedImport.json.added, 1, '同 UUID/server 改名重导入')
  const renamedState = (await host.call('GET', '/state')).json
  checkEqual(renamedState.nodes.nodes[0].id, renamedId, '改名重导入后节点 id 不变')
  checkEqual(renamedState.nodes.nodes[0].tag, 'cache-a-renamed', '节点 tag 已更新')
  checkEqual(renamedState.nodes.nodes[0].name, 'cache-a-renamed', '节点 name 已更新')
  const renamedResult = renamedState.latency.results[0]
  checkEqual(renamedResult.nodeId, renamedId, '缓存仍对应同一节点')
  checkEqual(renamedResult.tag, 'cache-a-renamed', '缓存 tag 刷新为当前节点 tag')
  checkEqual(renamedResult.name, 'cache-a-renamed', '缓存 name 刷新为当前节点 name')
  checkEqual(renamedResult.ok, true, '刷新保留 ok')
  checkEqual(renamedResult.ms, beforeRenameMs, '刷新保留原 ms')
  const storedRenamed = rawDomain.global.get().latency.results[0]
  checkEqual(storedRenamed.tag, 'cache-a-renamed', '持久化缓存里的 tag 也刷新')
  checkEqual(storedRenamed.name, 'cache-a-renamed', '持久化缓存里的 name 也刷新')
  const toolRenamed = (await host.tools.get('proxy_nodes_list').execute({})).latency.results[0]
  checkEqual(toolRenamed.tag, 'cache-a-renamed', 'proxy_nodes_list.latency 返回新 tag')
  checkEqual(toolRenamed.name, 'cache-a-renamed', 'proxy_nodes_list.latency 返回新 name')

  console.log('latency-cache: global 读改写串行队列（延迟提交存储）')

  const storeTest = makeDelayedStorage(40)
  const store = await ProxyStore.open({ storageDomain: storeTest.storage })
  const sampleRecord = {
    url: probeUrl,
    testedAt: 123,
    results: [{ nodeId: 'n1', tag: 't1', name: 'n1', ok: true, ms: 7 }],
  }
  await Promise.all([
    store.setRouting({ default: 'direct', rules: [] }),
    store.selectNode('node-b'),
    store.setLatency(sampleRecord),
  ])
  const globalAfterConcurrent = (await storeTest.storage.open(proxyDomainSpec)).global.get()
  checkEqual(globalAfterConcurrent.routing.default, 'direct', '并发写后 routing 保留')
  checkEqual(globalAfterConcurrent.selectedNode, 'node-b', '并发写后 selectedNode 保留')
  checkEqual(globalAfterConcurrent.latency, sampleRecord, '并发写后 latency 保留')

  await Promise.all([
    store.updateLatency((current) => ({
      url: probeUrl,
      testedAt: 124,
      results: [...(current?.results ?? []), { nodeId: 'n2', tag: 't2', name: 'n2', ok: true, ms: 8 }],
    })),
    store.updateLatency((current) => ({
      url: probeUrl,
      testedAt: 125,
      results: [...(current?.results ?? []), { nodeId: 'n3', tag: 't3', name: 'n3', ok: true, ms: 9 }],
    })),
  ])
  const mergedGlobal = (await storeTest.storage.open(proxyDomainSpec)).global.get()
  checkEqual(mergedGlobal.latency.results.map((entry) => entry.nodeId), ['n1', 'n2', 'n3'], '并发 updateLatency 基于最新缓存合并')
  checkEqual(mergedGlobal.latency.testedAt, 125, '并发 updateLatency 后写生效')

  storeTest.failNextGlobalSet()
  let failedWrite = false
  try {
    await store.selectNode('node-c')
  } catch (error) {
    failedWrite = error.message.includes('synthetic global set failure')
  }
  check(failedWrite, 'global 写入失败按原因 reject')
  await store.setRouting({ default: 'block', rules: [] })
  const afterFailure = (await storeTest.storage.open(proxyDomainSpec)).global.get()
  checkEqual(afterFailure.routing.default, 'block', '失败后队列继续处理后续写入')
  checkEqual(afterFailure.selectedNode, 'node-b', '失败的那次写入未改变 selectedNode')
  await store.close()

  const delayed = makeDelayedStorage(700)
  const delayedHost = createFakeHost({ subprocess: localSubprocess(), storageDomain: delayed.storage })
  try {
    await apply(delayedHost.ctx, {
      coreBinary: fakeBinary,
      socksPort: 18192,
      httpPort: 18193,
      autoStart: false,
      watchdogIntervalMs: 0,
      probeUrl,
    })
    await waitUntil(async () => {
      const logs = await delayedHost.call('GET', '/logs?limit=100')
      return logs.json.lines.some((line) => line.text.includes('内核：'))
    })
    const delayedImport = await delayedHost.call('POST', '/subscription', {
      text: [lineA, lineD].join('\n'),
      name: 'delayed',
    })
    checkEqual(delayedImport.json.added, 2, '延迟存储导入两个节点')
    const delayedState0 = (await delayedHost.call('GET', '/state')).json
    const delayedNodes = delayedState0.nodes.nodes
    checkEqual(delayedState0.nodes.selectedNode, delayedNodes[0].id, '导入后选中第一个节点')
    const [selectResult, latencyResult] = await Promise.all([
      delayedHost.call('POST', '/select', { id: delayedNodes[1].id }),
      delayedHost.tools.get('proxy_latency_test').execute({}),
    ])
    checkEqual(selectResult.json.ok, true, '并发 select 成功')
    checkEqual(latencyResult.results.length, 2, '并发全量测速返回两个结果')
    const delayedState = (await delayedHost.call('GET', '/state')).json
    checkEqual(delayedState.nodes.selectedNode, delayedNodes[1].id, '并发测速不覆盖 selectNode 的选择')
    checkEqual(
      delayedState.latency.results.map((entry) => entry.nodeId),
      delayedNodes.map((node) => node.id),
      '并发后延迟缓存写入成功',
    )
    checkEqual(delayedState.latency.testedAt, latencyResult.testedAt, '并发后缓存 testedAt 一致')
  } finally {
    await disposeHost(delayedHost)
  }
} finally {
  await disposeHost(host)
  target.close()
  await new Promise((resolve) => target.close(resolve))
  rmSync(home, { recursive: true, force: true })
}

finish('latency-cache')
