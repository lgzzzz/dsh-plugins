import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ConfigError,
  DEFAULT_BROADCAST_ADDRESS,
  DEFAULT_HOSTS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_USER,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WOL_PORT,
  MAX_INTERVAL_MS,
  MAX_TIMEOUT_MS,
  MIN_INTERVAL_MS,
  MIN_TIMEOUT_MS,
  resolveConfig,
  sshTargetOf,
} from '../src/host/config.js'

const EXPECTED_DEFAULT_HOSTS = [
  { id: 'node1', name: '乌班图一', host: 'ubuntu1', address: '192.168.2.101', user: 'lgzzz', port: 22, mac: '0C:47:A9:61:03:04' },
  { id: 'node2', name: '乌班图二', host: 'ubuntu2', address: '192.168.2.102', user: 'lgzzz', port: 22, mac: '0C:47:A9:61:02:E4' },
  { id: 'node3', name: '乌班图三', host: 'ubuntu3', address: '192.168.2.103', user: 'lgzzz', port: 22, mac: '0C:47:A9:61:00:B6' },
  { id: 'node4', name: '乌班图四', host: 'ubuntu4', address: '192.168.2.104', user: 'lgzzz', port: 22, mac: '0C:47:A9:61:03:3B' },
  { id: 'node5', name: '乌班图五', host: 'ubuntu5', address: '192.168.2.105', user: 'lgzzz', port: 22, mac: '0C:47:A9:61:00:8D' },
]

test('默认值：未给 config、null 或空对象都解析为 5 台默认主机', () => {
  for (const raw of [undefined, null, {}]) {
    const config = resolveConfig(raw)
    assert.equal(config.intervalMs, DEFAULT_INTERVAL_MS)
    assert.equal(config.intervalMs, 5000)
    assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
    assert.equal(config.timeoutMs, 6000)
    assert.equal(config.sshUser, DEFAULT_SSH_USER)
    assert.equal(config.sshUser, 'lgzzz')
    assert.equal(config.broadcastAddress, DEFAULT_BROADCAST_ADDRESS)
    assert.equal(config.broadcastAddress, '192.168.2.255')
    assert.equal(config.wolPort, DEFAULT_WOL_PORT)
    assert.equal(config.wolPort, 9)
    assert.deepEqual(config.hosts, EXPECTED_DEFAULT_HOSTS)
    assert.equal(config.hosts.length, 5)
  }
  assert.equal(DEFAULT_SSH_PORT, 22)
})

test('默认主机与 mini-pc-inventory 一致（含 MAC）', () => {
  assert.equal(DEFAULT_HOSTS.length, 5)
  const expectedNames = ['乌班图一', '乌班图二', '乌班图三', '乌班图四', '乌班图五']
  const expectedMacs = ['0C:47:A9:61:03:04', '0C:47:A9:61:02:E4', '0C:47:A9:61:00:B6', '0C:47:A9:61:03:3B', '0C:47:A9:61:00:8D']
  for (let index = 0; index < 5; index += 1) {
    assert.equal(DEFAULT_HOSTS[index].id, 'node' + (index + 1))
    assert.equal(DEFAULT_HOSTS[index].name, expectedNames[index])
    assert.equal(DEFAULT_HOSTS[index].host, 'ubuntu' + (index + 1))
    assert.equal(DEFAULT_HOSTS[index].address, '192.168.2.' + (101 + index))
    assert.equal(DEFAULT_HOSTS[index].mac, expectedMacs[index])
  }
})

test('可覆盖 intervalMs / timeoutMs / sshUser / broadcastAddress / wolPort，边界值合法', () => {
  const config = resolveConfig({
    intervalMs: MIN_INTERVAL_MS,
    timeoutMs: MAX_TIMEOUT_MS,
    sshUser: 'admin',
    broadcastAddress: '10.0.0.255',
    wolPort: 7,
  })
  assert.equal(config.intervalMs, 2000)
  assert.equal(config.timeoutMs, 30000)
  assert.equal(config.sshUser, 'admin')
  assert.equal(config.broadcastAddress, '10.0.0.255')
  assert.equal(config.wolPort, 7)
  for (const host of config.hosts) {
    assert.equal(host.user, 'admin')
    assert.equal(host.port, 22)
    assert.match(host.mac, /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/)
  }
  const maxConfig = resolveConfig({ intervalMs: MAX_INTERVAL_MS, timeoutMs: MIN_TIMEOUT_MS, wolPort: 65535 })
  assert.equal(maxConfig.intervalMs, 60000)
  assert.equal(maxConfig.timeoutMs, 1000)
  assert.equal(maxConfig.wolPort, 65535)
  const minWol = resolveConfig({ wolPort: 1 })
  assert.equal(minWol.wolPort, 1)
})

