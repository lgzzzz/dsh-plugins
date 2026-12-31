/**
 * 节点可用性与延迟探测：一次探测启动一个临时 xray，每个节点一个本地 HTTP 入站，
 * 经对应出口真实请求测试网址；收到 2xx/3xx 响应头即判可用。
 *
 * 临时配置写到 `<dataDir>/probe.generated.json`（0600，用完即删），含节点凭据，
 * 绝不进日志或工具输出；不改动正在运行的主内核、规则与访问日志。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect as netConnect, isIP, type Server, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { probePort } from './core.ts'
import { nodeLabel, outboundForNode, type ProxyNode } from './nodes.ts'
import { abortError, isAborted } from './util.ts'

/** 一个节点的探测结果。 */
export interface LatencyResult {
  nodeId: string
  /** 出口名，也就是规则里 `out` 的取值。 */
  tag: string
  /** 展示用的名字；为空时退回 tag。 */
  name: string
  ok: boolean
  ms?: number
  error?: string
}

/** 单个节点的探测超时（毫秒）：5 秒内未收到响应头即判失败。 */
export const LATENCY_TIMEOUT_MS = 5_000

/** 临时 xray 启动等待上限（毫秒）：不计入节点延迟，所有节点探测前完成。 */
export const PROBE_START_TIMEOUT_MS = 5_000

/** 临时探测配置的文件名（位于 dataDir 下）。 */
export const PROBE_CONFIG_FILENAME = 'probe.generated.json'

/** 测试用的信任 CA 覆盖；生产不传，走 Node 默认 CA 校验证书。 */
export type ProbeTlsCa = string | Buffer | Array<string | Buffer>

/** 一次探测的输入。 */
export interface ProbeOptions {
  nodes: ProxyNode[]
  /** 经节点请求的测试网址（http/https 绝对 URL）。 */
  url: string
  ctx: Context
  dataDir: string
  resolveBinary: (signal?: AbortSignal) => Promise<{ path: string | null; error?: string }>
  signal?: AbortSignal
  /** 单节点超时；默认 {@link LATENCY_TIMEOUT_MS}。 */
  timeoutMs?: number
  /** 临时 xray 启动等待上限；默认 {@link PROBE_START_TIMEOUT_MS}。 */
  startTimeoutMs?: number
  /** 不要把主内核占用的端口分给临时入站。 */
  reservedPorts?: number[]
  /** 仅测试使用：覆盖 TLS 信任 CA。 */
  ca?: ProbeTlsCa
}

/** 探测生成的配置与节点映射。 */
export interface ProbeConfig {
  config: Record<string, unknown>
  entries: { node: ProxyNode; inboundTag: string; outboundTag: string; port: number }[]
}

/**
 * 生成临时 xray 配置：每个节点一个 127.0.0.1 上的 HTTP 入站与独立出口，
 * 路由按 inboundTag 把每个入站固定到对应节点出口。
 * @param nodes - 要探测的节点。
 * @param ports - 与 nodes 一一对应的本地回环端口。
 */
export function buildProbeConfig(nodes: ProxyNode[], ports: number[]): ProbeConfig {
  if (nodes.length !== ports.length) throw new Error('节点数与端口数不一致')
  const inbounds: Record<string, unknown>[] = []
  const outbounds: Record<string, unknown>[] = []
  const rules: Record<string, unknown>[] = []
  const entries: ProbeConfig['entries'] = []
  nodes.forEach((node, index) => {
    const inboundTag = `probe-in-${index}`
    const outboundTag = `probe-out-${index}`
    const port = ports[index] ?? 0
    inbounds.push({
      tag: inboundTag,
      listen: '127.0.0.1',
      port,
      protocol: 'http',
      settings: { allowTransparent: false },
    })
    outbounds.push(outboundForNode(node, outboundTag))
    rules.push({ type: 'field', inboundTag: [inboundTag], outboundTag })
    entries.push({ node, inboundTag, outboundTag, port })
  })
  return {
    config: {
      log: { loglevel: 'warning' },
      inbounds,
      outbounds,
      routing: { domainStrategy: 'AsIs', rules },
    },
    entries,
  }
}

/* ------------------------------------------------------------------ 并发保护 */

