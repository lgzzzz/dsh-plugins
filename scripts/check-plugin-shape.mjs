#!/usr/bin/env node
// scripts/check-plugin-shape.mjs — 插件包形状与作用边界校验
//
// 校验 docs/plugin-scope.md 里能静态判定的一部分约定：
//   1. 只校验带 package.json 的 dsh-* 目录（缺清单的目录被跳过）；package.json 须可解析，
//      包名与目录名一致，description 非空且不超过 80 个字符；可安装包的 engines.dsh
//      必须是仓库统一的「本补丁范围内的预发布」区间（见 DSH_RANGE）；
//   2. 可安装包有 dsh.bundle.patch 指向的文件，文件里至少一条 patch id，
//      且所有 patch id 在仓库内唯一；
//   3. 可安装包若有 index.ts，导出 name 必须存在且与包名一致；
//   4. 可安装包有 icon.svg，locale 至少一个 .json 且有 meta.title；
//   5. 可安装包都出现在 docs/README.md 的插件表里，表里也没有指向不存在目录的行；
//   6. 声明 dsh.client 的包，exports["./client"] 必须解析到 .js 产物；
//   7. 共享包（不可安装）的 exports 里每个 .ts 子路径都指向存在的文件；
//   8. 插件 src 的相对 import 不得越出插件目录，也不得 import 共享包白名单之外的 dsh-* 包；
//      import 了白名单共享包就必须在 devDependencies 里声明。
//
// 用法：node scripts/check-plugin-shape.mjs [--json]
// 退出码：0 = 通过，1 = 存在违规（默认逐条打印，--json 时只输出 JSON）。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MAX_DESCRIPTION = 80
/**
 * 可安装包声明的 DSH 兼容区间：只接受 0.2.3 这条预发布线，不接受下一补丁的预发布。
 * DSH 的兼容门禁带 includePrerelease，写成 `^0.2.3-alpha.4` 会连 0.2.4-alpha.1 一起放行。
 */
const DSH_RANGE = '>=0.2.3-alpha.4 <0.2.4-0'
/** 插件允许 import 的共享包（见 docs/plugin-scope.md「共享包白名单」）。 */
const SHARED_PACKAGES = new Set(['dsh-shortcut-utils', 'dsh-dom-anchor-utils', 'dsh-turn-process-utils'])
/** 不参与校验的目录（避免把依赖目录当成插件）。 */
const IGNORED_DIRECTORIES = new Set(['node_modules'])
const JSON_OUTPUT = process.argv.includes('--json')

/** 输出一条带前缀的信息。 */
function info(message) {
  if (!JSON_OUTPUT) console.log(message)
}

/** 读 JSON 文件；解析失败时返回 null。 */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 目录是否为一个插件目录。 */
function isPluginDirectory(name) {
  if (!name.startsWith('dsh-') || IGNORED_DIRECTORIES.has(name)) return false
  const path = join(ROOT, name)
  return statSync(path).isDirectory() && existsSync(join(path, 'package.json'))
}

/** 列出插件目录名。 */
const directories = readdirSync(ROOT)
  .filter(isPluginDirectory)
  .sort()

/** 从 cordis.patch.yml 里收集全部 patch id。 */
function patchIds(text) {
  return [...text.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map(match => match[1])
}

/** 从 index.ts 里读导出 name。 */
function exportedName(source) {
  const match = /export\s+const\s+name\s*=\s*['"]([^'"]+)['"]/.exec(source)
    ?? /const\s+name\s*=\s*['"]([^'"]+)['"]/.exec(source)
  return match?.[1]
}

/** 递归列出目录下的源文件。 */
function sourceFiles(directory) {
  const out = []
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(path))
    else if (/\.(?:ts|tsx|mjs)$/.test(entry.name)) out.push(path)
  }
  return out
}

