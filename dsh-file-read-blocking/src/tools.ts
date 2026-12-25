/**
 * 工具调用分派：把一次 `tools/pre-execute` 的调用映射到「读了哪个文件 / 写了哪个文件」，
 * 再交给 realpath 匹配。覆盖的通道：
 *
 *   - 文件类工具：`read`、`read_image`、`write`、`edit`、`apply_patch`；
 *   - 搜索类工具：`grep`（内容）、`glob`（只按根目录判定，文件名不算内容）；
 *   - shell 类工具：`bash`、`terminal_send`（交给 `src/shell.ts` 递归解析）；
 *   - 程序类工具：`run_code`（TypeScript 程序里的字面路径；程序里再调 `read` 等工具时
 *     子调用同样会进这条流水线，由前面的文件类分支兜住）。
 */

import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ProtectedEntry } from './paths.ts'
import { matchProtected, protectedUnder } from './paths.ts'
import { scanShell, scanTextForProtected } from './shell.ts'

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
  const entry = matchProtected(options.entries, absolute)
  if (entry === undefined) return undefined
  // 读保护只拦真实存在的目标：指向不存在文件的读本来也拿不到内容，而且能少误报模式串。
  if (kind === 'read' && statSync(absolute, { throwIfNoEntry: false }) === undefined) return undefined
  return { kind, entry, evidence: absolute }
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
  const root = absoluteOf(field(args, 'path') ?? cwd, cwd)
  const direct = matchProtected(options.entries, root)
  if (direct !== undefined) {
    // 允许「只拦内容」的条目被列目录：glob 只返回文件名，不读内容。
    if (name === 'glob' && direct.listable === true) return undefined
    return { kind: 'read', entry: direct, evidence: root }
  }
  if (name !== 'grep' || options.grepAncestor !== 'deny') return undefined
  const nested = protectedUnder(options.entries, root)
  if (nested === undefined) return undefined
  return { kind: 'read', entry: nested, evidence: root, viaScope: true }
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
    return scanShell(command, cwd, {
      entries: options.entries,
      protectMutations: options.protectMutations,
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

  return undefined
}
