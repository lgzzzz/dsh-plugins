#!/usr/bin/env node
// scripts/check-css.mjs — 构建后静态契约校验器（全仓库共用）
//
// 把插件清单（`contract.json` 优先，其次 `css-contract.json`）逐条对 DSH 安装产物 grep 一遍：
// 依赖的上游 CSS 选择器 / 槽位 / DOM 锚点 / 命令 id / review store 写入口一旦改名或换结构，
// 补丁会在页面上静默失效（选择器落空不报错），这里改为显式失败并写明后果。
//
// 契约默认是「必须命中」(token / pattern)；条目带 `forbid` 时是**反向契约**「必须不命中」，
// 用于钉住「换个地方出现同样的锚点会让选择器撞车」这类退化(命中即失败)。
//
// 用法（在插件目录里跑，清单默认取当前目录）：
//   node ../scripts/check-css.mjs [--manifest <json>] [--dsh-root <path>]
// DSH 包根（`@deepseek-ai/dsh` 安装目录）解析顺序见 scripts/dsh-root.mjs：
//   --dsh-root > $DSH_ROOT > `npm root -g` > 常见全局安装路径
//
// 退出码: 0 = 全部通过(或无法定位 DSH 包根、包内 `node_modules/@deepseek-ai` 不存在时仅告警), `--help` 也走 0;
//         1 = 存在契约缺失; 2 = 配置错误(清单不存在、缺少 checks 数组)

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshRoot } from './dsh-root.mjs'

/** 清单候选文件名：按此顺序取当前目录里第一个存在的（`contract.json` 先于 `css-contract.json`）。 */
const MANIFEST_NAMES = ['contract.json', 'css-contract.json']

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dsh-root') out.dshRoot = argv[++i]
    else if (a === '--manifest') out.manifest = argv[++i]
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

/** 当前目录里的默认清单；都不存在时返回第一个候选名（由调用方报配置错误）。 */
function defaultManifest(cwd) {
  for (const name of MANIFEST_NAMES) {
    const path = join(cwd, name)
    if (existsSync(path)) return path
  }
  return join(cwd, MANIFEST_NAMES[0])
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) {
      if (name === 'node_modules') continue // 跳过包内嵌套依赖
      walk(p, out)
    } else if (/\.(js|mjs|cjs|ts|tsx|css|json)$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

function firstMatch(needle, files) {
  for (const f of files) {
    try {
      const text = readFileSync(f, 'utf8')
      const hit = needle instanceof RegExp ? needle.test(text) : text.includes(needle)
      if (hit) return f
    } catch { /* 不可读则跳过 */ }
  }
  return null
}

const HELP = `check-css: 构建后静态契约校验器
  node scripts/check-css.mjs [--manifest <json>] [--dsh-root <path>]
清单默认取当前目录的 contract.json 或 css-contract.json。
`

function main() {
  const a = parseArgs(process.argv.slice(2))
  if (a.help) { console.log(HELP); process.exit(0) }

  const manifestPath = resolve(a.manifest ?? defaultManifest(process.cwd()))
  if (!existsSync(manifestPath)) { console.error(`[check-css] manifest 不存在: ${manifestPath}`); process.exit(2) }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

  const dshRoot = resolveDshRoot(a.dshRoot)
  if (!dshRoot) {
    console.warn('[check-css] 无法定位 DSH 根目录 — 跳过校验（可通过 --dsh-root 或 $DSH_ROOT 指定）')
    process.exit(0)
  }
  const pkgsRoot = join(dshRoot, 'node_modules', '@deepseek-ai')
  if (!existsSync(pkgsRoot)) {
    console.warn(`[check-css] 包根目录不存在: ${pkgsRoot} — 跳过校验`)
    process.exit(0)
  }

  const cache = new Map()
  const filesFor = (paths) => {
    const key = JSON.stringify(paths)
    if (!cache.has(key)) {
      const dirs = paths.length ? paths.map((p) => join(pkgsRoot, ...p.split('/'))) : [pkgsRoot]
      const files = []
      for (const d of dirs) walk(d, files)
      cache.set(key, files)
    }
    return cache.get(key)
  }

  const checks = manifest.checks
  if (!Array.isArray(checks)) {
    console.error(`[check-css] manifest 缺少 checks 数组: ${manifestPath}`)
    process.exit(2)
  }

  // 逐条校验:任一条规则失败(含正则写错、清单缺 needle)都只记录、不中断,
  // 保证一次运行能覆盖清单里的每一条;全部跑完后在末尾统一列出失效规则。
  let pass = 0
  const failed = []
  for (const c of checks) {
    const { id = '(未命名)', plugin = '(未声明)', token, pattern, forbid, paths = [], hint } = c
    const label = `${plugin}/${id}`
    const shown = forbid !== undefined ? `forbid ${forbid}` : token ?? pattern ?? '(未声明)'
    try {
      if (forbid !== undefined) {
        // 反向契约:命中即失败(例如另一个浮层菜单改用同一 aria-label 文案时,选择器会同时命中它)。
        const hit = firstMatch(new RegExp(forbid, 's'), filesFor(paths))
        if (hit === null) pass++
        else failed.push({ label, shown, hint: hint ?? '契约禁止的 token 出现了', where: hit })
      } else {
        const needle = pattern ? new RegExp(pattern, 's') : token ?? null
        if (needle === null) failed.push({ label, shown, hint: '清单缺少 token 或 pattern' })
        else if (firstMatch(needle, filesFor(paths))) pass++
        else failed.push({ label, shown, hint: hint ?? '契约 token 缺失' })
      }
    } catch (e) {
      failed.push({ label, shown, hint: `规则无法校验: ${e.message}` })
    }
  }

  const total = pass + failed.length
  if (failed.length) {
    console.error(`\n[check-css] 失效规则 ${failed.length}/${total}:`)
    for (const f of failed) {
      console.error(`\u2717  ${f.label}  —  ${f.hint}`)
      console.error(`     needle: ${f.shown}`)
      if (f.where !== undefined) console.error(`     命中于: ${f.where}`)
    }
  }

  console.log(`\n[check-css] ${pass}/${total} 通过${failed.length ? `，${failed.length} 失败` : ''}  (dsh: ${dshRoot})`)
  process.exit(failed.length ? 1 : 0)
}

main()
