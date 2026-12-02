/**
 * 内核吞吐：从 xray 的 StatsService 读入站累计字节，做差分得到当前速率。
 *
 * 数据面仍然是内核，插件只是读计数：
 *
 * - xray 只有在配置了 `api` + `stats` + `policy.system.statsInbound*` 之后才会累加
 *   `inbound>>>socks>>>traffic>>>uplink|downlink` 这类计数器；
 * - 计数器是**单调累计**的字节数，所以速率 = 两次采样的差 / 时间差，插件不做轮询计时以外的
 *   任何推测（内核重启会让计数归零，此时只丢这一轮，不给出负速率）；
 * - 采样通道是同目录下的 Unix domain socket，只在本机可见，不占 TCP 端口，也不出现在
 *   任何监听列表里。协议是 gRPC，但只需要一个固定请求，所以这里手写最小 protobuf 编解码
 *   （见 {@link encodeQueryStats}），不引入 grpc / protobuf 依赖。
 *
 * 边界：只统计经本插件入站的流量；内核没在跑时没有计数器，速率一律为 `null`。
 */

import { connect as http2Connect } from 'node:http2'
import { connect } from 'node:net'

// 格式化与浏览器半部共用一份实现；从这里转出，调用方只 import `stats.ts`。
export { formatRate } from './format.ts'

/** 一次采样的结果：累计字节数。 */
export interface TrafficSample {
  /** 采样时刻（epoch ms）。 */
  time: number
  /** 上行累计字节（客户端 → 内核）。 */
  up: number
  /** 下行累计字节（内核 → 客户端）。 */
  down: number
}

/** 面板与工具看到的速率快照。 */
export interface TrafficRate {
  /** 上行速率（字节/秒）；样本不足时为 null。 */
  up: number | null
  /** 下行速率（字节/秒）；样本不足时为 null。 */
  down: number | null
  /** 本次采样窗口里累计的上行字节。 */
  upTotal: number
  /** 本次采样窗口里累计的下行字节。 */
  downTotal: number
  /** 是否拿到了至少两个样本（决定速率能不能算出来）。 */
  live: boolean
  /** `live: false` 的原因。 */
  reason?: string
  /** 最近一次采样成功的时间；从未成功过时为 null。 */
  sampledAt: number | null
}

/** 采样器的入参。 */
export interface TrafficMeterOptions {
  /** 内核 API 监听的 Unix socket 绝对路径。 */
  socketPath: string
  /** 统计哪些入站的计数；默认 `socks` / `http`。 */
  inboundTags?: readonly string[]
  /** 采样间隔，默认 1000ms。 */
  intervalMs?: number
  /** 速率窗口最多保留几个样本；默认 8 个。 */
  windowSize?: number
  /** 每拿到一个有效样本时回调；用于把增量按天累计。 */
  onSample?: (sample: TrafficSample) => void
  /** 停止采样时回调：计数器即将归零，累计器必须丢弃基线。 */
  onReset?: () => void
}

/** gRPC 请求的服务与方法路径。 */
const QUERY_STATS_PATH = '/xray.app.stats.command.StatsService/QueryStats'

/** 单次 gRPC 调用的超时。 */
const CALL_TIMEOUT_MS = 1500

/** 采样器：周期性读内核计数，差分出速率。 */
export class TrafficMeter {
  private readonly options: TrafficMeterOptions
  private readonly samples: TrafficSample[] = []
  private timer: NodeJS.Timeout | undefined
  private reading = false
  private lastError: string | null = null
  private sampledAt: number | null = null

  /**
   * @param options - socket 路径、入站 tag 与采样节奏。
   */
  constructor(options: TrafficMeterOptions) {
    this.options = options
  }

  /** 采样间隔。 */
  get intervalMs(): number {
    return this.options.intervalMs ?? 1000
  }

  /** 当前速率快照。 */
  rate(): TrafficRate {
    const samples = this.samples
    const latest = samples[samples.length - 1]
    if (latest === undefined) {
      return {
        up: null,
        down: null,
        upTotal: 0,
        downTotal: 0,
        live: false,
        reason: this.lastError ?? '内核尚未给出统计',
        sampledAt: null,
      }
    }
    const first = samples[0]!
    const upTotal = Math.max(0, latest.up - first.up)
    const downTotal = Math.max(0, latest.down - first.down)
    const previous = samples[samples.length - 2]
    if (previous === undefined) {
      return {
        up: null,
        down: null,
        upTotal,
        downTotal,
        live: false,
        reason: '还需要一次采样',
        sampledAt: this.sampledAt,
      }
    }
    const seconds = (latest.time - previous.time) / 1000
    // 内核重启会让计数归零：这一轮两个方向都按 0 处理，而不是报一个负速率。
    const up = latest.up >= previous.up && seconds > 0 ? (latest.up - previous.up) / seconds : 0
    const down = latest.down >= previous.down && seconds > 0 ? (latest.down - previous.down) / seconds : 0
    return {
      up,
      down,
      upTotal,
      downTotal,
      live: true,
      ...(this.lastError === null ? {} : { reason: this.lastError }),
      sampledAt: this.sampledAt,
    }
  }

