#!/usr/bin/env node
/**
 * dsh-config-import —— 把同步目录里的用户配置写回本机的 DSH 主目录。
 *
 * 负责三件派生出来的事：
 *   1. 路径适配：展开 {{DSH_HOME}} / {{HOME}} / {{WORKSPACE}} / {{DSH_INSTALL}}，
 *      源主机与目标主机的用户名、安装位置、工作区位置都可以不同；
 *   2. 本地插件链接适配：link: 指向的目录在本机不存在时，先试同工作区的同名目录，
 *      再按 manifest 记录的版本给出 registry 补装计划；
 *   3. 缺失项报告：未安装的依赖、缺失的 .env 键、未同步的凭据、DSH 版本差异。
 *
 * 默认直接应用（先备份到 <DSH_HOME>/config-sync-backups/）；--dry-run 只预览，
 * --check 只核对。零依赖、Node 22+，仅支持 Linux 与 macOS（POSIX）。只替换导出时声明过的占位符；
 * 其它 {{TOKEN}} 文本（例如技能示例里的模板）原样保留。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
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
import { homedir, platform, arch } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const TOOL = 'dsh-config-sync'
const SUPPORTED_FORMATS = new Set([1, 2])
const SUPPORTED_PLATFORMS = new Set(['linux', 'darwin'])
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const SENSITIVE_FILES = new Set(['.env', '.credentials.yaml'])

/** 判断平台名是否是本技能支持的平台（仅 Linux 与 macOS）。 */
function isSupportedPlatform(platformName = process.platform) {
  return SUPPORTED_PLATFORMS.has(platformName)
}

/** 在不受支持平台上启动时的错误文案。 */
function unsupportedPlatformMessage(platformName = process.platform) {
  return `错误: 本技能只支持 Linux 与 macOS，不支持 ${platformName}。`
}

const USAGE = `用法: node import.mjs [选项]

把同步目录（默认 <工作区>/dsh-config-sync）里的用户配置写回本机 DSH 主目录
（默认 $DSH_HOME 或 ~/.dsh），并把主机相关的路径适配到本机。

只支持 Linux 与 macOS。

选项:
  --home <目录>          目标 DSH 主目录，默认 $DSH_HOME 或 ~/.dsh
  --sync <目录>          同步目录，默认 <工作区>/dsh-config-sync
  --workspace <目录>     本机工作区根，默认由脚本位置推断
  --dsh-install <目录>   本机 DSH 安装根，默认自动探测
  --profiles <名称…>     只导入这些 profile（逗号分隔），默认同步目录里的全部
  --dry-run              只打印计划，不写文件
  --check                只核对目标是否与同步目录一致，并报告缺失插件
  --json                 以 JSON 输出本次摘要
  -h, --help             显示本帮助
`

/**
 * 解析命令行：`--key value`、`--key=value`，以及一组布尔开关。
 * @param {string[]} argv - 不含 node 与脚本名的参数列表。
 * @returns {{values: Record<string, string>, flags: Set<string>, errors: string[]}} 解析结果。
 */
