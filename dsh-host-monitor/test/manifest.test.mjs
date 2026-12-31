import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import * as plugin from '../index.js'
import {
  ConfigError,
  DEFAULT_BROADCAST_ADDRESS,
  DEFAULT_HOSTS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_SSH_USER,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WOL_PORT,
} from '../src/host/config.js'
import { delay } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function readText(name) {
  return await readFile(path.join(ROOT, name), 'utf8')
}

async function readJson(name) {
  return JSON.parse(await readText(name))
}

test('package.json：manifest、exports、files、dsh 字段符合契约且零运行时依赖', async () => {
  const pkg = await readJson('package.json')
  assert.equal(pkg.name, 'dsh-host-monitor')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.js')
  assert.deepEqual(pkg.engines, { dsh: '>=0.4.1-alpha.1 <0.4.2-0' })
  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './client': './client.js',
    './package.json': './package.json',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
  })
  for (const required of ['client.js', 'locale/*.json', 'icon.svg', 'cordis.patch.yml', 'README.md', 'contract.json', 'index.js', 'src']) {
    assert.ok(pkg.files.includes(required), 'files 应包含 ' + required)
  }
  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web', immediately: true },
  })
  assert.ok(pkg.files.includes('scripts'), 'files 应包含 scripts（setup-shutdown-sudo.sh）')
  assert.ok(pkg.files.includes('docs'), 'files 应包含 docs（verification.md / ux-review.md）')
  for (const doc of ['docs/verification.md', 'docs/ux-review.md']) {
    const content = await readText(doc)
    assert.ok(content.length > 0, doc + ' 应存在且非空')
  }
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0)
  assert.equal(Object.keys(pkg.peerDependencies ?? {}).length, 0)
  assert.equal(Object.keys(pkg.optionalDependencies ?? {}).length, 0)
  assert.equal(pkg.scripts.test, 'node --test test/*.test.mjs')
})

test('cordis.patch.yml：插入 id/name 均为 dsh-host-monitor 的挂载行', async () => {
  const patch = await readText('cordis.patch.yml')
  assert.match(patch, /- insert:\n\s+- id: dsh-host-monitor\n\s+name: dsh-host-monitor\n/)
  const effective = patch.split('\n').filter(line => !line.trim().startsWith('#')).join('\n')
  assert.equal((effective.match(/id: dsh-host-monitor/g) ?? []).length, 1)
  assert.equal((effective.match(/name: dsh-host-monitor/g) ?? []).length, 1)
})

