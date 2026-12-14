#!/usr/bin/env node
/**
 * dsh-config-export —— 把 DSH 主目录里的用户配置导出到本仓库的同步目录。
 *
 * 目标：换一台主机、换一个用户名、换一个安装位置也能导入。所有与主机相关的绝对路径
 * 在导出时换成占位符（{{DSH_HOME}} / {{HOME}} / {{WORKSPACE}} / {{DSH_INSTALL}}），
 * 由 dsh-config-import 在目标主机上展开成当地路径。
 *
 * 零依赖、Node 22+、macOS / Linux / Windows 通用。脚本只用自身位置推断工作区，
 * 不写死任何绝对路径，也不假设 cwd。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 同步目录格式标识：导入技能据此判断 manifest 是否属于本组技能。 */
const TOOL = 'dsh-config-sync'
const FORMAT = 1

/** 脚本自身位置：技能目录 = scripts/..，工作区 = 技能目录的上三级。 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

const IS_WIN = process.platform === 'win32'

/** 每个 profile 里算「用户配置」的文件：其余是安装产物或运行期状态。 */
const PROFILE_CONFIG_FILES = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml']

/** 这些 profile 文件会做路径占位符替换；其余（技能正文、AGENTS.md）按原样复制。 */
const TOKENIZED_PROFILE_FILES = new Set(PROFILE_CONFIG_FILES)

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
 * @returns {{values: Record<string, string>, flags: Set<string>}} 解析结果。
 */
function parseArgs(argv) {
  const VALUE_KEYS = new Set(['home', 'sync', 'workspace', 'profiles'])
  const BOOL_KEYS = new Set(['include-env', 'include-credentials', 'dry-run', 'json', 'help'])
  const values = {}
  const flags = new Set()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (typeof token !== 'string' || !token.startsWith('--')) continue
    const equal = token.indexOf('=')
    if (equal > 0) {
      const key = token.slice(2, equal)
      if (VALUE_KEYS.has(key)) values[key] = token.slice(equal + 1)
      else if (BOOL_KEYS.has(key)) flags.add(key)
      continue
    }
    const key = token.slice(2)
    if (BOOL_KEYS.has(key)) {
      flags.add(key)
      continue
    }
    if (VALUE_KEYS.has(key)) {
      const next = argv[index + 1]
      if (typeof next === 'string' && !next.startsWith('--')) {
        values[key] = next
        index += 1
      }
    }
  }
  return { values, flags }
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
 * 找 `dsh` 可执行文件，再向上找包根（package.json 的 name 为 @deepseek-ai/dsh）。
 * @returns {string | undefined} DSH 安装根；找不到时 undefined。
 */
function detectDshInstallFromCli() {
  let cli
  try {
    const probe = IS_WIN ? 'where' : 'which'
    const output = execFileSync(probe, ['dsh'], { encoding: 'utf8', timeout: 5000 })
    cli = output.split(/\r?\n/u).map(line => line.trim()).find(Boolean)
  } catch {
    return undefined
  }
  if (cli === undefined) return undefined
  let current
  try {
    current = realpathSync(cli)
  } catch {
    return undefined
  }
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(join(current, 'package.json'), 'utf8'))
      if (pkg.name === '@deepseek-ai/dsh') return current
    } catch {
      // 继续向上找
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * 从配置文本里识别 DSH 安装根：profile 里的 `link:…/node_modules/@deepseek-ai/dsh/…`
 * 是本机安装位置的可靠线索；识别不到再退回 `which dsh`。
 * @param {string[]} texts - 待扫描的配置文本。
 * @returns {string | undefined} DSH 安装根；识别失败时 undefined。
 */
function detectDshInstall(texts) {
  const candidates = new Map()
  const pattern = /(?:(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|\/)[^"'\s,;()]*?[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh(?=[\\/]|$)/gu
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const root = match[0].replace(/[\\/]+$/u, '')
      candidates.set(root, (candidates.get(root) ?? 0) + 1)
    }
  }
  const valid = []
  for (const [root, count] of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      if (pkg.name === '@deepseek-ai/dsh') valid.push([root, count])
    } catch {
      // 不是 DSH 包根
    }
  }
  if (valid.length > 0) {
    valid.sort((left, right) => right[1] - left[1])
    return valid[0][0]
  }
  return detectDshInstallFromCli()
}

/**
 * 读取 `dsh --version` 的输出首行。
 * @returns {string | undefined} 版本号；命令不可用时 undefined。
 */
