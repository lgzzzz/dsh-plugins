// 逐出口实测 TTFT：每个节点一个独立 socks 入站，交错多轮打真实 API。
// 详见 ../../ttft-node-selection.md（技能正文）。
import { execFile, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// block 与 proxy 不进候选：proxy 只是当前选中节点的别名，block 是拦截。
// direct 保留：直连是必测的基线 —— 某些 API 直连比任何节点都快，没有基线就会误选。
const SKIP = new Set(['block', 'proxy'])
const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? fallback : argv[i + 1]
}
// 本技能只服务 OpenCode Go 和 Command Code 两个 API 提供方，默认两个都测。
const providers = arg('provider', 'opencode,commandcode').split(',')
const wanted = (arg('nodes', '') ?? '').split(',').filter(Boolean)
// 默认 2 轮：够做一轮全量扫描，又不至于在 30 多个出口上耗掉十几分钟。
// 轮数封顶 3：全量 2 轮筛头部、决赛圈 3 轮分胜负已经够用；再加轮只是线性拉长耗时，
// 收益落在噪声里。分不出胜负时换时间窗口重测，而不是堆轮次。
const ROUNDS_MAX = 3
const rounds = Number(arg('rounds', 2))
const modeArg = arg('mode', 'cold')
// 文档里的 both = cold,warm；不识别就退化成单模式，容易让人误以为两种都测了。
const modes = modeArg === 'both' ? ['cold', 'warm'] : modeArg.split(',')
for (const m of modes) {
  if (m !== 'cold' && m !== 'warm') throw new Error(`未知 mode：${m}（可选 cold / warm / both）`)
}
const BASE_PORT = Number(arg('port', 11800))
const CONNECT_TIMEOUT = Number(arg('connect-timeout', 5))
// 整个 provider 的墙钟预算（秒）。默认 180s 覆盖「30 多个出口 × 2 轮」的扫描；
// 到点后不再发起新请求，已发出的请求最多跑到各自的 --max-time。
const BUDGET = Number(arg('budget', 180))
// 同一轮内并发探测几个出口。并发只影响快了还是慢了，不影响谁比谁快：
// 每个出口各有独立入站与独立 curl 进程，互不排队。
const CONCURRENCY = Number(arg('concurrency', 4))
const META = join(homedir(), '.dsh')

if (!(CONNECT_TIMEOUT > 0)) {
  throw new Error(`--connect-timeout 必须是正数（秒），收到：${arg('connect-timeout', '(空)')}`)
}
if (!(BUDGET > 0)) {
  throw new Error(`--budget 必须是正数（秒），收到：${arg('budget', '(空)')}`)
}
if (!(Number.isInteger(CONCURRENCY) && CONCURRENCY > 0)) {
  throw new Error(`--concurrency 必须是正整数，收到：${arg('concurrency', '(空)')}`)
}
if (!(Number.isInteger(rounds) && rounds > 0)) {
  throw new Error(`--rounds 必须是正整数，收到：${arg('rounds', '(空)')}`)
}
if (rounds > ROUNDS_MAX) {
  throw new Error(`--rounds 最多 ${ROUNDS_MAX} 轮，收到：${arg('rounds')}；分不出胜负请换时间窗口重测`)
}

const keys = Object.fromEntries(
  [...readFileSync(join(META, '.credentials.yaml'), 'utf8').matchAll(/^\s{2}([A-Z0-9_]+):\s*(\S.*)$/gm)]
    .map((m) => [m[1], m[2].trim()]),
)

