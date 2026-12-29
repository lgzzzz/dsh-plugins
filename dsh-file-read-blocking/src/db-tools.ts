/**
 * `db_*`（dsh-database-workbench）工具的防护。
 *
 * 数据库工具不直接读写本地文件，但 SQLite 连接的 `host` 就是数据库文件路径，SQL 文本里
 * 也可能出现受保护路径（例如 SQLite 的 `ATTACH` / 文件读写扩展）。覆盖三条通道：
 *   1. `db_connection_create` / `db_connection_update` 的 `host` / `url`；
 *   2. 任意 `db_*` 参数里（含嵌套）键名为 `sql` 的字符串；
 *   3. 带 `id` 打开 / 访问连接的工具：按 id 从连接状态文件查出 SQLite 连接的 `host`。
 *
 * SQLite 路径解析与 workbench 的 `resolveSqlitePath` 保持一致：`~` 展开，否则相对
 * 宿主进程的 `process.cwd()`（不是会话 cwd）解析，再做 realpath 匹配。连接状态文件
 * 缺失 / 解析失败 / 结构异常一律静默跳过，且绝不打印密码等敏感字段。
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AncestorPolicyOptions, ProtectedEntry } from './paths.ts'
import { ancestorDenial, canonicalize, matchProtectedAll, textMentions } from './paths.ts'
import type { ToolGuardHit, ToolGuardOptions } from './tools.ts'

/** 新建 / 修改连接的工具：参数里直接带 host / url。 */
const CREATE_TOOL = 'db_connection_create'
const UPDATE_TOOL = 'db_connection_update'

/** 带 `id` 打开 / 访问已保存连接的工具（SQLite 连接会打开 host 指向的文件）。 */
const ID_TOOLS = new Set([
  'db_connection_test',
  'db_list_databases',
  'db_list_tables',
  'db_describe_table',
  'db_schema_context',
  'db_query',
  'db_execute',
  'db_mongo_write',
  'db_redis_scan',
  'db_redis_get',
  'db_redis_command',
])

/** 连接状态文件相对 `$DSH_HOME` 的路径（与 workbench 的 `paths.ts` 一致）。 */
const CONNECTIONS_FILE = join('state', 'db-connections', 'connections.json')

/** 递归深度上限（根参数算第 0 层）。 */
const MAX_DEPTH = 16
/** 单次调用最多遍历的节点（值 + 对象 key）。 */
const MAX_NODES = 20000
/** 字面量命中时 evidence 的最大长度。 */
const MAX_EVIDENCE = 200

interface WalkState {
  nodes: number
}

/** 普通对象（不是 null、不是数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 顶层字符串字段。 */
function stringField(args: unknown, key: string): string | undefined {
  if (!isRecord(args)) return undefined
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

/** evidence 截断：只保留前 `MAX_EVIDENCE` 个字符。 */
function truncate(value: string): string {
  return value.length <= MAX_EVIDENCE ? value : `${value.slice(0, MAX_EVIDENCE)}…`
}

/** 祖先策略参数；缺省时用契约默认值（grep=deny，paths=inherit）。 */
function ancestorPolicy(options: ToolGuardOptions): AncestorPolicyOptions {
  return {
    grepAncestor: options.grepAncestor ?? 'deny',
    pathsAncestor: options.pathsAncestor ?? 'inherit',
  }
}

/** 展开 `~`、`~/`、`~\`（与 workbench 的 `expandHome` 一致）。 */
function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** `$DSH_HOME`（去空白后非空）优先，否则 `~/.dsh`；支持 `~` 展开并 resolve。 */
function resolveDshHome(): string {
  const raw = process.env.DSH_HOME
  const selected = raw !== undefined && raw.trim() !== '' ? raw : join(homedir(), '.dsh')
  return resolve(expandHome(selected))
}

/** 连接状态文件的绝对路径。 */
function connectionsPath(): string {
  return join(resolveDshHome(), CONNECTIONS_FILE)
}

/**
 * 读连接记录列表。文件缺失、JSON 解析失败、`connections` 不是数组或元素不是对象时
 * 一律返回空数组（静默跳过，不抛错）。
 */
function readConnections(): readonly Record<string, unknown>[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(connectionsPath(), 'utf8'))
  } catch {
    return []
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.connections)) return []
  return parsed.connections.filter(isRecord)
}