function detectDshVersion() {
  try {
    const output = execFileSync('dsh', ['--version'], { encoding: 'utf8', timeout: 5000 })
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
 * 只替换完整路径段（后面不再跟路径字符），避免 `/Users/lz` 命中 `/Users/lz2`。
 * @param {string} text - 原文本。
 * @param {Array<{token: string, path: string}>} tokens - 已按路径长度降序排列的占位符表。
 * @returns {string} 替换后的文本。
 */
function tokenizeText(text, tokens) {
  let out = text
  for (const { token, path } of tokens) {
    const variants = new Set([path, path.split('/').join('\\')])
    for (const variant of variants) {
      if (variant.length < 2) continue
      let from = 0
      let result = ''
      let index = out.indexOf(variant, from)
      if (index === -1) continue
      while (index !== -1) {
        const end = index + variant.length
        const after = out[end] ?? ''
        result += out.slice(from, index)
        if (after === '' || !/[A-Za-z0-9._-]/u.test(after)) {
          result += `{{${token}}}`
          from = end
        } else {
          result += out.slice(index, end)
          from = end
        }
        index = out.indexOf(variant, from)
      }
      result += out.slice(from)
      out = result
    }
  }
  return out
}

/** 找到剩下的、仍指向源主机的绝对路径（导入时不会自动改写，需要用户决定）。 */
function findForeignPaths(text) {
  const found = []
  const patterns = [
    /(?:^|[\s"'(=,:[])(\/[^\s"'`,;:)\]}]+)/gu,
    /(?:^|[\s"'(=,:[])([A-Za-z]:[\\/][^\s"'`,;:)\]}]+)/gu,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1]
      if (value === undefined) continue
      if (value.startsWith('//') || value === '/' || value.includes('://')) continue
      if (value.includes('{{')) continue
      // 排除 URL 片段（前面 12 个字符里有 ://）与注释里顺带出现的斜杠片段：
      // 只收至少两段、且全是路径安全字符的绝对路径。
      const before = text.slice(Math.max(0, match.index - 12), match.index)
      if (before.includes('://')) continue
      if (!/^[A-Za-z0-9._@+\-/\\]+$/u.test(value)) continue
      if (value.split(/[\\/]+/u).filter(Boolean).length < 2) continue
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
  const { values, flags } = parseArgs(process.argv.slice(2))
  if (flags.has('help')) printHelp()

  const dryRun = flags.has('dry-run')
  const json = flags.has('json')
  const warnings = []

  const dshHome = resolve(values.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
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
  const syncDir = resolve(
    values.sync
      ?? process.env.DSH_CONFIG_SYNC_DIR
      ?? (workspace !== undefined ? join(workspace, 'dsh-config-sync') : undefined)
      ?? '',
  )
  if (values.sync === undefined && process.env.DSH_CONFIG_SYNC_DIR === undefined && workspace === undefined) {
    console.error('错误: 推断不出工作区根，无法决定同步目录。')
    console.error('提示: 用 --sync 指定同步目录，或用 --workspace 指定工作区。')
    return 1
  }
  if (isInside(syncDir, dshHome)) {
    console.error(`错误: 同步目录不能放在 DSH 主目录里: ${syncDir}`)
    return 1
  }
  const existingManifest = readJsonIfExists(join(syncDir, 'manifest.json'))
  if (existingManifest !== undefined && existingManifest.tool !== TOOL) {
    console.error(`错误: ${syncDir} 里已有别的工具的 manifest.json，换一个同步目录或先移走。`)
    return 1
  }

  // ---- 计划：要导出哪些文件 ----
  /** @type {Array<{from: string, abs: string, tokenized: boolean}>} */
  const plan = []
  const addFile = (from, tokenized) => {
    const abs = join(dshHome, ...from.split('/'))
    if (!existsSync(abs)) return
    const stat = statSync(abs)
    if (!stat.isFile()) return
    if (plan.some(item => item.from === from)) return
    plan.push({ from, abs, tokenized })
  }

  addFile('AGENTS.md', false)

  const skillsDir = join(dshHome, 'skills')
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    const collected = []
    collectFiles(skillsDir, 'skills', collected, warnings)
    for (const item of collected) plan.push({ ...item, tokenized: false })
  }

  const profileNames = (() => {
    const profilesDir = join(dshHome, 'profiles')
    if (!existsSync(profilesDir)) return []
    const all = readdirSync(profilesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .filter(name => existsSync(join(profilesDir, name, 'package.json')))
      .sort()
    const wanted = values.profiles?.split(',').map(name => name.trim()).filter(Boolean)
    return wanted === undefined ? all : all.filter(name => wanted.includes(name))
  })()

  for (const profile of profileNames) {
    for (const file of PROFILE_CONFIG_FILES) {
      addFile(`profiles/${profile}/${file}`, TOKENIZED_PROFILE_FILES.has(file))
    }
  }

  if (flags.has('include-env')) addFile('.env', true)
  if (flags.has('include-credentials')) addFile('.credentials.yaml', false)

  // 读一遍所有待替换文件，先识别 DSH 安装根，再决定占位符表。
  const rawContents = new Map()
  for (const item of plan) {
    try {
      rawContents.set(item.from, readFileSync(item.abs))
    } catch (error) {
      console.error(`错误: 读不了 ${item.abs}: ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }
  const tokenizedTexts = plan
    .filter(item => item.tokenized)
    .map(item => rawContents.get(item.from).toString('utf8'))
  const dshInstall = detectDshInstall(tokenizedTexts)
  const dshVersion = detectDshVersion()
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
    const raw = rawContents.get(item.from)
    const text = raw.toString('utf8')
    const binary = raw.includes(0)
    let output = raw
    if (item.tokenized && !binary) {
      const tokenized = tokenizeText(text, deduped)
      output = Buffer.from(tokenized, 'utf8')
      for (const value of findForeignPaths(tokenized)) {
        if (!foreignPaths.includes(value)) foreignPaths.push(value)
      }
    }
    const mode = statSync(item.abs).mode & 0o777
    totalBytes += output.length
    const record = {
      path: `home/${item.from}`,
      from: item.from,
      tokenized: item.tokenized && !binary,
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

process.exitCode = main()