interface ProbeWaiter {
  grant: () => void
  abort: (error: Error) => void
}

interface ProbeSlot {
  busy: boolean
  waiters: ProbeWaiter[]
}

/** 同一个临时配置文件同时只能被一次探测使用；后到者按 AbortSignal 排队或取消。 */
const probeSlots = new Map<string, ProbeSlot>()

function acquireSlot(key: string, signal?: AbortSignal): Promise<() => void> {
  if (isAborted(signal)) return Promise.reject(abortError(signal!))
  let slot = probeSlots.get(key)
  if (slot === undefined) {
    slot = { busy: false, waiters: [] }
    probeSlots.set(key, slot)
  }
  const current = slot
  if (!current.busy) {
    current.busy = true
    return Promise.resolve(releaseFor(key, current))
  }
  return new Promise((resolve, reject) => {
    const waiter: ProbeWaiter = {
      grant: () => {
        cleanup()
        resolve(releaseFor(key, current))
      },
      abort: (error) => {
        cleanup()
        reject(error)
      },
    }
    const onAbort = () => {
      const index = current.waiters.indexOf(waiter)
      if (index !== -1) current.waiters.splice(index, 1)
      if (!current.busy && current.waiters.length === 0 && probeSlots.get(key) === current) probeSlots.delete(key)
      waiter.abort(abortError(signal!))
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
    current.waiters.push(waiter)
  })
}

function releaseFor(key: string, slot: ProbeSlot): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    const next = slot.waiters.shift()
    if (next !== undefined) {
      next.grant()
      return
    }
    slot.busy = false
    if (probeSlots.get(key) === slot) probeSlots.delete(key)
  }
}

/* ------------------------------------------------------------------ 小工具 */

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (isAborted(signal)) {
      resolve()
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 从节点字段里收集需要从任何诊断文本中抹掉的凭据。 */
function secretsOf(nodes: ProxyNode[]): string[] {
  const secrets = new Set<string>()
  for (const node of nodes) {
    for (const value of [node.password, node.uuid, node.tls?.publicKey, node.tls?.shortId]) {
      if (typeof value === 'string' && value !== '') secrets.add(value)
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

/** 抹掉凭据、折叠空白并截断，避免把配置内容带进结果或日志。 */
function sanitizeText(text: string, secrets: string[]): string {
  let value = text
  for (const secret of secrets) value = value.split(secret).join('***')
  value = value.replace(/\s+/g, ' ').trim()
  return value.length > 160 ? `${value.slice(0, 160)}…` : value
}

function errorCode(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code
  if (typeof code === 'string' && code !== '') return code
  const text = String(error.message ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return '未知错误'
  return text.length > 100 ? `${text.slice(0, 100)}…` : text
}

/** 在回环上取一批互不相同且不在保留列表里的空闲端口（全部分配完再释放）。 */
async function allocatePorts(count: number, reserved: ReadonlySet<number>): Promise<number[]> {
  const servers: Server[] = []
  const ports: number[] = []
  const listenOne = (): Promise<number> =>
    new Promise((resolvePort, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        servers.push(server)
        const address = server.address()
        if (typeof address === 'object' && address !== null) resolvePort(address.port)
        else reject(new Error('没有分配到本地端口'))
      })
    })
  try {
    let attempts = 0
    while (ports.length < count) {
      attempts += 1
      if (attempts > count * 8 + 32) throw new Error('找不到足够的空闲端口')
      const port = await listenOne()
      if (reserved.has(port) || ports.includes(port)) continue
      ports.push(port)
    }
    return ports
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))))
  }
}

/* ------------------------------------------------------------------ 请求解析 */

interface ProbeTarget {
  isHttps: boolean
  /** 目的主机（IPv6 去掉方括号），TLS 校验与连接用。 */
  host: string
  /** Host 头（保留端口写法）。 */
  hostHeader: string
  /** CONNECT 请求的 authority。 */
  authority: string
  /** 隧道内 HTTP 请求的 origin-form 目标。 */
  requestTarget: string
  /** 明文 HTTP 代理请求的 absolute-form 目标。 */
  absoluteTarget: string
}

