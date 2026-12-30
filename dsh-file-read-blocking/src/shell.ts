/**
 * shell 命令文本的访问通道检测。
 *
 * 按 `;`、`&&`、`||`、`|`、换行、括号切段后逐段处理：`<` / `>` 重定向（内容访问 / 变更访问）；剥掉
 * `sudo` / `env` / `timeout` / `xargs` 这类包装与前缀关键字，找到真正的命令；内容访问类命令
 * （`cat`、`sed`、`grep`、`base64`、`tar`、`cp` …）把每个看起来像路径的参数 realpath 后与
 * 受保护条目比对，`cp` / `mv` / `dd` / 重定向这类同时区分内容访问与变更访问；`sh -c '…'`、`eval …`、
 * `source 脚本`、`bash 脚本`、`python -c '…'` 继续向内解析；`$(…)`、反引号、`<(...)` 与
 * `… | sh` 的载荷单独取出来递归。
 * 命令词本身是路径形态时按受保护路径判定；脚本类命令先检查脚本路径本身（内容为空也拦），
 * 再扫描脚本内容；直接命中之外的祖先 / 范围命中按 `grepAncestor` / `pathsAncestor` 策略判定，
 * 变更访问祖先（`writeAncestorDenial`）无条件拒绝。
 *
 * 判不了的部分（heredoc 正文、变量拼出来的命令、非 shell 解释器里动态构造的路径）
 * 由索引里的提示词兜底；这里只做「宁可多拦」的静态解析。
 */

import { globSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import {
  ancestorDenial,
  canonicalize,
  matchProtectedAll,
  normalizeText,
  statIfExists,
  textMentions,
  writeAncestorDenial,
  type AncestorPolicyOptions,
  type ProtectedEntry,
} from './paths.ts'

/** 一次命中的证据。 */
export interface ShellHit {
  readonly kind: 'read' | 'write'
  readonly entry: ProtectedEntry
  /** 命令里命中时的原样路径（绝对路径）。 */
  readonly evidence: string
}

/** 扫描参数。 */
export interface ShellScanOptions {
  readonly entries: readonly ProtectedEntry[]
  /** 变更访问与内容访问一起保护；`false` 时只看内容访问。 */
  readonly protectMutations: boolean
  /** folder 条目的祖先策略；默认 `deny`。 */
  readonly grepAncestor?: 'allow' | 'deny'
  /** 显式 paths 条目的祖先策略；默认 `inherit`（继承 `grepAncestor`）。 */
  readonly pathsAncestor?: 'allow' | 'deny' | 'inherit'
}

/** 解析深度与规模上限，防止恶意或异常命令把扫描拖死。 */
const MAX_DEPTH = 4
const MAX_SEGMENTS = 512
const MAX_GLOB = 256
const MAX_SCRIPT_BYTES = 256 * 1024
const MAX_SCRIPT_FILES = 16
const MAX_SUBSTITUTION_LENGTH = 4096

/** 会执行「文本」的 shell。 */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'mksh', 'pdksh', 'busybox'])

/** 解释器：值为接收内联代码的参数名。 */
const INTERPRETERS: Readonly<Record<string, readonly string[]>> = {
  python: ['-c'],
  python3: ['-c'],
  node: ['-e', '-p', '--eval', '--print'],
  bun: ['-e'],
  deno: ['eval'],
  ruby: ['-e'],
  perl: ['-e', '-E'],
  php: ['-r'],
  lua: ['-e'],
  Rscript: ['-e'],
}

/** PowerShell / cmd：内联代码与脚本文件都按不透明文本处理。 */
const POWERSHELL = new Set(['pwsh', 'powershell'])
const CMD = new Set(['cmd', 'cmd.exe'])

/** 会访问文件内容的命令。 */
const READ_COMMANDS = new Set([
  'cat', 'bat', 'batcat', 'head', 'tail', 'less', 'more', 'most', 'nl', 'tac',
  'od', 'xxd', 'hexdump', 'strings', 'base64', 'base32', 'basenc', 'uudecode',
  'zcat', 'gzcat', 'bzcat', 'xzcat', 'zstdcat', 'tar', 'unzip', 'cp', 'mv',
  'install', 'ln', 'dd', 'sed', 'awk', 'gawk', 'mawk', 'nawk', 'jq', 'yq',
  'diff', 'cmp', 'patch', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'file', 'wc', 'sort', 'uniq', 'cut', 'tr', 'split', 'csplit',
  'osascript', 'sqlite3', 'git',
  // 压缩 / 打包 / 同步都会取出源文件的完整内容。
  'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'lzma', 'unlzma',
  'zstd', 'unzstd', 'zip', '7z', '7za', 'cpio', 'rsync', 'scp',
  'openssl', 'shasum', 'md5', 'md5sum', 'sha1sum', 'sha256sum', 'cksum',
  'lsof', 'plutil', 'exiftool',
])

