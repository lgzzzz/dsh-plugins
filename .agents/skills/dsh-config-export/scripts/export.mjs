#!/usr/bin/env node
/**
 * dsh-config-export —— 把 DSH 主目录里的用户配置导出到本仓库的同步目录。
 *
 * 目标：换一台主机、换一个用户名、换一个安装位置也能导入。所有与主机相关的绝对路径
 * 在导出时换成占位符（{{DSH_HOME}} / {{HOME}} / {{WORKSPACE}} / {{DSH_INSTALL}}），
 * 由 dsh-config-import 在目标主机上展开成当地路径。
 *
 * 零依赖、Node 22+，只支持 Linux 与 macOS。脚本只用自身位置推断工作区，
 * 不写死任何绝对路径，也不假设 cwd。所有文本文件（包括 AGENTS.md 与技能正文）
 * 都做占位符替换；未知的 {{TOKEN}} 原样保留，由导入方决定是否展开。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname, platform, arch, release } from 'node:os'
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 同步目录格式标识：导入技能据此判断 manifest 是否属于本组技能。 */
const TOOL = 'dsh-config-sync'
/** 2：AGENTS.md 与技能正文也做路径占位符替换，manifest 的 tokenized 更精细。 */
const FORMAT = 2
const SUPPORTED_FORMATS = new Set([1, 2])

/** 脚本自身位置：技能目录 = scripts/..，工作区 = 技能目录的上三级。 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

const SUPPORTED_PLATFORMS = new Set(['linux', 'darwin'])
const CASE_INSENSITIVE_FS = process.platform === 'darwin'
const SENSITIVE_EXPORT_FILES = new Set(['.env', '.credentials.yaml'])
const SKIPPED_OS_FILES = new Set(['.ds_store'])
const FOREIGN_PATHS_LIMIT = 50

/** 每个 profile 里算「用户配置」的文件：其余是安装产物或运行期状态。 */
const PROFILE_CONFIG_FILES = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml']

/** 已知不导出项与原因（存在才写进 manifest.excluded）。 */
const KNOWN_EXCLUSIONS = [
  ['.credentials.yaml', '凭据存储，含密钥；默认不同步（需要时加 --include-credentials）'],
  ['.env', '环境变量，可能含 API key；默认不同步（需要时加 --include-env）'],
  ['sessions', '会话记录，按主机与会话存档，不属于配置'],
  ['storages', '插件运行期数据（代理节点、数据库连接、定时任务等）'],
  ['state', '插件运行期状态'],
  ['cache', '缓存'],
  ['attachments', '附件'],
  ['proxy', '代理内核运行期产物'],
  ['llm-deepseek', '账号与附件索引'],
  ['dsh-runtimes', '运行时下载物'],
  ['profiles/*/node_modules', '依赖安装产物，导入后由 pnpm 重建'],
  ['profiles/*/pnpm-lock.yaml', '锁文件含主机绝对路径，导入后由 pnpm 重建'],
  ['profiles/*/.plugin-manager', '插件管理器的本机状态'],
]

const USAGE = `用法: node export.mjs [选项]

把 DSH 主目录（默认 $DSH_HOME 或 ~/.dsh）下的用户配置导出到同步目录
（默认 <工作区>/dsh-config-sync），供另一台主机用 dsh-config-import 导入。

  选项:
  --home <目录>          DSH 主目录，默认 $DSH_HOME 或 ~/.dsh
  --sync <目录>          同步目录，默认 <工作区>/dsh-config-sync
  --workspace <目录>     工作区根，默认由脚本位置推断（含 .agents/skills 或 .git 的最近祖先）
  --profiles <名称…>     只导出这些 profile（逗号分隔），默认全部
  --include-env          同时导出 .env（可能含密钥，提交前确认）
  --include-credentials  同时导出 .credentials.yaml（含密钥，慎用）
  --dry-run              只打印计划，不写文件
  --json                 以 JSON 输出本次摘要（便于自动化）
  -h, --help             显示本帮助
`

/**
 * 解析命令行：`--key value`、`--key=value`，以及一组布尔开关。
 * @param {string[]} argv - 不含 node 与脚本名的参数列表。
 * @returns {{values: Record<string, string>, flags: Set<string>, errors: string[]}} 解析结果。
 */
function parseArgs(argv) {
  const VALUE_KEYS = new Set(['home', 'sync', 'workspace', 'profiles'])
  const BOOL_KEYS = new Set(['include-env', 'include-credentials', 'dry-run', 'json', 'help'])
  const values = {}
  const flags = new Set()
  const errors = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (typeof token !== 'string' || token.length === 0) continue
    if (token === '-h' || token === '--help') {
      flags.add('help')
      continue
    }
    if (!token.startsWith('--')) {
      errors.push(`不认识的参数: ${token}`)
      continue
    }
    const equal = token.indexOf('=')
    if (equal > 0) {
      const key = token.slice(2, equal)
      if (VALUE_KEYS.has(key)) {
        const value = token.slice(equal + 1)
        if (value.length === 0) errors.push(`--${key} 缺少取值`)
        else values[key] = value
      } else if (BOOL_KEYS.has(key)) {
        errors.push(`--${key} 不接受取值`)
      } else {
        errors.push(`不认识的选项: --${key}`)
      }
      continue
    }
    const key = token.slice(2)
    if (BOOL_KEYS.has(key)) {
      flags.add(key)
      continue
    }
    if (!VALUE_KEYS.has(key)) {
      errors.push(`不认识的选项: --${key}`)
      continue
    }
    const next = argv[index + 1]
    if (typeof next !== 'string' || next.length === 0 || next.startsWith('--')) {
      errors.push(`--${key} 缺少取值`)
      continue
    }
    values[key] = next
    index += 1
  }
  return { values, flags, errors }
}

/** 打印帮助并以 0 退出。 */
function printHelp() {
  process.stdout.write(`${USAGE}\n`)
  process.exit(0)
}

/**
 * 判断平台是否受支持：只支持 Linux（linux）与 macOS（darwin）。
 * @param {string} [platformName] - 平台名；默认 process.platform。
 * @returns {boolean} 受支持时为 true。
 */
function platformSupported(platformName = process.platform) {
  return SUPPORTED_PLATFORMS.has(platformName)
}

/**
 * platformSupported 的别名。
 * @param {string} [platformName] - 平台名；默认 process.platform。
 * @returns {boolean} 受支持时为 true。
 */
function isSupportedPlatform(platformName = process.platform) {
  return platformSupported(platformName)
}

/**
 * 判断 child 是否在 parent 之内（含同一路径）。
 * @param {string} child - 待判断的路径。
 * @param {string} parent - 期望的父目录。
 * @param {{relative: Function, isAbsolute: Function, sep: string}} [pathApi] - 路径实现；默认 POSIX。
 * @returns {boolean} 在内部时为 true。
 */