function parseTarget(raw: string): ProbeTarget | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.hostname === '') return null
  const isHttps = url.protocol === 'https:'
  const port = url.port !== '' ? Number(url.port) : isHttps ? 443 : 80
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const hostHeader = url.host
  const authority = url.port !== '' ? `${url.hostname}:${url.port}` : `${url.hostname}:${port}`
  const requestTarget = `${url.pathname}${url.search}`
  return {
    isHttps,
    host,
    hostHeader,
    authority,
    requestTarget,
    absoluteTarget: `${url.protocol}//${hostHeader}${requestTarget}`,
  }
}

const MAX_HEADER_BYTES = 64 * 1024

/** 从响应缓冲里解析状态行；响应头尚未收全时返回 undefined。 */
function parseResponseHead(text: string): { done: false } | { done: true; status?: number; error?: string } {
  if (text.length > MAX_HEADER_BYTES) return { done: true, error: 'HTTP 响应头过大' }
  const end = text.indexOf('\r\n\r\n')
  if (end === -1) return { done: false }
  const lineEnd = text.indexOf('\r\n')
  const firstLine = lineEnd === -1 ? text : text.slice(0, lineEnd)
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/.exec(firstLine)
  if (match === null) return { done: true, error: 'HTTP 响应无法解析' }
  return { done: true, status: Number(match[1]) }
}

interface ProbeOneOptions {
  proxyPort: number
  target: ProbeTarget
  timeoutMs: number
  signal?: AbortSignal
  ca?: ProbeTlsCa
}

/** 经本地临时入站请求一次测试网址；成功/失败都落到结果里，只有取消时 reject。 */
function probeOne(node: ProxyNode, options: ProbeOneOptions): Promise<LatencyResult> {
  const { proxyPort, target, timeoutMs, signal } = options
  if (isAborted(signal)) return Promise.reject(abortError(signal!))
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const base = { nodeId: node.id, tag: node.tag, name: nodeLabel(node) }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let head = ''
    let phase: 'connect' | 'connect-response' | 'tls' | 'request' = 'connect'
    const sockets: Array<{ destroy(): void }> = []

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {
          // 销毁失败不影响结果。
        }
      }
    }
    const finish = (result: LatencyResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const fail = (error: string) => finish({ ...base, ok: false, error })
    const succeed = () => finish({ ...base, ok: true, ms: Math.max(0, Date.now() - startedAt) })
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => fail(`超时（${timeoutMs}ms）`), timeoutMs)

    const handleHttpHead = (status: number) => {
      if (status >= 200 && status < 400) succeed()
      else fail(`HTTP ${status}`)
    }

    const onTlsData = (chunk: Buffer) => {
      if (settled) return
      head += chunk.toString('latin1')
      const parsed = parseResponseHead(head)
      if (!parsed.done) return
      if (parsed.status === undefined) {
        fail(parsed.error ?? 'HTTP 响应无法解析')
        return
      }
      handleHttpHead(parsed.status)
    }

    const startTunnel = (rawSocket: Socket) => {
      rawSocket.removeListener('data', onRawData)
      rawSocket.pause()
      phase = 'tls'
      head = ''
      let tlsSocket: TLSSocket
      try {
        tlsSocket = tlsConnect({
          socket: rawSocket,
          host: target.host,
          ...(isIP(target.host) ? {} : { servername: target.host }),
          ...(options.ca === undefined ? {} : { ca: options.ca }),
        })
      } catch (error) {
        fail(`连接失败：TLS 握手失败（${errorCode(error as Error)}）`)
        return
      }
      sockets.push(tlsSocket)
      tlsSocket.on('error', (error: Error) => {
        if (settled) return
        if (phase === 'tls') fail(`连接失败：TLS 握手失败（${errorCode(error)}）`)
        else fail(`连接失败：${errorCode(error)}`)
      })
      tlsSocket.on('close', () => {
        if (settled) return
        fail(phase === 'tls' ? '连接失败：TLS 握手失败（连接被关闭）' : '连接失败：连接被关闭')
      })
      tlsSocket.once('secureConnect', () => {
        if (settled) return
        phase = 'request'
        head = ''
        tlsSocket.on('data', onTlsData)
        tlsSocket.write(
          `GET ${target.requestTarget} HTTP/1.1\r\nHost: ${target.hostHeader}\r\nUser-Agent: dsh-proxy-routing\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
        )
      })
    }

    const onRawData = (chunk: Buffer) => {
      if (settled) return
      if (phase !== 'connect-response' && phase !== 'request') return
      head += chunk.toString('latin1')
      const parsed = parseResponseHead(head)
      if (!parsed.done) return
      if (parsed.status === undefined) {
        fail(parsed.error ?? 'HTTP 响应无法解析')
        return
      }
      if (phase === 'connect-response') {
        if (parsed.status < 200 || parsed.status >= 300) {
          fail(`代理 CONNECT 返回 HTTP ${parsed.status}`)
          return
        }
        startTunnel(socket)
        return
      }
      handleHttpHead(parsed.status)
    }

    const socket = netConnect({ host: '127.0.0.1', port: proxyPort })
    sockets.push(socket)
    socket.setNoDelay(true)
    socket.on('error', (error: Error) => {
      if (settled) return
      fail(`连接失败：${errorCode(error)}`)
    })
    socket.on('close', () => {
      if (settled || phase === 'tls') return
      fail('连接失败：连接被关闭')
    })
    socket.once('connect', () => {
      if (settled) return
      if (!target.isHttps) {
        phase = 'request'
        socket.write(
          `GET ${target.absoluteTarget} HTTP/1.1\r\nHost: ${target.hostHeader}\r\nUser-Agent: dsh-proxy-routing\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
        )
        return
      }
      phase = 'connect-response'
      socket.write(
        `CONNECT ${target.authority} HTTP/1.1\r\nHost: ${target.authority}\r\nUser-Agent: dsh-proxy-routing\r\n\r\n`,
      )
    })
    socket.on('data', onRawData)
  })
}