/** 只暴露目录结构 / 元数据、不访问文件内容的命令。 */
const LIST_COMMANDS = new Set([
  'ls', 'dir', 'tree', 'find', 'stat', 'readlink', 'realpath', 'du', 'df', 'mdls',
])

/** 会新建 / 修改 / 删除文件的命令。 */
const WRITE_COMMANDS = new Set([
  'tee', 'touch', 'mkdir', 'rm', 'rmdir', 'unlink', 'truncate', 'shred',
  'chmod', 'chown', 'chgrp', 'mkfifo', 'cp', 'mv', 'install', 'ln', 'rsync',
  'sed', 'sort', 'dd', 'patch', 'git', 'configure',
])

/** 前缀关键字：出现时继续往后找真正的命令。 */
const KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!',
  '{', '}', '(', ')', 'time', '!',
])

/** 包装命令：值为需要一起跳过的参数。 */
const WRAPPERS: Readonly<Record<string, { valueFlags?: readonly string[]; duration?: boolean }>> = {
  sudo: { valueFlags: ['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U', '-G', '-D', '-T', '-R'] },
  doas: { valueFlags: ['-u', '-C'] },
  env: {},
  command: {},
  builtin: {},
  exec: {},
  nohup: {},
  nice: { valueFlags: ['-n'] },
  ionice: { valueFlags: ['-c', '-n', '-p', '-P', '-u'] },
  stdbuf: { valueFlags: ['-i', '-o', '-e'] },
  timeout: { duration: true, valueFlags: ['-s', '-k', '--signal', '--kill-after'] },
  gtimeout: { duration: true, valueFlags: ['-s', '-k', '--signal', '--kill-after'] },
  watch: { valueFlags: ['-n', '-d', '-q'] },
  xargs: {
    valueFlags: [
      '-I', '-L', '-n', '-P', '-s', '-E', '-d', '-a',
      '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--replace',
    ],
  },
  flock: { valueFlags: ['-w', '-E'] },
  setsid: {},
  unbuffer: {},
  lockfile: {},
}

interface Token {
  readonly type: 'word' | 'op'
  readonly value: string
}

interface Segment {
  readonly tokens: readonly Token[]
  readonly pipeToNext: boolean
}

interface ScanState {
  readonly depth: number
  readonly files: Set<string>
}

/** 词法切分：引号内的分隔符不算分隔符；重定向与管道是独立词元。 */
function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let word = ''
  let hasWord = false
  const flush = (): void => {
    if (hasWord) {
      tokens.push({ type: 'word', value: word })
      word = ''
      hasWord = false
    }
  }
  const pushOp = (value: string): void => {
    flush()
    tokens.push({ type: 'op', value })
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      const next = text[i + 1]
      if (next !== undefined && next !== '\n') {
        word += next
        hasWord = true
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (ch === "'") {
      hasWord = true
      i += 1
      while (i < text.length && text[i] !== "'") {
        word += text[i]
        i += 1
      }
      i += 1
      continue
    }
    if (ch === '"') {
      hasWord = true
      i += 1
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) {
          word += text[i + 1]
          i += 2
          continue
        }
        word += text[i]
        i += 1
      }
      i += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flush()
      i += 1
      continue
    }
    if (ch === '\n') {
      pushOp('\n')
      i += 1
      continue
    }
    if (ch === '#' && !hasWord) {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    // `2>` / `2>>`：文件描述符数字本身不是参数。
    if (/[0-9]/.test(ch) && !hasWord && (text[i + 1] === '>' || text[i + 1] === '<')) {
      i += 1
      continue
    }
    if ('&|;<>'.includes(ch)) {
      if (ch === '&' && text[i + 1] === '&') { pushOp('&&'); i += 2; continue }
      if (ch === '|' && text[i + 1] === '|') { pushOp('||'); i += 2; continue }
      if (ch === '>' && text[i + 1] === '>') { pushOp('>>'); i += 2; continue }
      if (ch === '>' && text[i + 1] === '|') { pushOp('>|'); i += 2; continue }
      if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') { pushOp('<<<'); i += 3; continue }
      if (ch === '<' && text[i + 1] === '<') { pushOp('<<'); i += 2; continue }
      if (ch === '&' && text[i + 1] === '>') { pushOp('&>'); i += 2; continue }
      if (ch === '>' && text[i + 1] === '&') { pushOp('>&'); i += 2; continue }
      if (ch === '&' && text[i + 1] === '<') { pushOp('&<'); i += 2; continue }
      pushOp(ch)
      i += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      pushOp(ch)
      i += 1
      continue
    }
    word += ch
    hasWord = true
    i += 1
  }
  flush()
  return tokens
}

