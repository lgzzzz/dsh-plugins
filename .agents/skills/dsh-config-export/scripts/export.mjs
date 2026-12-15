#!/usr/bin/env node
/**
 * dsh-config-export —— 把 DSH 主目录里的用户配置导出到本仓库的同步目录。
 *
 * 目标：换一台主机、换一个用户名、换一个安装位置也能导入。所有与主机相关的绝对路径
 * 在导出时换成占位符（{{DSH_HOME}} / {{HOME}} / {{WORKSPACE}} / {{DSH_INSTALL}}），
 * 由 dsh-config-import 在目标主机上展开成当地路径。
 *
 * 零依赖、Node 22+、macOS / Linux / Windows 通用。脚本只用自身位置推断工作区，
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
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 同步目录格式标识：导入技能据此判断 manifest 是否属于本组技能。 */
const TOOL = 'dsh-config-sync'
/** 2：AGENTS.md 与技能正文也做路径占位符替换，manifest 的 tokenized 更精细。 */
const FORMAT = 2
const SUPPORTED_FORMATS = new Set([1, 2])

/** 脚本自身位置：技能目录 = scripts/..，工作区 = 技能目录的上三级。 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

const IS_WIN = process.platform === 'win32'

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
 * 判断 child 是否在 parent 之内（含同一路径）。
 * @param {string} child - 待判断的路径。
 * @param {string} parent - 期望的父目录。
 * @returns {boolean} 在内部时为 true。
 */