/* ------------------------------------------------------------------ 批量探测 */

function failureResults(nodes: ProxyNode[], error: string): LatencyResult[] {
  return nodes.map((node) => ({ nodeId: node.id, tag: node.tag, name: nodeLabel(node), ok: false, error }))
}

/**
 * 并发探测一批节点：启动一个临时 xray，等全部入站就绪后经每个入站请求测试网址。
 * 缺少 xray、写配置失败、进程启动失败/超时都按逐节点失败返回，不抛错；
 * 只有外部取消才按取消原因 reject。
 */
export async function probeNodes(options: ProbeOptions): Promise<{ results: LatencyResult[]; url: string }> {
  const { nodes, url, ctx, dataDir, resolveBinary, signal } = options
  if (isAborted(signal)) throw abortError(signal!)
  if (nodes.length === 0) return { results: [], url }
  const target = parseTarget(url)
  if (target === null) return { results: failureResults(nodes, '测试网址无效'), url }
  const timeoutMs = options.timeoutMs ?? LATENCY_TIMEOUT_MS
  const startTimeoutMs = options.startTimeoutMs ?? PROBE_START_TIMEOUT_MS
  const dir = resolve(dataDir)
  const configPath = join(dir, PROBE_CONFIG_FILENAME)
  const release = await acquireSlot(configPath, signal)
  const secrets = secretsOf(nodes)
  let handle: SubprocessHandle | undefined
  let wroteConfig = false
  try {
    if (isAborted(signal)) throw abortError(signal!)
    let binary: string | null
    try {
      binary = (await resolveBinary(signal)).path
    } catch (error) {
      if (isAborted(signal)) throw abortError(signal!)
      return { results: failureResults(nodes, `缺少 xray：${sanitizeText((error as Error).message, secrets)}`), url }
    }
    if (isAborted(signal)) throw abortError(signal!)
    if (binary === null) return { results: failureResults(nodes, '缺少 xray'), url }
    if (ctx.subprocess === undefined) return { results: failureResults(nodes, '缺少 xray'), url }

    let ports: number[]
    try {
      ports = await allocatePorts(nodes.length, new Set(options.reservedPorts ?? []))
    } catch {
      return { results: failureResults(nodes, '分配探测端口失败'), url }
    }
    if (isAborted(signal)) throw abortError(signal!)

    const built = buildProbeConfig(nodes, ports)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(configPath, `${JSON.stringify(built.config)}\n`, { mode: 0o600 })
      chmodSync(configPath, 0o600)
      wroteConfig = true
    } catch (error) {
      return { results: failureResults(nodes, `写探测配置失败：${sanitizeText((error as Error).message, secrets)}`), url }
    }
    if (isAborted(signal)) throw abortError(signal!)

    let exitState: { exited: boolean; outcome: SubprocessOutcome | null; error: string | null } = {
      exited: false,
      outcome: null,
      error: null,
    }
    try {
      handle = ctx.subprocess.spawn({
        argv: [binary, '-config', configPath],
        cwd: dir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_HEADER_BYTES }, stderr: { maxBytes: MAX_HEADER_BYTES } },
        graceMs: 2_000,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (isAborted(signal)) throw abortError(signal!)
      return { results: failureResults(nodes, `探测进程启动失败：${sanitizeText((error as Error).message, secrets)}`), url }
    }
    const currentHandle = handle
    void currentHandle.done.then(
      (outcome) => {
        exitState = { exited: true, outcome, error: null }
      },
      (error: unknown) => {
        exitState = { exited: true, outcome: null, error: error instanceof Error ? error.message : String(error) }
      },
    )

    const failureReason = (): string => {
      if (exitState.error !== null) return `探测进程启动失败：${sanitizeText(exitState.error, secrets)}`
      const outcome = exitState.outcome
      const exitText = outcome === null
        ? ''
        : outcome.exitCode !== null
          ? `退出码 ${outcome.exitCode}`
          : `信号 ${outcome.signal ?? '未知'}`
      const raw = currentHandle.collected.stderr?.readFrom(0).text ?? (currentHandle.collected.stdout?.readFrom(0).text ?? '')
      const detail = sanitizeText(raw, secrets)
      // 不把临时配置带进结果：若错误输出里出现被抹掉的凭据（***）或配置 JSON 结构，只给退出码。
      const safeDetail = detail !== '' && !detail.includes('***') && !/[{}]/.test(detail) && !detail.includes('"inbounds"')
      if (safeDetail) return `探测进程启动失败：${exitText === '' ? detail : `${exitText}（${detail}）`}`
      return exitText === '' ? '探测进程启动失败' : `探测进程启动失败：${exitText}`
    }

    // 等临时 xray 的全部入站端口就绪；进程提前退出则立刻收尾。
    const ready = await (async (): Promise<boolean | 'timeout'> => {
      const deadline = Date.now() + startTimeoutMs
      let pending = ports.slice()
      while (true) {
        if (isAborted(signal)) throw abortError(signal!)
        if (exitState.exited) return false
        const checks = await Promise.all(pending.map(async (port) => ({ port, ok: await probePort(port, 250, signal) })))
        if (isAborted(signal)) throw abortError(signal!)
        pending = checks.filter((entry) => !entry.ok).map((entry) => entry.port)
        if (pending.length === 0) return true
        if (exitState.exited) return false
        const remaining = deadline - Date.now()
        if (remaining <= 0) return 'timeout'
        await sleep(Math.min(60, remaining), signal)
      }
    })()
    if (isAborted(signal)) throw abortError(signal!)
    if (ready !== true) {
      const reason = ready === 'timeout' ? '探测进程启动超时' : failureReason()
      return { results: failureResults(nodes, reason), url }
    }

    const results = await Promise.all(
      built.entries.map((entry) =>
        probeOne(entry.node, {
          proxyPort: entry.port,
          target,
          timeoutMs,
          ...(signal === undefined ? {} : { signal }),
          ...(options.ca === undefined ? {} : { ca: options.ca }),
        }),
      ),
    )
    return { results, url }
  } finally {
    if (handle !== undefined) {
      try {
        handle.terminate()
      } catch {
        // 终止失败不影响结果；下面仍会清理配置文件。
      }
      if (isAborted(signal)) {
        // 取消要立刻返回：终止信号已发出，退出等待放到后台。
        void handle.waitForExit(AbortSignal.timeout(1_000)).catch(() => undefined)
      } else {
        try {
          await handle.waitForExit(AbortSignal.timeout(1_000))
        } catch {
          // 进程已经不在了，或提供方无法观察它；都不该阻塞收尾。
        }
      }
    }
    if (wroteConfig) {
      try {
        rmSync(configPath, { force: true })
      } catch {
        // 清理失败不覆盖真实结果。
      }
    }
    release()
  }
}
