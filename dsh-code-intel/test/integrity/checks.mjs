/**
 * dsh-code-intel 独立静态完整性检查。
 *
 * 读取插件包（package.json / cordis.patch.yml / index.ts / locale / icon /
 * docs / src）与已安装的 DSH 包路径，不修改任何文件、不调用 plugin_manager。
 * 检查分成 manifest、build/bundle、safety、docs、dsh、environment 几组。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  blocked,
  defineCheck,
  expect,
  expectIncludes,
  pending,
  skip,
} from './lib/report.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..')

const DSH_RANGE = '>=0.3.0-rc.1 <0.3.1-0'
const SHARED_PACKAGES = new Set(['dsh-shortcut-utils', 'dsh-dom-anchor-utils', 'dsh-turn-process-utils'])
const ALLOWED_CLIENT_MESSAGE_TYPES = ['open', 'close', 'request', 'cancel', 'restart', 'reload']
const ALLOWED_REQUEST_KINDS = ['hover', 'definition', 'references', 'documentSymbol']
const REQUIRED_DEPENDENCIES = {
  typescript: '5.9.3',
  'typescript-language-server': '6.1.0',
  pyright: '1.1.414',
}
const REQUIRED_DEV_DEPENDENCIES = [
  '@codemirror/commands',
  '@codemirror/lang-go',
  '@codemirror/lang-javascript',
  '@codemirror/lang-python',
  '@codemirror/lang-rust',
  '@codemirror/language',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  'dompurify',
  'marked',
  'vscode-languageserver-protocol',
]
const REQUIRED_RUNTIME_PACKAGES = ['vscode-jsonrpc', 'ws', '@deepseek-ai/schemastery']
const DSH_DEV_PACKAGES = [
  '@deepseek-ai/dsh-api-workspace-files',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-subprocess',
  '@deepseek-ai/dsh-util-workspace-path',
]
const MIN_BUNDLE_BYTES = 150 * 1024
const LSP_WRITE_METHODS = [
  'workspace/applyEdit',
  'workspace/executeCommand',
  'textDocument/rename',
  'textDocument/formatting',
  'textDocument/codeAction',
  'textDocument/willSave',
  'textDocument/didSave',
]
// 写方法出现在源码里只有在明确的拒绝语境才算只读（例如 applyEdit 回 applied:false）。
const WRITE_CONTEXT = /reject|deny|forbid|refus|block|unsupported|not[- ]allowed|ignore|applied\s*:\s*false|不允许|拒绝|禁止/i

/** 插件根目录上下文与缓存。 */
export function createContext(options = {}) {
  const pluginRoot = resolve(options.pluginRoot ?? DEFAULT_PLUGIN_ROOT)
  const workspaceRoot = resolve(pluginRoot, '..')
  const cache = new Map()
  const requireFromPlugin = createRequire(join(pluginRoot, 'package.json'))
  const read = path => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  }
  const manifest = (() => {
    const text = read(join(pluginRoot, 'package.json'))
    if (text === undefined) return undefined
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  })()
  const dshRoot = options.dshRoot ?? findDshRoot(workspaceRoot)
  return {
    pluginRoot,
    workspaceRoot,
    manifest,
    dshRoot,
    read,
    readPlugin: relativePath => read(join(pluginRoot, relativePath)),
    existsPlugin: relativePath => existsSync(join(pluginRoot, relativePath)),
    requireFromPlugin,
    cache,
  }
}

/** 找已安装的 DSH 根目录。 */
function findDshRoot(workspaceRoot) {
  const candidates = [
    process.env.DSH_ROOT,
    process.env.DSH_INSTALL_DIR,
    '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh',
    '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    join(workspaceRoot, 'node_modules', '@deepseek-ai', 'dsh'),
  ].filter(value => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    const packagePath = join(candidate, 'package.json')
    const text = readFileSyncSafe(packagePath)
    if (text === undefined) continue
    try {
      const parsed = JSON.parse(text)
      if (parsed.name === '@deepseek-ai/dsh') return resolve(candidate)
    } catch {
      // 继续试下一个候选。
    }
  }
  const npmRoot = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000 })
  if (npmRoot.status === 0) {
    const candidate = join(npmRoot.stdout.trim(), '@deepseek-ai', 'dsh')
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

function readFileSyncSafe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** 从插件包解析 npm 包，返回目录与 package.json。 */
function resolvePackage(ctx, name) {
  const errors = []
  try {
    const packageJsonPath = ctx.requireFromPlugin.resolve(`${name}/package.json`)
    return {
      dir: dirname(packageJsonPath),
      manifest: JSON.parse(readFileSync(packageJsonPath, 'utf8')),
    }
  } catch (error) {
    errors.push(error.code ?? String(error))
  }
  try {
    const entry = ctx.requireFromPlugin.resolve(name)
    let directory = dirname(entry)
    for (let depth = 0; depth < 12; depth += 1) {
      const packagePath = join(directory, 'package.json')
      const text = readFileSyncSafe(packagePath)
      if (text !== undefined) {
        try {
          const manifest = JSON.parse(text)
          if (manifest.name === name) return { dir: directory, manifest }
        } catch {
          // 继续向上找。
        }
      }
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  } catch (error) {
    errors.push(error.code ?? String(error))
  }
  for (const base of [join(ctx.pluginRoot, 'node_modules'), join(ctx.workspaceRoot, 'node_modules')]) {
    const directory = join(base, ...name.split('/'))
    const packagePath = join(directory, 'package.json')
    const text = readFileSyncSafe(packagePath)
    if (text === undefined) continue
    try {
      const manifest = JSON.parse(text)
      if (manifest.name === name) return { dir: directory, manifest }
    } catch {
      // 继续。
    }
  }
  return undefined
}

/** 列出目录下满足后缀的文件（递归，跳过 node_modules/.git）。 */
function walkFiles(root, suffixes) {
  const out = []
  if (!existsSync(root)) return out
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && suffixes.some(suffix => entry.name.endsWith(suffix))) out.push(path)
    }
  }
  visit(root)
  return out.sort()
}

