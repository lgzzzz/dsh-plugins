#!/usr/bin/env node
// scripts/check-bundle.mjs — 浏览器半部产物断言（构建后运行）
//
// `node --check lib/client.js` 只能发现解析错误，发现不了「静默缺失」：
//   - 客户端没有 import 任何 `.css` 时，共享构建预设不会生成样式注入模块，
//     bundle 里没有 `data-plugin-css`，面板在工作台里没有样式，而 `check:css`
//     仍然全绿（P0-1 就是这样漏过的）；
//   - 入口 id / `sidebar.panellist` 注册被改名或漏掉时，侧栏入口静默消失；
//   - 只查几个特征串也不够：一个 0.2 KiB、只拼了三个字符串的假产物同样能骗过检查。
//
// 因此这里除了特征串，还检查产物规模与真实样式内容的下限（100 KiB / `.dbc-`
// 出现次数 / `.dbc-xxx{…}` 规则条数 / `var(--…)` 令牌引用数）。阈值是保守地板，
// 只用于识别截断、假产物与「CSS 没进产物」，不锁定具体体积。
//
// 本脚本只读 `lib/client.js` 与 `package.json`，不联网、不依赖第三方包。
// 用法：node scripts/check-bundle.mjs（任意目录均可运行）
// 退出码：0 = 通过，1 = 存在缺失（逐条打印「缺什么、期望值、实际值」）。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件根目录（本脚本在 `<plugin>/scripts/` 下）。 */
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** 浏览器半部产物。 */
const BUNDLE_PATH = join(PLUGIN_ROOT, 'lib', 'client.js')
/** 插件清单：入口 id 必须等于包名。 */
const MANIFEST_PATH = join(PLUGIN_ROOT, 'package.json')

/** 产物大小下限（字节）：真实产物约 258 KiB；100 KiB 只用于挡住截断 / 空壳。 */
const MIN_BUNDLE_BYTES = 100 * 1024
/** `.dbc-` 出现次数下限：真实产物 160+ 次（含 CSS 规则与少量文案）。 */
const MIN_DBC_MENTIONS = 100
/** `.dbc-` 开头的 CSS 规则条数下限：真实产物 100+ 条。 */
const MIN_DBC_RULES = 50
/** 主题令牌 `var(--…)` 引用次数下限：真实产物 120+ 次。 */
const MIN_CSS_TOKENS = 20

/** 失败条目；非空时以退出码 1 结束。 */
const failures = []

/** 记一条失败：统一输出「缺什么、期望值、实际值」。 */
function fail(check, expected, actual, hint) {
  failures.push({ check, expected, actual, hint })
}

/** 记一条通过。 */
function pass(check, actual) {
  console.log(`[check-bundle] ${check}：通过（实际 ${actual}）`)
}

/** 记录一条检查结果。 */
function check(name, ok, expected, actual, hint) {
  if (ok) pass(name, actual)
  else fail(name, expected, actual, hint)
}

/** 统计正则命中次数。 */
function countMatches(source, pattern) {
  return source.match(pattern)?.length ?? 0
}

/** 读 package.json 的包名；读不到时退回约定值。 */
function readPackageName() {
  try {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
    return typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : 'dsh-database-workbench'
  } catch (error) {
    fail(
      '读取 package.json',
      '可解析且含 name',
      error instanceof Error ? error.message : String(error),
      '入口 id 无法与包名比对；请先修复清单',
    )
    return 'dsh-database-workbench'
  }
}

/** 文件是否存在且非空；返回大小（字节），不可用时返回 undefined。 */
function inspectBundle() {
  if (!existsSync(BUNDLE_PATH)) {
    fail('产物存在', 'lib/client.js 存在', '未找到 lib/client.js', '先执行 `pnpm --filter dsh-database-workbench build`（或仓库根 `pnpm -r build`）')
    return undefined
  }
  let info
  try {
    info = statSync(BUNDLE_PATH)
  } catch (error) {
    fail('产物存在', 'lib/client.js 可读取元数据', error instanceof Error ? error.message : String(error))
    return undefined
  }
  if (!info.isFile()) {
    fail('产物存在', 'lib/client.js 是普通文件', `不是普通文件（mode=${info.mode}）`)
    return undefined
  }
  if (info.size === 0) {
    fail('产物存在', 'lib/client.js 非空', '0 字节（空文件）')
    return undefined
  }
  return info.size
}

