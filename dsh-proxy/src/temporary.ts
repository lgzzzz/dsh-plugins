/**
 * 临时分流规则：最多一条、排在永久规则之前、按绝对到期时间自动失效。
 *
 * 本模块只放类型与纯函数 —— 存储、定时器和内核应用都在 `store.ts` / `service.ts`；
 * 这里的判定与视图不依赖宿主，测试可以直接 import。
 */

import { randomBytes } from 'node:crypto'
import type { Match, Routing, Rule } from './ir.ts'

/** 临时规则有效秒数的下界：1 秒。 */
export const TEMPORARY_RULE_TTL_MIN_SECONDS = 1

/** 临时规则有效秒数的上界：7 天（604800 秒）。 */
export const TEMPORARY_RULE_TTL_MAX_SECONDS = 604800

/** 存储域里的表名与唯一记录的主键。 */
export const TEMPORARY_RULE_TABLE = 'temporary_rule'
export const TEMPORARY_RULE_KEY = 'active'

/** 落盘的一条临时规则；`expiresAt` 是绝对到期时刻（毫秒时间戳）。 */
export interface TemporaryRuleRecord {
  id: string
  /** 给人看的名字；省略时由服务按出口生成 `临时 → …`。 */
  name?: string
  match: Match
  out: string
  createdAt: number
  expiresAt: number
}

/** 对外展示的临时规则视图。 */
export interface TemporaryRuleView extends TemporaryRuleRecord {
  /** 出口的展示名：节点出口显示节点名字，内置出口就是出口名本身。 */
  outLabel: string
  /** 距到期的剩余秒数：向上取整，不小于 0。 */
  expiresInSeconds: number
}

/**
 * 这条记录此刻是否仍在有效期内。到期时刻取等号即视为过期：过期记录永远不算生效，
 * 不依赖定时器有没有来得及触发。
 * @param record - 持久化记录；`null` / `undefined` 表示没有。
 * @param now - 当前时刻（毫秒时间戳）。
 */
export function isTemporaryRuleActive(record: TemporaryRuleRecord | null | undefined, now = Date.now()): boolean {
  if (record === null || record === undefined) return false
  if (!Number.isFinite(record.expiresAt)) return false
  return record.expiresAt > now
}

/**
 * 有效秒数是否合法：必须是 1..604800 的整数（秒）。
 * @param value - 请求里的原样值。
 */
export function isValidTemporaryRuleTtl(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= TEMPORARY_RULE_TTL_MIN_SECONDS
    && value <= TEMPORARY_RULE_TTL_MAX_SECONDS
  )
}

/**
 * 把落盘记录变成一条可编译的规则；临时规则恒为启用，不写 `enabled`。
 * @param record - 临时规则记录。
 */
export function temporaryRuleToRule(record: TemporaryRuleRecord): Rule {
  const rule: Rule = { id: record.id, match: record.match, out: record.out }
  if (record.name !== undefined) rule.name = record.name
  return rule
}

/**
 * 生效规则集 = 尚未到期的临时规则（若有）排在全部永久规则之前。
 * 不修改入参。
 * @param routing - 永久规则集。
 * @param temporary - 当前落盘的临时规则；`null` 表示没有。
 * @param now - 当前时刻（毫秒时间戳）。
 */
export function effectiveRouting(
  routing: Routing,
  temporary: TemporaryRuleRecord | null | undefined,
  now = Date.now(),
): Routing {
  if (temporary === null || temporary === undefined || !isTemporaryRuleActive(temporary, now)) return routing
  return { default: routing.default, rules: [temporaryRuleToRule(temporary), ...routing.rules] }
}

/**
 * 生成临时规则的默认名字：`临时 → 代理/直连/拦截`。
 *
 * 默认名字只按出口类别取名，不内嵌节点名字：节点名字可能过期，`proxy` 与任意节点出口都叫
 * 「代理」、`direct` 叫「直连」、`block` 叫「拦截」。用户显式给的 `name` 不经过这里。
 * @param out - 出口名。
 */
export function defaultTemporaryRuleName(out: string): string {
  const target = out === 'direct' ? '直连' : out === 'block' ? '拦截' : '代理'
  return `临时 → ${target}`
}

/**
 * 生成一条格式合法、且不与现有 id 冲突的临时规则 id。
 * 形如 `tmp-3f9a1c2b4d5e`：小写字母数字，以字母开头，16 字符，满足规则 id 的约束。
 * @param existingIds - 已占用的规则 id（永久规则与旧临时规则）。
 */
export function generateTemporaryRuleId(existingIds: Iterable<string> = []): string {
  const taken = new Set(existingIds)
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const id = `tmp-${randomBytes(6).toString('hex')}`
    if (!taken.has(id)) return id
  }
  // 随机空间几乎不可能耗尽：用时间戳兜底，仍保证格式合法且避开已占用的 id。
  let fallback = `tmp-${Date.now().toString(36)}`
  while (taken.has(fallback)) fallback += 'x'
  return fallback
}

/**
 * 临时规则的对外视图。
 * @param record - 临时规则记录。
 * @param options - `labels` 出口展示名表；`now` 计算剩余秒数的时刻。
 */
export function temporaryRuleView(
  record: TemporaryRuleRecord,
  options: { labels?: Record<string, string>; now?: number } = {},
): TemporaryRuleView {
  const now = options.now ?? Date.now()
  const labels = options.labels ?? {}
  const view: TemporaryRuleView = {
    id: record.id,
    ...(record.name === undefined ? {} : { name: record.name }),
    match: record.match,
    out: record.out,
    outLabel: labels[record.out] ?? record.out,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    expiresInSeconds: Math.max(0, Math.ceil((record.expiresAt - now) / 1000)),
  }
  return view
}