  /** 开始采样；重复调用是空操作。第一次采样立即进行。 */
  start(): void {
    if (this.timer !== undefined) return
    void this.sampleOnce()
    this.timer = setInterval(() => {
      void this.sampleOnce()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  /** 停止采样并清空样本：内核停了，旧计数没有继续比较的意义。 */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.samples.length = 0
    this.lastError = null
    this.sampledAt = null
    // 先通知累计器：内核这一轮已经结束，下一份样本必须重新定基线。
    this.options.onReset?.()
  }

  /**
   * 采样一次；失败只记原因，不抛错 —— 定时器里的异常会冒到宿主进程。
   * @returns 是否拿到了新样本。
   */
  async sampleOnce(): Promise<boolean> {
    if (this.reading) return false
    this.reading = true
    try {
      const counters = await queryInboundTraffic(this.options.socketPath, this.options.inboundTags ?? ['socks', 'http'])
      const sample: TrafficSample = { time: Date.now(), up: counters.up, down: counters.down }
      const windowSize = this.options.windowSize ?? 8
      this.samples.push(sample)
      if (this.samples.length > windowSize) this.samples.splice(0, this.samples.length - windowSize)
      this.lastError = null
      this.sampledAt = sample.time
      this.options.onSample?.(sample)
      return true
    } catch (error) {
      this.lastError = (error as Error).message
      return false
    } finally {
      this.reading = false
    }
  }
}

/* --------------------------------------------------------------- gRPC / protobuf */

/**
 * 把无符号整数编成 protobuf varint。
 * @param value - 非负整数。
 * @returns 编码后的字节。
 */
function varint(value: number): Buffer {
  const bytes: number[] = []
  let rest = value
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 128)
  }
  bytes.push(rest)
  return Buffer.from(bytes)
}

/**
 * 编码一个 `bytes` / `string` 字段（wire type 2）。
 * @param field - 字段号。
 * @param payload - 字段内容。
 * @returns 编码后的字节。
 */
function lengthDelimited(field: number, payload: Buffer): Buffer {
  return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload])
}

/**
 * 编码 `QueryStatsRequest { string pattern = 1; bool reset = 2; }`。
 *
 * 这里不按出口过滤：入站 tag 的形态是 `inbound>>>socks>>>traffic>>>uplink`，
 * 用 `inbound>>>` 前缀一次取回所有入站，再在本地按 tag 匹配。
 * @returns gRPC 单条消息（含 5 字节长度前缀）。
 */
export function encodeQueryStats(): Buffer {
  const body = lengthDelimited(1, Buffer.from('inbound>>>', 'utf8'))
  const header = Buffer.alloc(5)
  header.writeUInt8(0, 0)
  header.writeUInt32BE(body.length, 1)
  return Buffer.concat([header, body])
}

/**
 * 从 `"inbound>>>socks>>>traffic>>>uplink"` 里取 tag 与方向。
 * @param name - 计数器名。
 * @returns tag 与方向；形态不对时返回 undefined。
 */
export function parseCounterName(name: string): { tag: string; direction: 'uplink' | 'downlink' } | undefined {
  const parts = name.split('>>>')
  if (parts.length !== 4) return undefined
  if (parts[0] !== 'inbound') return undefined
  if (parts[2] !== 'traffic') return undefined
  const direction = parts[3]
  if (direction !== 'uplink' && direction !== 'downlink') return undefined
  return { tag: parts[1]!, direction }
}

/**
 * 解一条 `Stat { string name = 1; int64 value = 2; }`。
 * @param buffer - 字段内容。
 * @returns 名字与数值；缺失字段按 protobuf 默认值处理。
 */
function decodeStat(buffer: Buffer): { name: string; value: number } {
  let offset = 0
  let name = ''
  let value = 0
  while (offset < buffer.length) {
    const tag = buffer[offset]!
    offset += 1
    const field = tag >> 3
    const type = tag & 0x07
    if (type === 2) {
      let length = 0
      let shift = 0
      for (;;) {
        const byte = buffer[offset]!
        offset += 1
        length += (byte & 0x7f) * 2 ** shift
        shift += 7
        if ((byte & 0x80) === 0) break
      }
      const payload = buffer.subarray(offset, offset + length)
      offset += length
      if (field === 1) name = payload.toString('utf8')
    } else if (type === 0) {
      let number = 0
      let shift = 0
      for (;;) {
        const byte = buffer[offset]!
        offset += 1
        number += (byte & 0x7f) * 2 ** shift
        shift += 7
        if ((byte & 0x80) === 0) break
      }
      if (field === 2) value = number
    } else {
      // 本协议里没有别的 wire type；遇到未知就放弃这一条，交给调用方当解析失败。
      break
    }
  }
  return { name, value }
}

