/**
 * 受保护路径的解析与匹配。
 *
 * 配置里的每一项先展开 `~` 与环境变量，再解析成绝对路径；匹配一律走 realpath，
 * 因此 `../`、符号链接、别名路径都归一到同一个真实位置。目标还不存在时（例如新建一个
 * 尚不存在的文件），退回「解析父目录的符号链接 + 拼回文件名」。
 *
 * 每个条目还预先算好几份**字面形式**，供 shell 文本 / 解释器载荷做子串比对：
 * `cat /x`、`cat "/x"`、`python -c "open('/x')"` 这类形式不经过词元解析也能命中。
 */

import { realpathSync, statSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** macOS 与 Windows 的默认文件系统不区分大小写：比较前统一折叠。 */
export const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32'

/** 一个受保护的路径条目。 */
export interface ProtectedEntry {
  /** 配置里的原始形式。 */
  readonly input: string
  /** 展开 `~` 后的绝对路径（未解析符号链接）。 */
  readonly absolute: string
  /** 解析符号链接后的真实路径。 */
  readonly real: string
  /** 目录条目匹配整棵子树；不存在时按文件处理。 */
  readonly directory: boolean
  /** shell 文本 / 解释器载荷里可命中的字面形式。 */
  readonly literals: readonly string[]
  /**
   * 目录名规则：`real` 是规则根，根下任意层级里出现这些名字的目录都算受保护
   * （目录存在与否无关紧要，新出现的同名目录自动生效）。省略表示普通路径条目。
   */
  readonly directoryNames?: readonly string[]
  /** 允许列目录 / 看文件名，只拒绝内容访问。 */
  readonly listable?: boolean
}

/** 大小写折叠：只在大小写不敏感的平台生效。 */
export function fold(path: string): string {
  return CASE_INSENSITIVE ? path.toLowerCase() : path
}

/**
 * 解析路径的物理位置：存在时用 realpath，不存在时解析父目录并拼回剩余部分。
 * @param path - 任意形式（相对 / 绝对 / 含 `..`）。
 * @returns 绝对路径。
 */
export function canonicalize(path: string): string {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch {
    // 目标不存在或不可访问：逐级向上找第一个能 realpath 的祖先。
  }
  let parent = dirname(absolute)
  const tail: string[] = [basename(absolute)]
  for (;;) {
    try {
      return join(realpathSync(parent), ...tail)
    } catch {
      const next = dirname(parent)
      if (next === parent) return absolute
      tail.unshift(basename(parent))
      parent = next
    }
  }
}

/**
 * 安全 stat：任何文件系统错误（不存在、路径过长 ENAMETOOLONG、无权限 EACCES、
 * 符号链接成环 ELOOP 等）一律按「目标不存在」返回 `undefined`，不向调用方抛错。
 * @param path - 任意路径形式。
 * @returns 目标存在时返回 `Stats`，否则返回 `undefined`。
 */
export function statIfExists(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

/** `child` 是否等于 `parent` 或在它下面；两个入参都应该是同一口径的路径。 */
export function isUnder(parent: string, child: string): boolean {
  const root = fold(parent)
  const target = fold(child)
  if (target === root) return true
  return target.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** 展开配置里的 `~`；其余原样返回，相对路径由调用方按进程工作目录解析。 */
export function expandUserPath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith(`~${sep}`)) return join(homedir(), value.slice(2))
  return value
}

/** 一份路径在文本里可能出现的字面形式。 */
function literalsOf(input: string, absolute: string, real: string): readonly string[] {
  const set = new Set<string>()
  for (const value of [input, absolute, real]) {
    if (value.trim() !== '') set.add(value)
  }
  const home = homedir()
  for (const value of [absolute, real]) {
    if (!isUnder(home, value) || fold(value) === fold(home)) continue
    const relative = value.slice(home.length + (value[home.length] === sep ? 1 : 0))
    set.add(`~/${relative}`)
    set.add(`$HOME/${relative}`)
    set.add(`\${HOME}/${relative}`)
  }
  // file:// URL 形式（含百分号编码）：`file:///…/Application%20Support/…` 与解码后的形式。
  for (const value of [absolute, real]) {
    try {
      const url = pathToFileURL(value)
      const href = url.href
      set.add(href)
      // 单独的百分号编码路径形式（不带 file:// 前缀）。
      set.add(url.pathname)
      const encoded = encodeURI(value)
      if (encoded !== value) set.add(encoded)
      try {
        const decoded = decodeURIComponent(href)
        if (decoded !== href) set.add(decoded)
      } catch {
        // 非法百分号序列：只保留编码形式。
      }
    } catch {
      // 无法构造 file URL（例如非绝对路径）：忽略。
    }
  }
  return [...set]
}

/**
 * 把配置里的路径列表解析成条目。
 * @param inputs - 配置里的 `paths`；相对路径按进程工作目录解析。
 * @returns 去重后的条目，顺序保持配置顺序。
 */
export function resolveProtectedPaths(inputs: readonly string[] | undefined): ProtectedEntry[] {
  const entries: ProtectedEntry[] = []
  const seen = new Set<string>()
  for (const raw of inputs ?? []) {
    if (typeof raw !== 'string') continue
    const input = raw.trim()
    if (input === '') continue
    const expanded = expandUserPath(input)
    const absolute = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded)
    const real = canonicalize(absolute)
    const key = fold(real)
    if (seen.has(key)) continue
    seen.add(key)
    const info = statIfExists(real)
    entries.push({
      input,
      absolute,
      real,
      directory: info?.isDirectory() === true,
      literals: literalsOf(input, absolute, real),
    })
  }
  return entries
}