function isInside(child, parent) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 统一成正斜杠：占位符展开结果在 JSON / YAML / Windows 上都可直接使用。 */
function fwd(value) {
  return value.split(sep).join('/').split('\\').join('/')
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
 * 在 PATH 里找 `dsh` 可执行文件，再定位 DSH 包根。
 * 不依赖 `which`，也不直接执行 Windows 的 `.cmd` shim；npm 全局布局、nvm、Homebrew 都可识别。
 * @returns {string | undefined} DSH 安装根；找不到时 undefined。
 */
function detectDshInstallFromCli() {
  const dirs = (process.env.PATH ?? '')
    .split(delimiter)
    .map(dir => dir.replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean)
  const extensions = IS_WIN
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map(ext => ext.trim())
      .filter(Boolean)
    : []
  const seen = new Set()
  for (const dir of dirs) {
    const names = IS_WIN
      ? extensions.map(ext => `dsh${ext.startsWith('.') ? ext : `.${ext}`}`)
      : ['dsh']
    for (const name of names) {
      const candidate = join(dir, name)
      let stat
      try {
        stat = statSync(candidate)
        if (!stat.isFile()) continue
        if (!IS_WIN) accessSync(candidate, constants.X_OK)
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
      const root = findDshPackageRoot(absolute)
      if (root !== undefined) return root
    }
  }
  return undefined
}

/**
 * 从一个字符串（典型是 profile package.json 里的依赖值）取出
 * `…/node_modules/@deepseek-ai/dsh` 前缀的包根。兼容 Windows 的反斜杠与 JSON 转义。
 * @param {string} value - 待扫描字符串。
 * @returns {string[]} 识别出的候选包根。
 */
function dshRootsFromString(value) {
  const normalized = value.replaceAll('\\', '/')
  const needle = '/node_modules/@deepseek-ai/dsh'
  const roots = []
  let from = 0
  while (true) {
    const index = normalized.indexOf(needle, from)
    if (index === -1) break
    const after = normalized[index + needle.length]
    if (after === undefined || after === '/') {
      const root = normalized.slice(0, index + needle.length).replace(/^(?:link:|file:)/u, '')
      if (root.startsWith('/') || /^[A-Za-z]:\//u.test(root)) roots.push(root)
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
  const rawPattern = /(?:(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|\/)[^"'\s,;()]*?[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh(?=[\\/]|$)/gu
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
 * @param {string | undefined} installRoot - 已识别的 DSH 安装根。
 * @returns {string | undefined} 版本号；命令不可用时 undefined。
 */
function detectDshVersion(installRoot) {
  if (installRoot !== undefined) {
    const pkg = readJsonIfExists(join(installRoot, 'package.json'))
    if (typeof pkg?.version === 'string') return pkg.version
  }
  try {
    const output = execFileSync('dsh', ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      shell: IS_WIN,
    })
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

/**
 * 递归收集目录下的普通文件（符号链接文件按目标内容复制，符号链接目录跳过）。
 * @param {string} absDir - 待遍历目录。
 * @param {string} baseRel - 已累计的相对路径前缀（正斜杠）。
 * @param {Array<{from: string, abs: string}>} out - 收集结果。
 * @param {string[]} warnings - 需要回报的跳过项。
 */
function collectFiles(absDir, baseRel, out, warnings) {
  let entries
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch (error) {
    warnings.push(`无法读取目录 ${absDir}: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (entry.name === '.DS_Store' || entry.name === 'node_modules' || entry.name === '.git') continue
    if (baseRel === 'skills' && entry.name === '.system') continue
    const abs = join(absDir, entry.name)
    const rel = baseRel === '' ? entry.name : `${baseRel}/${entry.name}`
    if (entry.isDirectory()) {
      collectFiles(abs, rel, out, warnings)
    } else if (entry.isFile()) {
      out.push({ from: rel, abs })
    } else if (entry.isSymbolicLink()) {
      try {
        if (statSync(abs).isDirectory()) warnings.push(`跳过符号链接目录: ${rel}`)
        else out.push({ from: rel, abs })
      } catch {
        warnings.push(`跳过失效的符号链接: ${rel}`)
      }
    }
  }
}

/**
 * 把一段文本里的主机绝对路径替换成占位符。
 * 只替换完整路径段：前面不能是路径字符（避免 `/backup/home/lz` 被改成 `/backup{{HOME}}`），
 * 后面不能是名称字符（避免 `/Users/lz` 命中 `/Users/lz2`）；但允许后接 `/` 继续表示子路径。
 * Windows 上同时识别正斜杠、反斜杠与 JSON 字符串里的双反斜杠；macOS / Windows 路径按
 * 大小写不敏感匹配（与真实文件系统一致）。
 * @param {string} text - 原文本。
 * @param {Array<{token: string, path: string}>} tokens - 已按路径长度降序排列的占位符表。
 * @param {{windows?: boolean, caseInsensitive?: boolean}} [options] - 测试用覆盖；默认跟随本机平台。
 * @returns {string} 替换后的文本。
 */
function tokenizeText(text, tokens, options = {}) {
  const windows = options.windows ?? IS_WIN
  const caseInsensitive = options.caseInsensitive ?? (windows || process.platform === 'darwin')
  let out = text
  for (const { token, path } of tokens) {
    if (path.length < 2) continue
    const variants = new Set([path])
    if (windows) {
      const native = path.split('/').join('\\')
      variants.add(native)
      // JSON.stringify 把每个反斜杠写成两个；package.json 里的 Windows 路径可能是这种形态。
      variants.add(native.split('\\').join('\\\\'))
    }
    for (const variant of [...variants].sort((left, right) => right.length - left.length)) {
      if (variant.length < 2) continue
      const haystack = caseInsensitive ? out.toLowerCase() : out
      const needle = caseInsensitive ? variant.toLowerCase() : variant
      let from = 0
      let result = ''
      let changed = false
      let index = haystack.indexOf(needle, from)
      while (index !== -1) {
        const end = index + variant.length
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
  }
  return out
}

/** 常见系统路径不是「源主机私有路径」，不应当作 foreignPaths 报告。 */
function isSystemPath(value) {
  if (/^[A-Za-z]:[\\/]/u.test(value)) {
    return /^[A-Za-z]:[\\/](?:Windows|Program(?: Files(?: \(x86\))?)?|ProgramData)(?:[\\/]| |$)/iu.test(value)
  }
  return /^\/(?:usr|bin|sbin|etc|lib|lib64|dev|proc|sys|run|tmp|var\/tmp|private\/tmp|private\/var\/folders)(?:\/|$)/u.test(value)
}

/** 找到剩下的、仍指向源主机的绝对路径（导入时不会自动改写，需要用户决定）。 */
function findForeignPaths(text) {
  const found = []
  const patterns = [
    /(\/[^\s"'`,;:)\]}]+)/gu,
    /([A-Za-z]:[\\/][^\s"'`,;|<>(){}[\]]*)/gu,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1]
      if (value === undefined) continue
      if (value.startsWith('//') || value === '/' || value.includes('://')) continue
      if (value.includes('{{')) continue
      const start = match.index + match[0].length - value.length
      const previous = start === 0 ? '' : text[start - 1]
      const isWindowsPath = /^[A-Za-z]:[\\/]/u.test(value)
      // `{{HOME}}/x` 里 `/x` 是占位符展开后的子路径，不是待报告的源主机绝对路径。
      if (previous === '}' && start >= 2 && text.slice(start - 2, start) === '}}') continue
      // 只收至少两段、且全是路径安全字符的绝对路径。
      // 不从更长路径或 URL 中间截取片段；`link:/x`、中文标点后的 `/x` 仍然接受。
      if (!isWindowsPath) {
        if (/[A-Za-z0-9._~\\/]/u.test(previous)) continue
        // 技能文档里的 API 路径（`GET /api/...`、`/v1/...`）不是文件系统路径。
        if (/^\/(?:api|v\d+|graphql|oauth)(?:\/|$)/u.test(value)) continue
        const before = text.slice(Math.max(0, start - 16), start)
        if (/(?:^|[\s`|"'])(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+$/u.test(before)) continue
        if (previous === ':') {
          const beforeColon = start >= 2 ? text[start - 2] : ''
          const beforeDrive = start >= 3 ? text[start - 3] : ''
          if (/[A-Za-z]/u.test(beforeColon) && (beforeDrive === '' || !/[A-Za-z0-9]/u.test(beforeDrive))) continue
        }
      } else if (/[A-Za-z0-9_]/u.test(previous)) {
        continue
      }
      if (!/^[\p{L}\p{N}._@+~\\/:-]+$/u.test(value)) continue
      if (value.split(/[\\/]+/u).filter(Boolean).length < 2) continue
      if (isSystemPath(value)) continue
      if (!found.includes(value)) found.push(value)
    }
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

/** 原子写入：同目录临时文件 + rename，避免半截文件被宿主读到。 */
function writeFileAtomic(dest, data, mode) {
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, data)
  try {
    renameSync(tmp, dest)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  if (!IS_WIN && mode !== undefined) chmodSync(dest, mode)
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
 * 主流程：生成计划 → 识别占位符 → 写文件（或 dry-run 打印）→ 清理旧文件 → 写 manifest。
 * @returns {number} 进程退出码。
 */
function main() {
  const { values, flags, errors } = parseArgs(process.argv.slice(2))
  if (flags.has('help')) printHelp()
  if (errors.length > 0) {
    for (const error of errors) console.error(`错误: ${error}`)
    console.error('提示: 运行 node export.mjs --help 查看用法。')
    return 1
  }

  const dryRun = flags.has('dry-run')
  const json = flags.has('json')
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
  if (isInside(syncDir, dshHome)) {
    console.error(`错误: 同步目录不能放在 DSH 主目录里: ${syncDir}`)
    return 1
  }
  const existingManifest = readJsonIfExists(join(syncDir, 'manifest.json'))
  if (existingManifest !== undefined) {
    if (existingManifest.tool !== TOOL) {
      console.error(`错误: ${syncDir} 里已有别的工具的 manifest.json，换一个同步目录或先移走。`)
      return 1
    }
    if (!SUPPORTED_FORMATS.has(existingManifest.format)) {
      console.error(`错误: ${syncDir} 的 manifest.json 格式不受支持: ${String(existingManifest.format)}`)
      return 1
    }
  }

  // ---- 计划：要导出哪些文件 ----
  /** @type {Array<{from: string, abs: string, tokenize: boolean}>} */
  const plan = []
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
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    const collected = []
    collectFiles(skillsDir, 'skills', collected, warnings)
    for (const item of collected) plan.push({ ...item, tokenize: true })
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

  if (flags.has('include-env')) addFile('.env', true)
  // 凭据保持原样复制，避免把含密钥文件里的路径片段改写掉。
  if (flags.has('include-credentials')) addFile('.credentials.yaml', false)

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
    const mode = statSync(item.abs).mode & 0o777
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

  // 清理上一次导出留下、这次不在计划里的文件；预演只统计不删除。
  let removed = 0
  if (existingManifest !== undefined && Array.isArray(existingManifest.files)) {
    const keep = new Set(files.map(file => file.path))
    for (const old of existingManifest.files) {
      if (typeof old?.path !== 'string' || !old.path.startsWith('home/') || keep.has(old.path)) continue
      const abs = join(syncDir, ...old.path.split('/'))
      if (!isInside(abs, syncDir)) continue
      if (existsSync(abs)) {
        removed += 1
        if (!dryRun) rmSync(abs, { force: true })
      }
    }
    if (!dryRun) removeEmptyDirs(join(syncDir, 'home'))
  }

  // 已知不导出项：只为存在的项记一笔，让导入方知道缺了什么。
  // 本次已用 --include-env / --include-credentials 带上的不算排除项。
  const includedPaths = new Set(files.map(file => file.from))
  const excluded = []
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
      dshInstall,
      dshVersion,
    },
    tokens: deduped.map(item => item.token),
    profiles: profileNames,
    files,
    localPlugins,
    envKeys,
    excluded,
    foreignPaths: foreignPaths.slice(0, 50),
    warnings,
  }

  if (!dryRun) {
    writeFileAtomic(join(syncDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o600)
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

export { findForeignPaths, tokenizeText }

function isMainModule() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isMainModule()) process.exitCode = main()
