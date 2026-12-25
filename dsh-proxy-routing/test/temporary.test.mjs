/**
 * 临时分流规则：工具 / 存储 / 到期 / 重载 / 内核应用。
 *
 * 用替身宿主走真实插件装配与业务代码；除「内核运行时应用」与「starting 期间延迟应用」
 * 两节使用 `fixtures/fake-xray.mjs` 外，其余不启动内核。真实 xray 的到期行为在
 * `e2e.test.mjs` 里覆盖；这里还直接验证了纯函数与 `service.check()` 的选项。
 */

import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TOOL_TIMEOUT_MS, ALWAYS_ON_TOOLS, SKILL_GATED_TOOLS } from '../src/tools.ts'
import {
  TEMPORARY_RULE_TTL_MAX_SECONDS,
  TEMPORARY_RULE_TTL_MIN_SECONDS,
  defaultTemporaryRuleName,
  effectiveRouting,
  generateTemporaryRuleId,
  isTemporaryRuleActive,
  isValidTemporaryRuleTtl,
  temporaryRuleToRule,
  temporaryRuleView,
} from '../src/temporary.ts'
import { ProxyService } from '../src/service.ts'
import { ProxyStore } from '../src/store.ts'
import { resolveConfig } from '../src/config.ts'
import { RingLog } from '../src/log.ts'
import { createFakeHost, createFakeStorageDomain } from './fake-host.mjs'
import { check, checkEqual, checkHasCode, checkNoError, finish } from './helpers.mjs'
import { localSubprocess } from './local-subprocess.mjs'
import { freePorts } from './net-utils.mjs'

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-temporary-'))
process.env.DSH_HOME = home

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 轮询等待，超时返回 false。 */
async function waitFor(predicate, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(intervalMs)
  }
}

async function waitForLog(host, needle, timeoutMs = 5000) {
  return await waitFor(async () => {
    const logs = await host.call('GET', '/logs?limit=500')
    return logs.json.lines.some((line) => line.text.includes(needle))
  }, timeoutMs)
}

/* --------------------------------------------------------- 定时器探针 */

// 记录每个定时器的 delay / cleared / fired / unref 状态，用来断言「到期定时器被安排、
// 重载后重排、卸载时清掉」这类从外部看不见的行为。只统计，不改变调度语义。
const timerLog = []
const timerByHandle = new WeakMap()
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
globalThis.setTimeout = function patchedSetTimeout(callback, delay, ...args) {
  let record
  const handle = realSetTimeout(() => {
    record.fired = true
    callback(...args)
  }, delay)
  record = {
    handle,
    delay: Number.isFinite(Number(delay)) ? Number(delay) : 0,
    cleared: false,
    fired: false,
    unrefed: false,
  }
  timerByHandle.set(handle, record)
  if (typeof handle.unref === 'function') {
    const originalUnref = handle.unref
    handle.unref = () => {
      record.unrefed = true
      return originalUnref.call(handle)
    }
  }
  timerLog.push(record)
  return handle
}
globalThis.clearTimeout = function patchedClearTimeout(handle) {
  const record = timerByHandle.get(handle)
  if (record !== undefined) record.cleared = true
  return realClearTimeout(handle)
}

/** 从 `index` 之后创建的、delay 落在 [minDelay, maxDelay] 的定时器。 */
function timersBetween(index, minDelay, maxDelay) {
  return timerLog.slice(index).filter((record) => record.delay >= minDelay && record.delay <= maxDelay)
}

/* ---------------------------------------------------------- 替身与存储 */

const { apply } = await import('../index.ts')

const fakeBinary = join(home, 'fake-xray')
copyFileSync(new URL('./fixtures/fake-xray.mjs', import.meta.url), fakeBinary)
chmodSync(fakeBinary, 0o755)

/** 包一层替身存储，额外暴露唯一临时规则记录，便于断言落盘 / 删除。 */
function createTrackedStorage() {
  const base = createFakeStorageDomain()
  const handles = []
  return {
    async open(spec) {
      const handle = await base.open(spec)
      if (!handles.includes(handle)) handles.push(handle)
      return handle
    },
    /** 存储里的临时规则原样记录；没有时为 null。 */
    temporary() {
      for (const handle of handles) {
        const record = handle.table('temporary_rule').get('active')
        if (record !== undefined) return record
      }
      return null
    },
  }
}

const hosts = []
const unloaded = new WeakSet()

/** 建一套宿主并加载插件（默认不自动启动内核、没有可用 xray）。 */
async function load(options = {}) {
  const storage = options.storage ?? createTrackedStorage()
  const host = createFakeHost({
    storageDomain: storage,
    ...(options.subprocess === undefined ? {} : { subprocess: options.subprocess }),
  })
  host.storage = storage
  await apply(host.ctx, {
    autoStart: false,
    geoDir: join(home, 'geo'),
    socksPort: 18200,
    httpPort: 18201,
    ...options.config,
  })
  hosts.push(host)
  return host
}

/** 卸载一套宿主：逆序执行 disposer（先停内核再关存储）。 */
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

/** 读内核生成的配置里的路由规则。 */
async function configRules(host) {
  const state = await host.call('GET', '/state')
  const path = state.json.status.core.configPath
  return JSON.parse(readFileSync(path, 'utf8')).routing.rules
}

/** xray 配置里同时匹配出口与域名的规则下标；找不到返回 -1。 */
function ruleIndex(rules, domain, out) {
  return rules.findIndex(
    (rule) => rule.outboundTag === out && Array.isArray(rule.domain) && rule.domain.includes(domain),
  )
}

/** check 结果里是否编译进了某条域名规则。 */
function compiledHasDomain(compiled, domain) {
  return compiled !== null
    && compiled !== undefined
    && Array.isArray(compiled.rules)
    && compiled.rules.some((rule) => Array.isArray(rule.domain) && rule.domain.includes(domain))
}

