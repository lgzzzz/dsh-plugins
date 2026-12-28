/**
 * 语义检查与编译：出口存在性、geo 数据、ext 逃逸、顺序遮蔽、xray 字段映射。
 */

import { buildXrayConfig, compileRouting } from '../src/compile.ts'
import { checkSemantics, matchCovers } from '../src/ir.ts'
import { check, checkEqual, checkHasCode, checkNoError, finish } from './helpers.mjs'

const routing = {
  default: 'proxy',
  rules: [
    { id: 'ads', match: { domain: ['geosite:category-ads-all'] }, out: 'block' },
    { id: 'cn', match: { domain: ['geosite:cn'] }, out: 'direct' },
    { id: 'ai', match: { domain: ['geosite:openai'], port: ['443'], network: ['tcp', 'udp'] }, out: 'us' },
    { id: 'off', enabled: false, match: { port: ['22'] }, out: 'direct' },
  ],
}

const geoReady = { hasGeosite: true, hasGeoip: true, dir: '/geo', extFile: () => 'ok' }
const noGeo = { hasGeosite: false, hasGeoip: false, dir: '/geo' }

console.log('compile: 语义检查')

checkNoError(checkSemantics(routing, { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady }), '出口都存在时没有问题')
checkHasCode(checkSemantics(routing, { exits: ['proxy', 'direct', 'block'], geo: geoReady }), 'rule/exit-unknown', '引用不存在的出口')
checkHasCode(
  checkSemantics({ ...routing, default: 'nope' }, { exits: ['proxy', 'direct'], geo: geoReady }),
  'routing/exit-unknown',
  'default 指向不存在的出口',
)
const missingGeo = checkSemantics(routing, { exits: ['proxy', 'direct', 'block', 'us'], geo: noGeo })
checkHasCode(missingGeo, 'rule/geo-data-missing', '缺 geosite.dat 时给出提示')
checkNoError(missingGeo, '缺 geosite.dat 不阻止保存（真正的裁决是 xray -test）')
check(missingGeo.every((entry) => entry.severity === 'warning'), '缺 geo 数据的诊断都是 warning')
checkNoError(checkSemantics(routing, { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady }), 'geo 就位时不再报警')

console.log('compile: 出口展示名')

const exitLabels = { us: '🇺🇸 美国 01', hk: '🇭🇰 香港 01' }
const badExit = checkSemantics(
  { default: 'hk', rules: [{ id: 'nope', match: { domain: ['domain:a.example'] }, out: 'missing-node' }] },
  { exits: ['proxy', 'direct', 'block', 'us', 'hk'], labels: exitLabels, geo: geoReady },
)
checkEqual(badExit.length, 1, '只有写错的出口报错')
check(badExit[0].message.includes('missing-node'), '诊断指向用户实际写的出口名')
check(
  badExit[0].message.includes('🇺🇸 美国 01') && badExit[0].message.includes('🇭🇰 香港 01'),
  '可用出口列表显示节点名字',
)
check(!badExit[0].message.includes('"us"') && !badExit[0].message.includes('"hk"'), '可用出口列表不再暴露出口名')
checkEqual(
  checkSemantics({ default: 'us', rules: [] }, { exits: ['proxy', 'us'], labels: exitLabels, geo: geoReady }),
  [],
  '映射过的出口不算错误',
)
const unlabelled = checkSemantics(
  { default: 'us', rules: [] },
  { exits: ['proxy'], labels: {}, geo: geoReady },
)
check(unlabelled[0].message.includes('"us"'), '没有映射时诊断退回出口名')

const extRouting = { default: 'proxy', rules: [{ id: 'x', match: { domain: ['ext:custom.dat:tag'] }, out: 'direct' }] }
checkHasCode(
  checkSemantics(extRouting, { exits: ['proxy', 'direct'], geo: { ...geoReady, extFile: () => 'outside' } }),
  'rule/ext-path-escape',
  'ext: 指向数据目录之外被拒',
)
checkHasCode(
  checkSemantics(extRouting, { exits: ['proxy', 'direct'], geo: { ...geoReady, extFile: () => 'missing' } }),
  'rule/ext-file-missing',
  'ext: 文件不存在时警告',
)

