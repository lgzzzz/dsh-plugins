/**
 * dsh-token-usage-and-cost 测试的共享装置：断言、失败计数、包根路径。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 pnpm test）。
 * 依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** 本插件的包根目录（测试文件在 test/ 下，所以是上一级）。 */
export const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0

/** 已失败的断言数。 */
export function failureCount() {
  return failures
}

export function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}

/** 按 12 位小数归一浮点数：费用是逐笔累加出来的小数，字面量与计算值可能差 1 ulp。 */
function normalizeNumbers(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) =>
    typeof item === 'number' && !Number.isInteger(item) ? Number(item.toFixed(12)) : item))
}

/**
 * 比较两份日合计：字段与 Token 数逐位相等，费用按 12 位小数归一后再比。
 * @param label - 断言名。
 * @param actual - 实际值。
 * @param expected - 期望值。
 */
export function checkUsage(label, actual, expected) {
  check(label, normalizeNumbers(actual), normalizeNumbers(expected))
}

export function checkTrue(label, actual) {
  const ok = actual === true
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 true,实得 ${JSON.stringify(actual)}`}`)
}

/** 收集 console.warn 的输出，跑完恢复原函数。 */
export function captureWarnings(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    run()
  } finally {
    console.warn = original
  }
  return warnings
}

/** 打印本文件的结论并设置退出码。每个测试文件末尾调用一次。 */
export function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}