/** 按语句分隔符切段；`|` 记录在段上，供 `… | sh` 的载荷判定。 */
function segmentize(text: string): Segment[] {
  const separators = new Set([';', '&&', '||', '|', '&', '\n', '(', ')'])
  const segments: Segment[] = []
  let tokens: Token[] = []
  for (const token of tokenize(text)) {
    if (token.type === 'op' && separators.has(token.value)) {
      if (tokens.length > 0) segments.push({ tokens, pipeToNext: token.value === '|' })
      tokens = []
      continue
    }
    tokens.push(token)
  }
  if (tokens.length > 0) segments.push({ tokens, pipeToNext: false })
  return segments
}

/** 展开 `~` 与 `$VAR`；含取不到值的变量时返回 `undefined`。 */
function expand(word: string, vars: ReadonlyMap<string, string>): string | undefined {
  let out = ''
  let i = 0
  while (i < word.length) {
    const ch = word[i]
    if (ch === '~' && i === 0 && (word.length === 1 || word[1] === '/')) {
      out += homedir()
      i += 1
      continue
    }
    if (ch === '$') {
      let name: string
      if (word[i + 1] === '{') {
        const close = word.indexOf('}', i + 2)
        if (close === -1) return undefined
        name = word.slice(i + 2, close)
        i = close + 1
      } else {
        let end = i + 1
        while (end < word.length && /[A-Za-z0-9_]/.test(word[end])) end += 1
        name = word.slice(i + 1, end)
        i = end
        if (name === '') {
          out += '$'
          continue
        }
      }
      const value = vars.get(name) ?? process.env[name]
      if (value === undefined) return undefined
      out += value
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** 词元里的下一个 word（跳过操作符）。 */
function nextWord(tokens: readonly Token[], from: number): { index: number; value: string } | undefined {
  for (let i = from + 1; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.type === 'word') return { index: i, value: token.value }
  }
  return undefined
}

/** 词元里全部 word。 */
function wordsOf(tokens: readonly Token[]): string[] {
  const words: string[] = []
  for (const token of tokens) if (token.type === 'word') words.push(token.value)
  return words
}

/** 赋值语句的形态；返回值是去掉变量名后的表达式。 */
function assignmentOf(word: string): { name: string; value: string } | undefined {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(word)
  if (match === null) return undefined
  return { name: match[1], value: match[2] }
}

/** 剥掉赋值、前缀关键字与包装命令，返回真正的命令与参数。 */
function splitPrefix(words: readonly string[]): { command?: string; args: string[] } {
  let i = 0
  while (i < words.length) {
    const word = words[i]
    if (assignmentOf(word) !== undefined) {
      i += 1
      continue
    }
    const base = basename(word).toLowerCase()
    if (KEYWORDS.has(base)) {
      i += 1
      continue
    }
    const wrapper = WRAPPERS[base]
    if (wrapper !== undefined) {
      i += 1
      while (i < words.length) {
        const arg = words[i]
        if (assignmentOf(arg) !== undefined) {
          i += 1
          continue
        }
        if (wrapper.duration === true && /^\d+(?:\.\d+)?[smhd]?$/.test(arg)) {
          i += 1
          continue
        }
        if (arg.startsWith('-')) {
          i += wrapper.valueFlags?.includes(arg) === true ? 2 : 1
          continue
        }
        break
      }
      continue
    }
    return { command: word, args: words.slice(i + 1) }
  }
  return { args: [] }
}

/** 命令词本身是否像路径（可执行文件 / 脚本）：绝对路径、含 `/`，或以 `~` / `.` 开头。 */
function isPathCommand(word: string): boolean {
  // `.` 是 source 内建，它的脚本参数在下面单独检查，不把 `.` 当成 cwd 路径。
  if (word === '.') return false
  return isAbsolute(word) || word.includes('/') || word.startsWith('~') || word.startsWith('.')
}

/** 路径参数的语义：内容访问、只看目录结构、变更访问。 */
interface PathKinds {
  read: boolean
  list: boolean
  write: boolean
}

/** 把 shell 扫描选项里的祖先策略补上默认值。 */
function ancestorOptionsOf(options: ShellScanOptions): AncestorPolicyOptions {
  return {
    grepAncestor: options.grepAncestor ?? 'deny',
    pathsAncestor: options.pathsAncestor ?? 'inherit',
  }
}

/** 找出命令同时携带的内容访问 / 列目录 / 变更访问语义。 */
function commandKinds(base: string, args: readonly string[]): PathKinds {
  const inPlace = (base === 'sed' || base === 'perl' || base === 'awk' || base === 'sort')
    && args.some(arg => arg === '-i' || arg.startsWith('-i') || arg === '-o' || arg.startsWith('-o') || arg === '--in-place')
  const kinds: PathKinds = {
    read: READ_COMMANDS.has(base),
    list: LIST_COMMANDS.has(base),
    write: WRITE_COMMANDS.has(base) || inPlace,
  }
  if (base === 'find') {
    // find 本身只列名字；一旦挂上 -exec / -ok 就会执行别的命令（可能访问内容），按内容访问处理。
    if (args.some(arg => arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir')) kinds.read = true
    if (args.some(arg => arg === '-delete')) kinds.write = true
  }
  return kinds
}

/**
 * 从命令替换、反引号与进程替换里取出内层命令文本。
 * 双引号内的替换照样生效（shell 也如此），单引号内不展开。
 */
function extractSubstitutions(text: string): string[] {
  const out: string[] = []
  let quote: '"' | "'" | null = null
  const matchParen = (start: number): number => {
    let depth = 1
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1
      else if (text[i] === ')') {
        depth -= 1
        if (depth === 0) return i
      }
    }
    return -1
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      i += 1
      continue
    }
    if (ch === "'") {
      quote = "'"
      i += 1
      continue
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"'
      i += 1
      continue
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end === -1) {
        i += 1
        continue
      }
      if (end - i - 1 <= MAX_SUBSTITUTION_LENGTH) out.push(text.slice(i + 1, end))
      i = end + 1
      continue
    }
    if ((ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(') {
      const end = matchParen(i + 2)
      if (end === -1) {
        i += 1
        continue
      }
      if (end - i - 2 <= MAX_SUBSTITUTION_LENGTH) out.push(text.slice(i + 2, end))
      i = end + 1
      continue
    }
    i += 1
  }
  return out
}

/** 加载一个脚本文件；超过上限或取不到时返回 `undefined`。 */
function readScript(path: string, cwd: string, state: ScanState): string | undefined {
  const expanded = expand(path, new Map())
  if (expanded === undefined || expanded.trim() === '') return undefined
  const absolute = isAbsolute(expanded) ? expanded : join(cwd, expanded)
  const canonical = canonicalize(absolute)
  if (state.files.has(canonical)) return undefined
  const info = statIfExists(canonical)
  if (info?.isFile() !== true || info.size > MAX_SCRIPT_BYTES) return undefined
  if (state.files.size >= MAX_SCRIPT_FILES) return undefined
  state.files.add(canonical)
  try {
    return readFileSync(canonical, 'utf8')
  } catch {
    return undefined
  }
}

/** 检查一个路径词元；内容访问只看真实存在的目标，变更访问允许目标尚不存在。 */
function checkPath(
  value: string,
  kinds: PathKinds,
  cwd: string,
  options: ShellScanOptions,
  vars: ReadonlyMap<string, string>,
): ShellHit | undefined {
  const needsContent = kinds.read
  const needsListing = kinds.list
  const needsWrite = kinds.write && options.protectMutations
  if (!needsContent && !needsListing && !needsWrite) return undefined
  const expanded = expand(value, vars)
  if (expanded === undefined) return undefined
  const trimmed = expanded.trim()
  if (trimmed === '' || trimmed === '-' || trimmed === '/dev/null' || trimmed === '/dev/stdin') return undefined

  let candidates: readonly string[]
  if (/[*?[{]/.test(trimmed)) {
    try {
      const pattern = isAbsolute(trimmed) ? trimmed : join(cwd, trimmed)
      candidates = globSync(pattern).slice(0, MAX_GLOB)
    } catch {
      return undefined
    }
  } else {
    candidates = [trimmed]
  }

  for (const candidate of candidates) {
    const absolute = isAbsolute(candidate) ? candidate : join(cwd, candidate)
    const canonical = canonicalize(absolute)
    const info = statIfExists(canonical)
    const exists = info !== undefined
    const matches = matchProtectedAll(options.entries, canonical)
    if (matches.length > 0) {
      for (const entry of matches) {
        if (needsContent && exists) return { kind: 'read', entry, evidence: absolute }
        // 列目录 / 看元数据：条目允许「只拦内容访问」时放行，否则同样算访问到结构。
        if (needsListing && entry.listable !== true && exists) return { kind: 'read', entry, evidence: absolute }
        if (needsWrite) return { kind: 'write', entry, evidence: absolute }
      }
      continue
    }
    // 直接命中未中时看祖先：只有已存在的目录才可能是包含受保护条目的搜索 / 列目录范围，
    // 普通文件不可能是范围本身；内容访问 / 列目录按条目策略，变更访问祖先无条件拒绝。
    if ((needsContent || needsListing) && info?.isDirectory() === true) {
      const denied = ancestorDenial(options.entries, canonical, ancestorOptionsOf(options))
      if (denied !== undefined) return { kind: 'read', entry: denied, evidence: absolute }
    }
    if (needsWrite) {
      const nested = writeAncestorDenial(options.entries, canonical)
      if (nested !== undefined) return { kind: 'write', entry: nested, evidence: absolute }
    }
  }
  return undefined
}

/** 一段命令的处理结果：命中，或 `cd` 之后的新工作目录。 */
interface SegmentResult {
  readonly hit?: ShellHit
  readonly cwd?: string
}

/** 处理一段命令。 */
function scanSegment(
  segment: Segment,
  cwd: string,
  options: ShellScanOptions,
  state: ScanState,
  vars: Map<string, string>,
): SegmentResult {
  const words = wordsOf(segment.tokens)
  for (const word of words) {
    const assignment = assignmentOf(word)
    if (assignment !== undefined) vars.set(assignment.name, expand(assignment.value, vars) ?? assignment.value)
  }

  // 重定向：内容访问与变更访问都按目标路径判定。
  for (let i = 0; i < segment.tokens.length; i += 1) {
    const token = segment.tokens[i]
    if (token.type !== 'op') continue
    if (token.value === '>' || token.value === '>>' || token.value === '>|' || token.value === '&>') {
      const next = nextWord(segment.tokens, i)
      if (next === undefined) continue
      i = next.index
      const hit = checkPath(next.value, { read: false, list: false, write: true }, cwd, options, vars)
      if (hit !== undefined) return { hit }
      continue
    }
    if (token.value === '<' || token.value === '<<<') {
      const next = nextWord(segment.tokens, i)
      if (next === undefined) continue
      i = next.index
      const hit = checkPath(next.value, { read: true, list: false, write: false }, cwd, options, vars)
      if (hit !== undefined) return { hit }
      continue
    }
    if (token.value === '<<' || token.value === '<<-') {
      const next = nextWord(segment.tokens, i)
      if (next !== undefined) i = next.index
    }
  }

  const { command, args } = splitPrefix(words)
  if (command === undefined) return {}
  const base = basename(command).toLowerCase()

  // 命令本身是路径形态（可执行文件 / 脚本）：落在受保护路径里就直接拒绝。
  // 裸命令名（`cat` / `bash`）不按 cwd 解析，避免把普通命令当成路径。
  if (isPathCommand(command)) {
    const expandedCommand = expand(command, vars)
    if (expandedCommand !== undefined) {
      const absoluteCommand = isAbsolute(expandedCommand) ? expandedCommand : resolve(cwd, expandedCommand)
      const matched = matchProtectedAll(options.entries, absoluteCommand)
      if (matched.length > 0) return { hit: { kind: 'read', entry: matched[0], evidence: command } }
    }
  }

  if (base === 'cd') {
    const target = args[0]
    if (target === undefined || target === '-') return {}
    const expanded = expand(target, vars)
    if (expanded === undefined) return {}
    return { cwd: isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded) }
  }

  if (base === 'eval') {
    const payload = args.join(' ')
    const hit = scanText(payload, cwd, options, { depth: state.depth + 1, files: state.files })
    return hit === undefined ? {} : { hit }
  }

  if (base === '.' || base === 'source') {
    const script = args.find(arg => !arg.startsWith('-'))
    if (script === undefined) return {}
    // 脚本路径本身在受保护范围内时，即使内容为空 / 取不到也拒绝。
    const scriptHit = checkPath(script, { read: true, list: false, write: false }, cwd, options, vars)
    if (scriptHit !== undefined) return { hit: scriptHit }
    const text = readScript(script, cwd, state)
    if (text === undefined) return {}
    const hit = scanText(text, cwd, options, { depth: state.depth + 1, files: state.files })
    return hit === undefined ? {} : { hit }
  }

  if (SHELLS.has(base)) {
    return scanShellInvocation(args, cwd, options, state, vars)
  }

  if (POWERSHELL.has(base) || CMD.has(base)) {
    const code = inlinePayload(args, base === 'cmd' || base === 'cmd.exe' ? ['/c', '/C'] : ['-c', '-Command', '/c', '/Command'])
    if (code === undefined) return {}
    const entry = textMentions(code, options.entries)
    return entry === undefined ? {} : { hit: { kind: 'read', entry, evidence: code.trim() } }
  }

  const interpreterFlags = INTERPRETERS[base]
  if (interpreterFlags !== undefined) {
    const code = inlinePayload(args, interpreterFlags)
    if (code !== undefined) {
      const entry = textMentions(code, options.entries)
      if (entry !== undefined) return { hit: { kind: 'read', entry, evidence: code.trim() } }
    }
    const script = interpreterScriptArg(args, interpreterFlags)
    if (script !== undefined) {
      // 脚本路径本身在受保护范围内时，即使内容为空 / 取不到也拒绝。
      const scriptHit = checkPath(script, { read: true, list: false, write: false }, cwd, options, vars)
      if (scriptHit !== undefined) return { hit: scriptHit }
      const text = readScript(script, cwd, state)
      const entry = text === undefined ? undefined : textMentions(text, options.entries)
      if (entry !== undefined) return { hit: { kind: 'read', entry, evidence: script } }
    }
    return {}
  }

  const kinds = commandKinds(base, args)
  if (!kinds.read && !kinds.list && !kinds.write) return {}

  for (const arg of args) {
    if (base === 'dd') {
      if (arg.startsWith('if=')) {
        const hit = checkPath(arg.slice(3), { read: true, list: false, write: false }, cwd, options, vars)
        if (hit !== undefined) return { hit }
      } else if (arg.startsWith('of=')) {
        const hit = checkPath(arg.slice(3), { read: false, list: false, write: true }, cwd, options, vars)
        if (hit !== undefined) return { hit }
      }
      continue
    }
    if (arg.startsWith('-') && !arg.includes('=')) continue
    if (assignmentOf(arg) !== undefined) continue
    // 命令替换的内部已经被单独递归过；这里补一次字面比对，
    // 覆盖 `cat "$(echo /x)"` 这类「替换结果就是受保护路径」的形式。
    if (kinds.read && (arg.includes('$(') || arg.includes('`'))) {
      const entry = textMentions(arg, options.entries)
      if (entry !== undefined) return { hit: { kind: 'read', entry, evidence: arg } }
    }
    const equal = arg.indexOf('=')
    const value = arg.startsWith('-') && equal > 0 ? arg.slice(equal + 1) : arg
    const hit = checkPath(value, kinds, cwd, options, vars)
    if (hit !== undefined) return { hit }
  }
  return {}
}

/** 内联代码参数（`-c`、`--eval`、`/c`），支持 `--flag=code`。 */
function inlinePayload(
  args: readonly string[],
  flags: readonly string[],
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (flags.includes(arg)) return args[i + 1]
    for (const flag of flags) {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
    }
  }
  return undefined
}

/** 解释器真正执行的脚本参数：跳过内联代码标志（及其取值）与其它选项。 */
function interpreterScriptArg(
  args: readonly string[],
  flags: readonly string[],
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (flags.includes(arg)) {
      i += 1
      continue
    }
    if (flags.some(flag => arg.startsWith(`${flag}=`))) continue
    if (arg.startsWith('-')) continue
    return arg
  }
  return undefined
}

/** `sh [-c 载荷] [脚本]`：有 `-c` 解析载荷，否则加载脚本继续解析。 */
function scanShellInvocation(
  args: readonly string[],
  cwd: string,
  options: ShellScanOptions,
  state: ScanState,
  vars: ReadonlyMap<string, string>,
): SegmentResult {
  const code = inlinePayload(args, ['-c', '--command'])
  if (code !== undefined) {
    const hit = scanText(code, cwd, options, { depth: state.depth + 1, files: state.files })
    return hit === undefined ? {} : { hit }
  }
  for (const arg of args) {
    if (arg.startsWith('-') && arg.length <= 6 && /^-[A-Za-z]+$/.test(arg) && arg.includes('c')) {
      const index = args.indexOf(arg)
      const payload = args[index + 1]
      if (payload !== undefined) {
        const hit = scanText(payload, cwd, options, { depth: state.depth + 1, files: state.files })
        return hit === undefined ? {} : { hit }
      }
    }
  }
  const script = args.find(arg => !arg.startsWith('-'))
  if (script === undefined) return {}
  // 脚本路径本身在受保护范围内时，即使内容为空 / 取不到也拒绝。
  const scriptHit = checkPath(script, { read: true, list: false, write: false }, cwd, options, vars)
  if (scriptHit !== undefined) return { hit: scriptHit }
  const text = readScript(script, cwd, state)
  if (text === undefined) return {}
  const hit = scanText(text, cwd, options, { depth: state.depth + 1, files: state.files })
  return hit === undefined ? {} : { hit }
}

/** `… | sh` 时，生产者真正交给 shell 的文本。 */
function producerPayload(
  segment: Segment,
  cwd: string,
  state: ScanState,
): string | undefined {
  const { command, args } = splitPrefix(wordsOf(segment.tokens))
  if (command === undefined) return undefined
  const base = basename(command).toLowerCase()
  if (base === 'echo' || base === 'printf' || base === 'print' || base === 'base64') return args.join(' ')
  if (base === 'cat') {
    const file = args.find(arg => !arg.startsWith('-'))
    return file === undefined ? undefined : readScript(file, cwd, state)
  }
  return undefined
}

/** 递归扫描一段命令文本。 */
function scanText(
  text: string,
  cwd: string,
  options: ShellScanOptions,
  state: ScanState,
): ShellHit | undefined {
  if (state.depth > MAX_DEPTH || text.trim() === '') return undefined
  for (const inner of extractSubstitutions(text)) {
    const hit = scanText(inner, cwd, options, { depth: state.depth + 1, files: state.files })
    if (hit !== undefined) return hit
  }
  const segments = segmentize(text).slice(0, MAX_SEGMENTS)
  const vars = new Map<string, string>()
  let current = cwd
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    const result = scanSegment(segment, current, options, state, vars)
    if (result.hit !== undefined) return result.hit
    if (result.cwd !== undefined) current = result.cwd
    if (!segment.pipeToNext) continue
    const consumer = segments[index + 1]
    if (consumer === undefined) continue
    const { command } = splitPrefix(wordsOf(consumer.tokens))
    if (command === undefined || !SHELLS.has(basename(command).toLowerCase())) continue
    const payload = producerPayload(segment, current, state)
    if (payload === undefined) continue
    const hit = scanText(payload, current, options, { depth: state.depth + 1, files: state.files })
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * 扫描一条 shell 命令文本。
 * @param command - 模型给出的完整命令。
 * @param cwd - 会话当前工作目录，相对路径按它解析。
 * @param options - 受保护条目与变更访问保护开关。
 * @returns 命中（带命中的路径与访问语义），未命中返回 `undefined`。
 */
export function scanShell(
  command: string,
  cwd: string,
  options: ShellScanOptions,
): ShellHit | undefined {
  if (command.trim() === '') return undefined
  return scanText(command, cwd, options, { depth: 0, files: new Set() })
}

/** 一段文本里是否出现受保护路径的字面形式（解释器载荷 / run_code 使用）。 */
export function scanTextForProtected(text: string, entries: readonly ProtectedEntry[]): ProtectedEntry | undefined {
  if (text.trim() === '' || entries.length === 0) return undefined
  return textMentions(text, entries)
}

/** 供测试与提示词使用：归一化后的文本。 */
export { normalizeText }
