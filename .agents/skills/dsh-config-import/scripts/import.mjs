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
 * --check 只核对。零依赖、Node 22+、跨平台。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, platform, arch } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const TOOL = 'dsh-config-sync'
const FORMAT = 1
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const IS_WIN = process.platform === 'win32'

const USAGE = `用法: node import.mjs [选项]

把同步目录（默认 <工作区>/dsh-config-sync）里的用户配置写回本机 DSH 主目录
（默认 $DSH_HOME 或 ~/.dsh），并把主机相关的路径适配到本机。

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
 * @returns {{values: Record<string, string>, flags: Set<string>}} 解析结果。
 */
function parseArgs(argv) {
  const VALUE_KEYS = new Set(['home', 'sync', 'workspace', 'profiles', 'dsh-install'])
  const BOOL_KEYS = new Set(['dry-run', 'check', 'json', 'help'])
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

/** 判断 child 是否在 parent 之内（含同一路径）。 */
function isInside(child, parent) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 统一成正斜杠，展开结果可直接写进 JSON / YAML，Windows 上也认。 */
function fwd(value) {
  return value.split(sep).join('/').split('\\').join('/')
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

/** 读取 `dsh --version` 的首行。 */
function detectDshVersion() {
  try {
    const output = execFileSync('dsh', ['--version'], { encoding: 'utf8', timeout: 5000 })
    return output.trim().split(/\r?\n/u)[0] || undefined
  } catch {
    return undefined
  }
}

/** 从 `which dsh` 的真实路径向上找包根。 */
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
 * 从目标 profile 现有配置与 `which dsh` 推断本机 DSH 安装根。
 * @param {string} home - 目标 DSH 主目录。
 * @returns {string | undefined} 安装根；识别失败时 undefined。
 */
function detectDshInstall(home) {
  const texts = []
  const profilesDir = join(home, 'profiles')
  if (existsSync(profilesDir)) {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgPath = join(profilesDir, entry.name, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        texts.push(readFileSync(pkgPath, 'utf8'))
      } catch {
        // 读不到就跳过
      }
    }
  }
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

/** 读取 JSON 文件；缺失或损坏时返回 undefined。 */
function readJsonIfExists(absPath) {
  try {
    return JSON.parse(readFileSync(absPath, 'utf8'))
  } catch {
    return undefined
  }
}

/** 原子写入：同目录临时文件 + rename。 */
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

/** 本地时间戳，用作备份目录名。 */
function timestamp() {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** 展开占位符；返回展开后的文本与仍然残留的占位符名。 */
function expandText(text, tokens) {
  let out = text
  const unresolved = []
  for (const match of out.matchAll(/\{\{([A-Z_]+)\}\}/gu)) {
    const name = match[1]
    const value = tokens.get(name)
    if (value === undefined) {
      if (!unresolved.includes(name)) unresolved.push(name)
      continue
    }
    out = out.split(`{{${name}}}`).join(value)
  }
  return { text: out, unresolved }
}

/**
 * 适配一个 profile 的 package.json：路径已在文本层展开，这里再做结构级处理。
 *   - link: 目录不存在时，先找同工作区同名目录；
 *   - 依赖与 dsh.profile.bundles 与本机现有配置取并集，保留本机独有条目；
 *   - 记录需要补装的插件。
 * @param {string} profile - profile 名称。
 * @param {string} text - 已展开占位符的 JSON 文本。
 * @param {{home: string, workspace?: string, manifest: any}} context - 本机上下文。
 * @returns {{text: string, pkg: any, rewrites: object[], missing: object[]}} 结果。
 */
function reconcileProfileJson(profile, text, context) {
  const pkg = JSON.parse(text)
  const profileDir = join(context.home, 'profiles', profile)
  const current = readJsonIfExists(join(profileDir, 'package.json'))
  const rewrites = []
  const missing = []

  const deps = (typeof pkg.dependencies === 'object' && pkg.dependencies !== null) ? pkg.dependencies : {}
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
    const target = spec.slice('link:'.length)
    if (existsSync(target)) continue
    const local = context.workspace !== undefined ? join(context.workspace, name) : undefined
    if (local !== undefined && existsSync(local)) {
      deps[name] = `link:${fwd(local)}`
      rewrites.push({ name, from: target, to: deps[name] })
      continue
    }
    const known = context.manifest.localPlugins?.find(item => item?.name === name)
    missing.push({
      name,
      reason: local === undefined ? '本地目录不存在，且没有可用工作区' : '本地目录不存在',
      target,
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
  }
}

/**
 * 找出需要补装 / 修接线的插件。
 * @param {string} profile - profile 名称。
 * @param {any} pkg - 该 profile 最终的 package.json 对象。
 * @param {string} home - DSH 主目录。
 * @returns {object[]} 安装计划条目。
 */
function collectInstalls(profile, pkg, home) {
  const profileDir = join(home, 'profiles', profile)
  const installs = []
  const deps = (typeof pkg?.dependencies === 'object' && pkg.dependencies !== null) ? pkg.dependencies : {}
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec !== 'string') continue
    if (spec.startsWith('link:')) {
      const target = spec.slice('link:'.length)
      if (!existsSync(target)) {
        installs.push({
          profile,
          name,
          reason: target.includes('/node_modules/@deepseek-ai/dsh/') || target.includes('\\node_modules\\@deepseek-ai\\dsh\\')
            ? 'dsh-install-mismatch'
            : 'broken-link',
          target,
          spec: name,
        })
      } else if (!existsSync(join(profileDir, 'node_modules', ...name.split('/')))) {
        // 目录在、profile 里还没接线：pnpm install 会建好，不需要从 registry 装。
        installs.push({ profile, name, reason: 'not-linked', target, spec: name })
      }
      continue
    }
    if (!existsSync(join(profileDir, 'node_modules', name))) {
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
 * 主流程：读 manifest → 规划每个目标文件 → 备份 → 应用 → 报告缺失项。
 * @returns {number} 进程退出码。
 */
function main() {
  const { values, flags } = parseArgs(process.argv.slice(2))
  if (flags.has('help')) printHelp()

  const dryRun = flags.has('dry-run')
  const checkOnly = flags.has('check')
  const json = flags.has('json')

  const home = resolve(values.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  const workspace = values.workspace !== undefined ? resolve(values.workspace) : detectWorkspace(SCRIPT_DIR)
  const syncDir = values.sync !== undefined
    ? resolve(values.sync)
    : resolve(
      process.env.DSH_CONFIG_SYNC_DIR
        ?? (workspace !== undefined ? join(workspace, 'dsh-config-sync') : ''),
    )
  if (values.sync === undefined && process.env.DSH_CONFIG_SYNC_DIR === undefined && workspace === undefined) {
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
  if (manifest.tool !== TOOL || manifest.format !== FORMAT) {
    console.error(`错误: ${syncDir} 不是本组技能的同步目录（tool/format 不匹配）。`)
    return 1
  }
  if (!Array.isArray(manifest.files)) {
    console.error('错误: manifest.json 缺少 files 列表。')
    return 1
  }

  const tokenValues = new Map([
    ['DSH_HOME', fwd(home)],
    ['HOME', fwd(homedir())],
    ['WORKSPACE', workspace !== undefined ? fwd(workspace) : undefined],
    ['DSH_INSTALL', values['dsh-install'] !== undefined
      ? fwd(resolve(values['dsh-install']))
      : (detectDshInstall(home) !== undefined ? fwd(detectDshInstall(home)) : undefined)],
  ])
  // 只保留确实有路径的占位符；缺失的会在展开阶段报错。
  for (const [name, value] of [...tokenValues]) {
    if (value === undefined) tokenValues.delete(name)
  }

  const wantedProfiles = values.profiles?.split(',').map(name => name.trim()).filter(Boolean)
  /** @type {Array<{from: string, dest: string, data: Buffer, mode?: number, profile?: string, pkg?: any}>} */
  const plan = []
  const skipped = []
  const unresolvedTokens = new Set()
  const profileRewrites = []
  const profileMissing = []
  const manifestFiles = manifest.files.filter(item => typeof item?.path === 'string' && item.path.startsWith('home/'))

  for (const entry of manifestFiles) {
    const from = entry.path.slice('home/'.length)
    if (from.length === 0 || from.includes('..') || isAbsolute(from)) {
      console.error(`错误: manifest 里的路径不合法: ${entry.path}`)
      return 1
    }
    const profile = from.startsWith('profiles/') ? from.split('/')[1] : undefined
    if (profile !== undefined && wantedProfiles !== undefined && !wantedProfiles.includes(profile)) {
      skipped.push(from)
      continue
    }

    let data = readFileSync(join(syncDir, ...entry.path.split('/')))
    let pkg
    if (entry.tokenized === true) {
      const expanded = expandText(data.toString('utf8'), tokenValues)
      for (const name of expanded.unresolved) unresolvedTokens.add(name)
      let text = expanded.text
      if (profile !== undefined && from === `profiles/${profile}/package.json`) {
        const reconciled = reconcileProfileJson(profile, text, { home, workspace, manifest })
        text = reconciled.text
        pkg = reconciled.pkg
        profileRewrites.push(...reconciled.rewrites.map(item => ({ profile, ...item })))
        profileMissing.push(...reconciled.missing.map(item => ({ profile, ...item })))
      }
      data = Buffer.from(text, 'utf8')
    }

    const dest = join(home, ...from.split('/'))
    if (!isInside(dest, home)) {
      console.error(`错误: 目标路径逃出 DSH 主目录: ${dest}`)
      return 1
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

  const dshVersion = detectDshVersion()
  const sourceDshVersion = manifest.source?.dshVersion
  const versionMismatch = typeof sourceDshVersion === 'string'
    && typeof dshVersion === 'string'
    && sourceDshVersion !== dshVersion

  // .env 的键：同步目录带了 .env 就以后者为准，否则与本机现有键比对。
  const envSynced = plan.some(item => item.from === '.env')
  const requiredEnvKeys = Array.isArray(manifest.envKeys) ? manifest.envKeys.filter(key => typeof key === 'string') : []
  const localEnvKeys = readEnvKeys(join(home, '.env'))
  const envKeysMissing = envSynced ? [] : requiredEnvKeys.filter(key => !localEnvKeys.includes(key))

  // 备份并应用。
  let backupDir
  let backedUp = 0
  const apply = !dryRun && !checkOnly
  if (apply) {
    const overwrites = plan.filter((_, index) => statuses[index] === 'overwrite')
    if (overwrites.length > 0) {
      backupDir = join(home, 'config-sync-backups', timestamp())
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
        }, null, 2)}\n`,
        'utf8',
      )
    }
    for (let index = 0; index < plan.length; index += 1) {
      if (statuses[index] === 'same') continue
      const item = plan[index]
      writeFileAtomic(item.dest, item.data, item.mode ?? 0o600)
    }
  }

  const summary = {
    mode: checkOnly ? 'check' : dryRun ? 'dry-run' : 'apply',
    syncDir,
    dshHome: home,
    source: manifest.source ?? null,
    versionMismatch,
    dshVersion: { source: sourceDshVersion, local: dshVersion },
    files: { total: plan.length, ...counts, skipped: skipped.length },
    backupDir,
    backedUp,
    rewrites: profileRewrites,
    missingLocalPlugins: profileMissing,
    installs: dedupedInstalls,
    envKeysMissing,
    credentialsSynced: plan.some(item => item.from === '.credentials.yaml'),
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    return exitCodeFor(apply, statuses, checkOnly, dedupedInstalls)
  }

  const lines = []
  const header = checkOnly ? '核对结果' : dryRun ? '（预演，未写任何文件）' : '导入完成'
  lines.push(header)
  lines.push(`- 同步目录: ${syncDir}`)
  lines.push(`- 目标 DSH 主目录: ${home}`)
  if (versionMismatch) {
    lines.push(`- DSH 版本不同: 源主机 ${sourceDshVersion}，本机 ${dshVersion}；插件兼容性按 dsh-upgrade-plugin 处理`)
  }
  if (typeof manifest.source?.platform === 'string' && manifest.source.platform !== platform()) {
    lines.push(`- 平台不同: 源主机 ${manifest.source.platform} ${manifest.source.arch ?? ''}，本机 ${platform()} ${arch()}；路径已统一为正斜杠形式`)
  }
  lines.push(`- 文件: 新建 ${counts.create ?? 0} / 覆盖 ${counts.overwrite ?? 0} / 相同 ${counts.same ?? 0}${skipped.length > 0 ? ` / 跳过 ${skipped.length}` : ''}`)
  if (backupDir !== undefined) lines.push(`- 已备份 ${backedUp} 个文件到: ${backupDir}（用 backup.json 找原始清单）`)
  if (profileRewrites.length > 0) {
    lines.push(`- 本地插件链接重写 ${profileRewrites.length} 条:`)
    for (const item of profileRewrites) lines.push(`    ${item.name}: ${item.from} -> ${item.to}`)
  }
  if (profileMissing.length > 0) {
    lines.push(`- 缺失本地插件目录 ${profileMissing.length} 个:`)
    for (const item of profileMissing) lines.push(`    ${item.name}${item.version !== undefined ? `@${item.version}` : ''}（原路径 ${item.target}）`)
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
    lines.push('- 凭据未同步: 目标主机需要重新登录 / 重新配置凭据')
  }
  if (Array.isArray(manifest.excluded) && manifest.excluded.length > 0) {
    lines.push(`- 源主机未导出的运行期数据 ${manifest.excluded.length} 项（见 manifest.json 的 excluded）`)
  }
  lines.push('')
  if (checkOnly) {
    lines.push(statuses.some(status => status !== 'same')
      ? '结论: 目标与同步目录不一致，重新运行导入（不带 --check）即可。'
      : '结论: 文件内容一致。')
  } else if (dryRun) {
    lines.push('下一步: 确认无误后去掉 --dry-run 重新运行即可写入。')
  } else {
    lines.push('下一步: 补装上面列出的插件（少量用 plugin_manager install_bundle；大量或当前 profile 用 `dsh plugin --profile <名称> install`），然后重新运行 --check 核对。')
  }

  process.stdout.write(`${lines.join('\n')}\n`)
  return exitCodeFor(apply, statuses, checkOnly, dedupedInstalls)
}

/**
 * 退出码：0 = 无需后续动作；2 = 文件已就绪但有插件需要补装 / 仍不一致；1 = 失败。
 * @param {boolean} apply - 是否真的写了文件。
 * @param {string[]} statuses - 每个目标文件的比对结果。
 * @param {boolean} checkOnly - 是否只核对。
 * @param {object[]} installs - 补装计划。
 * @returns {number} 退出码。
 */
function exitCodeFor(apply, statuses, checkOnly, installs) {
  const inconsistent = statuses.some(status => status !== 'same')
  if (apply && !checkOnly) return installs.length > 0 ? 2 : 0
  return inconsistent || installs.length > 0 ? 2 : 0
}

process.exitCode = main()