const shadow = {
  default: 'proxy',
  rules: [
    { id: 'wide', match: { domain: ['geosite:ads'] }, out: 'block' },
    { id: 'narrow', match: { domain: ['geosite:ads'], port: ['443'] }, out: 'proxy' },
  ],
}
checkHasCode(checkSemantics(shadow, { exits: ['proxy', 'block'], geo: geoReady }), 'rule/unreachable', '被前序规则完全覆盖时警告')

const sameOut = {
  default: 'proxy',
  rules: [
    { id: 'wide', match: { domain: ['geosite:ads'] }, out: 'block' },
    { id: 'narrow', match: { domain: ['geosite:ads'], port: ['443'] }, out: 'block' },
  ],
}
check(
  !checkSemantics(sameOut, { exits: ['proxy', 'block'], geo: geoReady }).some((entry) => entry.code === 'rule/unreachable'),
  '同一个出口的覆盖不算遮蔽',
)

check(matchCovers({ port: ['80', '443'] }, { port: ['80'] }), '字面子集判定为覆盖')
check(!matchCovers({ port: ['80'] }, { port: ['80', '443'] }), '更宽的条件不被覆盖')
check(!matchCovers({ domain: ['geosite:cn'] }, { domain: ['domain:baidu.com'] }), 'geosite 不被判为覆盖具体域名')
check(!matchCovers({}, { port: ['80'] }), '空条件不声明覆盖')

console.log('compile: 失效规则')

const invalidRouting = {
  default: 'proxy',
  rules: [
    { id: 'stale-on', enabled: true, invalid: true, match: { domain: ['domain:stale.example'] }, out: 'gone-node' },
    { id: 'stale-off', enabled: false, invalid: true, match: { domain: ['domain:stale2.example'] }, out: 'gone-node-2' },
  ],
}

const invalidDiagnostics = checkSemantics(invalidRouting, { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady })
checkNoError(invalidDiagnostics, '失效规则的原 out 不存在也不报 error')
checkEqual(
  invalidDiagnostics.filter((entry) => entry.code === 'rule/exit-unknown').length,
  0,
  '失效规则不报 rule/exit-unknown',
)
const invalidWarnings = invalidDiagnostics.filter((entry) => entry.code === 'rule/invalid')
checkEqual(invalidWarnings.length, 2, '每条失效规则各给一条 rule/invalid warning')
check(
  invalidWarnings.every((entry) => entry.severity === 'warning' && entry.ruleId !== undefined),
  '失效诊断是带 ruleId 的 warning',
)
check(
  invalidWarnings[0].path === 'routing.rules[0].out'
    && invalidWarnings[0].message.includes('gone-node')
    && invalidWarnings[0].message.includes('已失效'),
  '失效 warning 指向原 out 并说明出口不可用',
)
checkHasCode(
  checkSemantics(
    { default: 'proxy', rules: [{ id: 'new-bad', match: { domain: ['domain:x.example'] }, out: 'missing-node' }] },
    { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady },
  ),
  'rule/exit-unknown',
  '非失效规则的新未知出口仍报错',
)
checkHasCode(
  checkSemantics({ default: 'missing-node', rules: [] }, { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady }),
  'routing/exit-unknown',
  'default 指向不存在出口仍报错',
)

const coveredByValid = {
  default: 'proxy',
  rules: [
    { id: 'wide', match: { domain: ['domain:ads.example'] }, out: 'block' },
    { id: 'stale-covered', invalid: true, enabled: true, match: { domain: ['domain:ads.example'], port: ['443'] }, out: 'gone' },
  ],
}
check(
  !checkSemantics(coveredByValid, { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady })
    .some((entry) => entry.code === 'rule/unreachable'),
  '失效规则不参与被覆盖判断',
)

const invalidCoversLater = {
  default: 'proxy',
  rules: [
    { id: 'stale-wide', invalid: true, enabled: true, match: { domain: ['domain:ads.example'] }, out: 'gone' },
    { id: 'later', match: { domain: ['domain:ads.example'], port: ['443'] }, out: 'block' },
  ],
}
check(
  !checkSemantics(invalidCoversLater, { exits: ['proxy', 'direct', 'block', 'us'], geo: geoReady })
    .some((entry) => entry.code === 'rule/unreachable'),
  '失效规则不遮蔽后续有效规则',
)

