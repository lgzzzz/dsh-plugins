/**
 * 静态识别 bash 命令里的 sudo 调用（用于 `tools/pre-execute` 拦截）。
 *
 * 只做轻量 shell 词法分析：按 `;`、`&&`、`||`、`|`、`&`、换行与括号切段，跳过引号、注释、
 * 重定向目标与环境变量赋值，剥掉 `env` / `command` / `timeout` / `nohup` / `xargs` 等包装命令，
 * 再看真正的命令名是否为 `sudo`；`bash -c` / `sh -c` / `eval`、命令替换（`$(…)`、反引号）
 * 与 `echo … | sh` 的载荷会递归扫描。
 *
 * 这是尽力而为的静态提示：变量拼出的命令、运行脚本文件里的 sudo、无法解码的载荷都看不出来，
 * 由工具说明与系统提示引导整段命令改用 `sudo_bash`。`echo sudo`、`grep sudo file`、注释与
 * 重定向里的字面量不会误判。
 */

const MAX_DEPTH = 4
const MAX_SEGMENTS = 512
const MAX_SUBSTITUTION_LENGTH = 4096

/** 会执行「文本」的 shell。 */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'mksh', 'pdksh', 'busybox'])

/** 前缀关键字：出现时继续往后找真正的命令。 */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}'])

/** 包装命令：值为需要一起跳过的参数。 */
const WRAPPERS: Readonly<Record<string, { valueFlags?: readonly string[]; duration?: boolean }>> = {
  env: { valueFlags: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'] },
  command: {},
  builtin: {},
  exec: { valueFlags: ['-a'] },
  time: {},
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
  setsid: {},
  unbuffer: {},
  lockfile: {},
  caffeinate: {},
}

/** 重定向操作符：它们后面的 word 是目标文件，不是参数。 */
const REDIRECTIONS = new Set(['>', '>>', '>|', '<', '<<', '<<<', '&>', '>&', '&<', '<&', '<>'])

interface Token {
  readonly type: 'word' | 'op'
  readonly value: string
}

interface Segment {
  readonly tokens: readonly Token[]
  readonly pipeToNext: boolean
}

/** 命令名取 basename 并转小写。 */
function basenameOf(word: string): string {
  const slash = word.lastIndexOf('/')
  return (slash === -1 ? word : word.slice(slash + 1)).toLowerCase()
}

/** 赋值语句 `NAME=value`。 */
function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
}

/**
 * 去掉 heredoc 的正文：正文是数据而不是命令，避免把 `cat <<EOF` 里的 sudo 误判成调用。
 * 终止行本身也一起移除（外层只关心命令结构）。找不到终止行时丢弃剩余文本。
 */
function stripHeredocBodies(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      out += text.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1)
      const stop = end === -1 ? text.length : end + 1
      out += text.slice(i, stop)
      i = stop
      continue
    }
    if (ch === '"') {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === '\\') {
          j += 2
          continue
        }
        if (text[j] === '"') {
          j += 1
          break
        }
        j += 1
      }
      out += text.slice(i, j)
      i = j
      continue
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      let j = i + 2
      let stripTabs = false
      if (text[j] === '-') {
        stripTabs = true
        j += 1
      }
      while (text[j] === ' ' || text[j] === '\t') j += 1
      let delimiter = ''
      while (j < text.length) {
        const c = text[j] as string
        if (c === "'" || c === '"') {
          const quote = c
          j += 1
          while (j < text.length && text[j] !== quote) {
            if (quote === '"' && text[j] === '\\') {
              delimiter += text[j + 1] ?? ''
              j += 2
              continue
            }
            delimiter += text[j]
            j += 1
          }
          j += 1
          continue
        }
        if (c === '\\') {
          delimiter += text[j + 1] ?? ''
          j += 2
          continue
        }
        if (/[ \t\r\n;&|<>()]/.test(c)) break
        delimiter += c
        j += 1
      }
      const lineEnd = text.indexOf('\n', j)
      if (lineEnd === -1) {
        out += text.slice(i)
        break
      }
      out += text.slice(i, lineEnd + 1)
      if (delimiter === '') {
        i = lineEnd + 1
        continue
      }
      let cursor = lineEnd + 1
      while (cursor <= text.length) {
        const nextEnd = text.indexOf('\n', cursor)
        const line = nextEnd === -1 ? text.slice(cursor) : text.slice(cursor, nextEnd)
        const comparable = stripTabs ? line.replace(/^\t+/, '') : line
        if (comparable === delimiter) {
          cursor = nextEnd === -1 ? text.length : nextEnd + 1
          break
        }
        if (nextEnd === -1) {
          cursor = text.length
          break
        }
        cursor = nextEnd + 1
      }
      i = cursor
      continue
    }
    out += ch
    i += 1
  }
  return out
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
    const ch = text[i] as string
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
        if (text[i] === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1] as string)) {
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
      if (ch === '&' && text[i + 1] === '&') {
        pushOp('&&')
        i += 2
        continue
      }
      if (ch === '|' && text[i + 1] === '|') {
        pushOp('||')
        i += 2
        continue
      }
      if (ch === '>' && text[i + 1] === '>') {
        pushOp('>>')
        i += 2
        continue
      }
      if (ch === '>' && text[i + 1] === '|') {
        pushOp('>|')
        i += 2
        continue
      }
      if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') {
        pushOp('<<<')
        i += 3
        continue
      }
      if (ch === '<' && text[i + 1] === '<') {
        pushOp('<<')
        i += 2
        continue
      }
      if (ch === '&' && text[i + 1] === '>') {
        pushOp('&>')
        i += 2
        continue
      }
      if (ch === '>' && text[i + 1] === '&') {
        pushOp('>&')
        i += 2
        continue
      }
      if (ch === '&' && text[i + 1] === '<') {
        pushOp('&<')
        i += 2
        continue
      }
      if (ch === '<' && text[i + 1] === '&') {
        pushOp('<&')
        i += 2
        continue
      }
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