test('contract.json：API 形状、HostState 字段、配置默认值与实现一致', async () => {
  const contract = await readJson('contract.json')
  assert.equal(contract.apiBase, '/host-monitor-api')
  assert.deepEqual(
    contract.endpoints.map(endpoint => [endpoint.method, endpoint.path, endpoint.response]),
    [
      ['GET', '/host-monitor-api/state', 'HostMonitorState'],
      ['POST', '/host-monitor-api/refresh', 'HostMonitorState'],
      ['POST', '/host-monitor-api/power', 'PowerResult'],
    ],
  )
  assert.deepEqual(Object.keys(contract.power.request.shape), ['hostId', 'action'])
  assert.equal(contract.power.request.maxBodyBytes, 16 * 1024)
  assert.deepEqual(Object.keys(contract.power.success.shape), ['ok', 'hostId', 'action', 'message', 'requestedAt'])
  assert.equal(contract.power.wake.defaultBroadcastAddress, '192.168.2.255')
  assert.equal(contract.power.wake.defaultWolPort, 9)
  assert.equal(contract.power.shutdown.remoteCommand, 'sudo -n shutdown -h now')
  assert.equal(contract.power.shutdown.waitsForOffline, false)
  assert.equal(contract.power.shutdown.requiresOnline, false)
  const errorCodes = contract.errorResponse.statuses.map(status => status.code)
  for (const code of ['INVALID_REQUEST', 'WAKE_UNAVAILABLE', 'FORBIDDEN', 'NOT_FOUND', 'HOST_NOT_FOUND', 'METHOD_NOT_ALLOWED', 'REQUEST_TIMEOUT', 'PAYLOAD_TOO_LARGE', 'INTERNAL', 'WAKE_FAILED', 'SHUTDOWN_FAILED']) {
    assert.ok(errorCodes.includes(code), 'contract 缺少错误码 ' + code)
  }
  assert.deepEqual(Object.keys(contract.hostState.fields), [
    'id', 'name', 'host', 'address', 'online', 'checkedAt', 'sampledAt', 'latencyMs', 'error',
    'hostname', 'os', 'kernel', 'uptimeSec', 'cpu', 'memory', 'disks', 'temperatures',
  ])
  assert.deepEqual(Object.keys(contract.hostMonitorState.fields), ['ok', 'generatedAt', 'refreshedAt', 'intervalMs', 'hosts'])
  assert.deepEqual(Object.keys(contract.exampleState), ['ok', 'generatedAt', 'refreshedAt', 'intervalMs', 'hosts'])
  assert.deepEqual(Object.keys(contract.exampleState.hosts[0]), Object.keys(contract.hostState.fields))
  assert.deepEqual(contract.config.defaults, {
    intervalMs: DEFAULT_INTERVAL_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    sshUser: DEFAULT_SSH_USER,
    broadcastAddress: DEFAULT_BROADCAST_ADDRESS,
    wolPort: DEFAULT_WOL_PORT,
  })
  assert.deepEqual(contract.config.defaultHosts, DEFAULT_HOSTS.map(({ id, name, host, address, mac }) => ({ id, name, host, address, mac })))
  assert.deepEqual(contract.config.ranges.wolPort, [1, 65535])
  assert.deepEqual(contract.errorResponse.shape, { ok: false, error: { code: 'string', message: 'string' } })

  // shutdown 的实测状态必须区分“配置前历史”与“当前已配置 NOPASSWD”，且不得再声称当前全部失败。
  const actualProbe = contract.power.shutdown.actualProbe
  assert.equal(typeof actualProbe, 'object')
  assert.match(actualProbe.preConfigurationHistory.source, /sudo-probe-result\.json/)
  assert.match(actualProbe.preConfigurationHistory.status, /historical/i)
  assert.match(actualProbe.currentStatus.source, /sudo-setup-result\.json/)
  assert.equal(actualProbe.currentStatus.capturedAt, '2026-12-31T14:48:34.379Z')
  assert.equal(actualProbe.currentStatus.sudoersFile, '/etc/sudoers.d/dsh-host-monitor-power')
  assert.equal(actualProbe.currentStatus.rule, 'lgzzz ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now')
  assert.match(actualProbe.currentStatus.details, /all 5 hosts/i)
  assert.match(actualProbe.currentStatus.details, /exited 0/)
  assert.equal(actualProbe.realShutdownNotExecuted, true)
  assert.match(actualProbe.notExecuted, /No real shutdown/i)
  assert.match(actualProbe.unconfiguredHosts, /SHUTDOWN_FAILED/)
  assert.match(contract.power.shutdown.prerequisite, /already configured on 2026-12-31/)
  assert.match(contract.files.sudoSetupResult, /sudo-setup-result\.json/)
  assert.match(contract.files.sudoProbeResult, /historical/i)
  const contractText = JSON.stringify(contract)
  assert.ok(!/currently deny passwordless/i.test(contractText), 'contract 不应再写当前拒绝免密 sudo')
  assert.ok(!/currently returns 502 SHUTDOWN_FAILED/i.test(contractText), 'contract 不应再写当前关机必然 502')
  const setup = await readJson('test/sudo-setup-result.json')
  assert.equal(setup.allAllowed, true)
  assert.equal(setup.hosts.length, 5)
  assert.ok(setup.hosts.every(host => host.exitCode === 0 && host.ok === true && host.allowed === '/usr/sbin/shutdown -h now'))
})

test('index.js 导出 name / inject / apply', () => {
  assert.equal(plugin.name, 'dsh-host-monitor')
  assert.deepEqual(plugin.inject, ['webServer'])
  assert.equal(typeof plugin.apply, 'function')
})

