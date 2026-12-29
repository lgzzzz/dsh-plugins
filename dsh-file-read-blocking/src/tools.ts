/**
 * 工具调用分派：把一次 `tools/pre-execute` 的调用映射到「读了哪个文件 / 写了哪个文件」，
 * 再交给 realpath 匹配。覆盖的通道：
 *
 *   - 文件类工具：`read`、`read_image`、`write`、`edit`、`apply_patch`；
 *   - 搜索类工具：`grep`（内容）、`glob`（只按根目录判定，文件名不算内容）；
 *   - shell 类工具：`bash`、`terminal_send`（交给 `src/shell.ts` 递归解析）；
 *   - 程序类工具：`run_code`（TypeScript 程序里的字面路径；程序里再调 `read` 等工具时
 *     子调用同样会进这条流水线，由前面的文件类分支兜住）。
 *   - 数据库类工具：`db_*`（交给 `src/db-tools.ts` 判定 sqlite 连接路径与 SQL 文本）；
 *   - 未知 / 未来工具：其余工具一律交给 `src/generic.ts` 递归检查参数里的命令与路径。
 */

import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ProtectedEntry } from './paths.ts'
import {
  ancestorDenial,
  matchProtectedAll,
  writeAncestorDenial,
  type AncestorPolicyOptions,
} from './paths.ts'
import { scanShell, scanTextForProtected } from './shell.ts'
import { inspectGenericToolCall } from './generic.ts'
import { inspectDbToolCall } from './db-tools.ts'

/** 单次工具调用的命中。 */
export interface ToolGuardHit {
  readonly kind: 'read' | 'write'
  readonly entry: ProtectedEntry
  /** 命中时命令 / 参数里的写法。 */
  readonly evidence: string
  /** 命中原因是「搜索范围包含受保护路径」，而不是直接读到了它。 */
  readonly viaScope?: boolean
}

/** 分派参数。 */
export interface ToolGuardOptions {
  readonly entries: readonly ProtectedEntry[]
  readonly protectMutations: boolean
  /** `grep` 的搜索范围包含受保护路径时的处理；默认拒绝。 */
  readonly grepAncestor: 'deny' | 'allow'
  /** 显式 paths 条目的祖先策略；`inherit` 时继承 `grepAncestor`。 */
  readonly pathsAncestor: 'allow' | 'deny' | 'inherit'
}

/** 命令文本放在 `command`（shell 工具）或 `text`（terminal_send）的工具。 */
const SHELL_TEXT_TOOLS = new Set(['bash', 'terminal_send'])
/** 执行程序文本的工具。 */
const CODE_TOOLS = new Set(['run_code'])