const TARGETS = {
  opencode: {
    label: 'OpenCode Go',
    // 与 DSH 的 opencode-go provider 一致：Anthropic Messages 协议。
    url: 'https://opencode.ai/inference/go/anthropic/v1/messages',
    model: 'deepseek-v4.1-flash',
    key: keys.OPENCODE_GO_API_KEY,
    // OpenCode 网关要求会话 id，缺失时直接 400（MissingSessionID），样本会全灭。
    headers: (key) => ({
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'x-opencode-session': `ttft-${Date.now()}`,
    }),
  },
  commandcode: {
    label: 'Command Code',
    // 与 DSH 的 command-code provider 一致：Anthropic Messages 协议。
    url: 'https://api.commandcode.ai/provider/v1/messages',
    model: 'deepseek/deepseek-v4.1-flash',
    key: keys.COMMAND_CODE_API_KEY,
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  },
}
for (const p of providers) {
  if (TARGETS[p] === undefined) throw new Error(`未知 provider：${p}（可选 ${Object.keys(TARGETS).join(' / ')}）`)
  if (!TARGETS[p].key) throw new Error(`${p} 缺少 key：${META}/.credentials.yaml 里没有对应的 refs 条目`)
}

/** 出口名 → 展示名。读不到就退回出口名；内置直连固定显示为「直连」。 */
const LABELS = (() => {
  const labels = {}
  try {
    const store = JSON.parse(readFileSync(join(META, 'storages', 'dsh_proxy.json'), 'utf8'))
    const nodes = Object.values(store?.tables?.nodes ?? {})
    for (const node of nodes) {
      if (node?.tag) labels[node.tag] = node.name || node.tag
    }
  } catch {}
  labels.direct = '直连'
  return labels
})()

// 带凭据的节点定义只有这一份：插件启动内核时写下的配置。
// 候选就是这里的全部节点，跨所有代理订阅；脚本不读订阅记录，也不按订阅过滤。
const base = JSON.parse(readFileSync(join(META, 'proxy', 'config.generated.json'), 'utf8'))
const all = base.outbounds.filter((o) => !SKIP.has(o.tag))
const chosen = wanted.length === 0 ? all : all.filter((o) => wanted.includes(o.tag))
if (chosen.length === 0) {
  const available = all.map((o) => o.tag)
  throw new Error(`没有匹配的出口：${wanted.join(', ') || '(全部)'}${available.length === 0 ? '' : `；当前可用出口：${available.join(', ')}`}`)
}

const socks = new Map(chosen.map((node, i) => [node.tag, BASE_PORT + i]))
const configPath = '/tmp/ttft-fanout.json'
writeFileSync(configPath, JSON.stringify({
  log: { loglevel: 'warning' },
  inbounds: [...socks].map(([tag, port]) => ({
    tag: `in-${tag}`, listen: '127.0.0.1', port, protocol: 'socks',
    settings: { udp: false, auth: 'noauth' },
  })),
  outbounds: chosen,
  // AsIs：域名交给节点侧解析，否则本地 DNS 结果会污染对比。
  routing: {
    domainStrategy: 'AsIs',
    rules: [...socks.keys()].map((tag) => ({ type: 'field', inboundTag: [`in-${tag}`], network: 'tcp,udp', outboundTag: tag })),
  },
}))

const core = spawn('xray', ['-config', configPath], { stdio: ['ignore', 'ignore', 'pipe'] })
let coreErr = ''
core.stderr.on('data', (d) => (coreErr += d))
const stop = () => { if (core.exitCode === null) core.kill() }
process.on('exit', stop)
process.on('SIGINT', () => { stop(); process.exit(130) })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await sleep(1200)
if (core.exitCode !== null) throw new Error(`内核没起来：${coreErr.trim().split('\n').slice(-3).join(' | ')}`)

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { maxBuffer: 1 << 24 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
})

const MARK = '__TTFT__'

/**
 * 失败里哪些算「连接没建立」：这类节点按规则直接放弃。
 * 6=DNS 失败，7=建连失败，35=TLS 握手失败；28 是超时，要区分是卡在建连还是卡在服务端。
 */
const isConnectFailure = (reason, error) => {
  if ([6, 7, 35].includes(error?.code)) return true
  if (/Operation timed out after/i.test(reason)) return false // 连上了但服务端没回，属于慢而不是连不上
  return /Failed to connect|Couldn't connect|Connection refused|Could not resolve|Connection timed out|SSL_connect|SSL_ERROR|TLS handshake/i.test(reason)
}