const invalidCompiled = compileRouting({
  default: 'proxy',
  rules: [
    { id: 'live', match: { domain: ['domain:live.example'] }, out: 'direct' },
    { id: 'stale-on', enabled: true, invalid: true, match: { domain: ['domain:stale.example'] }, out: 'gone-node' },
    { id: 'stale-off', enabled: false, invalid: true, match: { domain: ['domain:stale2.example'] }, out: 'gone-node-2' },
    { id: 'off', enabled: false, match: { domain: ['domain:off.example'] }, out: 'block' },
  ],
})
check(
  !invalidCompiled.rules.some((rule) => rule.outboundTag === 'gone-node' || rule.outboundTag === 'gone-node-2'),
  '失效规则即使 enabled:true 也不进编译产物',
)
check(
  invalidCompiled.rules.some((rule) => Array.isArray(rule.domain) && rule.domain.includes('domain:live.example')),
  '有效规则仍参与编译',
)
checkEqual(invalidCompiled.skipped.map((entry) => entry.id), ['stale-on', 'stale-off', 'off'], 'skipped 记录失效与禁用规则')
check(invalidCompiled.skipped[0].reason.includes('invalid'), 'skipped 原因说明 invalid:true')
checkEqual(invalidCompiled.stats.invalid, 2, 'stats.invalid 统计失效规则（含停用的失效规则）')
checkEqual(invalidCompiled.stats.enabled, 1, 'stats.enabled 只统计真正参与编译的规则')
checkEqual(invalidCompiled.stats.disabled, 1, 'stats.disabled 不把失效规则重复计入')

const invalidConfig = buildXrayConfig({
  routing: invalidRouting,
  nodes: [],
  selectedNode: null,
  socksPort: 10808,
  httpPort: 10809,
})
check(
  !invalidConfig.config.routing.rules.some((rule) => rule.outboundTag === 'gone-node'),
  '整份内核配置同样跳过失效规则',
)

console.log('compile: xray 字段映射')

const compiled = compileRouting(
  {
    default: 'proxy',
    rules: [
      { id: 'a', match: { port: ['80', '443', '1000-2000'], network: ['tcp', 'udp'] }, out: 'direct' },
      { id: 'b', match: { domain: ['geosite:cn'], ip: ['10.0.0.0/8'], protocol: ['tls'], source: ['192.168.0.0/16'], inboundTag: ['socks'] }, out: 'us' },
      { id: 'off', enabled: false, match: { port: ['22'] }, out: 'block' },
    ],
  },
  { nodes: [{ server: '1.2.3.4' }, { server: 'example.net' }], inboundTags: ['socks', 'http'] },
)

checkEqual(compiled.rules[0].ip, ['1.2.3.4'], '服务器 IP 注入为第一条直连规则')
checkEqual(compiled.rules[1].domain, ['full:example.net'], '服务器域名注入为 full: 值')
checkEqual(compiled.rules[2].domain, ['domain:push-apple.com.akadns.net', 'domain:push.apple.com'], 'Apple Push 直连规则')
checkEqual(compiled.rules[2].inboundTag, ['socks', 'http'], '注入规则限定在本插件的入站')
checkEqual(compiled.rules[3].port, '80,443,1000-2000', 'port 数组用逗号连接')
checkEqual(compiled.rules[3].network, 'tcp,udp', 'network 数组用逗号连接')
checkEqual(compiled.rules[4].protocol, ['tls'], 'protocol 保持数组')
checkEqual(compiled.rules[4].outboundTag, 'us', 'out 映射成 outboundTag')
checkEqual(compiled.rules[compiled.rules.length - 1], { type: 'field', network: 'tcp,udp', outboundTag: 'proxy' }, '末尾是默认出口规则（带匹配字段，xray 不接受裸 outboundTag）')
checkEqual(compiled.skipped.map((entry) => entry.id), ['off'], '禁用规则不进产物但记录在 skipped')
checkEqual(compiled.stats.enabled, 2, '统计启用的规则数')
check(!compiled.rules.some((rule) => rule.outboundTag === 'block'), '禁用规则没有进产物')