/** 从 `unknown` 的参数对象里读一个字符串字段。 */
function field(args: unknown, key: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/** 相对路径按会话工作目录解析。 */
function absoluteOf(value: string, cwd: string): string {
  return isAbsolute(value) ? value : join(cwd, value)
}

/** 把工具门禁选项里的祖先策略补上默认值。 */
function ancestorOptionsOf(options: ToolGuardOptions): AncestorPolicyOptions {
  return {
    grepAncestor: options.grepAncestor ?? 'deny',
    pathsAncestor: options.pathsAncestor ?? 'inherit',
  }
}

/** 检查一个直接给出的文件路径。 */
function checkPath(
  value: string | undefined,
  kind: 'read' | 'write',
  cwd: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  if (value === undefined || value.trim() === '') return undefined
  if (kind === 'write' && !options.protectMutations) return undefined
  const absolute = absoluteOf(value, cwd)
  const matches = matchProtectedAll(options.entries, absolute)
  if (kind === 'write') {
    if (matches.length > 0) return { kind: 'write', entry: matches[0], evidence: absolute }
    const ancestor = writeAncestorDenial(options.entries, absolute)
    return ancestor === undefined ? undefined : { kind: 'write', entry: ancestor, evidence: absolute }
  }
  // 读保护只拦真实存在的目标：指向不存在文件的读本来也拿不到内容，而且能少误报模式串。
  const info = statSync(absolute, { throwIfNoEntry: false })
  const exists = info !== undefined
  if (matches.length > 0) {
    return exists ? { kind: 'read', entry: matches[0], evidence: absolute } : undefined
  }
  // 祖先范围只对已存在的目录生效：普通文件不是包含受保护条目的搜索 / 列目录范围。
  if (info?.isDirectory() !== true) return undefined
  const denied = ancestorDenial(options.entries, absolute, ancestorOptionsOf(options))
  return denied === undefined ? undefined : { kind: 'read', entry: denied, evidence: absolute }
}

/** `apply_patch` 的补丁头：`*** Update File: path` / `*** Add File: path` 等。 */
const PATCH_HEADER = /^\*\*\*\s+(Add|Update|Delete|Move)\s+(?:File|to):\s*(.+?)\s*$/gm

/** 解析 `apply_patch` 的补丁文本里出现的每个文件。 */
function patchTargets(input: string): readonly { kind: 'read' | 'write'; path: string }[] {
  const targets: { kind: 'read' | 'write'; path: string }[] = []
  PATCH_HEADER.lastIndex = 0
  for (let match = PATCH_HEADER.exec(input); match !== null; match = PATCH_HEADER.exec(input)) {
    const action = match[1]
    const path = match[2]
    if (path === undefined || path === '') continue
    if (action === 'Update') targets.push({ kind: 'read', path }, { kind: 'write', path })
    else if (action === 'Add') targets.push({ kind: 'write', path })
    else if (action === 'Delete') targets.push({ kind: 'write', path })
    else targets.push({ kind: 'write', path })
  }
  return targets
}

/** 搜索类工具的根目录判定。 */
function checkSearch(
  name: 'grep' | 'glob',
  args: unknown,
  cwd: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  const explicitPath = field(args, 'path')
  const root = absoluteOf(explicitPath ?? cwd, cwd)
  const matches = matchProtectedAll(options.entries, root)
  if (matches.length > 0) {
    if (name === 'glob') {
      // 允许「只拦内容」的条目被列目录：glob 只返回文件名，不读内容；所有命中都可列才放行。
      if (matches.every(entry => entry.listable === true)) return undefined
      const blocked = matches.find(entry => entry.listable !== true)
      return { kind: 'read', entry: blocked ?? matches[0], evidence: root }
    }
    return { kind: 'read', entry: matches[0], evidence: root }
  }
  // 祖先：glob 保持现有行为放行（只暴露文件名，不算读内容）。
  if (name !== 'grep') return undefined
  // 省略 path 时搜索范围是会话 cwd（目录），照旧按策略判定；显式 path 只有已存在的目录
  // 才是搜索范围，指向单个普通文件时跳过祖先检查（直接命中已在上方处理）。
  if (explicitPath !== undefined && statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) return undefined
  const denied = ancestorDenial(options.entries, root, ancestorOptionsOf(options))
  if (denied === undefined) return undefined
  return { kind: 'read', entry: denied, evidence: root, viaScope: true }
}

/**
 * 判断一次工具调用是否触碰受保护路径。
 * @param name - 工具名。
 * @param args - 工具参数（上游类型是 `unknown`，这里按字段做结构收窄）。
 * @param cwd - 会话当前工作目录。
 * @param options - 受保护条目与开关。
 * @returns 首次命中，未命中返回 `undefined`。
 */
export function inspectToolCall(
  name: string,
  args: unknown,
  cwd: string,
  options: ToolGuardOptions,
): ToolGuardHit | undefined {
  if (options.entries.length === 0) return undefined

  if (SHELL_TEXT_TOOLS.has(name)) {
    const command = name === 'terminal_send'
      ? field(args, 'text')
      : field(args, 'command') ?? field(args, 'text')
    if (command === undefined) return undefined
    const ancestorOptions = ancestorOptionsOf(options)
    return scanShell(command, cwd, {
      entries: options.entries,
      protectMutations: options.protectMutations,
      grepAncestor: ancestorOptions.grepAncestor,
      pathsAncestor: ancestorOptions.pathsAncestor,
    })
  }

  if (CODE_TOOLS.has(name)) {
    const code = field(args, 'code')
    if (code === undefined) return undefined
    const entry = scanTextForProtected(code, options.entries)
    return entry === undefined ? undefined : { kind: 'read', entry, evidence: 'run_code 程序文本' }
  }

  if (name === 'grep' || name === 'glob') return checkSearch(name, args, cwd, options)

  if (name === 'read' || name === 'read_image') {
    return checkPath(field(args, 'file_path'), 'read', cwd, options)
  }

  if (name === 'write' || name === 'edit') {
    return checkPath(field(args, 'file_path'), 'write', cwd, options)
  }

  if (name === 'apply_patch') {
    const input = field(args, 'input')
    if (input === undefined) return undefined
    for (const target of patchTargets(input)) {
      const hit = checkPath(target.path, target.kind, cwd, options)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  if (name.startsWith('db_')) return inspectDbToolCall(name, args, cwd, options)

  return inspectGenericToolCall(name, args, cwd, options)
}
