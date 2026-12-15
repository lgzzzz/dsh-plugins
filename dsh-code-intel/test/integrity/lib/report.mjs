/**
 * 极简检查结果模型：不依赖第三方包，供 CLI 与 node:test 共用。
 *
 * check.run 可以：
 *   - 返回字符串/undefined → pass；
 *   - 抛出 Error → fail；
 *   - 返回 { status: 'skip'|'pending'|'blocked', reason } 表示不适用/待实现/环境阻塞。
 */

/** 构造 pass 结果。 */
export function pass(detail = '') {
  return { status: 'pass', detail }
}

/** 跳过（例如尚未构建产物）。 */
export function skip(reason) {
  return { status: 'skip', reason }
}

/** 待实现（实现尚未完成时，避免把脚手架误报为回归）。 */
export function pending(reason) {
  return { status: 'pending', reason }
}

/** 环境阻塞（例如 rust-analyzer 组件缺失）。 */
export function blocked(reason) {
  return { status: 'blocked', reason }
}

/** 定义一个检查条目。 */
export function defineCheck({ id, group, title, run }) {
  if (typeof id !== 'string' || id === '') throw new Error('check id required')
  if (typeof group !== 'string' || group === '') throw new Error(`check ${id}: group required`)
  if (typeof title !== 'string' || title === '') throw new Error(`check ${id}: title required`)
  if (typeof run !== 'function') throw new Error(`check ${id}: run must be a function`)
  return { id, group, title, run }
}

/** 运行一个检查并统一结果形状；异常归一为 fail。 */
export async function runCheck(check, context) {
  try {
    const result = await check.run(context)
    if (result === undefined || result === null) return { ...check, status: 'pass', detail: '' }
    if (typeof result === 'string') return { ...check, status: 'pass', detail: result }
    if (typeof result === 'object' && typeof result.status === 'string') {
      if (result.status === 'pass') return { ...check, status: 'pass', detail: result.detail ?? '' }
      return { ...check, ...result }
    }
    return { ...check, status: 'pass', detail: String(result) }
  } catch (error) {
    return {
      ...check,
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }
  }
}

/** 断言辅助：失败信息直接带出期望/实际。 */
export function expect(condition, message) {
  if (!condition) throw new Error(message)
}

/** 断言字符串包含；失败时列出实际值的前 200 字符。 */
export function expectIncludes(haystack, needle, label) {
  if (typeof haystack !== 'string' || !haystack.includes(needle)) {
    const preview = typeof haystack === 'string' ? haystack.slice(0, 200).replace(/\n/g, '\\n') : String(haystack)
    throw new Error(`${label}: expected to include ${JSON.stringify(needle)}; actual=${preview}`)
  }
}

/** 把单条结果排版成一行。 */
export function formatLine(result) {
  const label = result.status.toUpperCase().padEnd(7)
  const tail = result.status === 'pass'
    ? (result.detail ? ` — ${result.detail}` : '')
    : ` — ${result.reason ?? result.detail ?? ''}`
  return `[${label}] ${result.id} ${result.title}${tail}`
}
