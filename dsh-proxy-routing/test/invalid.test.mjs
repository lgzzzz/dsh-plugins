/**
 * 失效规则：check 归一化与返回 rules、写入修复门槛、状态计数。
 *
 * 直接建 ProxyService + 真实 registerTools/registerApi，不跑内核；规则通过写入口或
 * 存储快照准备，重点验证「省略/只改字段不修复、out 可用且显式 invalid:false 才修复」。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../src/config.ts'
import { registerApi } from '../src/http.ts'
import { RingLog } from '../src/log.ts'
import { ProxyService } from '../src/service.ts'
import { ProxyStore } from '../src/store.ts'
import { registerTools } from '../src/tools.ts'
import { createFakeHost } from './fake-host.mjs'
import { check, checkEqual, checkHasCode, checkNoError, finish } from './helpers.mjs'

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-invalid-'))
process.env.DSH_HOME = home

const hosts = []

/** 建一套带工具与 HTTP 路由的服务（不启动内核）。 */
async function createServiceHost() {
  const host = createFakeHost()
  const log = new RingLog()
  const store = await ProxyStore.open(host.ctx)
  const service = new ProxyService(
    host.ctx,
    resolveConfig({ autoStart: false, watchdogIntervalMs: 0, accessLog: false, geoDir: join(home, 'geo') }),
    store,
    log,
  )
  const disposeTools = registerTools(host.ctx, service)
  const disposeApi = registerApi(host.ctx, service, log)
  const entry = {
    host,
    store,
    service,
    log,
    async close() {
      disposeApi()
      disposeTools()
      await service.shutdown()
    },
  }
  hosts.push(entry)
  return entry
}

function makeNode(id, tag) {
  return {
    id,
    name: tag,
    tag,
    protocol: 'vless',
    server: '127.0.0.1',
    port: 1443,
    uuid: '11111111-2222-3333-4444-555555555555',
    addedAt: 1000,
  }
}

const liveRules = async (entry) => (await entry.host.call('GET', '/state')).json.routing.rules