/** 收集 import / export-from 的模块说明符。 */
function importSpecifiers(source) {
  const out = []
  const pattern = /\b(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g
  for (const match of source.matchAll(pattern)) out.push(match[1])
  return out
}

/** docs/README.md 插件表里的目录名。 */
function documentedPlugins() {
  const readme = readFileSync(join(ROOT, 'docs', 'README.md'), 'utf8')
  const out = new Set()
  for (const line of readme.split('\n')) {
    // 插件表行：| `dsh-xxx` | ...（引用块里的退役说明以 > 开头，不会命中）
    const match = /^\|\s*`(dsh-[a-z0-9-]+)`\s*\|/.exec(line)
    if (match !== null) out.add(match[1])
  }
  return out
}

const failures = []
const patchIdOwners = new Map()
const packages = new Map()

/** 记一条违规。 */
function fail(plugin, message) {
  failures.push({ plugin, message })
}

for (const directory of directories) {
  const path = join(ROOT, directory)
  const manifest = readJson(join(path, 'package.json'))
  if (manifest === null) {
    fail(directory, 'package.json 无法解析')
    continue
  }
  const name = manifest.name
  if (name !== directory) fail(directory, `包名 ${String(name)} 与目录名不一致`)

  const description = typeof manifest.description === 'string' ? manifest.description : ''
  const length = [...description].length
  if (length === 0) fail(directory, '缺少 description')
  else if (length > MAX_DESCRIPTION) fail(directory, `description ${length} 字符，超过 ${MAX_DESCRIPTION}`)

  const installable = manifest.dsh?.bundle !== undefined
  packages.set(directory, { manifest, installable, path })

  if (installable) {
    const range = manifest.engines?.dsh
    if (typeof range !== 'string' || range.trim() === '') {
      fail(directory, '缺少 engines.dsh')
    } else if (range !== DSH_RANGE) {
      fail(directory, `engines.dsh 应为 ${DSH_RANGE}，实为 ${range}`)
    }
  }

  // 共享包：只校验导出子路径存在与依赖声明。
  if (!installable) {
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      if (!subpath.endsWith('.ts')) continue
      if (typeof target !== 'string' || !existsSync(join(path, target))) {
        fail(directory, `exports["${subpath}"] 指向不存在的文件 ${String(target)}`)
      }
    }
    continue
  }

  const patchPath = join(path, manifest.dsh.bundle.patch ?? '')
  if (!existsSync(patchPath)) {
    fail(directory, 'dsh.bundle.patch 指向不存在的文件')
  } else {
    const ids = patchIds(readFileSync(patchPath, 'utf8'))
    if (ids.length === 0) fail(directory, 'cordis.patch.yml 里没有 id')
    for (const id of ids) {
      const owner = patchIdOwners.get(id)
      if (owner !== undefined) fail(directory, `patch id "${id}" 与 ${owner} 重复`)
      else patchIdOwners.set(id, directory)
    }
  }

  if (!existsSync(join(path, 'icon.svg'))) fail(directory, '缺少 icon.svg')

  const localeDirectory = join(path, 'locale')
  const localeFiles = existsSync(localeDirectory)
    ? readdirSync(localeDirectory).filter(file => file.endsWith('.json'))
    : []
  if (localeFiles.length === 0) fail(directory, '缺少 locale/*.json')
  else {
    const title = localeFiles
      .map(file => readJson(join(localeDirectory, file))?.meta?.title)
      .find(value => typeof value === 'string' && value.trim() !== '')
    if (title === undefined) fail(directory, 'locale 里没有 meta.title')
  }

  const indexPath = join(path, 'index.ts')
  if (existsSync(indexPath)) {
    const exported = exportedName(readFileSync(indexPath, 'utf8'))
    if (exported === undefined) fail(directory, 'index.ts 没有导出 name')
    else if (exported !== name) fail(directory, `index.ts 导出 name ${exported} 与包名不一致`)
  }

  // 客户端半部的 exports 必须解析到 .js 产物：只校验后缀，不检查 lib/client.js 是否已构建。
  if (manifest.dsh?.client !== undefined) {
    const client = manifest.exports?.['./client']
    const target = typeof client === 'object' && client !== null ? client.default : client
    if (typeof target !== 'string' || !target.endsWith('.js')) {
      fail(directory, '客户端插件缺少 exports["./client"] 的 .js 产物')
    }
  }

  // 插件 src 不得跨插件 import。
  const devDependencies = manifest.devDependencies ?? {}
  for (const file of sourceFiles(join(path, 'src'))) {
    const relative = file.slice(path.length + 1)
    const source = readFileSync(file, 'utf8')
    for (const specifier of importSpecifiers(source)) {
      if (specifier.startsWith('.')) {
        const resolved = resolve(dirname(file), specifier)
        if (!resolved.startsWith(path + '/') && !resolved.startsWith(path)) {
          fail(directory, `${relative} 相对 import 越出插件目录：${specifier}`)
        }
        continue
      }
      const base = specifier.startsWith('@') ? null : specifier.split('/')[0]
      if (base === null || !base.startsWith('dsh-') || base === name) continue
      if (!SHARED_PACKAGES.has(base)) {
        fail(directory, `${relative} import 了非白名单插件 ${base}`)
        continue
      }
      if (devDependencies[base] === undefined) {
        fail(directory, `${relative} import 了 ${base}，但 devDependencies 未声明`)
      }
    }
  }
}

// docs/README.md 的插件表与磁盘目录双向对齐。
const documented = documentedPlugins()
for (const [directory, entry] of packages) {
  if (entry.installable && !documented.has(directory)) {
    fail(directory, 'docs/README.md 的插件表里没有这一行')
  }
}
for (const directory of documented) {
  if (!packages.has(directory)) fail(directory, 'docs/README.md 的插件表指向不存在的目录')
}

if (JSON_OUTPUT) {
  console.log(JSON.stringify({ checked: directories.length, failures }, null, 2))
} else {
  for (const { plugin, message } of failures) console.error(`[shape] ${plugin}: ${message}`)
  info(`[shape] ${failures.length === 0 ? '全部通过' : `${failures.length} 项违规`}（${directories.length} 个包）`)
}
process.exitCode = failures.length === 0 ? 0 : 1