function parseArgs(argv) {
  const VALUE_KEYS = new Set(['home', 'sync', 'workspace', 'profiles', 'dsh-install'])
  const BOOL_KEYS = new Set(['dry-run', 'check', 'json', 'help'])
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

/** 判断 child 是否在 parent 之内（含同一路径）。 */
function isInside(child, parent) {
  const rel = relative(parent, child)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  if (rel === '..') return false
  if (rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false
  return true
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
 * 解析路径的真实位置：路径尚不存在时，对最近的已存在祖先求 realpath 再拼回缺失的尾部。
 * 路径本身是符号链接（含悬空符号链接）时按 lstat 视为存在；realpath 失败（例如悬空）返回 undefined，
 * 调用方据此按越界拒绝。
 * @param {string} value - 待解析路径。
 * @returns {string | undefined} 真实路径；无法解析时 undefined。
 */
function realpathOfExistingAncestor(value) {
  const absolute = resolve(value)
  let current = absolute
  const suffix = []
  while (true) {
    let entryExists = false
    try {
      lstatSync(current)
      entryExists = true
    } catch {
      entryExists = false
    }
    if (entryExists) {
      const real = realpathOrUndefined(current)
      if (real === undefined) return undefined
      return suffix.length === 0 ? real : join(real, ...suffix)
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    suffix.unshift(basename(current))
    current = parent
  }
}

/**
 * POSIX 路径统一使用正斜杠；未识别的文本路径保持原样（POSIX 文件名里的字面反斜杠
 * 是合法字符，不能悄悄改写）。
 * @param {string} value - 待处理路径。
 * @returns {string} 原样返回的路径。
 */
function fwd(value) {
  return value
}

/**
 * 从脚本自身位置推断工作区根（与 export.mjs 同一套规则）。
 * @param {string} startDir - 起点目录。
 * @returns {string | undefined} 工作区绝对路径；找不到时 undefined。
 */
function detectWorkspace(startDir) {
  const start = realpathSync(startDir)
  for (let current = start; ; current = dirname(current)) {
    if (isInside(start, join(current, '.agents')) || isInside(start, join(current, '.dsh'))) return current
    if (dirname(current) === current) break
  }
  for (let current = start; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current
    if (dirname(current) === current) break
  }
  return undefined
}

/** 判断某个目录是不是 DSH 包根。 */
function isDshPackageRoot(dir) {
  const pkg = readJsonIfExists(join(dir, 'package.json'))
  return pkg?.name === '@deepseek-ai/dsh'
}

/** 从可执行文件（或包内文件）向上找 DSH 包根，兼容 npm 全局 shim 的两种布局。 */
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
 * 拆分 POSIX PATH 字符串：按 `:` 分隔，忽略空项；引号是合法的文件名字符，按原样保留。
 * @param {string} pathValue - PATH 环境变量值。
 * @returns {string[]} 目录列表。
 */
function parsePathEntries(pathValue) {
  return String(pathValue ?? '')
    .split(':')
    .filter(Boolean)
}

/**
 * 按 PATH 顺序列出 PATH 上存在的 `dsh` 可执行文件（不执行它们）。
 * @param {{env?: object, path?: string}} [options] - 测试用覆盖。
 * @returns {string[]} 去重后的可执行文件路径。
 */
function findDshExecutables(options = {}) {
  const env = options.env ?? process.env
  const pathValue = options.path ?? env.PATH ?? ''
  const seen = new Set()
  const executables = []
  for (const dir of parsePathEntries(pathValue)) {
    const candidate = join(dir, 'dsh')
    try {
      if (!statSync(candidate).isFile()) continue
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
    executables.push(absolute)
  }
  return executables
}

/**
 * 在 PATH 里找 `dsh` 可执行文件，再定位 DSH 包根。
 * 不依赖 `which`，只按文件系统路径向上找包根，不执行 dsh。
 * @param {{env?: object, path?: string}} [options] - 测试用覆盖。
 * @returns {string | undefined} DSH 安装根；找不到时 undefined。
 */
function detectDshInstallFromCli(options = {}) {
  for (const absolute of findDshExecutables(options)) {
    const root = findDshPackageRoot(absolute)
    if (root !== undefined) return root
  }
  return undefined
}

/**
 * 读取 DSH 版本：优先包根 package.json，缺失时回退 `dsh --version`（不经 shell）。
 * @param {string | undefined} installRoot - 已识别的 DSH 安装根。
 * @param {{env?: object}} [options] - 测试用覆盖。
 */
function detectDshVersion(installRoot, options = {}) {
  if (installRoot !== undefined) {
    const pkg = readJsonIfExists(join(installRoot, 'package.json'))
    if (typeof pkg?.version === 'string') return pkg.version
  }
  const env = options.env ?? process.env
  try {
    const output = execFileSync('dsh', ['--version'], {
      encoding: 'utf8',
      env,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return output.trim().split(/\r?\n/u)[0] || undefined
  } catch {
    return undefined
  }
}

/** 从一个字符串取出 `…/node_modules/@deepseek-ai/dsh` 前缀的 POSIX 候选包根。 */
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

/** 递归收集 JSON 值里的字符串。 */
function collectJsonStrings(value, out, depth = 0) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (depth > 8 || value === null || typeof value !== 'object') return
  for (const item of Object.values(value)) collectJsonStrings(item, out, depth + 1)
}

/**
 * 从目标 profile 现有配置与 PATH 上的 `dsh` 推断本机 DSH 安装根。
 * @param {string} home - 目标 DSH 主目录。
 * @returns {string | undefined} 安装根；识别失败时 undefined。
 */
function detectDshInstall(home, options = {}) {
  const texts = []
  const profilesDir = join(home, 'profiles')
  if (existsSync(profilesDir)) {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const file of ['package.json', 'cordis.patch.yml', 'cordis.yml']) {
        const filePath = join(profilesDir, entry.name, file)
        if (!existsSync(filePath)) continue
        try {
          texts.push(readFileSync(filePath, 'utf8'))
        } catch {
          // 读不到就跳过
        }
      }
    }
  }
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
  const rawPattern = /(?<![A-Za-z0-9_])\/[^"'\s,;()]*?\/node_modules\/@deepseek-ai\/dsh(?=\/|$)/gu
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
    for (const match of text.matchAll(rawPattern)) {
      add(match[0])
    }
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
  return detectDshInstallFromCli(options)
}

/** 稳定的 SHA-256 摘要。 */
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

/** 把 POSIX 权限位格式化成四位八进制（如 0600）。 */
function formatMode(mode) {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`
}

/** 读取 JSON 文件；缺失或损坏时返回 undefined。 */
function readJsonIfExists(absPath) {
  try {
    return JSON.parse(readFileSync(absPath, 'utf8'))
  } catch {
    return undefined
  }
}

let atomicTempSeq = 0

/**
 * 原子写入：同目录临时文件（按目标 mode 创建并 chmod）+ rename + chmod 目标。
 * 临时文件在 POSIX 上直接以目标 mode 创建并 chmod，敏感文件不会短暂地以宽权限出现；
 * 失败时清理临时文件，不在目标位置留下半截内容。
 * @param {string} dest - 目标文件。
 * @param {string|Buffer} data - 文件内容。
 * @param {number} [mode] - POSIX 权限位；缺省时不额外 chmod。
 * @param {{rename?: Function, rm?: Function, writeFile?: Function, chmod?: Function, mkdir?: Function}} [options] - 测试用注入。
 */
function writeFileAtomic(dest, data, mode, options = {}) {
  const doRename = options.rename ?? renameSync
  const doRm = options.rm ?? rmSync
  const doWriteFile = options.writeFile ?? writeFileSync
  const doChmod = options.chmod ?? chmodSync
  const doMkdir = options.mkdir ?? mkdirSync
  doMkdir(dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${atomicTempSeq}`
  atomicTempSeq += 1
  const applyMode = typeof mode === 'number'
  let renamed = false
  try {
    if (applyMode) doWriteFile(tmp, data, { mode })
    else doWriteFile(tmp, data)
    if (applyMode) doChmod(tmp, mode)
    doRename(tmp, dest)
    renamed = true
    if (applyMode) doChmod(dest, mode)
  } catch (error) {
    if (!renamed) {
      try {
        doRm(tmp, { force: true })
      } catch {
        // 忽略清理失败，保留原始错误
      }
    }
    throw error
  }
}

/** 本地时间戳，用作备份目录名。 */
function timestamp() {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 展开导出清单声明过的占位符；返回展开后的文本与目标机无法提供的声明占位符名。
 * 不在 declaredTokens 里的 `{{TOKEN}}` 视为普通文本原样保留（技能正文/脚本里可能是模板）。
 * @param {string} text - 已按 UTF-8 读出的文本。
 * @param {Map<string, string>} tokens - 本机可用的占位符值。
 * @param {Set<string>} declaredTokens - manifest.tokens 声明的占位符名。
 * @returns {{text: string, unresolved: string[]}} 展开结果。
 */
function expandText(text, tokens, declaredTokens) {
  const unresolved = []
  const out = text.replace(/\{\{([A-Z_]+)\}\}/gu, (match, name) => {
    if (!declaredTokens.has(name)) return match
    const value = tokens.get(name)
    if (value !== undefined) return value
    if (!unresolved.includes(name)) unresolved.push(name)
    return match
  })
  return { text: out, unresolved }
}

/**
 * 返回 `link:` 目标在本机实际存在时使用的路径形式。
 * POSIX 上按原样判断，不改写路径里的字面反斜杠。
 * @param {string} target - 去掉 `link:` 前缀后的目标路径。
 * @returns {string|undefined} 存在时返回可用于本机的路径；不存在时 undefined。
 */
function resolveLinkTarget(target) {
  if (typeof target !== 'string' || target.length === 0) return undefined
  try {
    if (existsSync(target)) return target
  } catch {
    // 路径不可访问时视为不存在
  }
  return undefined
}

/** 判断 link 目标是否指向 DSH 包内部（POSIX 路径段；macOS 默认大小写不敏感）。 */
function isDshInternalLink(target, options = {}) {
  const normalized = options.caseInsensitive === true ? target.toLowerCase() : target
  return /(?:^|\/)node_modules\/@deepseek-ai\/dsh(?:\/|$)/u.test(normalized)
}

/**
 * 适配一个 profile 的 package.json：路径已在文本层展开，这里再做结构级处理。
 *   - link: 目录不存在时，先找同工作区同名目录；
 *   - 依赖与 dsh.profile.bundles 与本机现有配置取并集，保留本机独有条目；
 *   - 记录需要补装的插件；本机现有 package.json 损坏时记入 warnings。
 * @param {string} profile - profile 名称。
 * @param {string} text - 已展开占位符的 JSON 文本。
 * @param {{home: string, workspace?: string, manifest: any}} context - 本机上下文。
 * @returns {{text: string, pkg: any, rewrites: object[], missing: object[], warnings: string[]}} 结果。
 */
function reconcileProfileJson(profile, text, context) {
  const pkg = JSON.parse(text)
  const warnings = []
  const relProfilePkg = `profiles/${profile}/package.json`
  const current = (() => {
    const filePath = join(context.home, ...relProfilePkg.split('/'))
    let raw
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return undefined
      warnings.push(`读取本机 ${relProfilePkg} 失败，已忽略本机独有依赖与 bundles: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    try {
      return JSON.parse(raw)
    } catch (error) {
      warnings.push(`本机 ${relProfilePkg} 不是合法 JSON，已忽略本机独有依赖与 bundles: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  })()
  const rewrites = []
  const missing = []
  const knownPlugins = new Map()
  if (Array.isArray(context.manifest.localPlugins)) {
    for (const item of context.manifest.localPlugins) {
      if (item !== null && typeof item === 'object' && typeof item.name === 'string') {
        knownPlugins.set(item.name, item)
      }
    }
  }

  const deps = (typeof pkg.dependencies === 'object' && pkg.dependencies !== null) ? pkg.dependencies : {}
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
    const target = spec.slice('link:'.length)
    const existingTarget = resolveLinkTarget(target)
    if (existingTarget !== undefined) {
      if (existingTarget !== target) {
        deps[name] = `link:${fwd(existingTarget)}`
        rewrites.push({ name, from: target, to: deps[name] })
      }
      continue
    }
    const known = knownPlugins.get(name)
    const candidates = []
    if (context.workspace !== undefined) {
      if (typeof known?.workspaceRelative === 'string' && known.workspaceRelative.length > 0) {
        const relativeSegments = known.workspaceRelative.split('/').filter(segment => segment.length > 0)
        if (
          relativeSegments.length > 0
          && relativeSegments.every(segment => segment !== '.' && segment !== '..' && !segment.includes('\\') && !segment.includes(':') && !segment.includes('\0'))
        ) {
          const relativeTarget = join(context.workspace, ...relativeSegments)
          if (isInside(relativeTarget, context.workspace)) candidates.push(relativeTarget)
        }
      }
      const nameSegments = name.split('/').filter(segment => segment.length > 0)
      if (
        nameSegments.length > 0
        && nameSegments.every(segment => segment !== '.' && segment !== '..' && !segment.includes('\\') && !segment.includes(':') && !segment.includes('\0'))
      ) {
        const byName = join(context.workspace, ...nameSegments)
        if (isInside(byName, context.workspace)) candidates.push(byName)
      }
    }
    let local
    for (const candidate of candidates) {
      try {
        if (statSync(candidate).isDirectory()) {
          local = candidate
          break
        }
      } catch {
        // 继续试下一个候选
      }
    }
    if (local !== undefined) {
      deps[name] = `link:${fwd(local)}`
      rewrites.push({ name, from: target, to: deps[name] })
      continue
    }
    missing.push({
      name,
      reason: context.workspace === undefined ? '本地目录不存在，且没有可用工作区' : '本地目录不存在',
      target,
      workspaceRelative: typeof known?.workspaceRelative === 'string' ? known.workspaceRelative : undefined,
      version: typeof known?.version === 'string' ? known.version : undefined,
      spec: typeof known?.version === 'string' ? `${name}@${known.version}` : name,
    })
  }

  // 与本机现有依赖取并集：同名以同步目录为准，本机独有条目保留。
  if (typeof current?.dependencies === 'object' && current.dependencies !== null) {
    for (const [name, spec] of Object.entries(current.dependencies)) {
      if (!(name in deps)) deps[name] = spec
    }
  }
  if (Object.keys(deps).length > 0) pkg.dependencies = deps

  // bundles 是组合顺序，同步目录的顺序优先，本机独有条目追加在末尾。
  const importedBundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const currentBundles = Array.isArray(current?.dsh?.profile?.bundles) ? current.dsh.profile.bundles : []
  const merged = [...importedBundles]
  for (const bundle of currentBundles) {
    if (!merged.includes(bundle)) merged.push(bundle)
  }
  pkg.dsh = (typeof pkg.dsh === 'object' && pkg.dsh !== null) ? pkg.dsh : {}
  pkg.dsh.profile = (typeof pkg.dsh.profile === 'object' && pkg.dsh.profile !== null) ? pkg.dsh.profile : {}
  pkg.dsh.profile.bundles = merged

  return {
    text: `${JSON.stringify(pkg, null, 2)}\n`,
    pkg,
    rewrites,
    missing,
    warnings,
  }
}

/**
 * 找出需要补装 / 修接线的插件。
 * @param {string} profile - profile 名称。
 * @param {any} pkg - 该 profile 最终的 package.json 对象。
 * @param {string} home - DSH 主目录。
 * @returns {object[]} 安装计划条目。
 */
function collectInstalls(profile, pkg, home, options = {}) {
  const targetPlatform = options.platform ?? platform()
  const profileDir = join(home, 'profiles', profile)
  const installs = []
  const deps = (typeof pkg?.dependencies === 'object' && pkg.dependencies !== null) ? pkg.dependencies : {}
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec !== 'string') continue
    if (spec.startsWith('link:')) {
      const target = spec.slice('link:'.length)
      if (resolveLinkTarget(target) === undefined) {
        installs.push({
          profile,
          name,
          reason: isDshInternalLink(target, { caseInsensitive: targetPlatform === 'darwin' }) ? 'dsh-install-mismatch' : 'broken-link',
          target,
          spec: name,
        })
      } else if (!existsSync(join(profileDir, 'node_modules', ...name.split('/')))) {
        // 目录在、profile 里还没接线：pnpm install 会建好，不需要从 registry 装。
        installs.push({ profile, name, reason: 'not-linked', target, spec: name })
      }
      continue
    }
    if (!existsSync(join(profileDir, 'node_modules', ...name.split('/')))) {
      installs.push({ profile, name, reason: 'not-installed', spec: `${name}@${spec}` })
    }
  }
  // 只在 dsh.profile.bundles 里、却不在 dependencies 里的条目属于宿主自带 bundle，
  // 由 DSH 安装目录解析，不随 profile 的 node_modules 判定，这里不报缺失。
  return installs
}

/** 读取 .env 里的键名。 */
function readEnvKeys(absPath) {
  if (!existsSync(absPath)) return []
  try {
    const keys = []
    for (const line of readFileSync(absPath, 'utf8').split(/\r?\n/u)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(line)
      if (match !== null && !keys.includes(match[1])) keys.push(match[1])
    }
    return keys
  } catch {
    return []
  }
}

/**
 * 校验一条 manifest 文件路径（`home/...`，正斜杠相对路径）。
 * 结构上拒绝空段、`.`/`..`、反斜杠、盘符段、C0 控制字符、绝对路径与穿越。
 * @param {string} entryPath - manifest.files[].path。
 * @returns {string|null} 合法返回 null，否则返回原因。
 */
function validateManifestPath(entryPath) {
  if (typeof entryPath !== 'string' || entryPath.length === 0) return '路径为空'
  const segments = entryPath.split('/')
  if (segments.length < 2 || segments[0] !== 'home') return '必须以 home/ 开头并包含文件路径'
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return '包含空段或 . / .. 段'
    if (segment.includes('\\')) return '包含反斜杠（manifest 路径必须使用正斜杠）'
    if (/[\u0000-\u001f]/u.test(segment)) return '包含控制字符（如 NUL）'
    if (/^[A-Za-z]:$/u.test(segment)) return '包含盘符段'
  }
  const from = entryPath.slice('home/'.length)
  if (from.length === 0 || isAbsolute(from)) return '去掉 home/ 后为空或为绝对路径'
  return null
}

/**
 * 把 manifest 里的任意值格式化成 JSON 文本（undefined 原样写成 undefined）。
 * @param {any} value - 待格式化值。
 * @returns {string} 文本表示。
 */
function formatManifestValue(value) {
  if (value === undefined) return 'undefined'
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

/**
 * 校验 manifest.files 的路径合法性、重复/仅大小写不同的目标路径，以及路径前缀冲突。
 * 只有 darwin 默认按大小写不敏感处理（可用 caseInsensitive 显式覆盖）；Linux 按原样。
 * @param {Array<{path?: any}>} entries - manifest.files。
 * @param {{platform?: string, caseInsensitive?: boolean}} [options] - 覆盖选项（测试用）。
 * @returns {{kind: 'invalid'|'duplicate'|'case-conflict'|'prefix-conflict', message: string, path: string, reason?: string, other?: string}|null} 错误描述。
 */
function validateManifestEntries(entries, options = {}) {
  const targetPlatform = options.platform ?? platform()
  const caseInsensitive = options.caseInsensitive ?? (targetPlatform === 'darwin')
  const seen = new Map()
  const paths = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const entryPath = entry?.path
    if (typeof entryPath !== 'string') {
      const rendered = formatManifestValue(entryPath)
      return {
        kind: 'invalid',
        path: rendered,
        message: `manifest 里的路径不合法: ${rendered}`,
      }
    }
    const reason = validateManifestPath(entryPath)
    if (reason !== null) {
      return {
        kind: 'invalid',
        path: entryPath,
        reason,
        message: `manifest 里的路径不合法: ${entryPath}（${reason}）`,
      }
    }
    const folded = caseInsensitive ? entryPath.normalize('NFC').toLowerCase() : entryPath
    if (seen.has(folded)) {
      const other = seen.get(folded)
      if (other === entryPath) {
        return {
          kind: 'duplicate',
          path: entryPath,
          message: `manifest 里有重复的目标路径: ${entryPath}`,
        }
      }
      return {
        kind: 'case-conflict',
        path: entryPath,
        other,
        message: `manifest 里仅大小写不同的路径在目标平台 ${targetPlatform} 上会互相覆盖（不区分大小写）: ${other} 与 ${entryPath}`,
      }
    }
    for (const previous of paths) {
      if (folded.startsWith(`${previous.folded}/`) || previous.folded.startsWith(`${folded}/`)) {
        return {
          kind: 'prefix-conflict',
          path: entryPath,
          other: previous.path,
          message: `manifest 里的路径互相冲突（一个是另一个的前缀）: ${previous.path} 与 ${entryPath}`,
        }
      }
    }
    seen.set(folded, entryPath)
    paths.push({ path: entryPath, folded })
  }
  return null
}

/**
 * 计算目标文件的 POSIX 权限位：
 *   - 敏感 basename（小写 `.env` / `.credentials.yaml`，任意目录层级）恒为 0600；
 *   - 其它文件取 manifest.mode（缺省 0600），清除组/其他写位（& ~0o022），结果为 0 时取 0644。
 * @param {string} from - 相对 DSH 主目录的路径（正斜杠）。
 * @param {number|undefined} manifestMode - manifest 记录的 mode。
 * @returns {number} 权限位。
 */
function modeForFile(from, manifestMode) {
  const segments = String(from).split('/')
  const base = segments[segments.length - 1].toLowerCase()
  if (SENSITIVE_FILES.has(base)) return 0o600
  const raw = typeof manifestMode === 'number' && Number.isFinite(manifestMode) ? manifestMode : 0o600
  const mode = (raw & 0o777) & ~0o022
  return mode === 0 ? 0o644 : mode
}

/** 读取 manifest 声明的源平台；缺失、空串或非字符串统一视为未知（null）。 */
function sourcePlatformOf(manifest) {
  const raw = manifest?.source?.platform
  if (raw === undefined || raw === null) return null
  const text = String(raw).trim()
  return text.length === 0 ? null : text
}

/**
 * 校验 manifest.source.platform：只接受 linux 与 darwin，缺失/空串放行（未知）。
 * @param {any} manifest - 已读取的 manifest。
 * @returns {string|null} 错误文案；通过时 null。
 */
function sourcePlatformError(manifest) {
  const source = sourcePlatformOf(manifest)
  if (source === null || SUPPORTED_PLATFORMS.has(source)) return null
  return `错误: 同步目录的源平台不受支持: ${source}（只支持 linux、darwin）`
}

/**
 * 汇总源主机与目标主机的平台信息，供 JSON 摘要与人类可读提示使用。
 * @param {any} manifest - 已读取的 manifest。
 * @param {{platform?: string}} [options] - 目标平台覆盖（测试用）。
 * @returns {{source: string|null, local: string, differs: boolean}} 平台信息。
 */
function platformDiffForManifest(manifest, options = {}) {
  const local = options.platform ?? platform()
  const source = sourcePlatformOf(manifest)
  return { source, local, differs: source !== null && source !== local }
}

/**
 * 主流程：读 manifest → 规划每个目标文件 → 备份 → 应用 → 报告缺失项。
 * @returns {number} 进程退出码。
 */
function main(argv = process.argv.slice(2)) {
  const { values, flags, errors } = parseArgs(argv)
  if (flags.has('help')) printHelp()
  if (errors.length > 0) {
    for (const error of errors) console.error(`错误: ${error}`)
    console.error('提示: 运行 node import.mjs --help 查看用法。')
    return 1
  }

  const dryRun = flags.has('dry-run')
  const checkOnly = flags.has('check')
  const json = flags.has('json')
  const nonBlankEnv = name => {
    const value = process.env[name]
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined
  }

  const home = resolve(values.home ?? nonBlankEnv('DSH_HOME') ?? join(homedir(), '.dsh'))
  const workspace = values.workspace !== undefined ? resolve(values.workspace) : detectWorkspace(SCRIPT_DIR)
  const envSyncDir = nonBlankEnv('DSH_CONFIG_SYNC_DIR')
  const syncDir = values.sync !== undefined
    ? resolve(values.sync)
    : envSyncDir !== undefined
      ? resolve(envSyncDir)
      : workspace !== undefined
        ? resolve(join(workspace, 'dsh-config-sync'))
        : undefined
  if (syncDir === undefined) {
    console.error('错误: 推断不出工作区根，无法决定同步目录。')
    console.error('提示: 用 --sync 指定同步目录，或用 --workspace 指定工作区。')
    return 1
  }

  const manifest = readJsonIfExists(join(syncDir, 'manifest.json'))
  if (manifest === undefined) {
    console.error(`错误: ${join(syncDir, 'manifest.json')} 不存在或不是合法 JSON。`)
    console.error('提示: 先用 /dsh-config-export 在源主机导出，再把这个目录带到本机。')
    return 1
  }
  if (manifest.tool !== TOOL || !SUPPORTED_FORMATS.has(manifest.format)) {
    console.error(`错误: ${syncDir} 不是本组技能的同步目录（tool/format 不匹配）。`)
    return 1
  }
  if (!Array.isArray(manifest.files)) {
    console.error('错误: manifest.json 缺少 files 列表。')
    return 1
  }
  const sourcePlatformProblem = sourcePlatformError(manifest)
  if (sourcePlatformProblem !== null) {
    console.error(sourcePlatformProblem)
    return 1
  }
  const targetPlatform = platform()
  const platformInfo = platformDiffForManifest(manifest, { platform: targetPlatform })
  const manifestPathError = validateManifestEntries(manifest.files, { platform: targetPlatform })
  if (manifestPathError !== null) {
    console.error(`错误: ${manifestPathError.message}`)
    return 1
  }
  const syncDirReal = realpathOfExistingAncestor(syncDir)
  if (syncDirReal === undefined) {
    console.error(`错误: 无法解析同步目录: ${syncDir}`)
    return 1
  }
  const homeReal = realpathOfExistingAncestor(home)
  if (homeReal === undefined) {
    console.error(`错误: 无法解析目标 DSH 主目录: ${home}`)
    return 1
  }

  const detectedInstall = values['dsh-install'] !== undefined
    ? resolve(values['dsh-install'])
    : detectDshInstall(home)
  const tokenValues = new Map([
    ['DSH_HOME', fwd(home)],
    ['HOME', fwd(homedir())],
    ['WORKSPACE', workspace !== undefined ? fwd(workspace) : undefined],
    ['DSH_INSTALL', detectedInstall !== undefined ? fwd(detectedInstall) : undefined],
  ])
  // 只保留确实有路径的占位符；声明过但本机缺失的会在展开阶段报错。
  for (const [name, value] of [...tokenValues]) {
    if (value === undefined) tokenValues.delete(name)
  }
  const declaredTokens = new Set(
    Array.isArray(manifest.tokens)
      ? manifest.tokens.filter(name => typeof name === 'string')
      : [],
  )
  if (!Array.isArray(manifest.tokens)) {
    // 很旧的 manifest 没有 tokens 字段：按本机可用 token 处理。
    for (const name of tokenValues.keys()) declaredTokens.add(name)
  }

  const wantedProfiles = values.profiles?.split(',').map(name => name.trim()).filter(Boolean)
  if (wantedProfiles !== undefined && wantedProfiles.length === 0) {
    console.error('错误: --profiles 不能为空。')
    return 1
  }
  const availableProfiles = new Set(
    (Array.isArray(manifest.profiles) ? manifest.profiles : []).filter(name => typeof name === 'string'),
  )
  for (const entry of manifest.files) {
    if (!entry.path.startsWith('home/profiles/')) continue
    const profile = entry.path.slice('home/profiles/'.length).split('/')[0]
    if (profile.length > 0) availableProfiles.add(profile)
  }
  const unknownProfiles = wantedProfiles?.filter(name => !availableProfiles.has(name)) ?? []
  if (unknownProfiles.length > 0) {
    console.error(`错误: 同步目录里没有 profile: ${unknownProfiles.join(', ')}（可用: ${[...availableProfiles].sort().join(', ') || '无'}）`)
    return 1
  }
  /** @type {Array<{from: string, dest: string, data: Buffer, mode?: number, profile?: string, pkg?: any}>} */
  const plan = []
  const skipped = []
  const unresolvedTokens = new Set()
  const profileRewrites = []
  const profileMissing = []
  const warnings = []
  const manifestFiles = manifest.files

  for (const entry of manifestFiles) {
    const segments = entry.path.split('/')
    const from = entry.path.slice('home/'.length)
    const profile = from.startsWith('profiles/') ? from.split('/')[1] : undefined

    const sourcePath = join(syncDir, ...segments)
    if (!isInside(sourcePath, syncDir)) {
      console.error(`错误: 同步目录里的路径逃出同步目录: ${entry.path}`)
      return 1
    }
    const sourceReal = realpathOfExistingAncestor(sourcePath)
    if (sourceReal === undefined || !isInside(sourceReal, syncDirReal)) {
      console.error(`错误: 同步目录里的路径逃出同步目录: ${entry.path}`)
      return 1
    }
    const dest = join(home, ...from.split('/'))
    if (!isInside(dest, home)) {
      console.error(`错误: 目标路径逃出 DSH 主目录: ${dest}`)
      return 1
    }
    const destReal = realpathOfExistingAncestor(dest)
    if (destReal === undefined || !isInside(destReal, homeReal)) {
      console.error(`错误: 目标路径逃出 DSH 主目录: ${dest}`)
      return 1
    }

    if (profile !== undefined && wantedProfiles !== undefined && !wantedProfiles.includes(profile)) {
      skipped.push(from)
      continue
    }

    let data
    try {
      data = readFileSync(sourcePath)
    } catch (error) {
      console.error(`错误: 读不了同步目录里的文件 ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
    let pkg
    if (entry.tokenized === true) {
      const expanded = expandText(data.toString('utf8'), tokenValues, declaredTokens)
      for (const name of expanded.unresolved) unresolvedTokens.add(name)
      let text = expanded.text
      if (profile !== undefined && from === `profiles/${profile}/package.json`) {
        try {
          JSON.parse(text)
        } catch (error) {
          console.error(`错误: ${from} 不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`)
          return 1
        }
        const reconciled = reconcileProfileJson(profile, text, { home, workspace, manifest })
        text = reconciled.text
        pkg = reconciled.pkg
        profileRewrites.push(...reconciled.rewrites.map(item => ({ profile, ...item })))
        profileMissing.push(...reconciled.missing.map(item => ({ profile, ...item })))
        warnings.push(...reconciled.warnings)
      }
      data = Buffer.from(text, 'utf8')
    }

    plan.push({
      from,
      dest,
      data,
      mode: typeof entry.mode === 'number' ? entry.mode & 0o777 : undefined,
      profile,
      pkg,
    })
  }

  if (unresolvedTokens.size > 0) {
    console.error(`错误: 同步目录里有本机无法展开的占位符: ${[...unresolvedTokens].map(name => `{{${name}}}`).join(' ')}`)
    if (unresolvedTokens.has('DSH_INSTALL')) {
      console.error('提示: 用 --dsh-install <本机 DSH 安装根> 指定，或确认 dsh 在 PATH 上。')
    }
    if (unresolvedTokens.has('WORKSPACE')) {
      console.error('提示: 用 --workspace <本机工作区根> 指定。')
    }
    return 1
  }

  // 逐个文件比对，决定新建 / 覆盖 / 相同。
  const statuses = []
  for (const item of plan) {
    let status = 'create'
    if (existsSync(item.dest)) {
      let current
      try {
        current = readFileSync(item.dest)
      } catch {
        current = undefined
      }
      status = current !== undefined && current.equals(item.data) ? 'same' : 'overwrite'
    }
    statuses.push(status)
  }
  const counts = statuses.reduce((accumulator, status) => {
    accumulator[status] = (accumulator[status] ?? 0) + 1
    return accumulator
  }, {})

  // 补装计划：以最终写入的 package.json 为准。
  const installs = []
  for (const item of plan) {
    if (item.profile === undefined || item.pkg === undefined) continue
    installs.push(...collectInstalls(item.profile, item.pkg, home))
  }
  const dedupedInstalls = []
  const seenInstall = new Set()
  for (const item of installs) {
    const key = `${item.profile}\u0000${item.name}\u0000${item.reason}`
    if (seenInstall.has(key)) continue
    seenInstall.add(key)
    dedupedInstalls.push(item)
  }

  const dshVersion = detectDshVersion(detectedInstall)
  const sourceDshVersion = manifest.source?.dshVersion
  const versionMismatch = typeof sourceDshVersion === 'string'
    && typeof dshVersion === 'string'
    && sourceDshVersion !== dshVersion

  // .env 的键：同步目录带了 .env 就以后者为准，否则与本机现有键比对。
  const envSynced = plan.some(item => item.from === '.env')
  const requiredEnvKeys = Array.isArray(manifest.envKeys) ? manifest.envKeys.filter(key => typeof key === 'string') : []
  const localEnvKeys = readEnvKeys(join(home, '.env'))
  const envKeysMissing = envSynced ? [] : requiredEnvKeys.filter(key => !localEnvKeys.includes(key))

  // 备份并应用。备份目录同时记录覆盖的原文件与本次新建的文件，回滚时按清单恢复/删除。
  let backupDir
  let backedUp = 0
  let createdFiles = 0
  const apply = !dryRun && !checkOnly
  const expectedModes = plan.map(item => modeForFile(item.from, item.mode, { platform: targetPlatform }))
  const modeMismatches = []
  const modeMismatchIndexes = new Set()
  for (let index = 0; index < plan.length; index += 1) {
    if (statuses[index] !== 'same') continue
    let actual
    try {
      actual = statSync(plan[index].dest).mode & 0o777
    } catch {
      continue
    }
    const expected = expectedModes[index]
    if (actual !== expected) {
      modeMismatches.push({ path: plan[index].from, expected, actual })
      modeMismatchIndexes.add(index)
    }
  }
  let modeFixed = 0
  if (apply) {
    const overwrites = plan.filter((_, index) => statuses[index] === 'overwrite')
    const creates = plan.filter((_, index) => statuses[index] === 'create')
    createdFiles = creates.length
    try {
      if (overwrites.length > 0 || creates.length > 0) {
        const backupRoot = join(home, 'config-sync-backups')
        mkdirSync(backupRoot, { recursive: true })
        const baseName = timestamp()
        let candidate = join(backupRoot, baseName)
        for (let suffix = 1; existsSync(candidate); suffix += 1) {
          candidate = join(backupRoot, `${baseName}-${suffix}`)
        }
        backupDir = candidate
        mkdirSync(backupDir)
        for (const item of overwrites) {
          const target = join(backupDir, ...item.from.split('/'))
          mkdirSync(dirname(target), { recursive: true })
          copyFileSync(item.dest, target)
          backedUp += 1
        }
        writeFileSync(
          join(backupDir, 'backup.json'),
          `${JSON.stringify({
            createdAt: new Date().toISOString(),
            from: syncDir,
            source: manifest.source ?? null,
            files: overwrites.map(item => item.from),
            created: creates.map(item => item.from),
          }, null, 2)}\n`,
          'utf8',
        )
      }
      for (let index = 0; index < plan.length; index += 1) {
        const item = plan[index]
        if (statuses[index] === 'same') {
          if (modeMismatchIndexes.has(index)) {
            chmodSync(item.dest, expectedModes[index])
            modeFixed += 1
          }
          continue
        }
        writeFileAtomic(item.dest, item.data, expectedModes[index], { platform: targetPlatform })
      }
    } catch (error) {
      console.error(`错误: 写入配置失败: ${error instanceof Error ? error.message : String(error)}`)
      if (backupDir !== undefined) {
        console.error(`提示: 已覆盖的原文件备份在 ${backupDir}；新建文件清单在同目录 backup.json。`)
      }
      return 1
    }
  }

  const summary = {
    mode: checkOnly ? 'check' : dryRun ? 'dry-run' : 'apply',
    syncDir,
    dshHome: home,
    source: manifest.source ?? null,
    platform: platformInfo,
    versionMismatch,
    dshVersion: { source: sourceDshVersion, local: dshVersion },
    files: {
      total: plan.length,
      create: 0,
      overwrite: 0,
      same: 0,
      ...counts,
      skipped: skipped.length,
    },
    modeFixed,
    modeMismatches,
    warnings,
    backupDir,
    backedUp,
    createdFiles,
    rewrites: profileRewrites,
    missingLocalPlugins: profileMissing,
    installs: dedupedInstalls,
    envKeysMissing,
    credentialsSynced: plan.some(item => item.from === '.credentials.yaml'),
    credentialsPresent: existsSync(join(home, '.credentials.yaml')),
    dshInstall: detectedInstall !== undefined ? fwd(detectedInstall) : null,
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    return exitCodeFor(apply, statuses, checkOnly, dedupedInstalls, modeMismatches)
  }

  const lines = []
  const header = checkOnly ? '核对结果' : dryRun ? '（预演，未写任何文件）' : '导入完成'
  lines.push(header)
  lines.push(`- 同步目录: ${syncDir}`)
  lines.push(`- 目标 DSH 主目录: ${home}`)
  if (versionMismatch) {
    lines.push(`- DSH 版本不同: 源主机 ${sourceDshVersion}，本机 ${dshVersion}；插件兼容性按 dsh-upgrade-plugin 处理`)
  }
  if (platformInfo.source === null) {
    lines.push(`- 源主机平台未知，本机 ${platformInfo.local} ${arch()}；占位符展开与写入路径统一使用正斜杠，未识别的文本路径保持原样。需要向用户确认跨端事项（路径大小写/文件名合法性、文件权限、行尾/编码、外部依赖）后再决定是否导入`)
  } else if (platformInfo.differs) {
    const sourceArch = manifest.source?.arch !== undefined && manifest.source?.arch !== null && String(manifest.source.arch).length > 0
      ? ` ${manifest.source.arch}`
      : ''
    lines.push(`- 平台不同: 源主机 ${platformInfo.source}${sourceArch}，本机 ${platformInfo.local} ${arch()}；占位符展开与写入路径统一使用正斜杠，未识别的文本路径保持原样。需要向用户确认跨端事项（路径大小写/文件名合法性、文件权限、行尾/编码、外部依赖）后再决定是否导入`)
  }
  for (const warning of warnings) lines.push(`- 警告: ${warning}`)
  lines.push(`- 文件: 新建 ${counts.create ?? 0} / 覆盖 ${counts.overwrite ?? 0} / 相同 ${counts.same ?? 0}${skipped.length > 0 ? ` / 跳过 ${skipped.length}` : ''}`)
  if (modeMismatches.length > 0) {
    const detail = modeMismatches.map(item => `${item.path}（期望 ${formatMode(item.expected)}，当前 ${formatMode(item.actual)}）`).join('、')
    if (checkOnly) {
      lines.push(`- 文件权限不一致 ${modeMismatches.length} 个: ${detail}`)
    } else if (dryRun) {
      lines.push(`- 文件权限待修正 ${modeMismatches.length} 个（预演未修改）: ${detail}`)
    } else {
      lines.push(`- 已修正文件权限 ${modeFixed} 个: ${detail}`)
    }
  }
  if (backupDir !== undefined) {
    lines.push(`- 已备份 ${backedUp} 个覆盖文件到: ${backupDir}（backup.json 的 files 是原文件清单，created 是本次新建文件${createdFiles > 0 ? `，共 ${createdFiles} 个` : ''}）`)
  }
  if (profileRewrites.length > 0) {
    lines.push(`- 本地插件链接重写 ${profileRewrites.length} 条:`)
    for (const item of profileRewrites) lines.push(`    ${item.name}: ${item.from} -> ${item.to}`)
  }
  if (profileMissing.length > 0) {
    lines.push(`- 缺失本地插件目录 ${profileMissing.length} 个:`)
    for (const item of profileMissing) {
      const relativeHint = typeof item.workspaceRelative === 'string' ? `，仓库相对路径 ${item.workspaceRelative}` : ''
      lines.push(`    ${item.name}${item.version !== undefined ? `@${item.version}` : ''}（原路径 ${item.target}${relativeHint}）`)
    }
  }
  if (dedupedInstalls.length > 0) {
    lines.push(`- 需要补装 / 修接线的插件 ${dedupedInstalls.length} 项:`)
    const shown = dedupedInstalls.slice(0, 8)
    for (const item of shown) {
      const suffix = item.reason === 'not-installed' ? '（本机未安装，按 registry 版本补装）'
        : item.reason === 'not-linked' ? '（目录在，profile 尚未接线）'
          : item.reason === 'broken-link' ? `（link 目录不存在: ${item.target ?? ''}）`
            : item.reason === 'dsh-install-mismatch' ? `（DSH 安装根下找不到: ${item.target ?? ''}）`
              : ''
      lines.push(`    [${item.profile}] ${item.name} ${suffix}`)
    }
    if (dedupedInstalls.length > shown.length) {
      lines.push(`    …其余 ${dedupedInstalls.length - shown.length} 项见 --json 输出或 --check 结果`)
    }
    if (dedupedInstalls.some(item => item.reason === 'not-linked')) {
      const profile = dedupedInstalls.find(item => item.reason === 'not-linked')?.profile ?? 'web'
      lines.push(`    提示: 多数是 profile 依赖还没安装，可一次跑 \`dsh plugin --profile ${profile} install\` 接线。`)
    }
  } else {
    lines.push('- 插件: profile 依赖齐全，无需补装')
  }
  if (envKeysMissing.length > 0) {
    lines.push(`- .env 缺少 ${envKeysMissing.length} 个键（源主机的 .env 未同步，含密钥）: ${envKeysMissing.join(', ')}`)
  }
  if (!summary.credentialsSynced) {
    lines.push(summary.credentialsPresent
      ? '- 凭据未随配置同步: 保留本机现有凭据'
      : '- 凭据未同步: 目标主机需要重新登录 / 重新配置凭据')
  }
  if (Array.isArray(manifest.excluded) && manifest.excluded.length > 0) {
    lines.push(`- 源主机未导出的运行期数据 ${manifest.excluded.length} 项（见 manifest.json 的 excluded）`)
  }
  lines.push('')
  if (checkOnly) {
    if (statuses.some(status => status !== 'same')) {
      lines.push('结论: 目标与同步目录不一致，重新运行导入（不带 --check）即可。')
    } else if (modeMismatches.length > 0) {
      lines.push('结论: 目标与同步目录的文件权限不一致，重新运行导入（不带 --check）即可。')
    } else {
      lines.push('结论: 文件内容一致。')
    }
  } else if (dryRun) {
    lines.push('下一步: 确认无误后去掉 --dry-run 重新运行即可写入。')
  } else {
    lines.push('下一步: 补装上面列出的插件（少量用 plugin_manager install_bundle；大量或当前 profile 用 `dsh plugin --profile <名称> install`），然后重新运行 --check 核对。')
  }

  process.stdout.write(`${lines.join('\n')}\n`)
  return exitCodeFor(apply, statuses, checkOnly, dedupedInstalls, modeMismatches)
}

/**
 * 退出码：0 = 无需后续动作；2 = 文件已就绪但有插件需要补装 / 仍不一致；1 = 失败。
 * @param {boolean} apply - 是否真的写了文件。
 * @param {string[]} statuses - 每个目标文件的比对结果。
 * @param {boolean} checkOnly - 是否只核对。
 * @param {object[]} installs - 补装计划。
 * @param {object[]} [modeMismatches] - 同内容文件的权限不一致项。
 * @returns {number} 退出码。
 */
function exitCodeFor(apply, statuses, checkOnly, installs, modeMismatches = []) {
  const inconsistent = statuses.some(status => status !== 'same') || modeMismatches.length > 0
  if (apply && !checkOnly) return installs.length > 0 ? 2 : 0
  return inconsistent || installs.length > 0 ? 2 : 0
}

export {
  collectInstalls,
  detectDshInstallFromCli,
  detectDshVersion,
  expandText,
  findDshExecutables,
  fwd,
  isInside,
  isMainModule,
  isSupportedPlatform,
  modeForFile,
  parsePathEntries,
  platformDiffForManifest,
  reconcileProfileJson,
  resolveLinkTarget,
  sourcePlatformError,
  unsupportedPlatformMessage,
  validateManifestEntries,
  validateManifestPath,
  writeFileAtomic,
}

function canonicalForCompare(value, options) {
  const resolvePath = options.resolve ?? resolve
  const realpath = options.realpath ?? realpathSync
  let result = resolvePath(value)
  try {
    result = realpath(result)
  } catch {
    // 路径还不存在时退回 resolve 结果
  }
  return result
}

/**
 * 判断当前脚本是否作为主模块被直接执行。
 * 两侧都先 resolve + realpath 再比较；macOS 默认按大小写不敏感比较（可用 caseInsensitive 覆盖），
 * 兼容相对 argv[1] 与符号链接。
 * @param {{argv1?: string, modulePath?: string, caseInsensitive?: boolean, resolve?: Function, realpath?: Function}} [options] - 测试用覆盖。
 * @returns {boolean} 是主模块时为 true。
 */
function isMainModule(options = {}) {
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]
  if (typeof argv1 !== 'string' || argv1.length === 0) return false
  const modulePath = options.modulePath ?? fileURLToPath(import.meta.url)
  const caseInsensitive = options.caseInsensitive ?? (process.platform === 'darwin')
  let left = canonicalForCompare(modulePath, options)
  let right = canonicalForCompare(argv1, options)
  if (caseInsensitive) {
    left = left.toLowerCase()
    right = right.toLowerCase()
  }
  return left === right
}

if (isMainModule()) {
  const argv = process.argv.slice(2)
  const wantsHelp = argv.some(token => token === '-h' || token === '--help')
  if (!isSupportedPlatform() && !wantsHelp) {
    process.stderr.write(`${unsupportedPlatformMessage()}\n`)
    process.exitCode = 1
  } else {
    process.exitCode = main(argv)
  }
}