/** 配置里的一条目录名规则。 */
export interface FolderRule {
  /** 规则根：只在这个目录下面找同名目录。 */
  readonly root: string
  /** 目录名（区分大小写按平台折叠），例如 `tmp` / `.tmp`。 */
  readonly names: readonly string[]
  /** `allow`：可以列目录、看文件名，只拦内容访问；省略或 `deny` 时整棵子树都不可访问。 */
  readonly listing?: 'allow' | 'deny'
}

/**
 * 把「根目录 + 目录名」规则解析成条目：根下任意层级的同名目录整棵子树都受保护。
 * @param rules - 配置里的 `folders`。
 * @returns 条目列表；名字为空或根重复的规则会被跳过 / 合并。
 */
export function resolveFolderRules(rules: readonly FolderRule[] | undefined): ProtectedEntry[] {
  const entries: ProtectedEntry[] = []
  const seen = new Set<string>()
  for (const rule of rules ?? []) {
    const rootInput = typeof rule?.root === 'string' ? rule.root.trim() : ''
    if (rootInput === '') continue
    const names = [...new Set((rule.names ?? []).map(name => name.trim()).filter(name => name !== ''))]
    if (names.length === 0) continue
    const expanded = expandUserPath(rootInput)
    const absolute = isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded)
    const real = canonicalize(absolute)
    const key = `${fold(real)}\u0000${names.map(name => fold(name)).join('\u0000')}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({
      input: `${rootInput} 下名为 ${names.join(' / ')} 的目录`,
      absolute,
      real,
      directory: true,
      literals: literalsOf(rootInput, absolute, real),
      directoryNames: names,
      listable: rule.listing === 'allow',
    })
  }
  return entries
}

/** 候选路径是否落在目录名规则里；命中时返回命中的目录路径。 */
function matchDirectoryName(entry: ProtectedEntry, target: string): string | undefined {
  if (entry.directoryNames === undefined || !isUnder(entry.real, target)) return undefined
  const root = canonicalize(entry.real)
  const relative = fold(target).slice(fold(root).length)
  const parts = relative.split(sep).filter(part => part !== '')
  const wanted = new Set(entry.directoryNames.map(name => fold(name)))
  let prefix = root
  for (const part of parts) {
    prefix = join(prefix, part)
    if (wanted.has(part)) return prefix
  }
  return undefined
}

/**
 * 找出候选路径直接命中的全部受保护条目。
 * @param entries - 受保护条目。
 * @param candidate - 任意形式的路径；内部会 realpath。
 * @returns 按 entries 顺序排列的全部命中条目；未命中返回空数组。
 */
export function matchProtectedAll(
  entries: readonly ProtectedEntry[],
  candidate: string,
): ProtectedEntry[] {
  const target = canonicalize(candidate)
  const hits: ProtectedEntry[] = []
  for (const entry of entries) {
    if (entry.directoryNames !== undefined) {
      if (matchDirectoryName(entry, target) !== undefined) hits.push(entry)
      continue
    }
    if (entry.directory ? isUnder(entry.real, target) : fold(entry.real) === fold(target)) hits.push(entry)
  }
  return hits
}

/**
 * 判断一个候选路径是否落在受保护条目上。
 * @param entries - 受保护条目。
 * @param candidate - 任意形式的路径；内部会 realpath。
 * @returns 第一个命中的条目，未命中返回 `undefined`。
 */
export function matchProtected(
  entries: readonly ProtectedEntry[],
  candidate: string,
): ProtectedEntry | undefined {
  return matchProtectedAll(entries, candidate)[0]
}

/**
 * 找出所有「候选路径是受保护条目祖先 / 范围」的条目。
 * @param entries - 受保护条目。
 * @param ancestor - 要判断的目录。
 * @returns 按 entries 顺序排列的全部命中条目；没有返回空数组。
 */
export function protectedUnderAll(
  entries: readonly ProtectedEntry[],
  ancestor: string,
): ProtectedEntry[] {
  const root = canonicalize(ancestor)
  const hits: ProtectedEntry[] = []
  for (const entry of entries) {
    // 目录名规则：搜索目录在规则根里面（可能扫到同名目录），或者是规则根的祖先（必然包含它）。
    if (entry.directoryNames !== undefined) {
      if (isUnder(entry.real, root) || isUnder(root, entry.real)) hits.push(entry)
      continue
    }
    const nested = entry.directory ? isUnder(root, entry.real) : fold(dirname(entry.real)) === fold(root) || isUnder(root, entry.real)
    if (nested) hits.push(entry)
  }
  return hits
}

/**
 * 受保护条目是否是候选路径的后代（候选路径是包含它的目录）。
 * @param entries - 受保护条目。
 * @param ancestor - 要判断的目录。
 * @returns 第一个落在该目录下的条目。
 */
export function protectedUnder(
  entries: readonly ProtectedEntry[],
  ancestor: string,
): ProtectedEntry | undefined {
  return protectedUnderAll(entries, ancestor)[0]
}

/** 祖先策略参数：folders 条目用 `grepAncestor`，显式 paths 条目用 `pathsAncestor`（`inherit` 继承前者）。 */
export interface AncestorPolicyOptions {
  readonly grepAncestor: 'allow' | 'deny'
  readonly pathsAncestor: 'allow' | 'deny' | 'inherit'
}

/**
 * 条目对应的祖先策略。
 * @param entry - 命中的受保护条目。
 * @param options - 祖先策略参数。
 * @returns `allow` 或 `deny`。
 */
export function ancestorPolicyOf(
  entry: ProtectedEntry,
  options: AncestorPolicyOptions,
): 'allow' | 'deny' {
  // 旧调用方可能未传新字段：按契约默认值兜底（grepAncestor=deny、pathsAncestor=inherit）。
  const grepAncestor = options.grepAncestor ?? 'deny'
  if (entry.directoryNames !== undefined) return grepAncestor
  const pathsAncestor = options.pathsAncestor ?? 'inherit'
  return pathsAncestor === 'inherit' ? grepAncestor : pathsAncestor
}

/**
 * 在候选路径的祖先 / 范围命中里，找出第一个策略为 `deny` 的条目。
 * @param entries - 受保护条目。
 * @param ancestor - 要判断的目录。
 * @param options - 祖先策略参数。
 * @returns 第一个被策略拒绝的条目；没有返回 `undefined`。
 */
export function ancestorDenial(
  entries: readonly ProtectedEntry[],
  ancestor: string,
  options: AncestorPolicyOptions,
): ProtectedEntry | undefined {
  for (const entry of protectedUnderAll(entries, ancestor)) {
    if (ancestorPolicyOf(entry, options) === 'deny') return entry
  }
  return undefined
}

/**
 * 变更访问祖先：候选路径是受保护目标（显式 paths 的 entry.real，或 folder 规则根 entry.real）
 * 的祖先或自身（isUnder(canonical(candidate), entry.real)）。变更它会波及受保护内容。
 * 注意：folder 规则下候选位于规则根内部的普通文件/目录不算变更访问祖先（否则 lz-code 普通文件变更全挂）。
 */
export function writeAncestorDenial(
  entries: readonly ProtectedEntry[],
  candidate: string,
): ProtectedEntry | undefined {
  const target = canonicalize(candidate)
  for (const entry of entries) {
    if (isUnder(target, entry.real)) return entry
  }
  return undefined
}

/** 文本子串比对用的归一化：去掉引号与反斜杠转义，并按平台折叠大小写。 */
export function normalizeText(text: string): string {
  return fold(text.replace(/[\\'"`]/g, ''))
}