try {
  console.log('invalid: check 归一化与返回 rules')

  const first = await createServiceHost()
  await first.store.putNode(makeNode('node-new-id', 'node-new'))
  const storedCheckRouting = {
    default: 'proxy',
    rules: [
      {
        id: 'stale',
        name: '旧规则',
        enabled: false,
        invalid: true,
        match: { domain: ['domain:old.example'] },
        out: 'node-old',
      },
      { id: 'normal', match: { domain: ['domain:normal.example'] }, out: 'direct' },
    ],
  }
  await first.store.setRouting(storedCheckRouting)

  const checkTool = first.host.tools.get('proxy_routing_check')
  const omitCandidate = {
    mode: 'replace',
    routing: {
      default: 'proxy',
      rules: [{ id: 'stale', match: { domain: ['domain:old.example'] }, out: 'node-old' }],
    },
  }
  const checkedOmit = await checkTool.execute(omitCandidate)
  checkEqual(checkedOmit.valid, true, '失效规则只产生 warning，check 仍然 valid')
  checkNoError(checkedOmit.diagnostics, '失效规则旧出口不产生 error')
  checkHasCode(checkedOmit.diagnostics, 'rule/invalid', 'check 给出 rule/invalid warning')
  check(
    !checkedOmit.diagnostics.some((entry) => entry.code === 'rule/exit-unknown'),
    '失效规则旧 out 不报 rule/exit-unknown',
  )
  checkEqual(checkedOmit.rules[0].invalid, true, 'check 返回归一化后的 rules（省略 invalid 仍带 invalid:true）')
  checkEqual(checkedOmit.rules[0].out, 'node-old', 'check 返回的失效规则保留原 out')
  checkEqual(checkedOmit.rules[0].enabled, undefined, '候选未写的 enabled 不被 check 虚构')
  checkEqual(checkedOmit.compiled?.skipped?.map((entry) => entry.id), ['stale'], 'check 的 compiled.skipped 记录失效规则')
  check(checkedOmit.compiled?.skipped?.[0]?.reason.includes('invalid'), 'check 的 skip 原因说明 invalid')
  checkEqual(checkedOmit.compiled?.stats?.invalid, 1, 'check 的 compiled.stats.invalid 为 1')
  check(
    !checkedOmit.compiled.rules.some((rule) => rule.outboundTag === 'node-old'),
    'check 的编译产物不含失效规则',
  )

  const httpOmit = await first.host.call('POST', '/check', omitCandidate)
  checkEqual(httpOmit.status, 200, 'HTTP /check 返回 200')
  checkEqual(httpOmit.json.valid, true, 'HTTP /check 对失效规则仍返回 valid:true')
  checkEqual(httpOmit.json.rules[0].invalid, true, 'HTTP /check 也返回归一化后的 rules')
  checkHasCode(httpOmit.json.diagnostics, 'rule/invalid', 'HTTP /check 返回 rule/invalid warning')

  const httpMissing = await first.host.call('POST', '/check', { mode: 'replace' })
  checkEqual(httpMissing.json.valid, false, '缺少 routing 的 /check 不通过')
  checkEqual(httpMissing.json.rules, [], '缺少 routing 时 /check 的 rules 是空数组')

  const checkedRepair = await checkTool.execute({
    mode: 'replace',
    routing: {
      default: 'proxy',
      rules: [{
        id: 'stale',
        enabled: false,
        match: { domain: ['domain:old.example'] },
        out: 'node-new',
        invalid: false,
      }],
    },
  })
  checkEqual(checkedRepair.valid, true, '显式 invalid:false 且 out 可用时 check 通过')
  check(!('invalid' in checkedRepair.rules[0]), 'check 返回的 rules 清除了 invalid 标记')
  checkEqual(checkedRepair.rules[0].enabled, false, 'check 修复时保留 enabled:false')
  check(
    !checkedRepair.diagnostics.some((entry) => entry.code === 'rule/invalid'),
    '修复后的规则不再有 rule/invalid',
  )
  check(
    checkedRepair.compiled.skipped.some(
      (entry) => entry.id === 'stale' && entry.reason.includes('enabled: false'),
    ),
    '修复后仍停用的规则按 enabled:false 跳过，而不是按失效跳过',
  )
  checkEqual(checkedRepair.compiled.stats.invalid, 0, '修复后 compiled.stats.invalid 归零')
  checkEqual(checkedRepair.compiled.stats.disabled, 1, '修复后停用规则计入 stats.disabled')

  const checkedBadRepair = await checkTool.execute({
    mode: 'replace',
    routing: {
      default: 'proxy',
      rules: [{
        id: 'stale',
        match: { domain: ['domain:old.example'] },
        out: 'node-old',
        invalid: false,
      }],
    },
  })
  checkEqual(checkedBadRepair.valid, false, 'invalid:false 但 out 仍不可用时 check 不通过')
  checkHasCode(checkedBadRepair.diagnostics, 'rule/exit-unknown', '修复目标不可用时报 rule/exit-unknown')
  check(!('invalid' in checkedBadRepair.rules[0]), '显式 invalid:false 先归一化移除标记，再由语义检查拒绝')

  const checkedNormal = await checkTool.execute({
    mode: 'replace',
    routing: {
      default: 'proxy',
      rules: [{
        id: 'normal',
        match: { domain: ['domain:normal.example'] },
        out: 'direct',
        invalid: true,
      }],
    },
  })
  checkEqual(checkedNormal.valid, true, '正常规则传 invalid:true 不影响校验')
  check(!('invalid' in checkedNormal.rules[0]), '正常规则的 invalid:true 被归一化忽略')
  check(
    !checkedNormal.diagnostics.some((entry) => entry.code === 'rule/invalid'),
    '正常规则传 invalid:true 不产生失效 warning',
  )

  const checkedBadFlag = await checkTool.execute({
    mode: 'replace',
    routing: {
      default: 'proxy',
      rules: [{
        id: 'stale',
        invalid: 'yes',
        match: { domain: ['domain:old.example'] },
        out: 'node-old',
      }],
    },
  })
  checkEqual(checkedBadFlag.valid, false, '非布尔 invalid 被形状校验拒绝')
  checkHasCode(checkedBadFlag.diagnostics, 'rule/invalid-invalid', '非布尔 invalid 报 rule/invalid-invalid')

  const checkedPatch = await checkTool.execute({
    mode: 'patch',
    upsert: [{ id: 'stale', match: { domain: ['domain:old.example'] }, out: 'node-new' }],
  })
  checkEqual(checkedPatch.valid, true, 'patch 只改 out 不传 invalid 时仍只给 warning')
  checkEqual(checkedPatch.rules[0].invalid, true, 'patch 只改 out 不传 invalid 仍保持失效')
  checkEqual(checkedPatch.rules[0].out, 'node-new', 'patch 新 out 被保留')

  console.log('invalid: 写入归一化门槛')

  const second = await createServiceHost()
  await second.store.putNode(makeNode('node-new-id', 'node-new'))
  const staleBase = {
    default: 'proxy',
    rules: [
      {
        id: 'stale-live',
        name: '旧名',
        enabled: true,
        invalid: true,
        match: { domain: ['domain:old.example'] },
        out: 'old-node',
      },
      {
        id: 'stale-off',
        name: '停用旧',
        enabled: false,
        invalid: true,
        match: { domain: ['domain:old2.example'] },
        out: 'old-node-2',
      },
      { id: 'normal', match: { domain: ['domain:normal.example'] }, out: 'direct' },
    ],
  }
  await second.store.setRouting(staleBase)
  const withoutInvalid = staleBase.rules.map(({ invalid: _invalid, ...rule }) => rule)
  const writeReplace = async (rules) => await second.service.write({
    mode: 'replace',
    routing: { default: 'proxy', rules },
    apply: false,
  })

  const writeOmit = await writeReplace(withoutInvalid)
  checkEqual(writeOmit.saved, true, '省略 invalid 的写入可以保存')
  const afterOmit = await liveRules(second)
  checkEqual(afterOmit[0].invalid, true, '省略 invalid 不修复原本失效的规则')
  checkEqual(afterOmit[1].invalid, true, '第二条失效规则也保持失效')
  checkEqual(afterOmit[2].invalid, undefined, '正常规则不写 invalid')

  const writeEnabled = await writeReplace([
    { ...withoutInvalid[0], enabled: false },
    { ...withoutInvalid[1], enabled: true },
    withoutInvalid[2],
  ])
  checkEqual(writeEnabled.saved, true, '只改 enabled 的写入可以保存')
  const afterEnabled = await liveRules(second)
  checkEqual(afterEnabled[0].invalid, true, '只改 enabled 不修复失效规则')
  checkEqual(afterEnabled[0].enabled, false, '失效规则的 enabled 改动生效')
  checkEqual(afterEnabled[1].invalid, true, '另一条只改 enabled 的失效规则也不修复')
  checkEqual(afterEnabled[1].enabled, true, '另一条 enabled 改动生效')

  const writeOut = await writeReplace([
    { ...withoutInvalid[0], out: 'node-new' },
    { ...withoutInvalid[1], out: 'node-new' },
    withoutInvalid[2],
  ])
  checkEqual(writeOut.saved, true, '只改 out 的写入可以保存（仍只产生 warning）')
  const afterOut = await liveRules(second)
  checkEqual(afterOut[0].out, 'node-new', '只改 out 时新出口值被保存')
  checkEqual(afterOut[0].invalid, true, '只改 out 到可用出口也不修复（缺少显式 invalid:false）')
  checkEqual(afterOut[1].invalid, true, '第二条只改 out 也不修复')

  const writePatchOutOnly = await second.service.write({
    mode: 'patch',
    upsert: [{ id: 'stale-live', name: '旧名', match: { domain: ['domain:old.example'] }, out: 'direct' }],
    apply: false,
  })
  checkEqual(writePatchOutOnly.saved, true, 'patch 只改 out 的写入可以保存')
  const afterPatchOutOnly = (await liveRules(second)).find((rule) => rule.id === 'stale-live')
  checkEqual(afterPatchOutOnly.out, 'direct', 'patch 只改 out 的新出口生效')
  checkEqual(afterPatchOutOnly.invalid, true, 'patch 只改 out 不传 invalid 仍保持失效')

  const writeNameOrder = await writeReplace([
    { ...withoutInvalid[0], name: '改名', out: 'node-new' },
    withoutInvalid[2],
    { ...withoutInvalid[1], name: '停用改名', out: 'node-new' },
  ])
  checkEqual(writeNameOrder.saved, true, '只改 name 与顺序的写入可以保存')
  const afterNameOrder = await liveRules(second)
  checkEqual(afterNameOrder.map((rule) => rule.id), ['stale-live', 'normal', 'stale-off'], '规则顺序按候选保存')
  checkEqual(afterNameOrder[0].name, '改名', 'name 改动生效')
  checkEqual(afterNameOrder[0].invalid, true, '只改 name 与顺序不修复失效规则')
  checkEqual(afterNameOrder[2].invalid, true, '换顺序后的失效规则也不修复')

  const writeRepairOne = await writeReplace([
    { ...withoutInvalid[0], name: '改名', out: 'node-new', enabled: false, invalid: false },
    withoutInvalid[2],
    { ...withoutInvalid[1], name: '停用改名', out: 'node-new', enabled: true },
  ])
  checkEqual(writeRepairOne.saved, true, '显式 invalid:false 且 out 可用的修复可以保存')
  const afterRepairOne = await liveRules(second)
  check(!('invalid' in afterRepairOne[0]), '显式 invalid:false + 可用 out 清除失效标记')
  checkEqual(afterRepairOne[0].out, 'node-new', '修复后的 out 是新出口')
  checkEqual(afterRepairOne[0].enabled, false, '修复后仍保留原来的停用状态')
  checkEqual(afterRepairOne[2].invalid, true, '同一次写入里未显式修复的另一条规则仍失效')

  const writeBadRepair = await writeReplace([
    { ...withoutInvalid[0], name: '改名', out: 'node-new', enabled: false },
    withoutInvalid[2],
    { ...withoutInvalid[1], name: '停用改名', out: 'old-node-2', enabled: true, invalid: false },
  ])
  checkEqual(writeBadRepair.saved, false, 'invalid:false 但 out 不可用时拒绝保存')
  checkHasCode(writeBadRepair.diagnostics, 'rule/exit-unknown', '修复失败的写入返回 rule/exit-unknown')
  check(writeBadRepair.message.includes('没有保存'), '修复失败的写入说明未保存')
  const afterBadRepair = await liveRules(second)
  checkEqual(afterBadRepair[2].invalid, true, '修复被拒后库里规则仍是失效状态')
  checkEqual(afterBadRepair[2].out, 'node-new', '修复被拒后库里 out 保持上一次保存值')
  checkEqual(afterBadRepair[2].enabled, true, '修复被拒后库里 enabled 保持上一次保存值')

  const writePatchRepair = await second.service.write({
    mode: 'patch',
    upsert: [{
      id: 'stale-off',
      name: '停用改名',
      enabled: false,
      match: { domain: ['domain:old2.example'] },
      out: 'direct',
      invalid: false,
    }],
    apply: false,
  })
  checkEqual(writePatchRepair.saved, true, 'patch 显式 invalid:false + 可用内置出口可以修复')
  const afterPatchRepair = await liveRules(second)
  const repairedOff = afterPatchRepair.find((rule) => rule.id === 'stale-off')
  check(!('invalid' in repairedOff), 'patch 修复后清除失效标记')
  checkEqual(repairedOff.out, 'direct', 'patch 修复到内置出口生效')
  checkEqual(repairedOff.enabled, false, 'patch 修复后保持停用状态')

  const writeNormalFlag = await writeReplace([
    { id: 'normal', match: { domain: ['domain:normal.example'] }, out: 'direct', invalid: true },
    { id: 'fresh', match: { domain: ['domain:fresh.example'] }, out: 'block', invalid: true },
  ])
  checkEqual(writeNormalFlag.saved, true, '正常/新规则上的 invalid:true 不影响写入')
  const afterNormalFlag = await liveRules(second)
  check(
    afterNormalFlag.every((rule) => !('invalid' in rule)),
    '正常/新规则上的 invalid:true 被归一化移除，不落盘',
  )

  console.log('invalid: status 计数与 read')

  const statusRules = {
    default: 'direct',
    rules: [
      { id: 'i-on', enabled: true, invalid: true, match: { domain: ['domain:i1.example'] }, out: 'gone-node' },
      { id: 'i-off', enabled: false, invalid: true, match: { domain: ['domain:i2.example'] }, out: 'gone-node' },
      { id: 'v-on', enabled: true, match: { domain: ['domain:v1.example'] }, out: 'direct' },
      { id: 'v-off', enabled: false, match: { domain: ['domain:v2.example'] }, out: 'block' },
    ],
  }
  await second.store.setRouting(statusRules)
  const tempSet = await second.service.temporaryRule({
    action: 'set',
    name: '计数临时',
    match: { domain: ['domain:tmp.example'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(tempSet.ok, true, '设置临时规则用于状态计数')

  const status = second.service.status()
  checkEqual(status.ruleCount, 5, 'ruleCount 包含永久规则与生效临时规则')
  checkEqual(status.enabledRuleCount, 2, 'enabledRuleCount 只统计有效且启用的规则（临时规则 + 有效启用永久规则）')
  checkEqual(status.invalidRuleCount, 2, 'invalidRuleCount 统计失效规则（与 enabled 独立）')
  checkEqual(status.temporaryRule?.name, '计数临时', 'status 仍返回临时规则')

  const statusToolResult = await second.host.tools.get('proxy_status').execute({})
  checkEqual(statusToolResult.enabledRuleCount, 2, 'proxy_status 的 enabledRuleCount 一致')
  checkEqual(statusToolResult.invalidRuleCount, 2, 'proxy_status 的 invalidRuleCount 一致')

  const stateStatus = (await second.host.call('GET', '/state')).json.status
  checkEqual(stateStatus.enabledRuleCount, 2, '/state 的 enabledRuleCount 一致')
  checkEqual(stateStatus.invalidRuleCount, 2, '/state 的 invalidRuleCount 一致')

  const read = await second.host.tools.get('proxy_routing_read').execute({})
  checkEqual(read.rules.map((rule) => rule.id), ['i-on', 'i-off', 'v-on', 'v-off'], 'read 返回全部永久规则（含失效）')
  checkEqual(read.rules[0].invalid, true, 'read 返回的失效规则带 invalid:true')
  checkEqual(read.rules[0].out, 'gone-node', 'read 保留失效规则原 out')
  check(read.compiled.skipped.some((entry) => entry.id === 'i-on'), 'read 的编译摘要记录失效规则跳过')
  check(
    read.diagnostics.some((entry) => entry.code === 'rule/invalid' && entry.ruleId === 'i-on'),
    'read 的诊断包含失效 warning',
  )
  check(
    read.diagnostics.every((entry) => entry.severity !== 'error'),
    '失效规则不产生 error 诊断',
  )
} finally {
  for (const entry of hosts.reverse()) await entry.close()
  rmSync(home, { recursive: true, force: true })
}

finish('invalid')