/** 去掉 TS/JS 注释但保留字符串（URL 与 LSP 方法名扫描用）。 */
function stripComments(source) {
  let out = ''
  let index = 0
  let quote = null
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += char
      if (char === '\\') {
        out += source[index + 1] ?? ''
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      out += char
      index += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') out += '\n'
        index += 1
      }
      index += 2
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** 行号辅助（1 基）。 */
function lineNumberAt(source, index) {
  return source.slice(0, index).split('\n').length
}

/** 解析 root tsdown.client.mjs 的 PLATFORM_EXTERNALS。 */
function platformExternals(ctx) {
  const source = readFileSyncSafe(join(ctx.workspaceRoot, 'tsdown.client.mjs')) ?? ''
  const match = /const PLATFORM_EXTERNALS = \[([\s\S]*?)\]/.exec(source)
  if (match === null) return []
  return [...match[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map(item => item[1] ?? item[2])
}

/** 客户端实现是否仍是脚手架。 */
function isClientPending(ctx) {
  const apply = ctx.readPlugin('src/client/shell/apply.tsx') ?? ''
  return apply.includes('临时脚手架') || !ctx.existsPlugin('src/client/editor')
}

/** Host 实现是否仍是脚手架。 */
function isHostPending(ctx) {
  const host = ctx.readPlugin('src/host/index.ts') ?? ''
  return host.includes('临时脚手架')
}

/** 解析简单 semver 与范围（只覆盖本仓库使用的 `>=x <y`）。 */
function compareSemver(left, right) {
  const parse = value => {
    const [core, prerelease = ''] = value.split('-', 2)
    const numbers = core.split('.').map(Number)
    return { numbers, prerelease: prerelease === '' ? [] : prerelease.split('.') }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    if ((a.numbers[index] ?? 0) !== (b.numbers[index] ?? 0)) {
      return (a.numbers[index] ?? 0) < (b.numbers[index] ?? 0) ? -1 : 1
    }
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index]
    const y = b.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numericX = /^\d+$/.test(x)
    const numericY = /^\d+$/.test(y)
    if (numericX && numericY) return Number(x) < Number(y) ? -1 : 1
    if (numericX) return -1
    if (numericY) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** 运行根仓库的 check-plugin-shape.mjs 并返回本插件的失败项。 */
function runShapeCheck(ctx) {
  const script = join(ctx.workspaceRoot, 'scripts', 'check-plugin-shape.mjs')
  if (!existsSync(script)) return undefined
  const result = spawnSync(process.execPath, [script, '--json'], {
    cwd: ctx.workspaceRoot,
    encoding: 'utf8',
    timeout: 20000,
  })
  let parsed
  try {
    parsed = JSON.parse(result.stdout ?? '')
  } catch {
    throw new Error(`check-plugin-shape 输出不可解析（exit=${result.status}）：${(result.stderr ?? '').slice(0, 300)}`)
  }
  const pluginName = ctx.manifest?.name ?? 'dsh-code-intel'
  return {
    exitCode: result.status,
    failures: (parsed.failures ?? []).filter(item => item.plugin === pluginName),
    otherFailures: (parsed.failures ?? []).filter(item => item.plugin !== pluginName),
  }
}

/** 构造全部检查。 */
export function createChecks(ctx) {
  const checks = []
  const add = definition => checks.push(defineCheck(definition))

  // ---------------------------------------------------------------- manifest
  add({
    id: 'manifest.core',
    group: 'manifest',
    title: 'package.json 核心字段与导出',
    run() {
      const manifest = ctx.manifest
      expect(manifest !== undefined, 'package.json 缺失或无法解析')
      expect(manifest.name === 'dsh-code-intel', `name 应为 dsh-code-intel，实为 ${String(manifest.name)}`)
      expect(ctx.pluginRoot.endsWith('/dsh-code-intel'), `插件目录名应为 dsh-code-intel：${ctx.pluginRoot}`)
      expect(typeof manifest.version === 'string' && /^\d+\.\d+\.\d+/.test(manifest.version), 'version 缺失或不是 semver')
      expect(manifest.private === true, 'private 应为 true')
      expect(manifest.type === 'module', 'type 应为 module')
      const description = typeof manifest.description === 'string' ? manifest.description : ''
      expect(description.trim().length > 0, 'description 为空')
      expect([...description].length <= 80, `description ${[...description].length} 字符，超过 80`)
      expect(manifest.engines?.dsh === DSH_RANGE, `engines.dsh 应为 ${DSH_RANGE}，实为 ${String(manifest.engines?.dsh)}`)
      expect(manifest.main === 'index.ts', `main 应为 index.ts，实为 ${String(manifest.main)}`)
      expect(ctx.existsPlugin('index.ts'), 'index.ts 不存在')
      const exportsField = manifest.exports ?? {}
      const rootTarget = typeof exportsField['.'] === 'string'
        ? exportsField['.']
        : exportsField['.']?.default
      expect(rootTarget === './index.ts', `exports["."] 应指向 ./index.ts，实为 ${String(rootTarget)}`)
      const clientTarget = typeof exportsField['./client'] === 'string'
        ? exportsField['./client']
        : exportsField['./client']?.default
      expect(typeof clientTarget === 'string' && clientTarget.endsWith('.js'), `exports["./client"] 应指向 .js 产物，实为 ${String(clientTarget)}`)
      expect(exportsField['./locale/*.json'] !== undefined, '缺少 exports["./locale/*.json"]')
      expect(exportsField['./icon'] !== undefined, '缺少 exports["./icon"]')
      expect(exportsField['./icon'] === './icon.svg' || exportsField['./icon']?.default === './icon.svg', 'exports["./icon"] 应指向 ./icon.svg')
      expect(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch 应为 ./cordis.patch.yml')
      expect(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform 应为 web')
      for (const script of ['build', 'typecheck', 'check', 'test', 'test:e2e', 'test:integrity']) {
        expect(typeof manifest.scripts?.[script] === 'string' && manifest.scripts[script] !== '', `缺少 npm script: ${script}`)
      }
      expectIncludes(manifest.scripts.test, 'test/host/', 'test script 应包含 test/host glob')
      expectIncludes(manifest.scripts.test, 'test/client/', 'test script 应包含 test/client glob')
      expectIncludes(manifest.scripts['test:e2e'], 'test/e2e/', 'test:e2e script 应包含 test/e2e glob')
      expectIncludes(manifest.scripts['test:integrity'], 'test/integrity/', 'test:integrity script 应包含 test/integrity glob')
      return `name=${manifest.name} version=${manifest.version} description=${[...description].length}字`
    },
  })

  add({
    id: 'manifest.files',
    group: 'manifest',
    title: 'files 清单覆盖运行与展示资源',
    run() {
      const files = ctx.manifest?.files
      expect(Array.isArray(files) && files.length > 0, 'package.json files 缺失')
      for (const required of ['index.ts', 'src', 'lib/client.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'docs']) {
        expect(files.includes(required), `files 缺少 ${required}`)
      }
      const missing = []
      const missingBuild = []
      const resolvePattern = pattern => {
        if (pattern.endsWith('/*.json')) {
          const directory = join(ctx.pluginRoot, dirname(pattern))
          if (!existsSync(directory)) return []
          return readdirSync(directory).filter(name => name.endsWith('.json')).map(name => join(directory, name))
        }
        const target = join(ctx.pluginRoot, pattern)
        return existsSync(target) ? [target] : []
      }
      for (const pattern of files) {
        const matches = resolvePattern(pattern)
        if (matches.length === 0) {
          if (pattern.startsWith('lib/')) missingBuild.push(pattern)
          else missing.push(pattern)
        }
      }
      expect(missing.length === 0, `files 中以下路径不存在：${missing.join(', ')}`)
      if (missingBuild.length > 0) {
        return skip(`构建产物尚未生成：${missingBuild.join(', ')}（先运行 pnpm --filter dsh-code-intel build；本项其余路径齐全）`)
      }
      return `${files.length} 个 files 条目全部存在`
    },
  })

  add({
    id: 'manifest.patch',
    group: 'manifest',
    title: 'cordis.patch.yml 挂载行与 id 唯一',
    run() {
      const patchText = ctx.readPlugin('cordis.patch.yml')
      expect(patchText !== undefined, 'cordis.patch.yml 不存在')
      const ids = [...patchText.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map(match => match[1])
      expect(ids.length === 1 && ids[0] === 'dsh-code-intel', `应恰好插入 id=dsh-code-intel 一行，实际 ${JSON.stringify(ids)}`)
      expect(/^\s*name:\s*dsh-code-intel\s*$/m.test(patchText), '挂载行 name 应为 dsh-code-intel')
      expect(/^\s*-\s*insert:\s*$/m.test(patchText), 'patch 应为 insert 形式')
      const duplicates = []
      for (const entry of readdirSync(ctx.workspaceRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('dsh-') || entry.name === 'dsh-code-intel') continue
        const other = readFileSyncSafe(join(ctx.workspaceRoot, entry.name, 'cordis.patch.yml'))
        if (other === undefined) continue
        const otherIds = [...other.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map(match => match[1])
        if (otherIds.includes('dsh-code-intel')) duplicates.push(entry.name)
      }
      expect(duplicates.length === 0, `patch id dsh-code-intel 与其它插件重复：${duplicates.join(', ')}`)
      return 'insert 行 id/name=dsh-code-intel，仓库内唯一'
    },
  })

  add({
    id: 'manifest.locales',
    group: 'manifest',
    title: 'locale 元数据与 detail 文档',
    run() {
      for (const locale of ['en', 'zh']) {
        const text = ctx.readPlugin(`locale/${locale}.json`)
        expect(text !== undefined, `locale/${locale}.json 不存在`)
        let parsed
        try {
          parsed = JSON.parse(text)
        } catch (error) {
          throw new Error(`locale/${locale}.json 无法解析：${error.message}`)
        }
        expect(typeof parsed.meta?.title === 'string' && parsed.meta.title.trim() !== '', `locale/${locale}.json 缺少 meta.title`)
        expect(typeof parsed.meta?.description === 'string' && parsed.meta.description.trim() !== '', `locale/${locale}.json 缺少 meta.description`)
        if (parsed.meta?.detail !== undefined) {
          expect(typeof parsed.meta.detail === 'string' && parsed.meta.detail.trim() !== '', `locale/${locale}.json meta.detail 不是字符串`)
          const detailPath = resolve(ctx.pluginRoot, parsed.meta.detail)
          expect(detailPath.startsWith(ctx.pluginRoot + sep), `locale/${locale}.json meta.detail 越出插件目录：${parsed.meta.detail}`)
          expect(existsSync(detailPath), `locale/${locale}.json meta.detail 指向不存在的文件：${parsed.meta.detail}`)
          expect(statSync(detailPath).size <= 1024 * 1024, `locale/${locale}.json meta.detail 超过 1 MiB`)
        }
      }
      return 'en/zh meta.title、meta.description、detail 均有效'
    },
  })

  add({
    id: 'manifest.icon',
    group: 'manifest',
    title: 'icon.svg 有效且无外链/脚本',
    run() {
      const iconPath = join(ctx.pluginRoot, 'icon.svg')
      expect(existsSync(iconPath), 'icon.svg 不存在')
      const info = statSync(iconPath)
      expect(info.isFile(), 'icon.svg 不是普通文件')
      expect(info.size > 0 && info.size <= 256 * 1024, `icon.svg 大小 ${info.size} 超出 1..256KiB`)
      const text = readFileSync(iconPath, 'utf8')
      expect(/<svg[\s>]/i.test(text) && /<\/svg>/i.test(text), 'icon.svg 缺少 <svg> 根元素')
      expect(/viewBox\s*=|width\s*=\s*["']?\d|height\s*=\s*["']?\d/i.test(text), 'icon.svg 没有尺寸或 viewBox')
      expect(!/<script\b/i.test(text), 'icon.svg 含 <script>')
      expect(!/\bhref\s*=\s*["']https?:/i.test(text), 'icon.svg 含外链 href')
      expect(!/url\(\s*["']?https?:/i.test(text), 'icon.svg 含外链 url()')
      return `${info.size} 字节`
    },
  })

  add({
    id: 'manifest.deps',
    group: 'manifest',
    title: '依赖声明与版本锁定（含禁 Monaco）',
    run() {
      const manifest = ctx.manifest
      expect(manifest !== undefined, 'package.json 缺失')
      const dependencies = manifest.dependencies ?? {}
      const devDependencies = manifest.devDependencies ?? {}
      const all = { ...dependencies, ...devDependencies }
      for (const [name, version] of Object.entries(REQUIRED_DEPENDENCIES)) {
        expect(dependencies[name] === version, `dependencies["${name}"] 应精确锁定 ${version}，实为 ${String(dependencies[name])}`)
      }
      for (const name of REQUIRED_DEV_DEPENDENCIES) {
        expect(typeof all[name] === 'string' && all[name] !== '', `缺少 devDependency: ${name}`)
      }
      for (const name of REQUIRED_RUNTIME_PACKAGES) {
        expect(typeof all[name] === 'string' && all[name] !== '', `缺少依赖: ${name}`)
      }
      for (const name of DSH_DEV_PACKAGES) {
        expect(typeof devDependencies[name] === 'string', `缺少 devDependency: ${name}`)
      }
      const monaco = Object.keys(all).filter(name => /monaco/i.test(name))
      expect(monaco.length === 0, `依赖中出现了 Monaco 包：${monaco.join(', ')}`)
      return `${Object.keys(dependencies).length} 个 dependencies、${Object.keys(devDependencies).length} 个 devDependencies，无 Monaco`
    },
  })

  add({
    id: 'manifest.imports',
    group: 'manifest',
    title: 'index.ts 导出 name 与 src import 边界',
    run() {
      const indexText = ctx.readPlugin('index.ts') ?? ''
      const nameMatch = /export\s+const\s+name\s*=\s*['"]([^'"]+)['"]/.exec(indexText)
      expect(nameMatch?.[1] === 'dsh-code-intel', `index.ts 导出的 name 应为 dsh-code-intel，实为 ${String(nameMatch?.[1])}`)
      expectIncludes(indexText, './src/host/index.ts', 'index.ts 应转发 src/host/index.ts')
      const sources = walkFiles(join(ctx.pluginRoot, 'src'), ['.ts', '.tsx', '.mjs'])
      const violations = []
      const pattern = /\b(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g
      const devDependencies = ctx.manifest?.devDependencies ?? {}
      for (const file of sources) {
        const relativePath = relative(ctx.pluginRoot, file).split(sep).join('/')
        const source = stripComments(readFileSync(file, 'utf8'))
        for (const match of source.matchAll(pattern)) {
          const specifier = match[1]
          if (specifier.startsWith('.')) {
            const target = resolve(dirname(file), specifier)
            if (!(target === ctx.pluginRoot || target.startsWith(ctx.pluginRoot + sep))) {
              violations.push(`${relativePath}: 相对 import 越出插件目录 ${specifier}`)
            }
            continue
          }
          const base = specifier.startsWith('@') ? null : specifier.split('/')[0]
          if (base === null || !base.startsWith('dsh-') || base === 'dsh-code-intel') continue
          if (!SHARED_PACKAGES.has(base)) {
            violations.push(`${relativePath}: import 非白名单插件 ${base}`)
          } else if (typeof devDependencies[base] !== 'string') {
            violations.push(`${relativePath}: import 共享包 ${base} 但 devDependencies 未声明`)
          }
        }
      }
      expect(violations.length === 0, violations.join('\n'))
      return `${sources.length} 个源文件，相对 import 均未越界`
    },
  })

  add({
    id: 'manifest.plugin-shape',
    group: 'manifest',
    title: '仓库 check-plugin-shape 对本插件通过',
    run() {
      const result = runShapeCheck(ctx)
      if (result === undefined) return skip('scripts/check-plugin-shape.mjs 不存在')
      if (result.failures.length > 0) {
        throw new Error(result.failures.map(item => item.message).join('; '))
      }
      const others = result.otherFailures.length > 0
        ? `（其它插件失败 ${result.otherFailures.length} 项，与本插件无关）`
        : ''
      return `check-plugin-shape 对本插件无违规${others}`
    },
  })

  // ------------------------------------------------------------------- build
  add({
    id: 'build.client-bundle',
    group: 'build',
    title: 'lib/client.js 存在、语法有效、入口 id 正确',
    run() {
      const bundlePath = join(ctx.pluginRoot, 'lib', 'client.js')
      if (!existsSync(bundlePath)) {
        return skip('lib/client.js 尚未构建：先运行 pnpm --filter dsh-code-intel build')
      }
      const info = statSync(bundlePath)
      expect(info.isFile() && info.size > 0, 'lib/client.js 不是非空普通文件')
      const check = spawnSync(process.execPath, ['--check', bundlePath], { encoding: 'utf8', timeout: 10000 })
      expect(check.status === 0, `node --check 失败：${(check.stderr ?? '').slice(0, 400)}`)
      const source = readFileSync(bundlePath, 'utf8')
      const loader = /__ModuleLoader__\.load\(\s*\{[\s\S]{0,400}?id:\s*["']([^"']+)["']/.exec(source)
      expect(loader?.[1] !== undefined, '未找到 __ModuleLoader__.load({ id }))')
      expect(loader[1] === 'dsh-code-intel', `bundle 入口 id 应为 dsh-code-intel，实为 ${loader[1]}`)
      const map = ctx.existsPlugin('lib/client.js.map') ? '有 sourcemap' : '无 sourcemap'
      return `${(info.size / 1024).toFixed(1)} KiB，id=${loader[1]}，${map}`
    },
  })

  add({
    id: 'build.freshness',
    group: 'build',
    title: 'lib/client.js 不旧于客户端源码（重建检查）',
    run() {
      const bundlePath = join(ctx.pluginRoot, 'lib', 'client.js')
      if (!existsSync(bundlePath)) return skip('lib/client.js 尚未构建')
      if (isClientPending(ctx)) return pending('客户端实现仍为脚手架；完成 shell/editor 并重新 build 后启用此检查')
      const newestSource = [...walkFiles(join(ctx.pluginRoot, 'src', 'client'), ['.ts', '.tsx', '.css', '.mjs'])]
      const inputs = [join(ctx.pluginRoot, 'index.ts'), join(ctx.pluginRoot, 'tsdown.config.mjs'), ...newestSource]
        .filter(path => existsSync(path))
        .map(path => ({ path, mtime: statSync(path).mtimeMs }))
      const latest = inputs.reduce((current, entry) => (entry.mtime > current.mtime ? entry : current), { path: '', mtime: 0 })
      const bundleMtime = statSync(bundlePath).mtimeMs
      if (latest.mtime > bundleMtime + 1000) {
        throw new Error(`lib/client.js 旧于 ${relative(ctx.pluginRoot, latest.path)}（bundle=${new Date(bundleMtime).toISOString()} src=${new Date(latest.mtime).toISOString()}）；请重新 build`)
      }
      return 'bundle 不旧于客户端源码'
    },
  })

  add({
    id: 'build.externals',
    group: 'build',
    title: 'client bundle 的 external 均在平台种子/声明内',
    run() {
      const bundlePath = join(ctx.pluginRoot, 'lib', 'client.js')
      if (!existsSync(bundlePath)) return skip('lib/client.js 尚未构建')
      const source = readFileSync(bundlePath, 'utf8')
      const seeds = platformExternals(ctx)
      expect(seeds.length > 0, '无法从 ../tsdown.client.mjs 解析 PLATFORM_EXTERNALS')
      const declared = ctx.manifest?.dsh?.client?.external ?? []
      expect(Array.isArray(declared) && declared.every(item => typeof item === 'string'), 'dsh.client.external 应为字符串数组')
      const allowed = new Set([...seeds, ...declared])
      const required = new Set()
      for (const match of source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
        const specifier = match[1]
        if (specifier.startsWith('.') || specifier.startsWith('/')) continue
        required.add(specifier)
      }
      const forbidden = [...required].filter(name => name === '@deepseek-ai/dsh-client-ui-primitives')
      expect(forbidden.length === 0, `bundle 引用了禁止的 Harness 客户端包：${forbidden.join(', ')}`)
      const undeclared = [...required].filter(name => !allowed.has(name))
      expect(undeclared.length === 0, `bundle 外部 require 未在平台种子或 dsh.client.external 声明：${undeclared.join(', ')}`)
      return required.size === 0 ? 'bundle 无外部 require' : `外部 require：${[...required].sort().join(', ')}`
    },
  })

  add({
    id: 'build.no-monaco',
    group: 'build',
    title: '无 Monaco 编辑器（依赖、源码与 bundle）',
    run() {
      const manifest = ctx.manifest ?? {}
      const allDeps = { ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) }
      const depHits = Object.keys(allDeps).filter(name => /monaco/i.test(name))
      expect(depHits.length === 0, `package.json 含 Monaco 依赖：${depHits.join(', ')}`)
      const sourceFiles = walkFiles(join(ctx.pluginRoot, 'src'), ['.ts', '.tsx', '.mjs', '.css'])
      const sourceHits = []
      for (const file of sourceFiles) {
        const source = readFileSync(file, 'utf8')
        if (/monaco-editor|MonacoEnvironment|vs\/editor\/editor\.main|from\s+['"]monaco/.test(source)) {
          sourceHits.push(relative(ctx.pluginRoot, file))
        }
      }
      expect(sourceHits.length === 0, `源码含 Monaco 引用：${sourceHits.join(', ')}`)
      const bundlePath = join(ctx.pluginRoot, 'lib', 'client.js')
      if (existsSync(bundlePath)) {
        const bundle = readFileSync(bundlePath, 'utf8')
        const marker = /monaco-editor|MonacoEnvironment|vs\/editor\/editor\.main/.exec(bundle)
        expect(marker === null, `bundle 含 Monaco 标记 ${marker?.[0]}`)
      }
      return '依赖、源码与 bundle 均无 Monaco 标记'
    },
  })

  add({
    id: 'build.client-features',
    group: 'build',
    title: 'bundle 包含 CodeMirror 与右栏标签页注册（实现完成后）',
    run() {
      const bundlePath = join(ctx.pluginRoot, 'lib', 'client.js')
      if (!existsSync(bundlePath)) return skip('lib/client.js 尚未构建')
      if (isClientPending(ctx)) return pending('客户端实现仍为脚手架（src/client/shell/apply.tsx 含占位）；完成并 build 后启用')
      const source = readFileSync(bundlePath, 'utf8')
      const size = Buffer.byteLength(source)
      expect(size >= MIN_BUNDLE_BYTES, `bundle 仅 ${(size / 1024).toFixed(1)} KiB，低于下限 ${MIN_BUNDLE_BYTES / 1024} KiB`)
      expectIncludes(source, 'cm-editor', 'bundle 缺少 CodeMirror 标记 cm-editor')
      expectIncludes(source, 'cm-content', 'bundle 缺少 CodeMirror 标记 cm-content')
      expect(/@codemirror\/view|\bEditorView\b|cm-line/.test(source), 'bundle 缺少 CodeMirror EditorView 标记')
      expectIncludes(source, 'sidebar.right.pane.tab', 'bundle 缺少右栏 tab 正文槽位 sidebar.right.pane.tab')
      expectIncludes(source, 'sidebarRightTabs', 'bundle 缺少右栏 tab 类型注册 sidebarRightTabs')
      expectIncludes(source, 'data-plugin-css', 'bundle 缺少样式注入标记 data-plugin-css（客户端未 import CSS？）')
      expect(/createElement\(\s*["']style["']\s*\)|textContent\s*=|<style/.test(source), 'bundle 缺少样式注入代码')
      const optional = [
        'sidebar.right.pane.tab.title',
        'sidebar.right.tab.menu.item',
        'sidebar.right.tab.document',
        'sidebar.files.tree',
        'sidebar.files.navigator',
        'dsh-resource://file/',
        'sidebarRight.openTab',
        '/code-intel/lsp',
      ].filter(marker => source.includes(marker))
      return `${(size / 1024).toFixed(1)} KiB；可选标记命中：${optional.join(', ') || '(无)'}`
    },
  })

  add({
    id: 'build.styles',
    group: 'build',
    title: '样式使用 DSH 主题令牌而非硬编码颜色',
    run() {
      if (isClientPending(ctx)) return pending('客户端实现仍为脚手架；shell 样式完成后启用')
      const cssFiles = walkFiles(join(ctx.pluginRoot, 'src', 'client'), ['.css']).filter(file => !file.endsWith('.d.ts'))
      const cssSourceFiles = walkFiles(join(ctx.pluginRoot, 'src', 'client'), ['.ts', '.tsx'])
        .filter(file => /\.css['"]/.test(readFileSync(file, 'utf8')))
      expect(cssFiles.length > 0 || cssSourceFiles.length > 0, 'src/client 下找不到任何 CSS 文件或样式 import')
      const violations = []
      let tokenReferences = 0
      for (const file of cssFiles) {
        const source = stripComments(readFileSync(file, 'utf8'))
        tokenReferences += (source.match(/var\(--/g) ?? []).length
        for (const match of source.matchAll(/#[0-9a-fA-F]{3,8}\b|\brgba?\([^)]*\)|\bhsla?\([^)]*\)/g)) {
          const line = lineNumberAt(source, match.index ?? 0)
          violations.push(`${relative(ctx.pluginRoot, file)}:${line} ${match[0]}`)
        }
      }
      expect(violations.length === 0, `CSS 中出现硬编码颜色：${violations.slice(0, 10).join('; ')}`)
      expect(tokenReferences > 0, 'CSS 中没有 var(--…) 主题令牌引用')
      return `${cssFiles.length} 个 CSS 文件，${tokenReferences} 处 var(--…)`
    },
  })

  // ------------------------------------------------------------------ safety
  add({
    id: 'safety.protocol-readonly',
    group: 'safety',
    title: '共享协议只有读语义消息，无写/编辑方法',
    run() {
      const source = ctx.readPlugin('src/shared/protocol.ts')
      expect(source !== undefined, 'src/shared/protocol.ts 不存在')
      const extract = (typeName, key) => {
        const start = source.indexOf(`export type ${typeName} =`)
        expect(start >= 0, `未找到 export type ${typeName}`)
        const nextExport = source.indexOf('\nexport ', start + 10)
        const block = source.slice(start, nextExport === -1 ? undefined : nextExport)
        return [...block.matchAll(new RegExp(`${key}:\\s*'([^']+)'`, 'g'))].map(match => match[1])
      }
      const messageTypes = [...new Set(extract('ClientMessage', 'type'))].sort()
      expect(JSON.stringify(messageTypes) === JSON.stringify([...ALLOWED_CLIENT_MESSAGE_TYPES].sort()),
        `ClientMessage.type 应为 ${ALLOWED_CLIENT_MESSAGE_TYPES.join('/')}，实际 ${messageTypes.join('/')}`)
      const requestKinds = [...new Set(extract('ClientRequest', 'kind'))].sort()
      expect(JSON.stringify(requestKinds) === JSON.stringify([...ALLOWED_REQUEST_KINDS].sort()),
        `ClientRequest.kind 应为 ${ALLOWED_REQUEST_KINDS.join('/')}，实际 ${requestKinds.join('/')}`)
      for (const method of LSP_WRITE_METHODS) {
        expect(!source.includes(method), `protocol.ts 出现写方法 ${method}`)
      }
      expect(!/\bwrite(?:File|Text|Edit|Document)\b/i.test(source), 'protocol.ts 出现 write 语义')
      const loaded = stripComments(source)
      expect(!/workspace\/applyEdit|workspace\/executeCommand|textDocument\/rename|textDocument\/formatting/.test(loaded),
        'protocol.ts 出现 LSP 写方法字符串')
      return `ClientMessage=${messageTypes.join(',')}；ClientRequest=${requestKinds.join(',')}`
    },
  })

  add({
    id: 'safety.host-readonly',
    group: 'safety',
    title: 'Host 源码无文件写/子进程旁路/写 LSP 方法',
    run() {
      const files = walkFiles(join(ctx.pluginRoot, 'src', 'host'), ['.ts', '.tsx', '.mjs'])
      expect(files.length > 0, 'src/host 下没有源文件')
      const mutationPatterns = [
        ['writeFile', /\bwriteFile(?:Sync)?\s*\(/],
        ['appendFile', /\bappendFile(?:Sync)?\s*\(/],
        ['createWriteStream', /\bcreateWriteStream\s*\(/],
        ['unlink', /\bunlink(?:Sync)?\s*\(/],
        ['rename', /\brename(?:Sync)?\s*\(/],
        ['rm', /\brm(?:Sync)?\s*\(/],
        ['rmdir', /\brmdir(?:Sync)?\s*\(/],
        ['mkdir', /\bmkdir(?:Sync)?\s*\(/],
        ['mkdtemp', /\bmkdtemp(?:Sync)?\s*\(/],
        ['copyFile', /\bcopyFile(?:Sync)?\s*\(/],
        ['chmod', /\bchmod(?:Sync)?\s*\(/],
        ['truncate', /\btruncate(?:Sync)?\s*\(/],
        ['child_process', /from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\)/],
      ]
      const violations = []
      for (const file of files) {
        const relativePath = relative(ctx.pluginRoot, file).split(sep).join('/')
        const code = stripComments(readFileSync(file, 'utf8'))
        for (const [label, pattern] of mutationPatterns) {
          const match = pattern.exec(code)
          if (match !== null) violations.push(`${relativePath}:${lineNumberAt(code, match.index ?? 0)} 命中 ${label}`)
        }
        for (const method of LSP_WRITE_METHODS) {
          let index = code.indexOf(method)
          while (index !== -1) {
            const line = lineNumberAt(code, index)
            const lines = code.split('\n')
            const window = lines.slice(Math.max(0, line - 4), line + 3).join('\n')
            if (!WRITE_CONTEXT.test(window)) {
              violations.push(`${relativePath}:${line} 引用写方法 ${method} 且无拒绝语境`)
            }
            index = code.indexOf(method, index + method.length)
          }
        }
        if (/webServer\.register\s*\(/.test(code)) {
          violations.push(`${relativePath}: 注册了 HTTP 路由（webServer.register），只应注册升级路由`)
        }
      }
      expect(violations.length === 0, violations.join('; '))
      return `${files.length} 个 Host 源文件，无文件写 API、无 child_process 旁路、无 HTTP 读写路由`
    },
  })

  add({
    id: 'safety.host-ws-auth',
    group: 'safety',
    title: 'Host 只注册 /code-intel/lsp 认证升级路由（实现完成后）',
    run() {
      if (isHostPending(ctx)) return pending('Host 实现仍为脚手架（src/host/index.ts 含占位）；完成后启用')
      const files = walkFiles(join(ctx.pluginRoot, 'src', 'host'), ['.ts', '.tsx', '.mjs'])
      const combined = files.map(file => stripComments(readFileSync(file, 'utf8'))).join('\n')
      expect(combined.includes('/code-intel/lsp') || combined.includes('LSP_WS_PATH'), 'Host 源码未引用 /code-intel/lsp 或 LSP_WS_PATH')
      expect(combined.includes('registerUpgrade'), 'Host 源码没有 registerUpgrade')
      expect(!/auth\s*:\s*['"]anonymous['"]/.test(combined), 'Host 升级路由把 auth 设为 anonymous')
      expect(combined.includes('workspaceFiles') && combined.includes('scopeOf'), 'Host 未通过 workspaceFiles.scopeOf 解析会话作用域')
      return 'registerUpgrade + required 认证 + workspaceFiles.scopeOf'
    },
  })

  add({
    id: 'safety.no-external-network',
    group: 'safety',
    title: '无未声明外链与外部网络资源',
    run() {
      const sourceFiles = walkFiles(join(ctx.pluginRoot, 'src'), ['.ts', '.tsx', '.mjs'])
      const violations = []
      for (const file of sourceFiles) {
        const relativePath = relative(ctx.pluginRoot, file).split(sep).join('/')
        const code = stripComments(readFileSync(file, 'utf8'))
        for (const match of code.matchAll(/https?:\/\/[^\s'"`<>)]+|wss?:\/\/[^\s'"`<>)]+/g)) {
          const value = match[0]
          if (/^https?:\/\/(?:www\.)?w3\.org\//.test(value)) continue
          violations.push(`${relativePath}:${lineNumberAt(code, match.index ?? 0)} ${value}`)
        }
        for (const match of code.matchAll(/new\s+WebSocket\s*\(\s*['"`](?:wss?:)?\/\//g)) {
          violations.push(`${relativePath}:${lineNumberAt(code, match.index ?? 0)} 绝对地址 WebSocket`)
        }
        for (const match of code.matchAll(/fetch\s*\(\s*['"`]https?:\/\//g)) {
          violations.push(`${relativePath}:${lineNumberAt(code, match.index ?? 0)} 绝对地址 fetch`)
        }
      }
      const bundlePath = join(ctx.pluginRoot, 'lib', 'client.js')
      if (existsSync(bundlePath)) {
        const bundle = readFileSync(bundlePath, 'utf8')
        const patterns = [
          /new\s+WebSocket\s*\(\s*["'`](?:wss?:)?\/\//,
          /fetch\s*\(\s*["'`]https?:\/\//,
          /@import\s+(?:url\()?["']?https?:\/\//,
          /url\(\s*["']?https?:\/\//,
          /<script[^>]+src\s*=\s*["']https?:\/\//i,
          /<link[^>]+href\s*=\s*["']https?:\/\//i,
          /import\s*\(\s*["'`]https?:\/\//,
        ]
        for (const pattern of patterns) {
          const match = pattern.exec(bundle)
          if (match !== null) violations.push(`lib/client.js 命中外部网络资源模式：${match[0]}`)
        }
      }
      expect(violations.length === 0, violations.join('; '))
      return `扫描 ${sourceFiles.length} 个源文件与 bundle，无未声明外链`
    },
  })

  // -------------------------------------------------------------------- docs
  add({
    id: 'docs.repo-entry',
    group: 'docs',
    title: 'docs/README.md 插件表与插件文档存在',
    run() {
      const readme = readFileSyncSafe(join(ctx.workspaceRoot, 'docs', 'README.md'))
      expect(readme !== undefined, 'docs/README.md 不存在')
      const row = readme.split('\n').find(line => /^\|\s*`dsh-code-intel`\s*\|/.test(line))
      expect(row !== undefined, 'docs/README.md 插件表缺少 dsh-code-intel 行')
      expect(/\(dsh-code-intel\.md\)/.test(row), 'docs/README.md 插件表行缺少指向 dsh-code-intel.md 的链接')
      const docPath = join(ctx.workspaceRoot, 'docs', 'dsh-code-intel.md')
      expect(existsSync(docPath) && statSync(docPath).size > 0, 'docs/dsh-code-intel.md 不存在或为空')
      const pluginReadme = ctx.readPlugin('README.md')
      expect(typeof pluginReadme === 'string' && pluginReadme.trim().length > 0, '插件 README.md 不存在或为空')
      return `docs/README.md 行 + docs/dsh-code-intel.md(${statSync(docPath).size} 字节) + 插件 README`
    },
  })

  // --------------------------------------------------------------------- env
  add({
    id: 'env.dsh',
    group: 'environment',
    title: 'DSH 已装路径、版本区间与上游契约存在',
    run() {
      expect(ctx.dshRoot !== undefined, '未找到已安装的 @deepseek-ai/dsh')
      const dshManifestPath = join(ctx.dshRoot, 'package.json')
      const dshManifest = JSON.parse(readFileSync(dshManifestPath, 'utf8'))
      expect(dshManifest.name === '@deepseek-ai/dsh', 'DSH package.json name 不符')
      const version = String(dshManifest.version)
      const enginesRange = ctx.manifest?.engines?.dsh
      expect(enginesRange === DSH_RANGE, `engines.dsh 不是冻结区间 ${DSH_RANGE}`)
      const lower = DSH_RANGE.split(' ')[0].slice(2)
      const upper = DSH_RANGE.split(' ')[1].slice(1)
      expect(compareSemver(version, lower) >= 0 && compareSemver(version, upper) < 0,
        `运行时 DSH ${version} 不满足 ${DSH_RANGE}`)
      const sidebar = join(ctx.dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar-right', 'lib', 'types', 'client', 'contract', 'slots.d.ts')
      expect(existsSync(sidebar), `缺少 DSH 侧栏槽位声明：${sidebar}`)
      expectIncludes(readFileSync(sidebar, 'utf8'), 'sidebar.right.pane.tab', 'DSH 侧栏契约缺少 sidebar.right.pane.tab')
      const webserver = join(ctx.dshRoot, 'node_modules', '@deepseek-ai', 'dsh-host-webserver', 'lib', 'types', 'index.d.ts')
      expect(existsSync(webserver), `缺少 DSH webServer 声明：${webserver}`)
      expectIncludes(readFileSync(webserver, 'utf8'), 'registerUpgrade', 'DSH webServer 契约缺少 registerUpgrade')
      for (const pkg of ['dsh-api-workspace-files', 'dsh-subprocess', 'dsh-client-ui-slots']) {
        expect(existsSync(join(ctx.dshRoot, 'node_modules', '@deepseek-ai', pkg, 'package.json')), `DSH 安装缺少 ${pkg}`)
      }
      return `DSH ${version} 满足 ${DSH_RANGE}；sidebar slot 与 registerUpgrade 契约存在`
    },
  })

  add({
    id: 'env.deps-resolved',
    group: 'environment',
    title: '插件依赖在 link 安装下可解析且版本正确',
    run() {
      const missing = []
      for (const [name, version] of Object.entries(REQUIRED_DEPENDENCIES)) {
        const resolved = resolvePackage(ctx, name)
        if (resolved === undefined) missing.push(`${name}（无法解析）`)
        else if (resolved.manifest.version !== version) missing.push(`${name}@${resolved.manifest.version}（期望 ${version}）`)
      }
      for (const name of [
        ...REQUIRED_RUNTIME_PACKAGES,
        ...REQUIRED_DEV_DEPENDENCIES,
        ...DSH_DEV_PACKAGES,
      ]) {
        const resolved = resolvePackage(ctx, name)
        if (resolved === undefined) missing.push(`${name}（无法解析）`)
        else if (name.startsWith('@deepseek-ai/dsh-') && resolved.manifest.version !== '0.3.0-rc.1') {
          missing.push(`${name}@${resolved.manifest.version}（期望 0.3.0-rc.1）`)
        }
      }
      expect(missing.length === 0, `无法解析或版本不符：${missing.join(', ')}`)

      // TypeScript / pyright 服务脚本必须能从插件依赖中定位。
      const tsLsp = resolvePackage(ctx, 'typescript-language-server')
      const tsBinValue = typeof tsLsp?.manifest.bin === 'string'
        ? tsLsp.manifest.bin
        : tsLsp?.manifest.bin?.['typescript-language-server']
      expect(typeof tsBinValue === 'string', 'typescript-language-server package.json 缺少 bin')
      const tsBin = resolve(tsLsp.dir, tsBinValue)
      expect(existsSync(tsBin), `typescript-language-server 入口不存在：${tsBin}`)
      const pyright = resolvePackage(ctx, 'pyright')
      const pyBinValue = typeof pyright?.manifest.bin === 'string'
        ? pyright.manifest.bin
        : pyright?.manifest.bin?.['pyright-langserver']
      expect(typeof pyBinValue === 'string', 'pyright package.json 缺少 pyright-langserver bin')
      const pyBin = resolve(pyright.dir, pyBinValue)
      expect(existsSync(pyBin), `pyright-langserver 入口不存在：${pyBin}`)
      const tsPkg = resolvePackage(ctx, 'typescript')
      const tsMain = tsPkg ? resolve(tsPkg.dir, tsPkg.manifest.main ?? 'lib/typescript.js') : ''
      expect(tsMain !== '' && existsSync(tsMain), `typescript 主入口不存在：${tsMain}`)
      return `typescript@${tsPkg.manifest.version}, typescript-language-server@${tsLsp.manifest.version}, pyright@${pyright.manifest.version}，入口均存在`
    },
  })

  add({
    id: 'env.lsp-binaries',
    group: 'environment',
    title: '真实语言服务可用性（gopls / rust-analyzer / python3）',
    run() {
      const notes = []
      let blockedReason
      const gopls = spawnSync('gopls', ['version'], { encoding: 'utf8', timeout: 8000 })
      if (gopls.status === 0) {
        notes.push((gopls.stdout ?? '').split('\n')[0].trim())
      } else {
        blockedReason = blockedReason ?? `gopls 不可用：${(gopls.error?.message ?? gopls.stderr ?? '').slice(0, 160)}`
      }
      const rust = spawnSync('rust-analyzer', ['--version'], { encoding: 'utf8', timeout: 8000 })
      if (rust.status === 0 && /rust-analyzer/.test(`${rust.stdout}${rust.stderr}`)) {
        notes.push((rust.stdout ?? '').trim().split('\n')[0])
      } else {
        const detail = `${rust.stderr ?? ''}${rust.stdout ?? ''}`.trim().replace(/\s+/g, ' ').slice(0, 160)
        blockedReason = blockedReason ?? `rust-analyzer 不可用（${detail || rust.error?.message}）；真实 Rust 端到端按既定计划标记阻塞，不安装工具链`
      }
      const python = spawnSync('python3', ['--version'], { encoding: 'utf8', timeout: 5000 })
      if (python.status === 0) {
        notes.push((python.stdout ?? python.stderr ?? '').trim().split('\n')[0])
      } else {
        blockedReason = blockedReason ?? `python3 不可用：${python.error?.message ?? python.stderr}`
      }
      if (blockedReason !== undefined) {
        return blocked(`${blockedReason}${notes.length > 0 ? `；可用：${notes.join('；')}` : ''}`)
      }
      return notes.join('；')
    },
  })

  return checks
}

/** 便于命令行输出或调试：展示检查条目的摘要。 */
export function checkSummaries(checks) {
  return checks.map(({ id, group, title }) => ({ id, group, title }))
}