function createFakeContext() {
  const routes = []
  const disposers = []
  const logs = { info: [], warn: [] }
  return {
    routes,
    disposers,
    logs,
    webServer: {
      register(route) {
        const entry = { route, disposed: false }
        routes.push(entry)
        return () => {
          entry.disposed = true
        }
      },
    },
    logger: {
      info: message => logs.info.push(message),
      warn: message => logs.warn.push(message),
    },
    effect(factory, label) {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push({ disposer, label })
    },
  }
}

test('apply 装配：注册 /host-monitor-api、启动监控、清理时注销并停止', async () => {
  const ctx = createFakeContext()
  plugin.apply(ctx, { intervalMs: 2000, timeoutMs: 1000, hosts: [] })
  assert.equal(ctx.routes.length, 1)
  assert.equal(ctx.routes[0].route.kind, 'prefix')
  assert.equal(ctx.routes[0].route.path, '/host-monitor-api')
  assert.equal(ctx.routes[0].route.auth, 'required')
  assert.equal(ctx.disposers.length, 2)
  assert.ok(ctx.logs.info.some(message => message.includes('dsh-host-monitor') && message.includes('已加载')))

  // 空主机列表：首轮立即完成，GET /state 返回 refreshedAt。
  await delay(10)
  const headers = new Map()
  let body = ''
  const response = {
    statusCode: 0,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value)
    },
    end(chunk) {
      if (chunk !== undefined) body += String(chunk)
      this.writableEnded = true
    },
  }
  await ctx.routes[0].route.handler(
    { method: 'GET', url: '/host-monitor-api/state', headers: { host: '127.0.0.1:3080' }, socket: {} },
    response,
    { principal: { kind: 'owner' } },
  )
  assert.equal(response.statusCode, 200)
  assert.equal(headers.get('cache-control'), 'no-store')
  const payload = JSON.parse(body)
  assert.equal(payload.ok, true)
  assert.equal(payload.intervalMs, 2000)
  assert.deepEqual(payload.hosts, [])
  assert.equal(typeof payload.refreshedAt, 'number')

  for (const { disposer } of ctx.disposers) disposer()
  assert.equal(ctx.routes[0].disposed, true)
})

test('apply 配置校验：非法 config 在注册任何资源前抛出 ConfigError', () => {
  for (const bad of [{ intervalMs: 100 }, { timeoutMs: 99999 }, { hosts: [{ id: 'x' }] }, { unknown: true }]) {
    const ctx = createFakeContext()
    assert.throws(() => plugin.apply(ctx, bad), ConfigError)
    assert.equal(ctx.routes.length, 0)
    assert.equal(ctx.disposers.length, 0)
  }
})

test('apply 装配：POST /power 已接入电源控制器（未知 hostId → 404 HOST_NOT_FOUND）', async () => {
  const ctx = createFakeContext()
  plugin.apply(ctx, { hosts: [] })
  await delay(10)
  const req = new PassThrough()
  req.method = 'POST'
  req.url = '/host-monitor-api/power'
  req.headers = { host: '127.0.0.1:3080' }
  req.socket = {}
  const headers = new Map()
  let body = ''
  const response = {
    statusCode: 0,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value)
    },
    end(chunk) {
      if (chunk !== undefined) body += String(chunk)
      this.writableEnded = true
    },
  }
  const pending = ctx.routes[0].route.handler(req, response, { principal: { kind: 'owner' } })
  queueMicrotask(() => req.end(JSON.stringify({ hostId: 'node1', action: 'wake' })))
  await pending
  assert.equal(response.statusCode, 404)
  assert.deepEqual(JSON.parse(body), { ok: false, error: { code: 'HOST_NOT_FOUND', message: '未知主机' } })
  assert.equal(headers.get('cache-control'), 'no-store')
  for (const { disposer } of ctx.disposers) disposer()
})

test('apply 在没有 ctx.logger 时也能工作（日志可选）', async () => {
  const routes = []
  const disposers = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    effect(factory) {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
  }
  plugin.apply(ctx, { hosts: [] })
  assert.equal(routes.length, 1)
  await delay(5)
  for (const disposer of disposers) disposer()
})
