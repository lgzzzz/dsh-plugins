/**
 * 未知 / 未来工具的通用门禁。
 *
 * 不再依赖工具名白名单：递归遍历参数对象，按 key 的语义做两类检查：
 *   - `command` / `cmd` / `shell` / `script` 的字符串值交给 `scanShell`（复用 shell 解析）；
 *   - 其它字符串先做受保护路径的字面量比对（`textMentions`，覆盖绝对 / `~` / `$HOME` /
 *     realpath / file URL / 百分号编码），再在「key 像路径」或「值像路径」时按文件系统
 *     语义解析（file URL、百分号解码、`~` / `$HOME` 展开、相对会话 cwd、realpath），
 *     用 `matchProtectedAll` / `ancestorDenial` 判定。
 *
 * 对象 key 本身出现受保护路径字面量也拒绝（例如 `{ "/x/secret": "..." }`）。
 * 遍历限制深度与节点数，避免异常参数把扫描拖死。
 */

import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AncestorPolicyOptions, ProtectedEntry } from './paths.ts'
import { ancestorDenial, canonicalize, matchProtectedAll, textMentions } from './paths.ts'
import { scanShell } from './shell.ts'
import type { ToolGuardHit, ToolGuardOptions } from './tools.ts'

/** 递归深度上限（根参数算第 0 层）。 */
const MAX_DEPTH = 16
/** 单次调用最多遍历的节点（值 + 对象 key）。 */
const MAX_NODES = 20000
/** 字面量命中时 evidence 的最大长度。 */
const MAX_EVIDENCE = 200

/** 字符串值交给 shell 解析的 key（小写）。 */
const SHELL_KEYS = new Set(['command', 'cmd', 'shell', 'script'])

/** 键名本身就是路径语义的写法（小写精确匹配）。 */
const PATH_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'filename', 'file_name', 'filepath', 'file_path',
  'pathname', 'dir', 'dirs', 'directory', 'directories', 'folder', 'folders',
  'cwd', 'pwd', 'workdir', 'workingdir', 'working_dir', 'working_directory',
  'root', 'roots', 'target', 'targets', 'source', 'sources', 'src', 'dest',
  'destination', 'destinations', 'location', 'locations', 'from', 'to',
])

/** 键名按驼峰 / 分隔符拆开后，任意一段命中这些词就按路径 key 处理（`outputPath` 等）。 */
const PATH_KEY_TOKENS = new Set([
  'path', 'paths', 'file', 'files', 'filename', 'filepath', 'pathname',
  'dir', 'dirs', 'directory', 'directories', 'folder', 'folders',
  'cwd', 'pwd', 'workdir', 'workingdir', 'root', 'roots',
  'target', 'targets', 'source', 'sources', 'src', 'dest',
  'destination', 'destinations', 'location', 'locations',
])

interface WalkState {
  nodes: number
}

/** 普通对象（不是 null、不是数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

/** 非 file 的 URL（`http://`、`postgres://` 等）：不当成文件路径解析。 */
function isNonFileUrl(value: string): boolean {
  if (/^file:/i.test(value)) return false
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)
}

/** 值的形态是否像路径。 */
function looksLikePath(value: string): boolean {
  if (value.trim() === '') return false
  if (isNonFileUrl(value)) return false
  if (value.startsWith('~') || value.startsWith('.') || value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.startsWith('\\\\')) return true
  return value.includes('/')
}

/** key 是否具有路径语义（精确名、驼峰 / 下划线拆词、或常见组合如 `outputPath`）。 */
function isPathKey(key: string): boolean {
  const lower = key.trim().toLowerCase()
  if (lower === '') return false
  if (PATH_KEYS.has(lower)) return true
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map(token => token.toLowerCase())
    .filter(token => token !== '')
  return tokens.some(token => PATH_KEY_TOKENS.has(token))
}

/** 展开开头的 `~`、`$HOME`、`${HOME}`（后面跟分隔符或结束）。 */
function expandHome(value: string): string {
  const home = homedir()
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  for (const prefix of ['$HOME', '${HOME}']) {
    if (value === prefix) return home
    if (value.startsWith(`${prefix}/`) || value.startsWith(`${prefix}\\`)) {
      return join(home, value.slice(prefix.length + 1))
    }
  }
  return value
}

/**
 * 把一个路径写法解析成绝对路径（未 realpath，evidence 用）。
 * 顺序：file URL → 百分号解码 → `~` / `$HOME` 展开 → 相对 cwd resolve。
 * 非法 file URL 或无法解析时返回 `undefined`。
 */
