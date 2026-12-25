#!/usr/bin/env node
// scripts/check-bundle.mjs — 浏览器半部产物断言（构建后运行）
//
// `node --check lib/client.js` 只能发现解析错误，发现不了「静默缺失」：
//   - 客户端没有 import 任何样式（`.module.css` / 全局 `.css`）时，共享构建预设不会生成
//     样式注入模块，bundle 里没有 `data-plugin-css` 与真实 CSS，面板在宿主里没有样式，
//     而 `check:css` 仍然全绿；
//   - 入口 id / `sidebar.panellist` 注册 / 带 key 的 `main` 注册被改名或漏掉时，侧栏入口
//     或主面板静默消失；
//   - UI 与宿主之间的 `/email-api` 调用痕迹丢失时，面板还在但所有请求都打不到端点上；
//   - 只查几个特征串也不够：一个 0.2 KiB、只拼了三个字符串的假产物同样能骗过检查。
//
// 因此这里除了特征串，还检查产物规模与真实样式内容的下限（字节数 / CSS 类规则条数 /
// `var(--…)` 令牌引用数）。阈值是保守地板，只用于识别截断、假产物与「CSS 没进产物」，
// 不锁定具体体积。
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

/** 产物大小下限（字节）：保守地板，只用于挡住截断 / 空壳。 */
const MIN_BUNDLE_BYTES = 40 * 1024
/** 样式表里 CSS 类规则条数下限：保守地板，真实面板样式远多于此。 */
const MIN_CSS_RULES = 20
/** 主题令牌 `var(--…)` 引用次数下限。 */
const MIN_CSS_TOKENS = 15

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
    return typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : 'dsh-qq-mail'
  } catch (error) {
    fail(
      '读取 package.json',
      '可解析且含 name',
      error instanceof Error ? error.message : String(error),
      '入口 id 无法与包名比对；请先修复清单',
    )
    return 'dsh-qq-mail'
  }
}

/** 文件是否存在且非空；返回大小（字节），不可用时返回 undefined。 */
function inspectBundle() {
  if (!existsSync(BUNDLE_PATH)) {
    fail('产物存在', 'lib/client.js 存在', '未找到 lib/client.js', '先执行 `pnpm --filter dsh-qq-mail build`（或仓库根 `pnpm -r build`）')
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
  check('产物大小', size >= MIN_BUNDLE_BYTES, `≥ ${MIN_BUNDLE_BYTES} 字节（40 KiB）`, sizeText, '产物可能被截断或不是完整构建')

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
    '侧栏入口槽位注册缺失，左侧栏不会出现「邮箱」入口',
  )

  const mainName = /\bname:\s*["']main["']/.exec(source)
  const mainWindow = mainName === null ? '' : source.slice(Math.max(0, mainName.index - 240), mainName.index + 280)
  check(
    '主面板注册',
    mainName !== null && /\bkey:\s*/.test(mainWindow),
    'slots.register({ name: "main", key: … })',
    mainName === null ? '未找到 name: "main" 的槽注册' : /\bkey:\s*/.test(mainWindow) ? '找到 main 槽注册与 key' : '找到 main 槽注册但附近没有 key',
    '主面板槽按 key 选面板；缺 key 时点侧栏「邮箱」入口切不出邮箱客户端',
  )
}

/** 从产物里提取样式注入模块的 CSS 文本（`const css = "…"; const tagId = …`）。 */
function extractCss(source) {
  const strings = []
  // 多个 CSS Modules 打包后变量名会变成 css / css$1 / … 与 tagId / tagId$1 / …，都要认。
  const pattern = /const\s+[\w$]+\s*=\s*("(?:\\.|[^"\\])*");\s*\n?\s*const\s+tagId[\w$]*\s*=\s*"/g
  for (const match of source.matchAll(pattern)) {
    try {
      const css = JSON.parse(match[1])
      if (typeof css === 'string') strings.push(css)
    } catch {
      // 不是合法 JSON 字符串就跳过；后面还有整份产物的兜底统计。
    }
  }
  return strings.join('\n')
}

/** 检查样式注入代码与真实 CSS 内容。 */
function checkStyles(source) {
  const cssMarkerCount = countMatches(source, /data-plugin-css/g)
  check(
    '样式注入标记',
    cssMarkerCount > 0,
    'data-plugin-css 至少出现 1 次',
    `${cssMarkerCount} 次`,
    '客户端没有 import 样式文件（例如 src/client/*.module.css 或全局样式），或构建没有把样式注入模块打进产物',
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

  const cssText = extractCss(source)
  const cssScope = cssText === '' ? source : cssText
  const cssRules = countMatches(cssScope, /\.[A-Za-z0-9_-]+[^{}]*\{[^{}]*\}/g)
  check(
    'CSS 类规则',
    cssRules >= MIN_CSS_RULES,
    `≥ ${MIN_CSS_RULES} 条（.class{{…}}）`,
    `${cssRules} 条${cssText === '' ? '（未单独提取到样式文本，按整份产物统计）' : ''}`,
    '没有真实 CSS 规则，说明样式表内容没进产物',
  )

  const cssTokens = countMatches(cssScope, /var\(--/g)
  check(
    'CSS 主题令牌',
    cssTokens >= MIN_CSS_TOKENS,
    `≥ ${MIN_CSS_TOKENS} 次 var(--…)`,
    `${cssTokens} 次`,
    'CSS 文本里没有足够的主题令牌引用，可能为空或被替换成占位串',
  )

  const apiCount = countMatches(source, /email-api/g)
  check(
    '邮箱 API 调用痕迹',
    apiCount > 0,
    'email-api 至少出现 1 次',
    `${apiCount} 次`,
    '客户端没有引用 /email-api 前缀，面板发出的请求不会到达宿主路由',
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