function isInside(child, parent, pathApi = posix) {
  const rel = pathApi.relative(parent, child)
  if (rel === '') return true
  if (pathApi.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${pathApi.sep}`)
}

/**
 * 统一成正斜杠：只转换本机路径分隔符（或调用方显式指定的分隔符）。
 * POSIX 上文件名里的字面反斜杠不是分隔符，必须保留。
 * @param {string} value - 路径文本。
 * @param {string} [separator] - 要转换的分隔符；默认本机 sep。
 * @returns {string} 正斜杠路径。
 */
function fwd(value, separator = sep) {
  return value.split(separator).join('/')
}

/**
 * 从脚本自身位置推断工作区根。
 * 优先 `<工作区>/.agents/skills/<技能>` 或 `<工作区>/.dsh/skills/<技能>` 形态，
 * 其次找最近的 `.git` 祖先。
 * @param {string} startDir - 起点目录。
 * @returns {string | undefined} 工作区绝对路径；都找不到时 undefined。
 */
function detectWorkspace(startDir) {
  const start = realpathSync(startDir)
  for (let current = start; ; current = dirname(current)) {
    const agentRoot = join(current, '.agents')
    const dshRoot = join(current, '.dsh')
    if (isInside(start, agentRoot) || isInside(start, dshRoot)) return current
    if (dirname(current) === current) break
  }
  for (let current = start; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current
    if (dirname(current) === current) break
  }
  return undefined
}

/**
 * 判断某个目录是不是 DSH 包根（package.json 的 name 为 @deepseek-ai/dsh）。
 * @param {string} dir - 候选目录。
 * @returns {boolean} 是 DSH 包根时为 true。
 */
function isDshPackageRoot(dir) {
  const pkg = readJsonIfExists(join(dir, 'package.json'))
  return pkg?.name === '@deepseek-ai/dsh'
}

/**
 * 从一个可执行文件（或包内文件）向上找 DSH 包根。
 * 同时检查 npm 全局 shim 旁边的 `node_modules/@deepseek-ai/dsh` 与 `lib/node_modules/...`。
 * @param {string} start - 可执行文件路径。
 * @returns {string | undefined} DSH 安装根；找不到时 undefined。
 */
function findDshPackageRoot(start) {
  let resolved
  try {
    resolved = realpathSync(start)
  } catch {
    resolved = start
  }
  let current
  try {
    current = statSync(resolved).isFile() ? dirname(resolved) : resolved
  } catch {
    current = dirname(resolved)
  }
  for (let depth = 0; depth < 12; depth += 1) {
    for (const candidate of [
      current,
      join(current, 'node_modules', '@deepseek-ai', 'dsh'),
      join(current, 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    ]) {
      if (isDshPackageRoot(candidate)) return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * 按 PATH（用 ':' 分隔）顺序列出 `name` 的候选可执行文件路径（不访问文件系统）。
 * 条目原样解析：不剥离成对双引号、不裁剪空白；POSIX PATH 里引号与空白都是合法文件名字符。
 * @param {string} name - 可执行文件名（如 dsh）。
 * @param {{env?: Record<string, string | undefined>}} [options] - 测试用覆盖。
 * @returns {string[]} 候选路径（按查找顺序）。
 */
function cliExecutableCandidates(name, options = {}) {
  const env = options.env ?? process.env
  const rawPath = typeof env.PATH === 'string' ? env.PATH : ''
  const directories = rawPath.split(':').filter(Boolean)
  const candidates = []
  const seen = new Set()
  for (const directory of directories) {
    const candidate = posix.join(directory, name)
    if (seen.has(candidate)) continue
    seen.add(candidate)
    candidates.push(candidate)
  }
  return candidates
}

/** 过滤出实际存在且可执行的候选（检查 X_OK 并解析真实路径）。 */
function existingCliExecutables(name, options = {}) {
  const results = []
  const seen = new Set()
  for (const candidate of cliExecutableCandidates(name, options)) {
    let stat
    try {
      stat = statSync(candidate)
      if (!stat.isFile()) continue
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    let absolute = candidate
    try {
      absolute = realpathSync(candidate)
    } catch {
      // 保留原路径即可
    }
    if (seen.has(absolute)) continue
    seen.add(absolute)
    results.push(absolute)
  }
  return results
}

/**
 * 在 PATH 里找 `dsh` 可执行文件，再定位 DSH 包根。
 * 不依赖 `which`；npm 全局布局、nvm、Homebrew 都可识别。
 * @param {{env?: Record<string, string | undefined>}} [options] - 测试用覆盖。
 * @returns {string | undefined} DSH 安装根；找不到时 undefined。
 */
function detectDshInstallFromCli(options = {}) {
  for (const executable of existingCliExecutables('dsh', options)) {
    const root = findDshPackageRoot(executable)
    if (root !== undefined) return root
  }
  return undefined
}

/**
 * 从一个字符串（典型是 profile package.json 里的依赖值）取出
 * `…/node_modules/@deepseek-ai/dsh` 前缀的包根。
 * @param {string} value - 待扫描字符串。
 * @returns {string[]} 识别出的候选包根。
 */
function dshRootsFromString(value) {
  const needle = '/node_modules/@deepseek-ai/dsh'
  const roots = []
  let from = 0
  while (true) {
    const index = value.indexOf(needle, from)
    if (index === -1) break
    const after = value[index + needle.length]
    if (after === undefined || after === '/') {
      const root = value.slice(0, index + needle.length).replace(/^(?:link:|file:)/u, '')
      if (root.startsWith('/')) roots.push(root)
    }
    from = index + needle.length
  }
  return roots
}

/** 递归收集 JSON 值里的字符串（只看能安放依赖路径的普通对象/数组）。 */
function collectJsonStrings(value, out, depth = 0) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (depth > 8 || value === null || typeof value !== 'object') return
  for (const item of Object.values(value)) collectJsonStrings(item, out, depth + 1)
}

/**
 * 从配置文本里识别 DSH 安装根：profile 里的 `link:…/node_modules/@deepseek-ai/dsh/…`
 * 是本机安装位置的可靠线索；识别不到再退回 PATH 查找。
 * @param {string[]} texts - 待扫描的配置文本。
 * @returns {string | undefined} DSH 安装根；识别失败时 undefined。
 */
function detectDshInstall(texts) {
  const candidates = new Map()
  const add = (rawRoot) => {
    if (typeof rawRoot !== 'string') return
    const root = fwd(rawRoot).replace(/\/+$/u, '')
    if (root.length === 0 || !isDshPackageRoot(root)) return
    // 若找到的包根还被另一个 @deepseek-ai/dsh 包根包着，优先外层（真正的 DSH 安装根）。
    let current = root
    while (true) {
      if (isDshPackageRoot(current)) {
        candidates.set(current, (candidates.get(current) ?? 0) + 1)
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  const rawPattern = /\/[^"'\s,;()]*?\/node_modules\/@deepseek-ai\/dsh(?=\/|$)/gu
  for (const text of texts) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (parsed !== undefined) {
      const strings = []
      collectJsonStrings(parsed, strings)
      for (const value of strings) {
        for (const root of dshRootsFromString(value)) add(root)
      }
    }
    for (const match of text.matchAll(rawPattern)) add(match[0])
  }
  if (candidates.size > 0) {
    const sorted = [...candidates].sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1]
      if (isInside(right[0], left[0])) return -1
      if (isInside(left[0], right[0])) return 1
      return right[0].length - left[0].length
    })
    return sorted[0][0]
  }
  return detectDshInstallFromCli()
}

/**
 * 优先从已识别的 DSH 包根读版本，读不到再执行 `dsh --version`。
 * 直接执行可执行文件，不经 shell。
 * @param {string | undefined} installRoot - 已识别的 DSH 安装根。
 * @param {{env?: Record<string, string | undefined>, execFileSync?: typeof execFileSync}} [options] - 测试用覆盖。
 * @returns {string | undefined} 版本号；命令不可用时 undefined。
 */
function detectDshVersion(installRoot, options = {}) {
  if (typeof installRoot === 'string' && installRoot.length > 0) {
    const pkg = readJsonIfExists(join(installRoot, 'package.json'))
    if (typeof pkg?.version === 'string') return pkg.version
  }
  const executable = existingCliExecutables('dsh', options)[0]
  if (executable === undefined) return undefined
  try {
    const execOptions = {
      encoding: 'utf8',
      timeout: 5000,
    }
    if (options.env !== undefined) execOptions.env = options.env
    const run = options.execFileSync ?? execFileSync
    const output = run(executable, ['--version'], execOptions)
    return output.trim().split(/\r?\n/u)[0] || undefined
  } catch {
    return undefined
  }
}

/** 稳定的 SHA-256 摘要，用来判断导入时目标文件是否已一致。 */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** 把字节数格式化成易读单位。 */
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

/** 目录读取失败：按致命错误处理，不导出残缺配置。 */
class DirectoryReadError extends Error {
  /**
   * @param {string} dir - 读不了的目录。
   * @param {unknown} cause - readdirSync 抛出的原因。
   */
  constructor(dir, cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`读不了目录 ${dir}: ${reason}`)
    this.name = 'DirectoryReadError'
    this.dir = dir
    this.reason = reason
  }
}

/**
 * manifest 路径里不允许的单个路径段：反斜杠、C0 控制字符、盘符段（如 C:）。
 * 其它 POSIX 合法文件名（a:b、CON、尾随点号与空格等）都允许。
 * @param {string} segment - 单个路径段。
 * @returns {boolean} 不合法时为 true。
 */
function isInvalidManifestSegment(segment) {
  if (segment.includes('\\')) return true
  if (/[\x00-\x1f]/u.test(segment)) return true
  if (/^[A-Za-z]:$/u.test(segment)) return true
  return false
}

/**
 * 递归收集目录下的普通文件（符号链接文件按目标内容复制，符号链接目录跳过）。
 * 同时跳过系统垃圾文件，检测仅大小写不同的相对路径冲突，并防止目录循环。
 * 目录读取失败抛出 DirectoryReadError，由 main 转成致命错误。
 * @param {string} absDir - 待遍历目录。
 * @param {string} baseRel - 已累计的相对路径前缀（正斜杠）。
 * @param {Array<{from: string, abs: string}>} out - 收集结果。
 * @param {string[]} warnings - 需要回报的跳过项。
 * @param {{visited?: Set<string>, caseSeen?: Map<string, string>}} [state] - 递归共享状态。
 */
function collectFiles(absDir, baseRel, out, warnings, state = {}) {
  const visited = state.visited ?? (state.visited = new Set())
  const caseSeen = state.caseSeen ?? (state.caseSeen = new Map())
  let realDir = absDir
  try {
    realDir = realpathSync(absDir)
  } catch {
    // 保留原路径
  }
  if (visited.has(realDir)) {
    warnings.push(`跳过循环引用的目录: ${baseRel || absDir}`)
    return
  }
  visited.add(realDir)
  let entries
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch (error) {
    throw new DirectoryReadError(absDir, error)
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    const lowerName = entry.name.toLowerCase()
    if (SKIPPED_OS_FILES.has(lowerName) || lowerName === 'node_modules' || lowerName === '.git') continue
    if (baseRel === 'skills' && lowerName === '.system') continue
    const abs = join(absDir, entry.name)
    const rel = baseRel === '' ? entry.name : `${baseRel}/${entry.name}`
    if (isInvalidManifestSegment(entry.name)) {
      warnings.push(`跳过文件名不符合清单路径规则: ${rel}`)
      continue
    }
    const caseKey = rel.toLowerCase()
    const previous = caseSeen.get(caseKey)
    if (previous !== undefined && previous !== rel) {
      warnings.push(`大小写冲突: ${previous} 与 ${rel} 仅大小写不同，在 macOS 上会互相覆盖`)
    } else if (previous === undefined) {
      caseSeen.set(caseKey, rel)
    }
    if (entry.isDirectory()) {
      let isLink = false
      try {
        isLink = lstatSync(abs).isSymbolicLink()
      } catch {
        isLink = false
      }
      if (isLink) {
        warnings.push(`跳过符号链接目录: ${rel}`)
        continue
      }
      collectFiles(abs, rel, out, warnings, { visited, caseSeen })
    } else if (entry.isFile()) {
      out.push({ from: rel, abs })
    } else if (entry.isSymbolicLink()) {
      try {
        const target = statSync(abs)
        if (target.isDirectory()) warnings.push(`跳过符号链接目录: ${rel}`)
        else if (target.isFile()) out.push({ from: rel, abs })
        else warnings.push(`跳过非普通文件: ${rel}`)
      } catch {
        warnings.push(`跳过失效的符号链接: ${rel}`)
      }
    } else {
      warnings.push(`跳过非普通文件: ${rel}`)
    }
  }
}

/**
 * 把一段文本里的主机绝对路径替换成占位符。
 * 只替换完整路径段：前面不能是路径字符（避免 `/backup/home/lz` 被改成 `/backup{{HOME}}`），
 * 后面不能是名称字符（避免 `/Users/lz` 命中 `/Users/lz2`）；但允许后接 `/` 继续表示子路径。
 * macOS 默认按大小写不敏感匹配（与真实文件系统一致），可用 caseInsensitive 覆盖。
 * @param {string} text - 原文本。
 * @param {Array<{token: string, path: string}>} tokens - 已按路径长度降序排列的占位符表。
 * @param {{caseInsensitive?: boolean}} [options] - 测试用覆盖；默认跟随本机文件系统。
 * @returns {string} 替换后的文本。
 */
function tokenizeText(text, tokens, options = {}) {
  const caseInsensitive = options.caseInsensitive ?? CASE_INSENSITIVE_FS
  let out = text
  for (const { token, path } of tokens) {
    if (path.length < 2) continue
    const haystack = caseInsensitive ? out.toLowerCase() : out
    const needle = caseInsensitive ? path.toLowerCase() : path
    let from = 0
    let result = ''
    let changed = false
    let index = haystack.indexOf(needle, from)
    while (index !== -1) {
      const end = index + path.length
      const before = index === 0 ? '' : out[index - 1]
      const after = out[end] ?? ''
      const beforeOk = before === '' || !/[A-Za-z0-9._~\\/]/u.test(before)
      const afterOk = after === '' || !/[A-Za-z0-9._@+~-]/u.test(after)
      result += out.slice(from, index)
      if (beforeOk && afterOk) {
        result += `{{${token}}}`
        changed = true
      } else {
        result += out.slice(index, end)
      }
      from = end
      index = haystack.indexOf(needle, from)
    }
    if (changed) out = result + out.slice(from)
  }
  return out
}

/** 常见 POSIX / macOS 系统路径不是「源主机私有路径」，不应当作 foreignPaths 报告。 */
function isSystemPath(value) {
  return /^\/(?:usr|bin|sbin|etc|lib|lib64|dev|proc|sys|run|tmp|opt\/homebrew|System|Library|Applications|private\/(?:etc|tmp|var)|var\/(?:tmp|folders|log|run))(?:\/|$)/u.test(value)
}

/** 路径体中允许的字符（不含空格与括号；括号单独配对）。 */
const PATH_BODY_CHAR = /[\p{L}\p{N}._@+~\/:-]/u
/** 向前看一个路径词时允许的字符（可包含括号与撇号）。 */
const PATH_TOKEN_CHAR = /[\p{L}\p{N}._@+~\/:'()-]/u
const PATH_HARD_STOP = new Set(['"', "'", '\x60', ',', ';', '|', '<', '>', '{', '}', '[', ']', '\r', '\n'])

function isPathStart(text, index) {
  return text[index] === '/'
}

function isAbsolutePathToken(token) {
  return token.startsWith('/')
}

function pathTokenEnd(text, start) {
  let index = start
  while (index < text.length) {
    const ch = text[index]
    if (PATH_HARD_STOP.has(ch) || ch === ' ' || ch === '\t') break
    if (!PATH_TOKEN_CHAR.test(ch)) break
    index += 1
  }
  return index
}

function continuationAfterSpace(text, spaceIndex, pathStart) {
  let nextIndex = spaceIndex
  while (nextIndex < text.length && text[nextIndex] === ' ') nextIndex += 1
  if (nextIndex === spaceIndex || nextIndex >= text.length) return undefined
  if (text[nextIndex] === '\t' || PATH_HARD_STOP.has(text[nextIndex])) return undefined
  const tokenEnd = pathTokenEnd(text, nextIndex)
  if (tokenEnd === nextIndex) return undefined
  const token = text.slice(nextIndex, tokenEnd)
  if (isAbsolutePathToken(token)) return undefined
  if (token.includes('/')) return nextIndex
  const current = text.slice(pathStart, spaceIndex)
  if (/^\/Applications\/[^/]+(?: [^/]+)*$/u.test(current) && /\.(?:app|bundle|framework)$/iu.test(token)) return nextIndex
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._'-]*$/u.test(token)) return undefined
  // 已经进入路径（至少两级）后，允许继续吃掉带空格目录/文件名中的下一个词；
  // 只接受首字母大写或带扩展名的词，避免把后面的普通说明文字（如 here、and）吞进路径。
  const depth = current.split('/').filter(Boolean).length
  if (depth >= 2 && (/^\p{Lu}/u.test(token) || /\.[A-Za-z0-9]{1,8}$/u.test(token))) return nextIndex
  return undefined
}

function scanUnquotedPath(text, start) {
  let end = start
  let openParens = 0
  while (end < text.length) {
    const ch = text[end]
    if (ch === '\r' || ch === '\n') break
    if (ch === ' ' || ch === '\t') {
      if (ch === '\t') break
      const next = continuationAfterSpace(text, end, start)
      if (next === undefined) break
      end = next
      continue
    }
    if (ch === '"' || ch === '\x60') break
    if (ch === "'") {
      const previous = end > start ? text[end - 1] : ''
      const following = text[end + 1] ?? ''
      if (/[\p{L}\p{N}]/u.test(previous) && /[\p{L}\p{N}]/u.test(following)) {
        end += 1
        continue
      }
      break
    }
    if (ch === '(') {
      openParens += 1
      end += 1
      continue
    }
    if (ch === ')') {
      if (openParens === 0) break
      openParens -= 1
      end += 1
      continue
    }
    if (PATH_HARD_STOP.has(ch) || !PATH_BODY_CHAR.test(ch)) break
    end += 1
  }
  return { value: text.slice(start, end).replace(/[.,;:!?]+$/u, ''), end }
}

function readQuotedPath(text, quoteIndex) {
  const quote = text[quoteIndex]
  let start = quoteIndex + 1
  while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start += 1
  if (!isPathStart(text, start)) return undefined
  let close = -1
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '\r' || ch === '\n') return undefined
    if (ch === quote) {
      if (
        quote === "'"
        && /[\p{L}\p{N}]/u.test(text[index - 1] ?? '')
        && /[\p{L}\p{N}]/u.test(text[index + 1] ?? '')
      ) {
        continue
      }
      close = index
      break
    }
  }
  if (close === -1) return undefined
  const value = text.slice(start, close).trim()
  if (value.length === 0) return undefined
  return { value, start, end: close + 1 }
}

/**
 * 找到剩下的、仍指向源主机的绝对路径（导入时不会自动改写，需要用户决定）。
 * 支持带空格与引号的 POSIX 路径；忽略常见系统路径、URL、占位符、shell 变量前缀与 API 路径。
 * @param {string} text - 待扫描文本。
 * @returns {string[]} 去重后的绝对路径列表。
 */
function findForeignPaths(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const found = []
  const push = (rawValue, start) => {
    const value = rawValue.trim()
    if (value.length === 0) return
    if (value.startsWith('//') || value === '/' || value.includes('://')) return
    if (value.includes('{{')) return
    const previous = start === 0 ? '' : text[start - 1]
    // {{HOME}}/x、${VAR}/x、$(pwd)/x 里后接的路径是展开后的子路径，不是待报告的源主机绝对路径。
    if (previous === '}' && start >= 2 && text.slice(start - 2, start) === '}}') return
    if (previous === '}') {
      const before = text.slice(Math.max(0, start - 64), start)
      if (/\$\{[^}\r\n]*\}$/u.test(before)) return
    }
    if (previous === ')') {
      const before = text.slice(Math.max(0, start - 64), start)
      if (/\$\([^)\r\n]*\)$/u.test(before)) return
    }
    if (/[A-Za-z0-9._~/]/u.test(previous)) return
    // 技能文档里的 API 路径（GET /api/...、/v1/...）不是文件系统路径。
    if (/^\/(?:api|v\d+|graphql|oauth)(?:\/|$)/u.test(value)) return
    const before = text.slice(Math.max(0, start - 16), start)
    if (/(?:^|[\s\x60|"'])(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+$/u.test(before)) return
    if (!/^[\p{L}\p{N}._@+~'/:() -]+$/u.test(value)) return
    if (value.split('/').filter(Boolean).length < 2) return
    if (isSystemPath(value)) return
    if (!found.includes(value)) found.push(value)
  }
  let index = 0
  while (index < text.length) {
    const ch = text[index]
    if (ch === '"' || ch === "'" || ch === '\x60') {
      const quoted = readQuotedPath(text, index)
      if (quoted !== undefined) {
        push(quoted.value, quoted.start)
        index = quoted.end
        continue
      }
    }
    if (isPathStart(text, index)) {
      const scanned = scanUnquotedPath(text, index)
      push(scanned.value, index)
      index = Math.max(scanned.end, index + 1)
      continue
    }
    index += 1
  }
  return found
}

/** 读取 JSON 文件；缺失或损坏时返回 undefined。 */
function readJsonIfExists(absPath) {
  try {
    return JSON.parse(readFileSync(absPath, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 原子写入：同目录临时文件 + rename，避免半截文件被宿主读到。
 * 临时文件按目标 mode 创建，rename 后再 chmod 一次，确保权限不受 umask 或旧目标影响；
 * 写入或 rename 失败都会清理临时文件。
 * @param {string} dest - 目标路径。
 * @param {string | Buffer} data - 写入内容。
 * @param {number} [mode] - POSIX 权限；省略时使用默认权限。
 * @param {{renameSync?: Function, rmSync?: Function}} [options] - 测试用覆盖。
 */
function writeFileAtomic(dest, data, mode, options = {}) {
  const rename = options.renameSync ?? renameSync
  const remove = options.rmSync ?? rmSync
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = dest + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8)
  const cleanup = () => {
    try {
      remove(tmp, { force: true })
    } catch {
      // 临时文件已不存在
    }
  }
  try {
    writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined)
  } catch (error) {
    cleanup()
    throw error
  }
  try {
    rename(tmp, dest)
  } catch (error) {
    cleanup()
    throw error
  }
  if (mode !== undefined) chmodSync(dest, mode)
}

/** 判断相对路径的 basename 是否为敏感文件（大小写不敏感：.env / .credentials.yaml）。 */
function isSensitiveExportFile(from) {
  if (typeof from !== 'string') return false
  const base = from.split('/').pop()?.toLowerCase()
  return base !== undefined && SENSITIVE_EXPORT_FILES.has(base)
}

/** 敏感文件的 manifest mode 固定为 0o600；普通文件保留源的 POSIX 权限位。 */
function manifestFileMode(from, statMode) {
  if (isSensitiveExportFile(from)) return 0o600
  return statMode & 0o777
}

/**
 * 校验旧 manifest 里的 home/... 路径，返回可安全拼接的路径段。
 * manifest 只使用正斜杠相对路径；拒绝空段、. / ..、反斜杠、C0 控制字符、盘符段（C:）、
 * 绝对路径与穿越，避免清理时逃出同步目录或误删其它文件。
 * 规则与导入方 validateManifestPath 对齐：a:b、CON、尾随点号/空格等 POSIX 合法名允许。
 * @param {unknown} value - manifest.files[].path。
 * @returns {string[] | undefined} 路径段；不合法时 undefined。
 */
function parseSyncManifestPath(value) {
  if (typeof value !== 'string' || !value.startsWith('home/')) return undefined
  const segments = value.split('/')
  if (segments.length < 2 || segments[0] !== 'home') return undefined
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment.length === 0 || segment === '.' || segment === '..') return undefined
    if (isInvalidManifestSegment(segment)) return undefined
  }
  const from = value.slice('home/'.length)
  if (from.length === 0 || posix.isAbsolute(from)) return undefined
  return segments
}

/**
 * 供 manifest 清理比较的路径键：Linux 区分大小写，macOS 默认大小写不敏感。
 * @param {unknown} value - manifest 路径。
 * @param {boolean} [caseInsensitive] - 是否折叠大小写；默认跟随本机文件系统。
 * @returns {string} 比较用路径键。
 */
function syncManifestPathKey(value, caseInsensitive = CASE_INSENSITIVE_FS) {
  const segments = parseSyncManifestPath(value)
  const normalized = segments !== undefined ? segments.join('/') : String(value)
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

/**
 * 判断仅大小写不同的旧路径与保留路径是否是文件系统上的不同目录项。
 * 只有父目录同时列出旧名与保留名时，才是大小写敏感卷上的两个文件；
 * 只列出一个名字说明是同一个文件（大小写不敏感卷），不能删除。
 * @param {string} oldPath - 旧 manifest 路径。
 * @param {string} keptPath - 本次保留的路径。
 * @param {{rootDir?: string, readdirSync?: Function}} [options] - 测试用覆盖。
 * @returns {boolean} 是两个不同目录项时为 true。
 */
function isDistinctCasePath(oldPath, keptPath, options = {}) {
  if (oldPath === keptPath) return false
  const oldSegments = parseSyncManifestPath(oldPath)
  const keptSegments = parseSyncManifestPath(keptPath)
  if (oldSegments === undefined || keptSegments === undefined) return false
  if (oldSegments.length !== keptSegments.length) return false
  let index = 0
  while (index < oldSegments.length && oldSegments[index] === keptSegments[index]) index += 1
  if (index === oldSegments.length) return false
  for (let rest = index; rest < oldSegments.length; rest += 1) {
    if (oldSegments[rest].toLowerCase() !== keptSegments[rest].toLowerCase()) return false
  }
  const rootDir = options.rootDir ?? process.cwd()
  const readDir = options.readdirSync ?? readdirSync
  const parent = join(rootDir, ...oldSegments.slice(0, index))
  let names
  try {
    names = readDir(parent)
  } catch {
    return false
  }
  return Array.isArray(names) && names.includes(oldSegments[index]) && names.includes(keptSegments[index])
}

/** 解析真实路径；不存在或不可读时返回 undefined。 */
function realpathOrUndefined(value) {
  try {
    return realpathSync(value)
  } catch {
    return undefined
  }
}

/**
 * 解析路径的真实位置：路径尚不存在时，对最近存在的祖先求 realpath 再拼回缺失的尾部。
 * @param {string} value - 待解析路径。
 * @returns {string | undefined} 真实路径；无法解析时 undefined。
 */
function realpathOfExistingAncestor(value) {
  const absolute = resolve(value)
  let current = absolute
  const suffix = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return undefined
    suffix.unshift(basename(current))
    current = parent
  }
  const real = realpathOrUndefined(current)
  if (real === undefined) return undefined
  return suffix.length === 0 ? real : join(real, ...suffix)
}

/** 删除目录下已空的子目录（不删根本身）。 */
function removeEmptyDirs(root) {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const abs = join(root, entry.name)
    removeEmptyDirs(abs)
    try {
      if (readdirSync(abs).length === 0) rmSync(abs, { recursive: true, force: true })
    } catch {
      // 忽略：目录已被并发删除
    }
  }
}

/**
 * 读取导出计划里的 profile 依赖，记录本地插件目录的包名与版本，
 * 供目标主机在目录缺失时按 `name@version` 从 registry 安装。
 * @param {Array<{name: string, spec: string}>} links - 本地链接依赖。
 * @param {string | undefined} workspace - 工作区根。
 * @returns {{localPlugins: object[], warnings: string[]}} 记录与告警。
 */
function collectLocalPlugins(links, workspace) {
  const localPlugins = []
  const warnings = []
  const seen = new Set()
  for (const { name, spec } of links) {
    if (seen.has(name)) continue
    seen.add(name)
    const target = spec.slice('link:'.length)
    const pkg = readJsonIfExists(join(target, 'package.json'))
    if (pkg === undefined) {
      warnings.push(`本地插件目录读不到 package.json: ${target}`)
      continue
    }
    localPlugins.push({
      name: typeof pkg.name === 'string' ? pkg.name : name,
      version: typeof pkg.version === 'string' ? pkg.version : undefined,
      path: target,
      workspaceRelative: workspace !== undefined && isInside(target, workspace)
        ? fwd(relative(workspace, target))
        : undefined,
    })
  }
  return { localPlugins, warnings }
}

/**
 * 主流程：生成计划 → 识别占位符 → 写文件 → 写 manifest → 清理旧文件（或 dry-run 只统计）。
 * @returns {number} 进程退出码。
 */
function main() {
  const { values, flags, errors } = parseArgs(process.argv.slice(2))
  if (flags.has('help')) printHelp()
  if (!isSupportedPlatform()) {
    console.error(`错误: 本技能只支持 Linux 与 macOS，不支持 ${process.platform}。`)
    return 1
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`错误: ${error}`)
    console.error('提示: 运行 node export.mjs --help 查看用法。')
    return 1
  }

  const dryRun = flags.has('dry-run')
  const json = flags.has('json')
  const includeEnv = flags.has('include-env')
  const includeCredentials = flags.has('include-credentials')
  const warnings = []
  const nonBlankEnv = name => {
    const value = process.env[name]
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined
  }

  const dshHome = resolve(values.home ?? nonBlankEnv('DSH_HOME') ?? join(homedir(), '.dsh'))
  if (!existsSync(dshHome)) {
    console.error(`错误: DSH 主目录不存在: ${dshHome}`)
    console.error('提示: 用 --home 指定，或先运行一次 dsh 让它初始化。')
    return 1
  }
  if (!statSync(dshHome).isDirectory()) {
    console.error(`错误: --home 不是目录: ${dshHome}`)
    return 1
  }

  const workspace = values.workspace !== undefined ? resolve(values.workspace) : detectWorkspace(SCRIPT_DIR)
  const envSyncDir = nonBlankEnv('DSH_CONFIG_SYNC_DIR')
  const syncDir = resolve(
    values.sync
      ?? envSyncDir
      ?? (workspace !== undefined ? join(workspace, 'dsh-config-sync') : undefined)
      ?? '',
  )
  if (values.sync === undefined && envSyncDir === undefined && workspace === undefined) {
    console.error('错误: 推断不出工作区根，无法决定同步目录。')
    console.error('提示: 用 --sync 指定同步目录，或用 --workspace 指定工作区。')
    return 1
  }
  const dshHomeReal = realpathOrUndefined(dshHome)
  const syncDirReal = realpathOfExistingAncestor(syncDir)
  const syncHomeReal = realpathOfExistingAncestor(join(syncDir, 'home'))
  if (dshHomeReal !== undefined && syncDirReal !== undefined && isInside(syncDirReal, dshHomeReal)) {
    console.error(`错误: 同步目录不能放在 DSH 主目录里: ${syncDir}`)
    return 1
  }
  if (dshHomeReal !== undefined && syncHomeReal !== undefined && isInside(dshHomeReal, syncHomeReal)) {
    console.error(`错误: DSH 主目录不能位于同步目录的 home 子目录里: ${dshHome}`)
    return 1
  }
  const manifestPath = join(syncDir, 'manifest.json')
  let existingManifest
  if (existsSync(manifestPath)) {
    try {
      existingManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      console.error(`错误: ${manifestPath} 不是合法 JSON`)
      return 1
    }
  }
  if (existingManifest !== undefined) {
    if (existingManifest?.tool !== TOOL) {
      console.error(`错误: ${syncDir} 里已有别的工具的 manifest.json，换一个同步目录或先移走。`)
      return 1
    }
    if (!SUPPORTED_FORMATS.has(existingManifest?.format)) {
      console.error(`错误: ${syncDir} 的 manifest.json 格式不受支持: ${String(existingManifest?.format)}`)
      return 1
    }
  }

  // ---- 计划：要导出哪些文件 ----
  /** @type {Array<{from: string, abs: string, tokenize: boolean}>} */
  const plan = []
  const skippedSensitive = []
  const addFile = (from, tokenize = true) => {
    const abs = join(dshHome, ...from.split('/'))
    if (!existsSync(abs)) return
    const stat = statSync(abs)
    if (!stat.isFile()) return
    if (plan.some(item => item.from === from)) return
    plan.push({ from, abs, tokenize })
  }

  // 用户级 AGENTS.md、home patch 与技能正文都是文本配置，一并做占位符替换。
  addFile('AGENTS.md')
  addFile('cordis.patch.yml')

  const skillsDir = join(dshHome, 'skills')
  let skillsStat
  try {
    skillsStat = lstatSync(skillsDir)
  } catch {
    skillsStat = undefined
  }
  if (skillsStat?.isSymbolicLink()) {
    warnings.push('跳过符号链接目录: skills')
  } else if (skillsStat?.isDirectory()) {
    const collected = []
    try {
      collectFiles(skillsDir, 'skills', collected, warnings)
    } catch (error) {
      if (error instanceof DirectoryReadError) {
        console.error(`错误: ${error.message}`)
        return 1
      }
      throw error
    }
    for (const item of collected) {
      const baseName = item.from.split('/').pop().toLowerCase()
      if (SENSITIVE_EXPORT_FILES.has(baseName)) {
        const allowed = baseName === '.env' ? includeEnv : includeCredentials
        if (!allowed) {
          warnings.push(`跳过敏感文件: ${item.from}（默认不导出；需要时用 --include-env / --include-credentials）`)
          skippedSensitive.push({
            path: item.from,
            reason: '敏感文件，默认不同步（需要时用 --include-env / --include-credentials）',
          })
          continue
        }
        plan.push({ ...item, tokenize: baseName === '.env' })
      } else {
        plan.push({ ...item, tokenize: true })
      }
    }
  }

  const allProfiles = (() => {
    const profilesDir = join(dshHome, 'profiles')
    if (!existsSync(profilesDir)) return []
    return readdirSync(profilesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .filter(name => existsSync(join(profilesDir, name, 'package.json')))
      .sort()
  })()
  const wantedProfiles = values.profiles !== undefined
    ? values.profiles.split(',').map(name => name.trim()).filter(Boolean)
    : undefined
  if (wantedProfiles !== undefined && wantedProfiles.length === 0) {
    console.error('错误: --profiles 不能为空。')
    return 1
  }
  const unknownProfiles = wantedProfiles?.filter(name => !allProfiles.includes(name)) ?? []
  if (unknownProfiles.length > 0) {
    console.error(`错误: 找不到 profile: ${unknownProfiles.join(', ')}（可用: ${allProfiles.join(', ') || '无'}）`)
    return 1
  }
  const profileNames = wantedProfiles === undefined
    ? allProfiles
    : allProfiles.filter(name => wantedProfiles.includes(name))

  for (const profile of profileNames) {
    for (const file of PROFILE_CONFIG_FILES) {
      addFile(`profiles/${profile}/${file}`, true)
    }
  }

  if (includeEnv) addFile('.env', true)
  // 凭据保持原样复制，避免把含密钥文件里的路径片段改写掉。
  if (includeCredentials) addFile('.credentials.yaml', false)

  // 写入前校验：每个目标路径的最近存在祖先 realpath 必须在同步目录内，
  // 防止同步目录里的符号链接把文件写到目录之外；校验失败时不写任何文件。
  if (syncDirReal === undefined) {
    console.error(`错误: 无法解析同步目录: ${syncDir}`)
    return 1
  }
  for (const item of plan) {
    const targetRel = `home/${item.from}`
    const targetAbs = join(syncDir, 'home', ...item.from.split('/'))
    const resolvedTarget = realpathOfExistingAncestor(targetAbs)
    if (resolvedTarget === undefined || !isInside(resolvedTarget, syncDirReal)) {
      console.error(`错误: 同步目录里的路径逃出同步目录: ${targetRel}`)
      return 1
    }
  }

  // 读一遍所有文件，先识别 DSH 安装根，再决定占位符表。
  const textInfo = new Map()
  for (const item of plan) {
    try {
      const raw = readFileSync(item.abs)
      const text = raw.toString('utf8')
      const textSafe = !raw.includes(0) && Buffer.from(text, 'utf8').equals(raw)
      textInfo.set(item.from, { raw, text, textSafe })
    } catch (error) {
      console.error(`错误: 读不了 ${item.abs}: ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }
  const allTexts = plan
    .map(item => textInfo.get(item.from))
    .filter(info => info.textSafe)
    .map(info => info.text)
  const dshInstall = detectDshInstall(allTexts)
  const dshVersion = detectDshVersion(dshInstall)
  const home = homedir()

  const tokenTable = [
    { token: 'DSH_HOME', path: fwd(dshHome) },
    { token: 'WORKSPACE', path: workspace !== undefined ? fwd(workspace) : undefined },
    { token: 'DSH_INSTALL', path: dshInstall !== undefined ? fwd(dshInstall) : undefined },
    { token: 'HOME', path: fwd(home) },
  ].filter(item => typeof item.path === 'string' && item.path.length > 1)
  // 同一路径只留第一个 token（例如 DSH_HOME 恰好是 HOME 的子目录时）。
  const deduped = []
  for (const item of tokenTable) {
    if (deduped.some(other => other.path === item.path)) continue
    deduped.push(item)
  }
  deduped.sort((left, right) => right.path.length - left.path.length)

  // 本地插件目录记录（供目标主机缺目录时按 registry 版本补装）。
  const links = []
  for (const profile of profileNames) {
    const pkg = readJsonIfExists(join(dshHome, 'profiles', profile, 'package.json'))
    const deps = pkg?.dependencies
    if (typeof deps !== 'object' || deps === null) continue
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.startsWith('link:')) links.push({ name, spec })
    }
  }
  const { localPlugins, warnings: pluginWarnings } = collectLocalPlugins(links, workspace)
  warnings.push(...pluginWarnings)

  /** @type {Array<{path: string, from: string, tokenized: boolean, mode: number, bytes: number, sha256: string}>} */
  const files = []
  const foreignPaths = []
  let totalBytes = 0

  for (const item of plan) {
    const info = textInfo.get(item.from)
    let output = info.raw
    const tokenized = item.tokenize && info.textSafe
    if (tokenized) {
      const tokenizedText = tokenizeText(info.text, deduped)
      output = Buffer.from(tokenizedText, 'utf8')
      for (const value of findForeignPaths(tokenizedText)) {
        if (!foreignPaths.includes(value)) foreignPaths.push(value)
      }
    }
    const mode = manifestFileMode(item.from, statSync(item.abs).mode)
    totalBytes += output.length
    const record = {
      path: `home/${item.from}`,
      from: item.from,
      tokenized,
      mode,
      bytes: output.length,
      sha256: sha256(output),
    }
    files.push(record)
    if (!dryRun) writeFileAtomic(join(syncDir, 'home', ...item.from.split('/')), output, mode)
  }
  if (foreignPaths.length > FOREIGN_PATHS_LIMIT) {
    warnings.push(`foreignPaths 超过 ${FOREIGN_PATHS_LIMIT} 条（共 ${foreignPaths.length} 条），只保留前 ${FOREIGN_PATHS_LIMIT} 条`)
  }

  // 已知不导出项：只为存在的项记一笔，让导入方知道缺了什么。
  // 本次已用 --include-env / --include-credentials 带上的不算排除项。
  const includedPaths = new Set(files.map(file => file.from))
  const excluded = [...skippedSensitive]
  for (const [relPath, reason] of KNOWN_EXCLUSIONS) {
    if (relPath.includes('*')) {
      for (const profile of profileNames) {
        const actual = relPath.replace('*', profile)
        if (existsSync(join(dshHome, ...actual.split('/')))) excluded.push({ path: actual, reason })
      }
      continue
    }
    if (includedPaths.has(relPath)) continue
    if (existsSync(join(dshHome, ...relPath.split('/')))) excluded.push({ path: relPath, reason })
  }

  // .env 的键名（不导出值）供目标主机核对缺失的环境变量。
  const envKeys = []
  const envPath = join(dshHome, '.env')
  if (existsSync(envPath)) {
    try {
      for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/u)) {
        const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(line)
        if (match !== null) envKeys.push(match[1])
      }
    } catch (error) {
      warnings.push(`读不到 .env 的键名: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const manifest = {
    format: FORMAT,
    tool: TOOL,
    createdAt: new Date().toISOString(),
    source: {
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      release: release(),
      node: process.version,
      home: fwd(home),
      dshHome: fwd(dshHome),
      workspace: workspace !== undefined ? fwd(workspace) : undefined,
      dshInstall: dshInstall !== undefined ? fwd(dshInstall) : undefined,
      dshVersion,
    },
    tokens: deduped.map(item => item.token),
    profiles: profileNames,
    files,
    localPlugins,
    envKeys,
    excluded,
    foreignPaths: foreignPaths.slice(0, FOREIGN_PATHS_LIMIT),
    warnings,
  }

  if (!dryRun) {
    writeFileAtomic(join(syncDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o600)
  }

  // 清理上一次导出留下、这次不在计划里的文件；预演只统计不删除。
  // 放在新 manifest.json 落盘之后：即使 manifest 写失败，旧 manifest 也不会引用已删文件。
  let removed = 0
  if (existingManifest !== undefined && Array.isArray(existingManifest.files)) {
    const keptExact = new Set(files.map(file => file.path))
    const keepEntries = new Map(files.map(file => [syncManifestPathKey(file.path), file.path]))
    const homeRoot = join(syncDir, 'home')
    if (syncDirReal !== undefined) {
      for (const old of existingManifest.files) {
        const segments = parseSyncManifestPath(old?.path)
        if (segments === undefined) continue
        if (keptExact.has(old.path)) continue
        const keptPath = keepEntries.get(syncManifestPathKey(old.path))
        if (keptPath !== undefined && !isDistinctCasePath(old.path, keptPath, { rootDir: syncDir })) continue
        const abs = join(syncDir, ...segments)
        if (!isInside(abs, homeRoot)) continue
        // 父目录经符号链接指向同步目录之外时不要删（防止被恶意 manifest 带出目录）。
        const parentReal = realpathOrUndefined(dirname(abs))
        if (parentReal === undefined || !isInside(parentReal, syncDirReal)) continue
        let oldStat
        try {
          oldStat = lstatSync(abs)
        } catch {
          continue
        }
        if (oldStat.isDirectory()) continue
        removed += 1
        if (!dryRun) rmSync(abs, { force: true })
      }
    }
    const homeRootReal = realpathOrUndefined(homeRoot)
    if (!dryRun && syncDirReal !== undefined && homeRootReal !== undefined && isInside(homeRootReal, syncDirReal)) {
      removeEmptyDirs(homeRoot)
    }
  }

  const summary = {
    dryRun,
    syncDir,
    dshHome,
    files: files.length,
    bytes: totalBytes,
    profiles: profileNames,
    tokens: manifest.tokens,
    excluded: excluded.length,
    localPlugins: localPlugins.length,
    foreignPaths: manifest.foreignPaths,
    removed,
    warnings,
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    return 0
  }

  const lines = []
  lines.push(`${dryRun ? '（预演，未写任何文件）' : '导出完成'}`)
  lines.push(`- 同步目录: ${syncDir}`)
  lines.push(`- DSH 主目录: ${dshHome}`)
  lines.push(`- 源主机: ${manifest.source.hostname} / ${manifest.source.platform} ${manifest.source.arch}${dshVersion !== undefined ? ` / dsh ${dshVersion}` : ''}`)
  const removedLabel = dryRun ? '将清理上一次遗留' : '清理上一次遗留'
  lines.push(`- 文件: ${files.length} 个（${formatBytes(totalBytes)}）${removed > 0 ? `，${removedLabel} ${removed} 个` : ''}`)
  lines.push(`- 配置档案: ${profileNames.length > 0 ? profileNames.join(', ') : '（无）'}`)
  lines.push(`- 路径占位符: ${manifest.tokens.map(token => `{{${token}}}`).join(' ') || '（无）'}`)
  lines.push(`- 本地插件记录: ${localPlugins.length} 个（目标主机目录缺失时按版本补装）`)
  if (excluded.length > 0) {
    lines.push(`- 未导出: ${excluded.map(item => item.path).join(', ')}（原因见 manifest.json）`)
  }
  if (manifest.foreignPaths.length > 0) {
    lines.push(`- 仍指向源主机的绝对路径 ${manifest.foreignPaths.length} 条（导入时不会改动，需要的话手工处理）:`)
    for (const value of manifest.foreignPaths) lines.push(`    ${value}`)
  }
  for (const warning of warnings) lines.push(`- 提示: ${warning}`)
  lines.push('')
  lines.push('下一步: 在目标主机上用 /dsh-config-import 导入本目录。')
  process.stdout.write(`${lines.join('\n')}\n`)
  return 0
}

/** 判断两个路径是否指向同一位置；macOS 默认大小写不敏感。 */
function isSamePath(left, right, caseInsensitive = CASE_INSENSITIVE_FS) {
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * 判断当前脚本是否作为主模块运行。
 * 两侧都解析真实路径（兼容符号链接与相对 argv[1]），macOS 默认忽略大小写。
 * @param {string | undefined} [argv1] - 入口脚本路径；默认 process.argv[1]。
 * @param {string} [moduleUrl] - 本模块 URL；默认 import.meta.url。
 * @param {{caseInsensitive?: boolean}} [options] - 测试用覆盖。
 * @returns {boolean} 是主模块时为 true。
 */
function isMainModule(argv1 = process.argv[1], moduleUrl = import.meta.url, options = {}) {
  if (typeof argv1 !== 'string' || argv1.length === 0) return false
  const caseInsensitive = options.caseInsensitive ?? CASE_INSENSITIVE_FS
  try {
    const self = realpathSync(fileURLToPath(moduleUrl))
    const entry = realpathSync(resolve(argv1))
    return isSamePath(self, entry, caseInsensitive)
  } catch {
    return false
  }
}

export {
  cliExecutableCandidates,
  collectFiles,
  detectDshInstallFromCli,
  detectDshVersion,
  findForeignPaths,
  fwd,
  isDistinctCasePath,
  isInside,
  isMainModule,
  isSamePath,
  isSensitiveExportFile,
  isSupportedPlatform,
  isSystemPath,
  manifestFileMode,
  parseSyncManifestPath,
  platformSupported,
  syncManifestPathKey,
  tokenizeText,
  writeFileAtomic,
}

if (isMainModule()) process.exitCode = main()