try {
  /* ------------------------------------------------------------ 工具与门控 */

  console.log('temporary: 工具注册、门控与基本结果')

  const host = await load()
  const tempTool = host.tools.get('proxy_routing_temp')
  const readTool = host.tools.get('proxy_routing_read')
  const writeTool = host.tools.get('proxy_routing_write')
  const checkTool = host.tools.get('proxy_routing_check')
  const explainTool = host.tools.get('proxy_route_explain')
  const statusTool = host.tools.get('proxy_status')

  check(tempTool !== undefined, '注册了 proxy_routing_temp')
  check(![...ALWAYS_ON_TOOLS].includes('proxy_routing_temp'), '临时规则工具不属于常驻组')
  check([...SKILL_GATED_TOOLS].includes('proxy_routing_temp'), '临时规则工具属于技能解锁的受控组')
  checkEqual(tempTool?.timeoutMs, TOOL_TIMEOUT_MS, '声明了统一的协作超时')
  checkEqual(tempTool?.parameters?.required, ['action'], '只有 action 必填')
  checkEqual(tempTool?.parameters?.properties?.action?.enum, ['set', 'clear'], 'action 枚举 set / clear')
  checkEqual(tempTool?.parameters?.properties?.ttlSeconds?.type, 'integer', 'ttlSeconds schema 是整数')
  checkEqual(tempTool?.parameters?.properties?.ttlSeconds?.minimum, TEMPORARY_RULE_TTL_MIN_SECONDS, 'ttlSeconds 下限 1')
  checkEqual(tempTool?.parameters?.properties?.ttlSeconds?.maximum, TEMPORARY_RULE_TTL_MAX_SECONDS, 'ttlSeconds 上限 604800')
  checkEqual(tempTool?.parameters?.properties?.match?.type, 'object', 'match 有内联 schema')
  check(tempTool?.parameters?.additionalProperties === false, '工具参数 additionalProperties 为 false')

  const freshAgent = { id: 'temp-agent', session: { id: 'temp-agent', requestHeader: () => undefined } }
  check(!host.visible(freshAgent).has('proxy_routing_temp'), '加载技能前看不到 proxy_routing_temp')
  host.emit(
    'tools/result',
    { name: 'skill', arguments: { name: 'proxy-routing' }, agent: freshAgent },
    { isError: false },
  )
  check(host.visible(freshAgent).has('proxy_routing_temp'), '加载 proxy-routing 技能后能看到 proxy_routing_temp')

  const emptyClear = await tempTool.execute({ action: 'clear' })
  checkEqual(emptyClear.ok, true, '没有临时规则时 clear 幂等成功')
  checkEqual(emptyClear.saved, false, '幂等 clear 没有保存动作')
  checkEqual(emptyClear.applied, false, '幂等 clear 不应用')
  checkEqual(emptyClear.temporaryRule, null, '幂等 clear 后仍没有临时规则')
  checkEqual(emptyClear.previousTemporaryRule, null, '幂等 clear 之前也没有临时规则')
  checkEqual(emptyClear.diagnostics, [], '幂等 clear 没有诊断')
  checkEqual(emptyClear.core, null, '幂等 clear 没有内核结果')
  check(typeof emptyClear.message === 'string' && emptyClear.message.length > 0, '幂等 clear 有说明文字')
  checkEqual(emptyClear.routing, { default: 'proxy', rules: [] }, '幂等 clear 不改变永久规则集')

  const invalidAction = await tempTool.execute({ action: 'toggle' })
  checkEqual(invalidAction.ok, false, '未知 action 被拒绝')
  checkEqual(invalidAction.saved, false, '未知 action 不保存')
  checkHasCode(invalidAction.diagnostics, 'temporary/action-invalid', '未知 action 有结构化诊断')
  checkEqual(invalidAction.routing, { default: 'proxy', rules: [] }, '未知 action 不改变规则集')

  /* -------------------------------------------------- set / read / explain 优先级 */

  console.log('temporary: 生效顺序与读取视图')

  const beforeRead = await readTool.execute({})
  checkEqual(beforeRead.temporaryRule, null, '初始没有临时规则')

  const permanentWrite = await writeTool.execute({
    mode: 'replace',
    routing: {
      default: 'direct',
      rules: [
        { id: 'perm', match: { domain: ['domain:openai.com'] }, out: 'direct' },
      ],
    },
    apply: false,
  })
  checkEqual(permanentWrite.saved, true, '写入永久规则成功')
  checkEqual(permanentWrite.applied, false, '未选节点时只保存不应用')
  checkEqual(permanentWrite.temporaryRule, null, '写入永久规则时还没有临时规则')

  const setResult = await tempTool.execute({
    action: 'set',
    name: '临时测试',
    match: { domain: ['domain:openai.com'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(setResult.ok, true, 'set 一条合法临时规则成功')
  checkEqual(setResult.saved, true, 'set 已保存')
  checkEqual(setResult.applied, false, '内核未运行时 set 只保存')
  checkEqual(setResult.core, null, '内核未运行时没有内核结果')
  checkEqual(setResult.previousTemporaryRule, null, '第一次 set 之前没有临时规则')
  check(setResult.temporaryRule !== null, 'set 返回新的临时规则视图')
  const tempId = setResult.temporaryRule?.id
  check(typeof tempId === 'string' && /^tmp-[a-z0-9]+$/.test(tempId), '临时规则 id 形状合法')
  checkEqual(setResult.temporaryRule?.name, '临时测试', '显式 name 被保留')
  checkEqual(setResult.temporaryRule?.out, 'block', 'out 原样保存')
  checkEqual(setResult.temporaryRule?.outLabel, 'block', '内置出口的 outLabel 是出口名')
  checkEqual(setResult.temporaryRule?.match, { domain: ['domain:openai.com'] }, 'match 原样保存')
  checkEqual(
    (setResult.temporaryRule?.expiresAt ?? 0) - (setResult.temporaryRule?.createdAt ?? 0),
    60_000,
    'expiresAt = createdAt + ttlSeconds × 1000',
  )
  check(
    setResult.temporaryRule?.expiresInSeconds >= 58 && setResult.temporaryRule?.expiresInSeconds <= 60,
    'expiresInSeconds 约等于 60',
  )
  checkEqual(setResult.routing.rules.map((rule) => rule.id), [tempId, 'perm'], '结果 routing 临时规则在前、永久规则在后')
  checkEqual(setResult.routing.rules[0]?.enabled, undefined, '临时规则没有 enabled 字段（恒启用）')
  checkEqual(setResult.routing.default, 'direct', '默认出口保持永久规则里的值')

  const afterSetRead = await readTool.execute({})
  checkEqual(afterSetRead.temporaryRule?.id, tempId, 'read 单独返回临时规则')
  checkEqual(afterSetRead.rules.map((rule) => rule.id), ['perm'], 'read 的 rules 仍只有永久规则')
  checkEqual(afterSetRead.default, 'direct', 'read 的 default 仍是永久默认出口')
  checkEqual(
    afterSetRead.compiled.ruleCount,
    beforeRead.compiled.ruleCount + 2,
    'read 的编译摘要计入临时规则与新增永久规则',
  )
  checkNoError(afterSetRead.diagnostics, '临时规则参与后没有 error 诊断')

  const afterSetStatus = await statusTool.execute({})
  checkEqual(afterSetStatus.ruleCount, 2, 'status 规则数 = 永久 + 临时')
  checkEqual(afterSetStatus.enabledRuleCount, 2, 'status 启用数计入恒启用的临时规则')
  checkEqual(afterSetStatus.temporaryRule?.id, tempId, 'status 带上当前临时规则')

  const tempExplain = await explainTool.execute({ domain: 'api.openai.com' })
  checkEqual(tempExplain.matched?.id, tempId, 'explain 命中临时规则而不是永久规则')
  checkEqual(tempExplain.matched?.out, 'block', 'explain 的出口来自临时规则')
  checkEqual(tempExplain.matched?.position, 1, 'explain 里临时规则位于第 1 条')

  const candidateCheck = await checkTool.execute({
    mode: 'replace',
    routing: {
      default: 'direct',
      rules: [{ id: 'candidate', match: { domain: ['domain:candidate.example'] }, out: 'direct' }],
    },
  })
  checkEqual(candidateCheck.valid, true, 'check 候选永久规则有效')
  checkEqual(candidateCheck.temporaryRule?.id, tempId, 'check 返回当前生效的临时规则')
  const compiledTempIndex = candidateCheck.compiled.rules.findIndex(
    (rule) => rule.outboundTag === 'block' && Array.isArray(rule.domain) && rule.domain.includes('domain:openai.com'),
  )
  const compiledCandidateIndex = candidateCheck.compiled.rules.findIndex(
    (rule) => Array.isArray(rule.domain) && rule.domain.includes('domain:candidate.example'),
  )
  check(compiledTempIndex >= 0, 'check 的编译结果含临时规则')
  check(compiledCandidateIndex > compiledTempIndex, 'check 的编译结果里临时规则排在候选永久规则之前')

  /* ------------------------------------------------------------- 校验与替换 */

  console.log('temporary: 非法输入不改变状态')

  const storedBeforeBad = host.storage.temporary()
  for (const ttl of [0, -5, 1.5, '60', null, undefined, 604801, 999999]) {
    const badTtl = await tempTool.execute({
      action: 'set',
      match: { domain: ['domain:bad-ttl.example'] },
      out: 'block',
      ttlSeconds: ttl,
    })
    checkEqual(badTtl.ok, false, `ttlSeconds=${String(ttl)} 被拒绝`)
    checkEqual(badTtl.saved, false, `ttlSeconds=${String(ttl)} 不保存`)
    checkHasCode(badTtl.diagnostics, 'temporary/ttl-invalid', `ttlSeconds=${String(ttl)} 给出 temporary/ttl-invalid`)
    checkEqual(badTtl.previousTemporaryRule?.id, tempId, `ttlSeconds=${String(ttl)} 失败时返回旧临时规则`)
    checkEqual(badTtl.temporaryRule?.id, tempId, `ttlSeconds=${String(ttl)} 失败后旧临时规则仍生效`)
  }
  checkEqual(host.storage.temporary(), storedBeforeBad, '非法 TTL 没有改动落盘记录')
  checkEqual((await readTool.execute({})).temporaryRule?.id, tempId, '非法 TTL 后 read 仍返回旧临时规则')

  const badMatch = await tempTool.execute({
    action: 'set',
    match: { network: ['TCP'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(badMatch.ok, false, '非法 match 被拒绝')
  checkEqual(badMatch.saved, false, '非法 match 不保存')
  checkHasCode(badMatch.diagnostics, 'rule/network-invalid', '非法 match 给出具体诊断')
  checkEqual(badMatch.temporaryRule?.id, tempId, '非法 match 后旧临时规则仍生效')

  const badMatchShape = await tempTool.execute({
    action: 'set',
    match: 'not-an-object',
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(badMatchShape.ok, false, '非对象 match 被拒绝')
  check(badMatchShape.diagnostics.some((entry) => entry.severity === 'error'), '非对象 match 给出 error 诊断')

  const missingMatch = await tempTool.execute({ action: 'set', out: 'block', ttlSeconds: 60 })
  checkEqual(missingMatch.ok, false, '缺少 match 被拒绝')
  checkHasCode(missingMatch.diagnostics, 'rule/match-missing', '缺少 match 给出 rule/match-missing')

  const emptyMatch = await tempTool.execute({ action: 'set', match: {}, out: 'block', ttlSeconds: 60 })
  checkEqual(emptyMatch.ok, false, '空 match 被拒绝')
  checkHasCode(emptyMatch.diagnostics, 'rule/match-empty', '空 match 给出 rule/match-empty')

  const badOut = await tempTool.execute({
    action: 'set',
    match: { domain: ['domain:bad-out.example'] },
    out: 'missing-exit',
    ttlSeconds: 60,
  })
  checkEqual(badOut.ok, false, '不存在的出口被拒绝')
  checkEqual(badOut.saved, false, '不存在的出口不保存')
  checkHasCode(badOut.diagnostics, 'rule/exit-unknown', '不存在的出口给出 rule/exit-unknown')
  checkEqual(badOut.temporaryRule?.id, tempId, '非法出口后旧临时规则仍生效')

  const missingOut = await tempTool.execute({
    action: 'set',
    match: { domain: ['domain:no-out.example'] },
    ttlSeconds: 60,
  })
  checkEqual(missingOut.ok, false, '缺少 out 被拒绝')
  checkHasCode(missingOut.diagnostics, 'rule/out-missing', '缺少 out 给出 rule/out-missing')

  const badName = await tempTool.execute({
    action: 'set',
    name: 42,
    match: { domain: ['domain:bad-name.example'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(badName.ok, false, '非字符串 name 被拒绝')
  checkEqual(badName.saved, false, '非字符串 name 不保存')
  checkEqual(host.storage.temporary(), storedBeforeBad, '一轮非法输入后落盘记录完全没变')
  checkEqual((await readTool.execute({})).temporaryRule?.id, tempId, '一轮非法输入后 read 仍返回旧临时规则')

  const replaced = await tempTool.execute({
    action: 'set',
    name: '替换后的临时',
    match: { domain: ['domain:replace.example'] },
    out: 'direct',
    ttlSeconds: 120,
  })
  checkEqual(replaced.ok, true, '替换已有临时规则成功')
  checkEqual(replaced.saved, true, '替换已保存')
  checkEqual(replaced.previousTemporaryRule?.id, tempId, '替换时返回上一条临时规则')
  const replacedId = replaced.temporaryRule?.id
  check(typeof replacedId === 'string' && replacedId !== tempId, '替换生成新的临时规则 id')
  checkEqual(replaced.temporaryRule?.name, '替换后的临时', '替换后的名字生效')
  checkEqual(replaced.temporaryRule?.out, 'direct', '替换后的出口生效')
  checkEqual(replaced.routing.rules.map((rule) => rule.id), [replacedId, 'perm'], '替换后旧临时规则不再出现')
  checkEqual(host.storage.temporary()?.id, replacedId, '存储里也替换为新记录')

  const clearIgnoringFields = await tempTool.execute({
    action: 'clear',
    match: 'ignored',
    out: 'ignored',
    ttlSeconds: 0,
  })
  checkEqual(clearIgnoringFields.ok, true, 'clear 忽略 match / out / ttlSeconds')
  checkEqual(clearIgnoringFields.saved, true, '有生效规则时 clear 保存了删除')
  checkEqual(clearIgnoringFields.applied, false, '内核未运行时 clear 只保存')
  checkEqual(clearIgnoringFields.temporaryRule, null, 'clear 后没有临时规则')
  checkEqual(clearIgnoringFields.previousTemporaryRule?.id, replacedId, 'clear 返回被清除的临时规则')
  checkEqual(clearIgnoringFields.routing.rules.map((rule) => rule.id), ['perm'], 'clear 后只剩永久规则')
  checkEqual(host.storage.temporary(), null, 'clear 删除了落盘记录')

  const clearedAgain = await tempTool.execute({ action: 'clear' })
  checkEqual(clearedAgain.ok, true, '再次 clear 幂等成功')
  checkEqual(clearedAgain.saved, false, '再次 clear 不保存')
  checkEqual(clearedAgain.applied, false, '再次 clear 不应用')
  checkEqual(clearedAgain.temporaryRule, null, '再次 clear 后仍没有临时规则')
  checkEqual(clearedAgain.previousTemporaryRule, null, '再次 clear 之前也没有临时规则')
  checkEqual(clearedAgain.diagnostics, [], '再次 clear 没有诊断')

  const afterClearRead = await readTool.execute({})
  checkEqual(afterClearRead.temporaryRule, null, 'clear 后 read 不再返回临时规则')
  checkEqual(afterClearRead.rules.map((rule) => rule.id), ['perm'], 'clear 后永久规则不受影响')
  checkEqual(afterClearRead.compiled.ruleCount, beforeRead.compiled.ruleCount + 1, 'clear 后编译条数回到仅永久规则')

  /* --------------------------------------------------------------- 默认命名 */

  console.log('temporary: 省略 name 时按策略词命名')

  for (const [out, expected] of [
    ['direct', '临时 → 直连'],
    ['block', '临时 → 拦截'],
    ['proxy', '临时 → 代理'],
  ]) {
    const named = await tempTool.execute({
      action: 'set',
      match: { domain: [`domain:name-${out}.example`] },
      out,
      ttlSeconds: 60,
    })
    checkEqual(named.ok, true, `省略 name 的 ${out} 规则可以设置`)
    checkEqual(named.temporaryRule?.name, expected, `省略 name 的 ${out} 出口使用策略词“${expected}”`)
    checkEqual(named.temporaryRule?.outLabel, out, '内置出口的 outLabel 仍等于出口名')
    const cleared = await tempTool.execute({ action: 'clear' })
    checkEqual(cleared.ok, true, `清掉命名测试的 ${out} 临时规则`)
  }

  /* ----------------------------------------------- 永久写入保留临时规则 */

  console.log('temporary: 永久写入保留临时规则')

  const keepSet = await tempTool.execute({
    action: 'set',
    name: '永久写入期间保留',
    match: { domain: ['domain:keep-temp.example'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(keepSet.ok, true, '写入永久规则前设置临时规则')
  const keepId = keepSet.temporaryRule?.id

  const writeWithTemp = await writeTool.execute({
    mode: 'patch',
    upsert: [{ id: 'extra', match: { domain: ['domain:extra.example'] }, out: 'direct' }],
    apply: false,
  })
  checkEqual(writeWithTemp.saved, true, '有临时规则时仍能保存永久规则')
  checkEqual(writeWithTemp.routing.rules.map((rule) => rule.id), ['perm', 'extra'], 'write 返回的 routing 仍只有永久规则')
  checkEqual(writeWithTemp.temporaryRule?.id, keepId, 'write 返回里保留临时规则视图')

  const readAfterWrite = await readTool.execute({})
  checkEqual(readAfterWrite.temporaryRule?.id, keepId, '永久写入后临时规则仍生效')
  checkEqual(readAfterWrite.rules.map((rule) => rule.id), ['perm', 'extra'], '永久写入后的 rules 已更新且不含临时规则')

  const checkAfterWrite = await checkTool.execute({
    mode: 'replace',
    routing: {
      default: 'direct',
      rules: [{ id: 'cand', match: { domain: ['domain:cand.example'] }, out: 'direct' }],
    },
  })
  checkEqual(checkAfterWrite.temporaryRule?.id, keepId, '永久写入后 check 仍按生效规则叠加临时规则')
  const checkTempIndex = checkAfterWrite.compiled.rules.findIndex(
    (rule) => rule.outboundTag === 'block' && Array.isArray(rule.domain) && rule.domain.includes('domain:keep-temp.example'),
  )
  const checkCandIndex = checkAfterWrite.compiled.rules.findIndex(
    (rule) => Array.isArray(rule.domain) && rule.domain.includes('domain:cand.example'),
  )
  check(checkTempIndex >= 0 && checkCandIndex > checkTempIndex, '永久写入后 check 仍把临时规则排在候选之前')

  const explainAfterWrite = await explainTool.execute({ domain: 'x.keep-temp.example' })
  checkEqual(explainAfterWrite.matched?.id, keepId, '永久写入后 explain 仍命中临时规则')
  checkEqual(explainAfterWrite.matched?.position, 1, '永久写入后临时规则仍在生效规则第 1 条')
  const explainExtra = await explainTool.execute({ domain: 'x.extra.example' })
  checkEqual(explainExtra.matched?.id, 'extra', '永久写入的新规则可以被 explain 命中')
  checkEqual(explainExtra.matched?.position, 3, '新永久规则排在临时规则与旧永久规则之后')

  await tempTool.execute({ action: 'clear' })
  await unload(host)

  /* ------------------------------------------------------ 到期自动移除（未运行） */

  console.log('temporary: 到期自动删除落盘记录（内核未运行）')

  const expiryStorage = createTrackedStorage()
  const expiryHost = await load({ storage: expiryStorage })
  const expiryTemp = expiryHost.tools.get('proxy_routing_temp')
  const expiryRead = expiryHost.tools.get('proxy_routing_read')

  const expiryTimerIndex = timerLog.length
  const expirySet = await expiryTemp.execute({
    action: 'set',
    name: '一秒到期',
    match: { domain: ['domain:expiry.example'] },
    out: 'block',
    ttlSeconds: 1,
  })
  checkEqual(expirySet.ok, true, '设置 1 秒 TTL 成功')
  checkEqual(expirySet.applied, false, '内核未运行时只保存')
  checkEqual(expiryStorage.temporary()?.id, expirySet.temporaryRule?.id, '临时规则已落盘')
  const expiryTimer = timersBetween(expiryTimerIndex, 400, 1000)[0]
  check(expiryTimer !== undefined, '为 1 秒 TTL 安排了到期定时器')
  checkEqual(expiryTimer?.unrefed, true, '到期定时器调用了 unref，不独占进程')
  checkEqual(expiryTimer?.cleared, false, '到期前定时器没有被清掉')

  const expiryWaitStart = Date.now()
  const expiredAutomatically = await waitFor(() => expiryStorage.temporary() === null, 5000, 25)
  const expiryElapsed = Date.now() - expiryWaitStart
  check(expiredAutomatically, '到期后落盘记录被自动删除（没有手动 clear）')
  check(expiryElapsed >= 400, '记录没有在到期前被提前删除')
  checkEqual(expiryTimer?.fired, true, '删除由到期定时器触发')
  const readAfterExpiry = await expiryRead.execute({})
  checkEqual(readAfterExpiry.temporaryRule, null, '到期后 read 不再返回临时规则')
  checkEqual(readAfterExpiry.rules, [], '到期不影响永久规则')
  await unload(expiryHost)

  /* ------------------------------------------------- 重载后持久化与定时器重排 */

  console.log('temporary: 重载后保留未到期的临时规则并重排定时器')

  const reloadStorage = createTrackedStorage()
  const reloadHost1 = await load({ storage: reloadStorage })
  const reloadSetIndex = timerLog.length
  const reloadSet = await reloadHost1.tools.get('proxy_routing_temp').execute({
    action: 'set',
    name: '重载测试',
    match: { domain: ['domain:reload.example'] },
    out: 'direct',
    ttlSeconds: 2,
  })
  checkEqual(reloadSet.ok, true, '重载前设置 2 秒 TTL 成功')
  const reloadRecord = reloadStorage.temporary()
  check(reloadRecord !== null, '重载前记录已落盘')
  const firstTimer = timersBetween(reloadSetIndex, 1500, 2000)[0]
  check(firstTimer !== undefined, '第一次加载时安排了到期定时器')
  checkEqual(firstTimer?.unrefed, true, '第一次加载的定时器已 unref')

  await unload(reloadHost1)
  checkEqual(firstTimer?.cleared, true, '卸载时旧定时器被 clearTimeout 清掉')
  checkEqual(firstTimer?.fired, false, '卸载后旧定时器不会触发')
  checkEqual(reloadStorage.temporary()?.id, reloadRecord?.id, '卸载不会删除未到期的落盘记录')

  const reloadLoadIndex = timerLog.length
  const reloadHost2 = await load({ storage: reloadStorage })
  const reloadedRead = await reloadHost2.tools.get('proxy_routing_read').execute({})
  checkEqual(reloadedRead.temporaryRule?.id, reloadRecord?.id, '重载后读回同一条临时规则')
  checkEqual(reloadedRead.temporaryRule?.expiresAt, reloadRecord?.expiresAt, '重载后到期时刻仍是绝对时间')
  checkEqual(reloadedRead.rules, [], '重载不改变临时规则与永久规则的分离（rules 仍为空）')
  const secondTimer = timersBetween(reloadLoadIndex, 200, 2000).find((record) => record !== firstTimer)
  check(secondTimer !== undefined, '重载后按剩余时间重新安排了定时器')
  checkEqual(secondTimer?.unrefed, true, '重排的定时器也 unref')

  const reloadWaitStart = Date.now()
  const reloadExpired = await waitFor(() => reloadStorage.temporary() === null, 6000, 25)
  check(reloadExpired, '重载后仍在原到期时刻自动删除记录')
  check(Date.now() - reloadWaitStart >= 200, '重排后的定时器按剩余时间等待，没有立即删除')
  checkEqual(firstTimer?.fired, false, '旧插件的定时器始终没有触发')
  checkEqual((await reloadHost2.tools.get('proxy_routing_read').execute({})).temporaryRule, null, '到期后 read 为 null')
  await unload(reloadHost2)

  /* ------------------------------------------------------------- 卸载清定时器 */

  console.log('temporary: 卸载清理到期定时器')

  const shutdownStorage = createTrackedStorage()
  const shutdownHost = await load({ storage: shutdownStorage })
  const shutdownIndex = timerLog.length
  const shutdownSet = await shutdownHost.tools.get('proxy_routing_temp').execute({
    action: 'set',
    name: '卸载测试',
    match: { domain: ['domain:shutdown.example'] },
    out: 'direct',
    ttlSeconds: 1,
  })
  checkEqual(shutdownSet.ok, true, '设置短 TTL 临时规则用于卸载测试')
  const shutdownTimer = timersBetween(shutdownIndex, 400, 1000)[0]
  check(shutdownTimer !== undefined, '卸载前有到期定时器')
  await unload(shutdownHost)
  checkEqual(shutdownTimer?.cleared, true, '卸载时清掉到期定时器')
  checkEqual(shutdownTimer?.fired, false, '卸载当下定时器还未触发')
  await sleep(1200)
  checkEqual(shutdownTimer?.fired, false, '卸载后超过原 TTL 定时器也没有触发')
  checkEqual(shutdownStorage.temporary()?.id, shutdownSet.temporaryRule?.id, '卸载不会删除未到期的落盘记录')

  const shutdownReloadHost = await load({ storage: shutdownStorage })
  const shutdownReloadCleaned = await waitFor(() => shutdownStorage.temporary() === null, 3000, 25)
  check(shutdownReloadCleaned, '重载发现已过期记录会立即安排清理')
  checkEqual(
    (await shutdownReloadHost.tools.get('proxy_routing_read').execute({})).temporaryRule,
    null,
    '过期记录在重载后不算生效',
  )
  await unload(shutdownReloadHost)

  /* ------------------------------------------------------------- 订阅移除 */

  console.log('temporary: 订阅移除与受影响的临时规则')

  const subStorage = createTrackedStorage()
  const subHost = await load({ storage: subStorage })
  const subTemp = subHost.tools.get('proxy_routing_temp')
  const subRead = subHost.tools.get('proxy_routing_read')
  const subAdd = subHost.tools.get('proxy_subscription_add')
  const subRemove = subHost.tools.get('proxy_subscription_remove')
  const nodesTool = subHost.tools.get('proxy_nodes_list')

  const imported = await subAdd.execute({
    text: 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:443?security=tls&sni=example.com#节点甲',
    name: '临时订阅',
  })
  checkEqual(imported.added, 1, '导入一个带名字的订阅节点')
  const subId = imported.subscription?.id
  const nodeTag = imported.sample[0]?.tag
  checkEqual(imported.sample[0]?.label, '节点甲', '节点展示名保留原始名字')

  const nodeNamedSet = await subTemp.execute({
    action: 'set',
    match: { domain: ['domain:sub-name.example'] },
    out: nodeTag,
    ttlSeconds: 60,
  })
  checkEqual(nodeNamedSet.ok, true, '临时规则可以指向订阅节点出口')
  checkEqual(nodeNamedSet.temporaryRule?.name, '临时 → 代理', '节点出口的默认名字也用策略词“代理”')
  checkEqual(nodeNamedSet.temporaryRule?.outLabel, '节点甲', 'outLabel 仍显示节点名字')
  checkEqual(nodeNamedSet.temporaryRule?.out, nodeTag, 'out 存的是出口名而不是节点名字')
  await subTemp.execute({ action: 'clear' })

  const subTimerIndex = timerLog.length
  const subSet = await subTemp.execute({
    action: 'set',
    name: '订阅临时',
    match: { domain: ['domain:sub-temp.example'] },
    out: nodeTag,
    ttlSeconds: 60,
  })
  checkEqual(subSet.ok, true, '设置指向订阅节点的临时规则')
  const subTimer = timersBetween(subTimerIndex, 59000, 60000)[0]
  check(subTimer !== undefined, '订阅读出后存在对应到期定时器')

  const refused = await subRemove.execute({ id: subId })
  checkEqual(refused.removed, false, '临时规则指向订阅出口时默认拒绝移除')
  checkEqual(refused.temporaryRuleAffected, true, '拒绝结果标记临时规则受影响')
  checkEqual(refused.temporaryRuleCleared, false, '拒绝时不清除临时规则')
  checkEqual(refused.affectedRules, [], '只有临时规则受影响，没有永久规则受影响')
  checkEqual(refused.defaultAffected, false, 'default 不受影响')
  checkEqual(refused.exits, [nodeTag], '报告会消失的出口名')
  checkHasCode(refused.diagnostics, 'subscription/temporary-rule-exit-in-use', '拒绝时报告临时规则出口被占用')
  check(refused.message.includes('force'), '拒绝消息提示 force')
  check(refused.message.includes('临时规则'), '拒绝消息说明临时规则受影响')
  checkEqual((await subRead.execute({})).temporaryRule?.id, subSet.temporaryRule?.id, '拒绝后临时规则保持不变')
  checkEqual((await nodesTool.execute({})).subscriptions.length, 1, '拒绝后订阅仍存在')

  const forced = await subRemove.execute({ id: subId, force: true })
  checkEqual(forced.removed, true, 'force 后移除订阅成功')
  checkEqual(forced.nodeCount, 1, '连节点一起删除')
  checkEqual(forced.temporaryRuleAffected, true, 'force 结果标记临时规则受影响')
  checkEqual(forced.temporaryRuleCleared, true, 'force 清除了受影响的临时规则')
  checkHasCode(forced.diagnostics, 'subscription/temporary-rule-cleared', 'force 给出临时规则被清除的诊断')
  check(forced.message.includes('临时规则'), 'force 消息说明临时规则被清除')
  checkEqual(subStorage.temporary(), null, '受影响的临时规则记录已删除')
  checkEqual(subTimer?.cleared, true, '受影响的临时规则到期定时器已取消')
  checkEqual(subTimer?.fired, false, '受影响的临时规则定时器没有触发')
  checkEqual((await subRead.execute({})).temporaryRule, null, 'force 后 read 不再返回临时规则')
  checkEqual((await nodesTool.execute({})).nodes, [], 'force 后节点已删除')
  await unload(subHost)

  /* ------------------------------------------- 内核运行时 set / clear / 永久写入 */

  console.log('temporary: 内核运行时立即应用并保留临时规则')

  const [applySocks, applyHttp] = await freePorts(2)
  const applyHost = await load({
    subprocess: localSubprocess(),
    config: {
      coreBinary: fakeBinary,
      socksPort: applySocks,
      httpPort: applyHttp,
      autoStart: false,
      watchdogIntervalMs: 0,
      accessLog: false,
    },
  })
  const applyTemp = applyHost.tools.get('proxy_routing_temp')
  const applyRead = applyHost.tools.get('proxy_routing_read')
  const applyWrite = applyHost.tools.get('proxy_routing_write')
  const applyCheck = applyHost.tools.get('proxy_routing_check')
  const applyStatus = applyHost.tools.get('proxy_status')
  const applyExplain = applyHost.tools.get('proxy_route_explain')
  check(await waitForLog(applyHost, '内核：'), '启动流程定位到假内核')

  const importedApply = await applyHost.call('POST', '/subscription', {
    text: 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:443?security=tls&sni=example.com#apply-node',
    name: 'apply',
  })
  checkEqual(importedApply.json.added, 1, '导入用于内核应用的节点')
  const startedApply = await applyHost.call('POST', '/core', { action: 'start' })
  checkEqual(startedApply.json.ok, true, '启动假内核')
  checkEqual(startedApply.json.status.state, 'running', '假内核进入 running')

  const initialWrite = await applyWrite.execute({
    mode: 'replace',
    routing: {
      default: 'direct',
      rules: [{ id: 'perm-apply', match: { domain: ['domain:perm-apply.example'] }, out: 'direct' }],
    },
    apply: true,
  })
  checkEqual(initialWrite.saved, true, '内核运行时永久规则已保存')
  checkEqual(initialWrite.applied, true, '内核运行时永久规则已应用')

  const appliedSet = await applyTemp.execute({
    action: 'set',
    name: '应用临时',
    match: { domain: ['domain:temp-apply.example'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(appliedSet.ok, true, '内核运行时 set 成功')
  checkEqual(appliedSet.saved, true, '内核运行时 set 已保存')
  checkEqual(appliedSet.applied, true, '内核运行时 set 立即应用')
  checkEqual(appliedSet.core?.applied, true, 'core 侧报告应用成功')
  const appliedTempId = appliedSet.temporaryRule?.id
  const rulesAfterSet = await configRules(applyHost)
  const tempIndexInConfig = ruleIndex(rulesAfterSet, 'domain:temp-apply.example', 'block')
  const permIndexInConfig = ruleIndex(rulesAfterSet, 'domain:perm-apply.example', 'direct')
  check(tempIndexInConfig >= 0, '内核配置包含临时规则')
  check(permIndexInConfig > tempIndexInConfig, '内核配置里临时规则排在永久规则之前')

  const stateAfterAppliedSet = await applyHost.call('GET', '/state')
  checkEqual(stateAfterAppliedSet.json.routing.temporaryRule?.id, appliedTempId, 'state 返回临时规则')
  checkEqual(stateAfterAppliedSet.json.routing.rules.map((rule) => rule.id), ['perm-apply'], 'state 的 rules 仍只有永久规则')
  checkEqual(stateAfterAppliedSet.json.status.ruleCount, 2, 'state 规则数计入临时规则')

  const writeWhileTemp = await applyWrite.execute({
    mode: 'patch',
    upsert: [{ id: 'perm-apply-2', match: { domain: ['domain:perm-apply-2.example'] }, out: 'direct' }],
    apply: true,
  })
  checkEqual(writeWhileTemp.saved, true, '有临时规则时永久 patch 保存成功')
  checkEqual(writeWhileTemp.applied, true, '有临时规则时永久 patch 应用成功')
  checkEqual(writeWhileTemp.temporaryRule?.id, appliedTempId, '永久写入不影响临时规则')
  checkEqual(writeWhileTemp.routing.rules.map((rule) => rule.id), ['perm-apply', 'perm-apply-2'], 'write 结果 routing 仍是纯永久规则集')

  const rulesAfterWrite = await configRules(applyHost)
  const tempIndexAfterWrite = ruleIndex(rulesAfterWrite, 'domain:temp-apply.example', 'block')
  const perm1Index = ruleIndex(rulesAfterWrite, 'domain:perm-apply.example', 'direct')
  const perm2Index = ruleIndex(rulesAfterWrite, 'domain:perm-apply-2.example', 'direct')
  check(tempIndexAfterWrite >= 0, '永久写入后内核配置仍含临时规则')
  check(perm1Index > tempIndexAfterWrite && perm2Index > tempIndexAfterWrite, '永久写入后临时规则仍排在全部永久规则之前')

  const readAfterAppliedWrite = await applyRead.execute({})
  checkEqual(readAfterAppliedWrite.temporaryRule?.id, appliedTempId, '永久写入后 read 仍看到临时规则')
  checkEqual(readAfterAppliedWrite.rules.map((rule) => rule.id), ['perm-apply', 'perm-apply-2'], 'read 的永久规则已更新')

  const statusAfterAppliedWrite = await applyStatus.execute({})
  checkEqual(statusAfterAppliedWrite.ruleCount, 3, 'status 规则数 = 2 条永久 + 1 条临时')
  checkEqual(statusAfterAppliedWrite.enabledRuleCount, 3, 'status 启用数计入临时规则')

  const checkedAfterAppliedWrite = await applyCheck.execute({
    mode: 'replace',
    routing: {
      default: 'direct',
      rules: [{ id: 'cand-apply', match: { domain: ['domain:cand-apply.example'] }, out: 'direct' }],
    },
  })
  checkEqual(checkedAfterAppliedWrite.valid, true, '有临时规则时 check 候选永久规则有效')
  checkEqual(checkedAfterAppliedWrite.temporaryRule?.id, appliedTempId, 'check 返回生效的临时规则')
  const compiledApplyTemp = checkedAfterAppliedWrite.compiled.rules.findIndex(
    (rule) => rule.outboundTag === 'block' && Array.isArray(rule.domain) && rule.domain.includes('domain:temp-apply.example'),
  )
  const compiledApplyCand = checkedAfterAppliedWrite.compiled.rules.findIndex(
    (rule) => Array.isArray(rule.domain) && rule.domain.includes('domain:cand-apply.example'),
  )
  check(compiledApplyTemp >= 0 && compiledApplyCand > compiledApplyTemp, 'check 的编译结果按临时规则在前')

  const explainedApplied = await applyExplain.execute({ domain: 'x.temp-apply.example' })
  checkEqual(explainedApplied.matched?.id, appliedTempId, '内核运行时 explain 命中临时规则')

  const appliedClear = await applyTemp.execute({ action: 'clear' })
  checkEqual(appliedClear.ok, true, '内核运行时 clear 成功')
  checkEqual(appliedClear.saved, true, '内核运行时 clear 已保存')
  checkEqual(appliedClear.applied, true, '内核运行时 clear 立即应用')
  checkEqual(appliedClear.temporaryRule, null, 'clear 后没有临时规则')
  checkEqual(appliedClear.previousTemporaryRule?.id, appliedTempId, 'clear 返回被清除的临时规则')
  const rulesAfterAppliedClear = await configRules(applyHost)
  checkEqual(ruleIndex(rulesAfterAppliedClear, 'domain:temp-apply.example', 'block'), -1, '清除后内核配置不再包含临时规则')
  check(ruleIndex(rulesAfterAppliedClear, 'domain:perm-apply.example', 'direct') >= 0, '清除后永久规则仍在')
  const stateAfterAppliedClear = await applyHost.call('GET', '/state')
  checkEqual(stateAfterAppliedClear.json.status.core.state, 'running', '清除后内核仍在运行')
  checkEqual(stateAfterAppliedClear.json.status.ruleCount, 2, '清除后规则数回到永久规则数')
  checkEqual(stateAfterAppliedClear.json.routing.temporaryRule, null, '清除后 state 没有临时规则')
  await unload(applyHost)

  /* ------------------------------------------ 内核 starting 期间的延迟应用 */

  console.log('temporary: 内核 starting 期间的 set / clear 延迟应用')

  process.env.FAKE_XRAY_START_DELAY_MS = '600'
  const [startSocks, startHttp] = await freePorts(2)
  const startHost = await load({
    storage: createTrackedStorage(),
    subprocess: localSubprocess(),
    config: {
      coreBinary: fakeBinary,
      socksPort: startSocks,
      httpPort: startHttp,
      autoStart: false,
      watchdogIntervalMs: 0,
      accessLog: false,
    },
  })
  const startTemp = startHost.tools.get('proxy_routing_temp')
  const startRead = startHost.tools.get('proxy_routing_read')
  const startWrite = startHost.tools.get('proxy_routing_write')
  check(await waitForLog(startHost, '内核：'), '启动流程定位到慢启动假内核')

  const importedStart = await startHost.call('POST', '/subscription', {
    text: 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:443?security=tls&sni=example.com#start-node',
    name: 'start',
  })
  checkEqual(importedStart.json.added, 1, '导入 starting 测试节点')
  const permanentStart = await startWrite.execute({
    mode: 'replace',
    routing: {
      default: 'direct',
      rules: [{ id: 'perm-start', match: { domain: ['domain:perm-start.example'] }, out: 'direct' }],
    },
    apply: false,
  })
  checkEqual(permanentStart.saved, true, '保存 starting 测试的永久规则')

  const pendingFirstStart = startHost.call('POST', '/core', { action: 'start' })
  const sawStarting = await waitFor(
    async () => (await startHost.call('GET', '/state')).json.status.core.state === 'starting',
    3000,
    20,
  )
  check(sawStarting, '假内核在延迟窗口内处于 starting')

  const deferredSet = await startTemp.execute({
    action: 'set',
    name: '启动中设置',
    match: { domain: ['domain:temp-start.example'] },
    out: 'block',
    ttlSeconds: 60,
  })
  checkEqual(deferredSet.ok, true, 'starting 期间 set 成功')
  checkEqual(deferredSet.saved, true, 'starting 期间 set 已保存')
  checkEqual(deferredSet.applied, false, 'starting 期间 set 先不应用')
  checkEqual(deferredSet.core, null, 'starting 期间 set 没有内核结果')
  check(deferredSet.message.includes('启动'), 'starting 期间 set 的说明提到启动完成后自动应用')
  const deferredSetId = deferredSet.temporaryRule?.id

  const firstStartSettled = await pendingFirstStart
  checkEqual(firstStartSettled.json.ok, true, '首次启动成功')
  const startedAtFirst = firstStartSettled.json.status.startedAt
  const deferredSetApplied = await waitFor(async () => {
    const state = await startHost.call('GET', '/state')
    if (state.json.status.core.state !== 'running') return false
    if (state.json.status.core.startedAt === startedAtFirst) return false
    const rules = await configRules(startHost)
    const at = ruleIndex(rules, 'domain:temp-start.example', 'block')
    return at >= 0 && at < ruleIndex(rules, 'domain:perm-start.example', 'direct')
  }, 12000, 50)
  check(deferredSetApplied, '启动完成后自动按生效规则重启内核并应用临时规则')
  checkEqual((await startRead.execute({})).temporaryRule?.id, deferredSetId, '延迟应用后临时规则仍生效')
  const stateAfterDeferredSet = await startHost.call('GET', '/state')
  checkEqual(stateAfterDeferredSet.json.status.ruleCount, 2, '延迟应用后规则数为永久 + 临时')

  const stoppedForSecond = await startHost.call('POST', '/core', { action: 'stop' })
  checkEqual(stoppedForSecond.json.ok, true, '停掉内核准备验证 clear 的延迟应用')
  checkEqual(stoppedForSecond.json.status.state, 'stopped', '准备阶段内核已停止')

  const pendingSecondStart = startHost.call('POST', '/core', { action: 'start' })
  const sawStartingAgain = await waitFor(
    async () => (await startHost.call('GET', '/state')).json.status.core.state === 'starting',
    3000,
    20,
  )
  check(sawStartingAgain, '第二次启动同样进入 starting')
  const rulesWhileStarting = await configRules(startHost)
  check(
    ruleIndex(rulesWhileStarting, 'domain:temp-start.example', 'block') >= 0,
    '启动开始时生成的配置仍包含临时规则',
  )

  const deferredClear = await startTemp.execute({ action: 'clear' })
  checkEqual(deferredClear.ok, true, 'starting 期间 clear 成功')
  checkEqual(deferredClear.saved, true, 'starting 期间 clear 已保存')
  checkEqual(deferredClear.applied, false, 'starting 期间 clear 先不应用')
  checkEqual(deferredClear.temporaryRule, null, 'starting 期间 clear 后临时规则立即从视图移除')
  checkEqual(deferredClear.previousTemporaryRule?.id, deferredSetId, 'clear 返回之前生效的临时规则')
  check(deferredClear.message.includes('启动'), 'starting 期间 clear 的说明提到启动完成后自动应用')

  const secondStartSettled = await pendingSecondStart
  checkEqual(secondStartSettled.json.ok, true, '第二次启动成功')
  const startedAtSecond = secondStartSettled.json.status.startedAt
  const deferredClearApplied = await waitFor(async () => {
    const state = await startHost.call('GET', '/state')
    if (state.json.status.core.state !== 'running') return false
    if (state.json.status.core.startedAt === startedAtSecond) return false
    const rules = await configRules(startHost)
    return ruleIndex(rules, 'domain:temp-start.example', 'block') === -1
  }, 12000, 50)
  check(deferredClearApplied, '启动完成后自动按清除后的规则重启内核')
  checkEqual((await startRead.execute({})).temporaryRule, null, '延迟清除后 read 没有临时规则')
  check(
    ruleIndex(await configRules(startHost), 'domain:perm-start.example', 'direct') >= 0,
    '延迟清除后永久规则仍在配置里',
  )
  delete process.env.FAKE_XRAY_START_DELAY_MS
  await unload(startHost)

  /* ----------------------------------------- service.check 选项与纯函数 */

  console.log('temporary: service.check 选项、过期边界与纯函数')

  const serviceStorage = createTrackedStorage()
  const serviceHost = createFakeHost({ storageDomain: serviceStorage })
  const serviceStore = await ProxyStore.open(serviceHost.ctx)
  const service = new ProxyService(
    serviceHost.ctx,
    resolveConfig({ geoDir: join(home, 'geo'), autoStart: false }),
    serviceStore,
    new RingLog(),
  )
  try {
    const serviceWrite = await service.write({
      mode: 'replace',
      routing: {
        default: 'direct',
        rules: [{ id: 'svc-perm', match: { domain: ['domain:svc-perm.example'] }, out: 'direct' }],
      },
      apply: false,
    })
    checkEqual(serviceWrite.saved, true, 'service.write 保存永久规则')
    const serviceSet = await service.temporaryRule({
      action: 'set',
      name: '服务校验',
      match: { domain: ['domain:svc-temp.example'] },
      out: 'block',
      ttlSeconds: 60,
    })
    checkEqual(serviceSet.ok, true, 'service.temporaryRule 直接设置成功')
    const serviceRecord = serviceStore.temporaryRule()
    check(serviceRecord !== null, 'service 的存储里有临时规则记录')

    const serviceCandidate = {
      default: 'direct',
      rules: [{ id: 'svc-extra', match: { domain: ['domain:svc-extra.example'] }, out: 'direct' }],
    }
    const serviceCheck = service.check(serviceCandidate)
    checkEqual(serviceCheck.valid, true, 'service.check 默认按生效规则校验')
    checkEqual(serviceCheck.temporaryRule?.id, serviceRecord?.id, 'service.check 返回当前临时规则')
    const serviceTempIndex = serviceCheck.compiled.rules.findIndex(
      (rule) => rule.outboundTag === 'block' && Array.isArray(rule.domain) && rule.domain.includes('domain:svc-temp.example'),
    )
    const serviceExtraIndex = serviceCheck.compiled.rules.findIndex(
      (rule) => Array.isArray(rule.domain) && rule.domain.includes('domain:svc-extra.example'),
    )
    check(serviceTempIndex >= 0 && serviceExtraIndex > serviceTempIndex, 'service.check 把临时规则编译在最前')

    const serviceWithoutTemp = service.check(serviceCandidate, { temporaryRule: null })
    checkEqual(serviceWithoutTemp.temporaryRule, null, 'check 的 temporaryRule: null 覆盖当前临时规则')
    check(!compiledHasDomain(serviceWithoutTemp.compiled, 'domain:svc-temp.example'), 'temporaryRule: null 时不编译临时规则')

    const serviceAtExpiry = service.check(serviceCandidate, {
      temporaryRule: serviceRecord,
      now: serviceRecord.expiresAt,
    })
    checkEqual(serviceAtExpiry.temporaryRule, null, 'check 在到期时刻（取等号）不再叠加临时规则')
    check(!compiledHasDomain(serviceAtExpiry.compiled, 'domain:svc-temp.example'), '到期时刻的临时规则不参与编译')

    const serviceBeforeExpiry = service.check(serviceCandidate, {
      temporaryRule: serviceRecord,
      now: serviceRecord.expiresAt - 1,
    })
    checkEqual(serviceBeforeExpiry.temporaryRule?.id, serviceRecord?.id, '到期前 1ms 临时规则仍生效')

    const duplicateCheck = service.check(serviceCandidate, {
      temporaryRule: { ...serviceRecord, id: 'svc-extra' },
    })
    checkEqual(duplicateCheck.valid, false, '临时规则与候选永久规则同 id 时 check 无效')
    checkHasCode(duplicateCheck.diagnostics, 'rule/id-duplicate', '临时规则参与形状校验（重复 id）')

    const badExitCheck = service.check(serviceCandidate, {
      temporaryRule: { ...serviceRecord, out: 'missing-exit' },
    })
    checkEqual(badExitCheck.valid, false, '临时规则出口不存在时 check 无效')
    checkHasCode(badExitCheck.diagnostics, 'rule/exit-unknown', '临时规则的出口参与语义校验')

    await service.temporaryRule({ action: 'clear' })
    const expiredRecord = {
      id: 'tmp-expired',
      name: '已过期',
      match: { domain: ['domain:svc-expired.example'] },
      out: 'block',
      createdAt: 1000,
      expiresAt: 2000,
    }
    await serviceStore.putTemporaryRule(expiredRecord)
    const readExpired = service.read()
    checkEqual(readExpired.temporaryRule, null, '过期记录即使还落盘也不算生效')
    checkEqual(readExpired.rules.map((rule) => rule.id), ['svc-perm'], 'read 不把过期记录并入 rules')
    const expiredStatus = service.status()
    checkEqual(expiredStatus.temporaryRule, null, 'status 不返回过期记录')
    checkEqual(expiredStatus.ruleCount, 1, 'status 不把过期记录计入规则数')
    const expiredExplain = service.explain({ domain: 'x.svc-expired.example' })
    checkEqual(expiredExplain.matched, null, 'explain 不命中过期临时规则')
    checkEqual(expiredExplain.fallbackOut, 'direct', 'explain 回落到永久默认出口')
    checkEqual(service.check(serviceCandidate, { now: 3000 }).temporaryRule, null, 'check 忽略已过期记录')
    await serviceStore.deleteTemporaryRule()
  } finally {
    await service.shutdown()
  }

  checkEqual(TEMPORARY_RULE_TTL_MIN_SECONDS, 1, 'TTL 下限是 1 秒')
  checkEqual(TEMPORARY_RULE_TTL_MAX_SECONDS, 604800, 'TTL 上限是 7 天')
  checkEqual(isValidTemporaryRuleTtl(1), true, 'TTL 1 秒合法')
  checkEqual(isValidTemporaryRuleTtl(604800), true, 'TTL 604800 秒合法')
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined, 604801]) {
    checkEqual(isValidTemporaryRuleTtl(bad), false, `TTL ${String(bad)} 不合法`)
  }

  const sampleRecord = {
    id: 'tmp-sample',
    match: { domain: ['domain:sample.example'] },
    out: 'block',
    createdAt: 1000,
    expiresAt: 2000,
  }
  checkEqual(isTemporaryRuleActive(null), false, '没有记录时不算生效')
  checkEqual(isTemporaryRuleActive(sampleRecord, 1999), true, '到期前 1ms 仍生效')
  checkEqual(isTemporaryRuleActive(sampleRecord, 2000), false, '到期时刻取等号即失效')
  checkEqual(isTemporaryRuleActive({ ...sampleRecord, expiresAt: Number.NaN }, 0), false, 'expiresAt 非有限数不算生效')
  checkEqual(isTemporaryRuleActive({ ...sampleRecord, expiresAt: Number.POSITIVE_INFINITY }, 0), false, 'expiresAt 无穷大不算生效')

  const purePermanent = {
    default: 'direct',
    rules: [{ id: 'p', match: { domain: ['domain:p.example'] }, out: 'direct' }],
  }
  const pureEffective = effectiveRouting(purePermanent, { ...sampleRecord, expiresAt: 2000 }, 1999)
  checkEqual(pureEffective.rules.map((rule) => rule.id), ['tmp-sample', 'p'], '生效规则 = 临时规则 + 永久规则')
  checkEqual(pureEffective.default, 'direct', '生效规则保留永久默认出口')
  checkEqual(purePermanent.rules.length, 1, 'effectiveRouting 不修改入参永久规则')
  checkEqual(
    effectiveRouting(purePermanent, { ...sampleRecord, expiresAt: 2000 }, 2000).rules.map((rule) => rule.id),
    ['p'],
    '过期临时规则不参与生效规则',
  )
  checkEqual(effectiveRouting(purePermanent, null, 0).rules.map((rule) => rule.id), ['p'], '没有临时规则时原样返回')

  const viewRecord = {
    id: 'tmp-view',
    match: { domain: ['domain:view.example'] },
    out: 'block',
    createdAt: 1000,
    expiresAt: 200_000,
  }
  const view = temporaryRuleView(viewRecord, { labels: { block: '拦截' }, now: 150_500 })
  checkEqual(view.expiresInSeconds, 50, 'expiresInSeconds 向上取整')
  checkEqual(view.outLabel, '拦截', 'outLabel 使用展示名')
  check(!('name' in view), '没有 name 的视图不虚构 name 字段')
  checkEqual(temporaryRuleView(viewRecord, { now: 300_000 }).expiresInSeconds, 0, '已过期视图的剩余秒数钳到 0')

  const converted = temporaryRuleToRule(viewRecord)
  checkEqual(converted, { id: 'tmp-view', match: { domain: ['domain:view.example'] }, out: 'block' }, '临时规则转换不写 enabled/name')
  checkEqual(temporaryRuleToRule({ ...viewRecord, name: '临时 → 拦截' }).name, '临时 → 拦截', '有 name 时转换保留 name')

  const generatedIds = new Set()
  for (let index = 0; index < 8; index += 1) generatedIds.add(generateTemporaryRuleId(generatedIds))
  checkEqual(generatedIds.size, 8, '生成的临时规则 id 互不重复')
  check([...generatedIds].every((id) => /^tmp-[a-z0-9]+$/.test(id)), '临时规则 id 满足规则 id 约束')
  const taken = 'tmp-taken'
  check(generateTemporaryRuleId([taken]) !== taken, '生成 id 会避开已占用的 id')

  checkEqual(defaultTemporaryRuleName('direct'), '临时 → 直连', '默认名：direct → 直连')
  checkEqual(defaultTemporaryRuleName('block'), '临时 → 拦截', '默认名：block → 拦截')
  checkEqual(defaultTemporaryRuleName('proxy'), '临时 → 代理', '默认名：proxy → 代理')
  checkEqual(defaultTemporaryRuleName('some-node-tag'), '临时 → 代理', '默认名：节点出口 → 代理（不内嵌节点名字）')
} finally {
  for (const host of hosts.reverse()) await unload(host)
  delete process.env.FAKE_XRAY_START_DELAY_MS
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  rmSync(home, { recursive: true, force: true })
}

finish('temporary')