console.log('compile: 整份配置')

const config = buildXrayConfig({
  routing,
  nodes: [
    { id: 'n1', name: 'US', tag: 'us', protocol: 'shadowsocks', server: '1.2.3.4', port: 8388, method: 'aes-128-gcm', password: 'secret', addedAt: 0 },
    { id: 'n2', name: 'HK', tag: 'hk', protocol: 'trojan', server: 'example.net', port: 443, password: 'secret2', addedAt: 0 },
  ],
  selectedNode: 'n1',
  socksPort: 10808,
  httpPort: 10809,
})

checkEqual(config.inboundTags, ['socks', 'http'], '入站 tag')
checkEqual(config.config.inbounds.length, 2, '两个入站')
checkEqual(config.config.inbounds[0].listen, '127.0.0.1', '只监听回环')
checkEqual(config.config.inbounds[0].sniffing.enabled, true, '入站开启嗅探')
checkEqual(config.config.inbounds[0].port, 10808, 'SOCKS 端口')
checkEqual(config.config.routing.domainStrategy, 'IPIfNonMatch', '默认 domainStrategy')
checkEqual(config.config.outbounds.map((entry) => entry.tag), ['us', 'hk', 'proxy', 'direct', 'block'], '出口列表含选中节点别名 proxy')
checkEqual(config.config.outbounds[2].protocol, 'shadowsocks', 'proxy 别名复制选中节点的协议')
checkEqual(config.config.outbounds[3].protocol, 'freedom', 'direct 是 freedom')
checkEqual(config.config.outbounds[4].protocol, 'blackhole', 'block 是 blackhole')
checkEqual(config.warnings, [], '有选中节点时没有警告')
checkEqual(config.config.log, { loglevel: 'warning' }, '默认不写访问日志')
checkEqual(config.proxyLabel, 'US', 'proxy 出口绑定选中节点的展示名')

const withAccess = buildXrayConfig({
  routing,
  nodes: [],
  selectedNode: null,
  socksPort: 10808,
  httpPort: 10809,
  accessLogPath: '/tmp/dsh-proxy-access.log',
})
checkEqual(
  withAccess.config.log,
  { loglevel: 'warning', access: '/tmp/dsh-proxy-access.log' },
  '给了路径就写 log.access，日志级别不变',
)
check(!('api' in withAccess.config), '不给统计 socket 时不生成 api 段')
check(!('stats' in withAccess.config), '不给统计 socket 时不生成 stats 段')

const withStats = buildXrayConfig({
  routing,
  nodes: [],
  selectedNode: null,
  socksPort: 10808,
  httpPort: 10809,
  statsSocketPath: '/tmp/dsh-proxy-stats.sock',
})
checkEqual(
  withStats.config.api,
  { tag: 'api', listen: '/tmp/dsh-proxy-stats.sock', services: ['StatsService'] },
  '给了 socket 就开 StatsService，只监听 Unix socket',
)
checkEqual(withStats.config.stats, {}, '开启 stats 段（计数器需要它）')
checkEqual(
  withStats.config.policy,
  {
    system: {
      statsInboundUplink: true,
      statsInboundDownlink: true,
      statsOutboundUplink: true,
      statsOutboundDownlink: true,
    },
  },
  '入站与出口四个方向都开计数',
)
// 与 `withAccess` 比：两者的节点与选中态相同，差异只应该来自统计三段。
checkEqual(withStats.config.routing, withAccess.config.routing, '开启统计不改变路由规则')
checkEqual(withStats.config.outbounds, withAccess.config.outbounds, '开启统计不改变出口')
checkEqual(withStats.config.inbounds, withAccess.config.inbounds, '开启统计不加入站')

const noNode = buildXrayConfig({ routing, nodes: [], selectedNode: null, socksPort: 1, httpPort: 2 })
check(noNode.warnings.length === 1, '没有选中节点时给出警告')
check(!noNode.config.outbounds.some((entry) => entry.tag === 'proxy'), '没有选中节点时没有 proxy 出口')
checkEqual(noNode.proxyLabel, null, '没有选中节点时 proxyLabel 为 null')

finish('compile')