/** 读取产物文本；读失败时记录一条带期望 / 实际的失败。 */
function readBundle() {
  try {
    return readFileSync(BUNDLE_PATH, 'utf8')
  } catch (error) {
    fail('读取产物', 'lib/client.js 可读取文本', error instanceof Error ? error.message : String(error), '检查文件权限')
    return undefined
  }
}

/** 检查产物规模与入口注册。 */
function checkBundleShape(source, size, entryId) {
  const sizeText = `${size} 字节（${(size / 1024).toFixed(1)} KiB）`
  check('产物大小', size >= MIN_BUNDLE_BYTES, `≥ ${MIN_BUNDLE_BYTES} 字节（100 KiB）`, sizeText, '产物可能被截断或不是完整构建')

  const loader = /__ModuleLoader__\.load\(\s*\{[\s\S]{0,400}?id:\s*["']([^"']+)["']/.exec(source)
  const actualId = loader?.[1] === undefined ? '未找到 __ModuleLoader__.load({ id })' : `id: "${loader[1]}"`
  check(
    '入口 id',
    loader?.[1] === entryId,
    `id: "${entryId}"（与 package.json 的 name 一致）`,
    actualId,
    '客户端入口注册缺失或包名不一致',
  )

  const sidebarCount = countMatches(source, /sidebar\.panellist/g)
  check(
    '侧栏注册',
    sidebarCount > 0,
    'sidebar.panellist 至少出现 1 次',
    `${sidebarCount} 次`,
    '侧栏入口槽位注册缺失，面板不会出现在左侧栏',
  )
}

/** 检查样式注入代码与真实 CSS 内容。 */
function checkStyles(source) {
  const cssMarkerCount = countMatches(source, /data-plugin-css/g)
  check(
    '样式注入标记',
    cssMarkerCount > 0,
    'data-plugin-css 至少出现 1 次',
    `${cssMarkerCount} 次`,
    '客户端没有 import 全局样式（如 src/client/styles/theme.css），或构建没有把样式注入模块打进产物',
  )

  const injectionSigns = []
  if (/textContent\s*=/.test(source)) injectionSigns.push('textContent 赋值')
  if (/createElement\(\s*["']style["']\s*\)/.test(source)) injectionSigns.push('createElement("style")')
  if (source.includes('<style')) injectionSigns.push('<style 标记')
  check(
    '样式注入代码',
    injectionSigns.length > 0,
    'textContent 赋值 / createElement("style") / <style 至少一种',
    injectionSigns.length === 0 ? '均未找到' : injectionSigns.join(' + '),
    '即使有 data-plugin-css 标记，也必须真的把 CSS 文本写进 <style> 标签',
  )

  const dbcMentions = countMatches(source, /\.dbc-/g)
  check(
    '.dbc- 出现次数',
    dbcMentions >= MIN_DBC_MENTIONS,
    `≥ ${MIN_DBC_MENTIONS} 次`,
    `${dbcMentions} 次`,
    '产物里没有足够的面板类名，可能是假产物或样式被裁剪',
  )

  const dbcRules = countMatches(source, /\.dbc-[a-z0-9-]+\s*\{/g)
  check(
    '.dbc- CSS 规则',
    dbcRules >= MIN_DBC_RULES,
    `≥ ${MIN_DBC_RULES} 条（.dbc-xxx{…}）`,
    `${dbcRules} 条`,
    '没有真实 CSS 规则，说明样式表内容没进产物',
  )

  const cssTokens = countMatches(source, /var\(--/g)
  check(
    'CSS 主题令牌',
    cssTokens >= MIN_CSS_TOKENS,
    `≥ ${MIN_CSS_TOKENS} 次 var(--…)`,
    `${cssTokens} 次`,
    'CSS 文本不像真实的主题样式表，可能为空或被替换成占位串',
  )
}

const entryId = readPackageName()
const size = inspectBundle()

if (size !== undefined) {
  console.log(`[check-bundle] lib/client.js ${(size / 1024).toFixed(1)} KiB`)
  const source = readBundle()
  if (source !== undefined) {
    checkBundleShape(source, size, entryId)
    checkStyles(source)
  }
}

if (failures.length === 0) {
  console.log('[check-bundle] 全部通过')
} else {
  console.error(`[check-bundle] 失败 ${failures.length} 项：`)
  for (const { check: name, expected, actual, hint } of failures) {
    const suffix = hint === undefined ? '' : `；${hint}`
    console.error(`  - ${name}：期望 ${expected}，实际 ${actual}${suffix}`)
  }
  process.exitCode = 1
}