function resolveCandidate(value: string, cwd: string): string | undefined {
  let candidate = value
  let pendingFileUrl = false
  if (/^file:/i.test(candidate)) {
    pendingFileUrl = true
    try {
      candidate = fileURLToPath(candidate)
      pendingFileUrl = false
    } catch {
      // 非法 file URL：保持原文，下面交给 textMentions 兜底。
    }
  } else {
    try {
      candidate = decodeURIComponent(candidate)
    } catch {
      // 非法百分号序列：保持原文。
    }
    if (/^file:/i.test(candidate)) {
      pendingFileUrl = true
      try {
        candidate = fileURLToPath(candidate)
        pendingFileUrl = false
      } catch {
        // 非法 file URL。
      }
    }
  }
  if (pendingFileUrl) return undefined
  candidate = expandHome(candidate)
  if (candidate.trim() === '') return undefined
  return isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate)
}

/** 解析后的路径判定：直接命中，或候选路径是已存在目录时的祖先策略拒绝。 */
function checkResolvedPath(
  absolute: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  const canonical = canonicalize(absolute)
  const [entry] = matchProtectedAll(options.entries, canonical)
  if (entry !== undefined) return { kind: 'read', entry, evidence: absolute }
  // 只有目录才按祖先 / 范围判定：`protectedUnderAll` 对 folders 规则是双向的，
  // 规则根内的普通文件不是「祖先」，不能因默认 grepAncestor=deny 被拒。
  if (statSync(canonical, { throwIfNoEntry: false })?.isDirectory() === true) {
    const denial = ancestorDenial(options.entries, canonical, ancestorPolicy(options))
    if (denial !== undefined) return { kind: 'read', entry: denial, evidence: absolute }
  }
  return undefined
}

/** 检查一个字符串值（在已知 key 的上下文下）。 */
function inspectString(
  value: string,
  key: string | undefined,
  cwd: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  if (value.trim() === '') return undefined
  const keyLower = key === undefined ? undefined : key.trim().toLowerCase()
  if (keyLower !== undefined && SHELL_KEYS.has(keyLower)) {
    // 命令 / 脚本内容只交给 shell 解析，不再做通用字面量 / 路径扫描。
    const hit = scanShell(value, cwd, {
      entries: options.entries,
      protectMutations: options.protectMutations,
      grepAncestor: options.grepAncestor ?? 'deny',
      pathsAncestor: options.pathsAncestor ?? 'inherit',
    })
    if (hit === undefined) return undefined
    return { kind: hit.kind, entry: hit.entry, evidence: hit.evidence }
  }

  // 1. 受保护路径字面量（绝对 / ~ / $HOME / realpath / file URL / 百分号编码）。
  const mentioned = textMentions(value, options.entries)
  if (mentioned !== undefined) {
    return { kind: 'read', entry: mentioned, evidence: truncate(value) }
  }

  // 2. 路径语义：key 属于路径字段，或值本身像路径。
  if (!(key !== undefined && isPathKey(key)) && !looksLikePath(value)) return undefined
  if (isNonFileUrl(value)) return undefined
  const absolute = resolveCandidate(value, cwd)
  if (absolute === undefined) return undefined
  return checkResolvedPath(absolute, options)
}

/** 递归遍历一个参数值。 */
function walkValue(
  value: unknown,
  key: string | undefined,
  depth: number,
  cwd: string,
  options: ToolGuardOptions,
  state: WalkState,
): ToolGuardHit | undefined {
  if (depth > MAX_DEPTH || state.nodes >= MAX_NODES) return undefined
  state.nodes += 1

  if (typeof value === 'string') return inspectString(value, key, cwd, options)

  if (Array.isArray(value)) {
    // 数组元素继承外层 key：`{ command: ['cat', '/x'] }`、`{ paths: ['secret.txt'] }` 都能按语义判定。
    for (const item of value) {
      const hit = walkValue(item, key, depth + 1, cwd, options, state)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  if (!isRecord(value)) return undefined

  for (const [childKey, childValue] of Object.entries(value)) {
    if (state.nodes >= MAX_NODES) return undefined
    state.nodes += 1
    const keyHit = textMentions(childKey, options.entries)
    if (keyHit !== undefined) {
      return { kind: 'read', entry: keyHit, evidence: truncate(childKey) }
    }
    const hit = walkValue(childValue, childKey, depth + 1, cwd, options, state)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * 对未知 / 未来工具的调用做通用检查。
 * @param name - 工具名（仅用于签名对齐，通用判定不依赖工具名）。
 * @param args - 工具参数（任意结构）。
 * @param cwd - 会话当前工作目录，相对路径按它解析。
 * @param options - 受保护条目与开关。
 * @returns 首次命中，未命中返回 `undefined`。
 */
export function inspectGenericToolCall(
  name: string,
  args: unknown,
  cwd: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  if (options.entries.length === 0) return undefined
  void name
  const state: WalkState = { nodes: 0 }
  return walkValue(args, undefined, 0, cwd, options, state)
}