/**
 * 解 `QueryStatsResponse`：外层是一串 `repeated Stat stat = 1`。
 * @param buffer - 一条完整的 gRPC 消息体（已去掉长度前缀）。
 * @returns 全部计数。
 */
export function decodeQueryStats(buffer: Buffer): { name: string; value: number }[] {
  const stats: { name: string; value: number }[] = []
  let offset = 0
  while (offset < buffer.length) {
    const tag = buffer[offset]!
    offset += 1
    const field = tag >> 3
    const type = tag & 0x07
    if (type !== 2) break
    let length = 0
    let shift = 0
    for (;;) {
      const byte = buffer[offset]!
      offset += 1
      length += (byte & 0x7f) * 2 ** shift
      shift += 7
      if ((byte & 0x80) === 0) break
    }
    const payload = buffer.subarray(offset, offset + length)
    offset += length
    if (field === 1) stats.push(decodeStat(payload))
  }
  return stats
}

/**
 * 把 gRPC 响应体切成消息：每条前面是 1 字节压缩标记 + 4 字节大端长度。
 * @param body - 整个响应体。
 * @returns 每条消息的负载。
 */
function framesOf(body: Buffer): Buffer[] {
  const messages: Buffer[] = []
  let offset = 0
  while (offset + 5 <= body.length) {
    const flag = body.readUInt8(offset)
    const length = body.readUInt32BE(offset + 1)
    const start = offset + 5
    const end = start + length
    if (end > body.length) break
    // 压缩标记非 0 表示负载被压缩；StatsService 不压缩，遇到就跳过这条。
    if (flag === 0) messages.push(body.subarray(start, end))
    offset = end
  }
  return messages
}

/**
 * 走 Unix socket 的 HTTP/2 发一次 `QueryStats`。
 *
 * gRPC 状态放在 trailers 上：`:status` 是 200 而 `grpc-status` 非 0 仍然是失败，
 * 所以两个都要看。
 * @param socketPath - 内核 API 监听路径。
 * @param requestBody - 已编码的 gRPC 消息。
 * @returns 响应体与 trailer。
 */
function callQueryStats(socketPath: string, requestBody: Buffer): Promise<{ body: Buffer; grpcStatus: string; grpcMessage: string }> {
  return new Promise((resolve, reject) => {
    // gRPC 走 HTTP/2；内核 API 只监听一个 Unix socket，所以会话由本地 socket 承载。
    const socket = connect(socketPath)
    const client = http2Connect('http://localhost', { createConnection: () => socket })
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`采样超时（${CALL_TIMEOUT_MS}ms）`))
    }, CALL_TIMEOUT_MS)
    timer.unref?.()
    const finish = (error: Error | null, value?: { body: Buffer; grpcStatus: string; grpcMessage: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      client.close()
      socket.destroy()
      if (error !== null) reject(error)
      else resolve(value!)
    }

    client.once('connect', () => {
      const session = client.request({
        ':method': 'POST',
        ':path': QUERY_STATS_PATH,
        'content-type': 'application/grpc',
        te: 'trailers',
      })
      const chunks: Buffer[] = []
      let grpcStatus = ''
      let grpcMessage = ''
      session.on('trailers', (trailers) => {
        grpcStatus = String(trailers['grpc-status'] ?? '')
        grpcMessage = String(trailers['grpc-message'] ?? '')
      })
      session.on('response', (headers) => {
        if (headers[':status'] !== 200) {
          finish(new Error(`内核 API 返回 HTTP ${String(headers[':status'])}`))
        }
      })
      session.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
      })
      session.on('error', (error) => {
        finish(error)
      })
      session.on('end', () => {
        finish(null, { body: Buffer.concat(chunks), grpcStatus, grpcMessage })
      })
      session.end(requestBody)
    })
    client.once('error', (error) => {
      finish(error)
    })
    socket.once('error', (error) => {
      finish(error)
    })
  })
}

/**
 * 读一次内核入站累计字节。
 * @param socketPath - 内核 API 监听路径。
 * @param tags - 统计哪些入站 tag。
 * @returns 两个方向的累计字节；同名计数器出现多次时累加。
 * @throws socket 不存在、内核不认这个 API、或响应无法解析。
 */
export async function queryInboundTraffic(
  socketPath: string,
  tags: readonly string[],
): Promise<{ up: number; down: number }> {
  const response = await callQueryStats(socketPath, encodeQueryStats())
  if (response.grpcStatus !== '' && response.grpcStatus !== '0') {
    throw new Error(`内核拒绝统计请求：grpc-status ${response.grpcStatus}${response.grpcMessage === '' ? '' : `（${response.grpcMessage}）`}`)
  }
  const wanted = new Set(tags)
  let up = 0
  let down = 0
  for (const message of framesOf(response.body)) {
    for (const stat of decodeQueryStats(message)) {
      const parsed = parseCounterName(stat.name)
      if (parsed === undefined || !wanted.has(parsed.tag)) continue
      if (parsed.direction === 'uplink') up += stat.value
      else down += stat.value
    }
  }
  return { up, down }
}