/** 取词元里的 word（跳过重定向操作符后面的目标文件）。 */
function wordsOf(tokens: readonly Token[]): string[] {
  const words: string[] = []
  let skipTarget = false
  for (const token of tokens) {
    if (token.type === 'op') {
      if (REDIRECTIONS.has(token.value)) skipTarget = true
      continue
    }
    if (skipTarget) {
      skipTarget = false
      continue
    }
    words.push(token.value)
  }
  return words
}

/** 剥掉赋值、前缀关键字与包装命令，返回真正的命令与参数。 */
function splitPrefix(words: readonly string[]): { command?: string; args: string[] } {
  let i = 0
  while (i < words.length) {
    const word = words[i] as string
    if (isAssignment(word)) {
      i += 1
      continue
    }
    const base = basenameOf(word)
    if (KEYWORDS.has(base)) {
      i += 1
      continue
    }
    if (base === 'sudo') return { command: word, args: words.slice(i + 1) }
    // `command -v sudo` / `command -V sudo` 只是查询，不执行后面的命令。
    if (base === 'command' && (words[i + 1] === '-v' || words[i + 1] === '-V')) return { args: [] }
    const wrapper = WRAPPERS[base]
    if (wrapper !== undefined) {
      i += 1
      while (i < words.length) {
        const arg = words[i] as string
        if (isAssignment(arg)) {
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

/** 从命令替换、反引号与进程替换里取出内层命令文本；单引号内不展开。 */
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

/** 内联代码参数：`bash -c '…'`、`bash -lc '…'` 与 `--command=…`。 */
function inlineShellPayload(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string
    if (arg === '-c' || arg === '--command') return args[i + 1]
    if (arg.startsWith('--command=')) return arg.slice('--command='.length)
    if (arg.startsWith('-') && arg.length > 1 && !arg.startsWith('--') && /^-[A-Za-z]+$/.test(arg) && arg.includes('c')) {
      return args[i + 1]
    }
  }
  return undefined
}

/** `echo … | sh` 时生产者交给 shell 的文本。 */
function producerPayload(segment: Segment): string | undefined {
  const { command, args } = splitPrefix(wordsOf(segment.tokens))
  if (command === undefined) return undefined
  const base = basenameOf(command)
  if (base === 'echo' || base === 'printf' || base === 'print') return args.join(' ')
  return undefined
}

/** 在 `find … -exec sudo …` 里找内嵌命令。 */
function findExecContainsSudo(args: readonly string[], depth: number): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg !== '-exec' && arg !== '-execdir' && arg !== '-ok' && arg !== '-okdir') continue
    const inner: string[] = []
    for (let j = i + 1; j < args.length; j += 1) {
      const value = args[j] as string
      if (value === ';' || value === '+') break
      inner.push(value)
    }
    const { command, args: innerArgs } = splitPrefix(inner)
    if (command === undefined) continue
    if (basenameOf(command) === 'sudo') return true
    if (scanNested(command, innerArgs, depth + 1)) return true
  }
  return false
}

/** 扫描一个命令及其参数能直接展开出的嵌套文本。 */
function scanNested(command: string, args: readonly string[], depth: number): boolean {
  const base = basenameOf(command)
  if (base === 'sudo') return true
  if (SHELLS.has(base) || base === 'su') {
    const payload = inlineShellPayload(args)
    if (payload !== undefined && scanText(payload, depth)) return true
  }
  if (base === 'eval') {
    const payload = args.join(' ')
    if (scanText(payload, depth)) return true
  }
  if (base === 'find') return findExecContainsSudo(args, depth)
  return false
}

/** 递归扫描一段命令文本。 */
function scanText(text: string, depth: number): boolean {
  if (depth > MAX_DEPTH || text.trim() === '') return false
  const cleaned = stripHeredocBodies(text)
  for (const inner of extractSubstitutions(cleaned)) {
    if (scanText(inner, depth + 1)) return true
  }
  const segments = segmentize(cleaned).slice(0, MAX_SEGMENTS)
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as Segment
    const { command, args } = splitPrefix(wordsOf(segment.tokens))
    if (command !== undefined && scanNested(command, args, depth + 1)) return true
    if (!segment.pipeToNext) continue
    const consumer = segments[index + 1]
    if (consumer === undefined) continue
    const consumerSplit = splitPrefix(wordsOf(consumer.tokens))
    if (consumerSplit.command === undefined) continue
    const consumerBase = basenameOf(consumerSplit.command)
    if (!SHELLS.has(consumerBase) && consumerBase !== 'su') continue
    const payload = producerPayload(segment)
    if (payload !== undefined && scanText(payload, depth + 1)) return true
  }
  return false
}

/**
 * 判断一段 bash 命令文本里是否直接调用了 sudo。
 * @param command - 模型交给 `bash` 工具的命令文本。
 * @returns 命中返回 `true`；不确定或未命中返回 `false`。
 */
export function scanCommandForSudo(command: string): boolean {
  if (command.trim() === '') return false
  return scanText(command, 0)
}