/** 按 id 找第一条连接记录。 */
function findConnection(id: string): Record<string, unknown> | undefined {
  for (const record of readConnections()) {
    if (record.id === id) return record
  }
  return undefined
}

/** 与 workbench `resolveSqlitePath` 相同：`~` 展开，否则相对 `process.cwd()`。 */
function resolveSqlitePath(value: string): string {
  let path = value
  if (path === '~') path = homedir()
  else if (path.startsWith('~/') || path.startsWith('~\\')) path = resolve(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(process.cwd(), path)
}

/** 候选路径是否存在且为目录（只有目录才做祖先 / 范围判定）。 */
function isExistingDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
}

/**
 * 检查一个 SQLite host 路径（按 workbench 规则解析后 realpath）。
 * @returns 命中时 evidence 为原始 host 写法。
 */
function checkSqliteHost(host: string, options: ToolGuardOptions): ToolGuardHit | undefined {
  const absolute = resolveSqlitePath(host)
  const canonical = canonicalize(absolute)
  const [entry] = matchProtectedAll(options.entries, canonical)
  if (entry !== undefined) return { kind: 'read', entry, evidence: host }
  // 普通数据库文件落在 folder 规则根内部不算祖先命中，只有目录才按策略判定。
  if (isExistingDirectory(canonical)) {
    const denial = ancestorDenial(options.entries, canonical, ancestorPolicy(options))
    if (denial !== undefined) return { kind: 'read', entry: denial, evidence: host }
  }
  return undefined
}

/** host 是否「像路径」（用于类型缺失 / 记录查不到时的 SQLite 兜底判定）。 */
function looksLikeHostPath(host: string): boolean {
  const value = host.trim()
  if (value === '') return false
  if (value.startsWith('~') || value.startsWith('.') || value.startsWith('/') || value.startsWith('\\')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.includes('/') || value.includes('\\')) return true
  return /\.(?:db|sqlite|sqlite3|db3)$/i.test(value)
}

/**
 * create / update 的连接类型：优先 `args.type`；update 缺省时查连接状态文件里该 id
 * 的现有记录；都拿不到返回 `undefined`。
 */
function declaredTypeOf(name: string, args: unknown): string | undefined {
  const type = stringField(args, 'type')
  if (type !== undefined && type.trim() !== '') return type.trim().toLowerCase()
  if (name !== UPDATE_TOOL) return undefined
  const id = stringField(args, 'id')
  if (id === undefined || id === '') return undefined
  const record = findConnection(id)
  const recordType = record === undefined ? undefined : stringField(record, 'type')
  if (recordType !== undefined && recordType.trim() !== '') return recordType.trim().toLowerCase()
  return undefined
}

/** 该 host 是否按 SQLite 文件路径处理。 */
function hostIsSqlite(host: string, declaredType: string | undefined): boolean {
  if (declaredType !== undefined) return declaredType === 'sqlite'
  return looksLikeHostPath(host)
}