test('自定义 hosts：继承 sshUser、可覆盖 user/port、mac 可选且规范化', () => {
  const config = resolveConfig({
    sshUser: 'ops',
    hosts: [
      { id: 'a', name: '主机 A', host: 'alpha', address: '10.0.0.1' },
      { id: 'b', name: '主机 B', host: 'beta', address: '10.0.0.2', user: 'root', port: 2222, mac: '0c-47-a9-61-03-04' },
      { id: 'c', name: '主机 C', host: 'gamma', address: '10.0.0.3', port: 65535, mac: 'aabb.ccdd.eeff' },
      { id: 'd', name: '主机 D', host: 'delta', address: '10.0.0.4', mac: 'aabbccddeeff' },
      { id: 'e', name: '主机 E', host: 'epsilon', address: '10.0.0.5', mac: null },
    ],
  })
  assert.deepEqual(config.hosts, [
    { id: 'a', name: '主机 A', host: 'alpha', address: '10.0.0.1', user: 'ops', port: 22, mac: null },
    { id: 'b', name: '主机 B', host: 'beta', address: '10.0.0.2', user: 'root', port: 2222, mac: '0C:47:A9:61:03:04' },
    { id: 'c', name: '主机 C', host: 'gamma', address: '10.0.0.3', user: 'ops', port: 65535, mac: 'AA:BB:CC:DD:EE:FF' },
    { id: 'd', name: '主机 D', host: 'delta', address: '10.0.0.4', user: 'ops', port: 22, mac: 'AA:BB:CC:DD:EE:FF' },
    { id: 'e', name: '主机 E', host: 'epsilon', address: '10.0.0.5', user: 'ops', port: 22, mac: null },
  ])
  assert.deepEqual(config.hosts.map(item => item.mac), [
    null, '0C:47:A9:61:03:04', 'AA:BB:CC:DD:EE:FF', 'AA:BB:CC:DD:EE:FF', null,
  ])
})

test('显式 hosts: [] 是合法的空列表，不回退默认 5 台', () => {
  const config = resolveConfig({ hosts: [] })
  assert.deepEqual(config.hosts, [])
  assert.equal(config.intervalMs, 5000)
})

test('sshTargetOf 使用 address 连接，host 仅作展示', () => {
  assert.equal(sshTargetOf({ id: 'x', host: 'ubuntu1', address: '192.168.2.101' }), '192.168.2.101')
})

test('配置校验：非法值抛出 ConfigError', () => {
  const cases = [
    [[], /config 必须是对象/],
    ['x', /config 必须是对象/],
    [{ intervalMs: 1999 }, /intervalMs 必须是 2000–60000 之间的整数/],
    [{ intervalMs: 60001 }, /intervalMs/],
    [{ intervalMs: 5000.5 }, /intervalMs/],
    [{ intervalMs: '5000' }, /intervalMs/],
    [{ intervalMs: Number.NaN }, /intervalMs/],
    [{ timeoutMs: 999 }, /timeoutMs 必须是 1000–30000 之间的整数/],
    [{ timeoutMs: 30001 }, /timeoutMs/],
    [{ timeoutMs: 6000.1 }, /timeoutMs/],
    [{ sshUser: '' }, /sshUser 必须是非空字符串/],
    [{ sshUser: '   ' }, /sshUser 必须是非空字符串/],
    [{ sshUser: 'bad user' }, /sshUser 不能包含空白/],
    [{ sshUser: '-oProxyCommand=x' }, /sshUser 不能以 - 开头/],
    [{ sshUser: 42 }, /sshUser 必须是非空字符串/],
    [{ broadcastAddress: '' }, /broadcastAddress 必须是合法的 IPv4 地址/],
    [{ broadcastAddress: '999.1.1.1' }, /broadcastAddress 必须是合法的 IPv4 地址/],
    [{ broadcastAddress: '192.168.2' }, /broadcastAddress/],
    [{ broadcastAddress: '01.2.3.4' }, /broadcastAddress/],
    [{ broadcastAddress: '192.168.2.256' }, /broadcastAddress/],
    [{ broadcastAddress: '192.168.2.255/24' }, /broadcastAddress/],
    [{ broadcastAddress: 1234 }, /broadcastAddress/],
    [{ wolPort: 0 }, /wolPort 必须是 1–65535 之间的整数/],
    [{ wolPort: 65536 }, /wolPort/],
    [{ wolPort: 9.5 }, /wolPort/],
    [{ wolPort: '9' }, /wolPort/],
    [{ unknownField: 1 }, /未知配置项：unknownField/],
    [{ hosts: 'node1' }, /hosts 必须是数组/],
    [{ hosts: [null] }, /hosts\[0\] 必须是对象/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1' }] }, /hosts\[0\]\.address 必须是非空字符串/],
    [{ hosts: [{ id: '', name: 'N1', host: 'h1', address: '10.0.0.1' }] }, /hosts\[0\]\.id 必须是非空字符串/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '-oProxyCommand=x' }] }, /hosts\[0\]\.address 不能以 - 开头/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', user: 'bad user' }] }, /hosts\[0\]\.user 不能包含空白/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', port: 0 }] }, /hosts\[0\]\.port 必须是 1–65535 之间的整数/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', port: 65536 }] }, /port/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', port: 22.5 }] }, /port/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', port: '22' }] }, /port/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', mac: 'not-a-mac' }] }, /hosts\[0\]\.mac 必须是合法的 MAC 地址/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', mac: '0c:47:a9:61:03' }] }, /hosts\[0\]\.mac/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', mac: '0c-47:a9:61:03:04' }] }, /hosts\[0\]\.mac/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', mac: 123456 }] }, /hosts\[0\]\.mac/],
    [{ hosts: [{ id: 'n1', name: 'N1', host: 'h1', address: '10.0.0.1', extra: true }] }, /未知字段 extra/],
    [{
      hosts: [
        { id: 'dup', name: 'A', host: 'a', address: '10.0.0.1' },
        { id: 'dup', name: 'B', host: 'b', address: '10.0.0.2' },
      ],
    }, /id 重复：dup/],
  ]
  for (const [raw, pattern] of cases) {
    assert.throws(() => resolveConfig(raw), (error) => {
      assert.ok(error instanceof ConfigError, '应为 ConfigError')
      assert.match(error.message, pattern)
      return true
    })
  }
})