/**
 * 一个 curl 进程内的 n 次请求。
 * 第 2 次起带 --next 并复用连接，所以 warm 只量最后一条。
 * @param maxTimeSec 单个请求的总时长上限，由剩余预算决定，避免收尾时被一个慢请求拖住。
 * @returns `{ ok: true, ms }` 或 `{ ok: false, error, kind }`
 *          kind === 'connect' 表示连接阶段就失败，调用方据此放弃该节点。
 */
async function probe(tag, target, count, maxTimeSec) {
  const payload = JSON.stringify({
    model: target.model, stream: true, max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const headers = Object.entries(target.headers(target.key)).flatMap(([k, v]) => ['-H', `${k}: ${v}`])
  const args = []
  for (let i = 0; i < count; i += 1) {
    // --next 之后的 transfer 不继承前一段的选项：代理、头、-w 都要重给，
    // 否则第二段会变成直连且没有鉴权，拿到一个「很快」的 400。
    if (i > 0) args.push('--next')
    // 每段只拼一次前缀：重复的 content-type 会被服务端当成两个头拒绝（HTTP 400）。
    args.push('-sS', '-N', '--max-time', String(maxTimeSec), '--connect-timeout', String(CONNECT_TIMEOUT),
      '--proxy', `socks5h://127.0.0.1:${socks.get(tag)}`,
      '-H', 'content-type: application/json', ...headers,
      '-w', `\n${MARK}%{http_code};%{time_starttransfer};%{num_connects}\n`,
      '--data-binary', payload, target.url)
  }
  const { error, stdout, stderr } = await run('curl', args)
  const hits = [...stdout.matchAll(new RegExp(`${MARK}(\\d+);([\\d.]+);(\\d+)`, 'g'))]
  if (hits.length === 0) {
    const reason = stderr.trim().split('\n')[0]
    return {
      ok: false,
      error: (reason || error?.message || '没有收到响应').slice(0, 120),
      kind: isConnectFailure(reason, error) ? 'connect' : 'other',
    }
  }
  // 非 200 也要算失败：401 / 429 的响应头回得很快，混进样本会把中位数拉低。
  const last = hits[hits.length - 1]
  if (last[1] !== '200') {
    // curl 在连接阶段就失败时仍会输出 -w 行，http_code 是 000：
    // 这不是服务端的 HTTP 错误，要按连接失败处理，否则放弃逻辑永远不会触发。
    const code = String(last[1])
    if (code === '000') {
      const reason = stderr.trim().split('\n')[0]
      return { ok: false, error: (reason || '连接失败').slice(0, 120), kind: 'connect' }
    }
    return { ok: false, error: `HTTP ${code}`, kind: 'http' }
  }
  if (hits.length < count) {
    return { ok: false, error: `${count - hits.length}/${count} 次没有完成`, kind: 'other' }
  }
  // warm 的前提是连接真的被复用了：num_connects=0 表示沿用了上一条。
  if (count > 1 && last[3] !== '0') {
    return { ok: false, error: '连接没有复用（warm 样本无效）', kind: 'other' }
  }
  return { ok: true, ms: Math.round(Number(last[2]) * 1000) }
}

const quantile = (xs, q) => {
  const sorted = [...xs].sort((a, b) => a - b)
  if (sorted.length === 0) return null
  return Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))])
}

