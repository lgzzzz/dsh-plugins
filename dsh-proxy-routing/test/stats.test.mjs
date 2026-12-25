/**
 * 吞吐采样的纯逻辑测试：计数器名解析、gRPC / protobuf 编解码、速率差分与格式化。
 *
 * 不连内核、不开 socket；真实内核的链路见 `e2e.test.mjs` 的「网速」一节。
 */

import { formatBytes, formatRate } from '../src/format.ts'
import { encodeQueryStats, decodeQueryStats, parseCounterName, TrafficMeter } from '../src/stats.ts'
import { check, checkEqual, finish } from './helpers.mjs'

/* --------------------------------------------------------------- 计数器名 */

console.log('stats: 计数器名')

checkEqual(
  parseCounterName('inbound>>>socks>>>traffic>>>uplink'),
  { tag: 'socks', direction: 'uplink' },
  '解析入站上行计数',
)
checkEqual(
  parseCounterName('inbound>>>http>>>traffic>>>downlink'),
  { tag: 'http', direction: 'downlink' },
  '解析入站下行计数',
)
checkEqual(parseCounterName('outbound>>>direct>>>traffic>>>uplink'), undefined, '出口计数不参与入站吞吐')
checkEqual(parseCounterName('inbound>>>socks>>>traffic'), undefined, '缺方向时不可解析')
checkEqual(parseCounterName('user>>>a@b>>>traffic>>>uplink'), undefined, '用户计数不参与入站吞吐')

/* --------------------------------------------------------------- 编解码 */

console.log('stats: 编解码')

const request = encodeQueryStats()
checkEqual(request.readUInt8(0), 0, 'gRPC 消息不带压缩标记')
checkEqual(request.readUInt32BE(1), request.length - 5, '长度前缀与负载一致')
// `QueryStatsRequest.pattern = "inbound>>>"`：字段 1、wire type 2、长度 10。
checkEqual(request.subarray(5).toString('hex'), '0a0a696e626f756e643e3e3e', '请求按 protobuf 编码成 pattern="inbound>>>"')

/** 手工造一个 `QueryStatsResponse`：两层 repeated Stat。 */
function encodeStat(name, value) {
  const nameBytes = Buffer.from(name, 'utf8')
  const nameField = Buffer.concat([Buffer.from([0x0a]), Buffer.from([nameBytes.length]), nameBytes])
  const valueBytes = []
  let rest = value
  do {
    const byte = rest & 0x7f
    rest = Math.floor(rest / 128)
    valueBytes.push(rest > 0 ? byte | 0x80 : byte)
  } while (rest > 0)
  const valueField = Buffer.concat([Buffer.from([0x10]), Buffer.from(valueBytes)])
  const stat = Buffer.concat([nameField, valueField])
  return Buffer.concat([Buffer.from([0x0a]), Buffer.from([stat.length]), stat])
}

const decoded = decodeQueryStats(
  Buffer.concat([
    encodeStat('inbound>>>socks>>>traffic>>>uplink', 1234),
    encodeStat('inbound>>>socks>>>traffic>>>downlink', 5678),
  ]),
)
checkEqual(decoded.length, 2, '解出两条计数')
checkEqual(decoded[0], { name: 'inbound>>>socks>>>traffic>>>uplink', value: 1234 }, '第一条的名字与数值')
checkEqual(decoded[1], { name: 'inbound>>>socks>>>traffic>>>downlink', value: 5678 }, '第二条的名字与数值')

const big = decodeQueryStats(encodeStat('inbound>>>http>>>traffic>>>downlink', 5_000_000_000))
checkEqual(big[0]?.value, 5_000_000_000, '超过 32 位的计数按多字节 varint 解出')

/* --------------------------------------------------------------- 速率差分 */

console.log('stats: 速率差分')

/** 造一个只喂样本、不碰 socket 的采样器。 */
function meterWithSamples(samples) {
  const meter = new TrafficMeter({ socketPath: '/nonexistent.sock' })
  const internal = meter
  for (const sample of samples) internal.samples.push(sample)
  return meter
}

const empty = new TrafficMeter({ socketPath: '/nonexistent.sock' })
checkEqual(empty.rate().live, false, '没有样本时不是 live')
checkEqual(empty.rate().up, null, '没有样本时没有速率')
check(empty.rate().reason.length > 0, '没有样本时给出原因')

const one = meterWithSamples([{ time: 1000, up: 100, down: 200 }])
checkEqual(one.rate().live, false, '只有一个样本时还算不出速率')
checkEqual(one.rate().up, null, '只有一个样本时速率为 null')
checkEqual(one.rate().upTotal, 0, '单个样本的累计量为 0')

const two = meterWithSamples([
  { time: 1000, up: 100, down: 1000 },
  { time: 3000, up: 1100, down: 5000 },
])
checkEqual(two.rate().live, true, '两个样本后是 live')
checkEqual(two.rate().up, 500, '上行速率 = 1000 字节 / 2 秒')
checkEqual(two.rate().down, 2000, '下行速率 = 4000 字节 / 2 秒')
checkEqual(two.rate().upTotal, 1000, '窗口内上行累计')
checkEqual(two.rate().downTotal, 4000, '窗口内下行累计')

const reset = meterWithSamples([
  { time: 1000, up: 5000, down: 9000 },
  { time: 2000, up: 5000, down: 9000 },
  // 内核重启：计数归零。这一轮按 0 处理，不报负速率。
  { time: 3000, up: 10, down: 20 },
])
checkEqual(reset.rate().up, 0, '计数回退时上行记为 0')
checkEqual(reset.rate().down, 0, '计数回退时下行记为 0')

/* --------------------------------------------------------------- 格式化 */

console.log('stats: 格式化')

checkEqual(formatRate(null), '—', 'null 显示破折号')
checkEqual(formatRate(0), '0 B/s', '0 字节')
checkEqual(formatRate(999), '999 B/s', '不足 1 KB')
checkEqual(formatRate(1024), '1.0 KB/s', '刚好 1 KB')
checkEqual(formatRate(1536), '1.5 KB/s', '小数一位')
checkEqual(formatRate(1024 * 1024), '1.0 MB/s', '1 MB')
checkEqual(formatRate(1024 * 1024 * 1024), '1.0 GB/s', '1 GB')
checkEqual(formatRate(Number.NaN), '—', 'NaN 显示破折号')

checkEqual(formatBytes(0), '0 B', '累计 0 字节')
checkEqual(formatBytes(1536), '1.5 KB', '累计按字节单位换算')
checkEqual(formatBytes(null), '—', '没有累计读数时显示破折号')
checkEqual(formatRate(-5), '0 B/s', '负数按 0 处理')

finish('stats')