/** 检查 create / update 的 `url`：`file:` URL 解成路径检查，另做字面量兜底。 */
function checkDbUrl(url: string, options: ToolGuardOptions): ToolGuardHit | undefined {
  const trimmed = url.trim()
  if (/^file:/i.test(trimmed)) {
    let candidate: string | undefined
    try {
      candidate = fileURLToPath(trimmed)
    } catch {
      try {
        const decoded = decodeURIComponent(trimmed)
        if (/^file:/i.test(decoded)) candidate = fileURLToPath(decoded)
      } catch {
        // 非法 URL / 百分号序列：跳过 URL 解析，交给下面的字面量检查。
      }
    }
    if (candidate !== undefined && candidate.trim() !== '') {
      const absolute = resolveSqlitePath(candidate)
      const canonical = canonicalize(absolute)
      const [entry] = matchProtectedAll(options.entries, canonical)
      if (entry !== undefined) return { kind: 'read', entry, evidence: absolute }
      if (isExistingDirectory(canonical)) {
        const denial = ancestorDenial(options.entries, canonical, ancestorPolicy(options))
        if (denial !== undefined) return { kind: 'read', entry: denial, evidence: absolute }
      }
    }
  }
  const mentioned = textMentions(url, options.entries)
  if (mentioned !== undefined) return { kind: 'read', entry: mentioned, evidence: truncate(url) }
  return undefined
}

/** 在参数里递归找键名为 `sql`（大小写不敏感）的字符串并做字面量检查。 */
function findSqlMention(
  value: unknown,
  depth: number,
  state: WalkState,
  entries: readonly ProtectedEntry[],
): ToolGuardHit | undefined {
  if (depth > MAX_DEPTH || state.nodes >= MAX_NODES) return undefined
  state.nodes += 1

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findSqlMention(item, depth + 1, state, entries)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (!isRecord(value)) return undefined

  for (const [key, child] of Object.entries(value)) {
    if (state.nodes >= MAX_NODES) return undefined
    state.nodes += 1
    if (key.toLowerCase() === 'sql' && typeof child === 'string') {
      const entry = textMentions(child, entries)
      if (entry !== undefined) {
        return { kind: 'read', entry, evidence: truncate(child) }
      }
      continue
    }
    const hit = findSqlMention(child, depth + 1, state, entries)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** create / update 的 host / url 检查。 */
function inspectConnectionFields(
  name: string,
  args: unknown,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  const host = stringField(args, 'host')
  const url = stringField(args, 'url')
  const declaredType = declaredTypeOf(name, args)

  if (host !== undefined && host.trim() !== '') {
    if (hostIsSqlite(host, declaredType)) {
      const hit = checkSqliteHost(host, options)
      if (hit !== undefined) return hit
    } else {
      // 非 sqlite 类型不是文件路径，只做字面量检查。
      const entry = textMentions(host, options.entries)
      if (entry !== undefined) return { kind: 'read', entry, evidence: truncate(host) }
    }
  }

  if (url !== undefined && url.trim() !== '') {
    const hit = checkDbUrl(url, options)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** 带 id 的工具：按连接状态文件查 SQLite host。 */
function inspectConnectionId(
  args: unknown,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  const id = stringField(args, 'id')
  if (id === undefined || id === '') return undefined
  const record = findConnection(id)
  if (record === undefined) return undefined
  if (record.type !== 'sqlite') return undefined
  const host = stringField(record, 'host')
  if (host === undefined || host.trim() === '') return undefined
  return checkSqliteHost(host, options)
}

/**
 * 对 `db_*` 工具的调用做防护。
 * @param name - 工具名；不是 `db_` 开头时直接放行。
 * @param args - 工具参数。
 * @param cwd - 会话当前工作目录。SQLite 路径按 workbench 规则相对 `process.cwd()`
 *   解析（不是会话 cwd），因此这里不使用它，仅保持签名一致。
 * @param options - 受保护条目与开关。
 * @returns 首次命中，未命中返回 `undefined`。
 */
export function inspectDbToolCall(
  name: string,
  args: unknown,
  cwd: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  if (!name.startsWith('db_')) return undefined
  if (options.entries.length === 0) return undefined
  void cwd

  if (name === CREATE_TOOL || name === UPDATE_TOOL) {
    const hit = inspectConnectionFields(name, args, options)
    if (hit !== undefined) return hit
  }

  const sqlState: WalkState = { nodes: 0 }
  const sqlHit = findSqlMention(args, 0, sqlState, options.entries)
  if (sqlHit !== undefined) return sqlHit

  if (ID_TOOLS.has(name)) return inspectConnectionId(args, options)
  return undefined
}