/** 限并发跑一个列表，保持派发顺序（近似交错，队首不会被压到最后）。 */
async function pool(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

for (const provider of providers) {
  const target = TARGETS[provider]
  const dead = new Map() // 出口名 → 放弃原因；跨 mode 共享，避免 warm 再等一遍超时
  const startedAt = Date.now()
  const deadline = startedAt + BUDGET * 1000
  for (const mode of modes) {
    const samples = new Map(chosen.map((node) => [node.tag, []]))
    // 前面模式里放弃的节点不再探测，但仍要在表里留一行说明原因。
    for (const node of chosen) {
      if (dead.has(node.tag)) samples.get(node.tag).push({ ok: false, error: dead.get(node.tag), kind: 'connect' })
    }
    let cut = false // 预算用尽：不再发起新请求，本轮与后续模式都不再跑
    let ranRounds = 0
    for (let round = 0; round < rounds; round += 1) {
      if (Date.now() >= deadline) { cut = true; break }
      // 每轮反向一次：上游抖动对队首和队尾均摊。
      const order = (round % 2 === 0 ? chosen : [...chosen].reverse()).filter((node) => !dead.has(node.tag))
      if (order.length === 0) break
      let skipped = 0
      await pool(order, CONCURRENCY, async (node) => {
        if (Date.now() >= deadline) { skipped += 1; return null }
        // 留出余量的单请求上限：预算只剩 20s 时，单请求最多跑 20s。
        const maxTime = Math.max(CONNECT_TIMEOUT + 5, Math.min(45, Math.ceil((deadline - Date.now()) / 1000)))
        const r = await probe(node.tag, target, mode === 'warm' ? 2 : 1, maxTime)
        samples.get(node.tag).push(r)
        // 连接在超时预算内建不起来：放弃这个节点，不再花后续轮次。
        if (!r.ok && r.kind === 'connect') dead.set(node.tag, r.error)
        return r
      })
      if (skipped > 0) { cut = true; break }
      ranRounds += 1
      process.stderr.write(`${target.label} ${mode} 第 ${round + 1}/${rounds} 轮\n`)
    }

    const rows = [...samples].map(([tag, list]) => {
      const ok = list.filter((r) => r.ok).map((r) => r.ms)
      return {
        tag,
        ok: ok.length,
        total: list.length,
        median: quantile(ok, 0.5),
        p90: quantile(ok, 0.9),
        worst: ok.length === 0 ? null : Math.max(...ok),
        errors: [...new Set(list.filter((r) => !r.ok).map((r) => r.error))].slice(0, 1),
        dead: dead.has(tag),
        thin: list.length < rounds, // 样本不足：预算截断或该出口中途被放弃
      }
    }).sort((a, b) => (a.median ?? Infinity) - (b.median ?? Infinity))

    const budgetNote = cut ? `，已用尽，只跑了 ${ranRounds}/${rounds} 轮` : ''
    console.log(`\n=== ${target.label} / ${mode}（每出口 ${rounds} 轮，连接超时 ${CONNECT_TIMEOUT}s，预算 ${BUDGET}s${budgetNote}） ===`)
    console.log('出口'.padEnd(28) + '中位'.padStart(8) + 'p90'.padStart(8) + '最差'.padStart(8) + '   成功')
    for (const r of rows) {
      const name = (LABELS[r.tag] === undefined ? r.tag : `${LABELS[r.tag]} | ${r.tag}`).padEnd(28)
      const fail = r.errors.length > 0 ? `  ${r.errors[0]}${r.dead ? '  → 已放弃' : ''}` : ''
      // 星号=该出口样本少于轮数，排序仍可用，但别拿它当「稳定」的证据。
      const thin = r.thin && !r.dead ? '*' : ' '
      console.log(`${name}${String(r.median ?? '—').padStart(8)}${String(r.p90 ?? '—').padStart(8)}${String(r.worst ?? '—').padStart(8)}  ${thin}${r.ok}/${r.total}${fail}`)
    }
    if (cut && ranRounds === 0) console.log('（预算在进入本模式前已用尽，未发起任何请求）')
  }
  const elapsed = Math.round((Date.now() - startedAt) / 1000)
  console.log(`\n用时 ${elapsed}s（预算 ${BUDGET}s）`)
  if (dead.size > 0) {
    const names = [...dead.keys()].map((tag) => (LABELS[tag] === undefined ? tag : `${LABELS[tag]}|${tag}`))
    console.log(`已放弃 ${dead.size} 个出口（${CONNECT_TIMEOUT}s 内建不起连接）：${names.join('，')}`)
  }
}

stop()