/** 在已归一的文本里找受保护路径的字面形式。 */
function mentionsIn(
  haystack: string,
  entries: readonly ProtectedEntry[],
): ProtectedEntry | undefined {
  if (haystack === '') return undefined
  for (const entry of entries) {
    if (entry.directoryNames !== undefined) {
      // 目录名规则：文本里出现规则根，并且根后面还有一段同名目录。
      for (const literal of entry.literals) {
        const needle = normalizeText(literal)
        const at = haystack.indexOf(needle)
        if (at === -1) continue
        const tail = haystack.slice(at + needle.length)
        for (const name of entry.directoryNames) {
          const escaped = normalizeText(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          if (new RegExp(`(?:^|/)${escaped}(?=$|[\\s/)\\]},;:'"])`).test(tail)) return entry
        }
      }
      continue
    }
    for (const literal of entry.literals) {
      const needle = normalizeText(literal)
      if (needle !== '' && haystack.includes(needle)) return entry
    }
  }
  return undefined
}

/**
 * 在一段文本里找受保护路径的字面形式（解释器载荷、代码、脚本内容）。
 * 除原文外还会检查 `decodeURIComponent` 解码后的文本，覆盖 `file://` 与 `%20` 等形式。
 * @param text - 要检查的文本。
 * @param entries - 受保护条目。
 * @returns 命中的条目，未命中返回 `undefined`。
 */
export function textMentions(
  text: string,
  entries: readonly ProtectedEntry[],
): ProtectedEntry | undefined {
  const direct = mentionsIn(normalizeText(text), entries)
  if (direct !== undefined) return direct
  let decoded: string
  try {
    decoded = decodeURIComponent(text)
  } catch {
    // 非法百分号序列：只按原文判定。
    return undefined
  }
  if (decoded === text) return undefined
  return mentionsIn(normalizeText(decoded), entries)
}
