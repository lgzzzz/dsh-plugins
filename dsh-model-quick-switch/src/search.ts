/**
 * 快捷菜单的搜索：查询词状态（`QueryStore`）与模糊匹配规则。
 *
 * 菜单打开时标题位置就是一个输入框（见 `components.tsx`），用户直接打字：
 * 查询词按空白切成若干**词**，每个词都要在某一行的某个字段里命中，这一行才留下；
 * 一行都没命中时菜单显示「没有匹配」。匹配是**子序列**级别的模糊匹配 —— 先认整词、前缀、
 * 子串，再退到「按顺序出现、允许中间跳过字符」，所以 `dsk` 也能找到 `DeepSeek Chat`。
 *
 * 中英文走同一套规则，不做拼音转换：中文查询直接匹配中文标题（左侧栏入口的名字、快捷操作
 * 的名字），英文查询匹配面板 id / 模型 id / provider / 角标 —— 这些英文也都已经在行的字段里
 * （入口行的副标题是面板 id，模型行的副标题与 `key` 带 provider 与模型 id）。大小写不敏感，
 * 全角空格按普通空白处理。
 *
 * 过滤**不改候选顺序**：菜单的分组（快捷操作 → 左侧栏入口 → 模型）比相关度排序更有用，
 * 过滤只做「留下谁」，选中行由调用方重置到第一行。
 *
 * 本文件不 import React、不碰 DOM，也不读任何上游服务，测试可以直接驱动。
 */
import type { PaletteRow } from './palette.ts'

/**
 * 把查询词归一化：去掉首尾空白、压掉连续空白、转小写。
 *
 * 全角空格（`\u3000`）在中文输入法里很常见，一并按空白处理。
 * @param raw - 输入框里的原文。
 * @returns 归一化后的查询词；只有空白时是空串。
 */
export function normalizeQuery(raw: string): string {
  return raw.toLowerCase().replace(/[\s\u3000]+/g, ' ').trim()
}

/**
 * 把查询词切成若干词：每个词都必须命中同一行的某个字段。
 *
 * 中文查询通常只有一个词（中文不靠空格分词）；英文可以写 `deepseek chat` 这样两个词。
 * @param query - 输入框里的原文。
 * @returns 非空词列表；查询词为空或只有空白时是空数组。
 */
export function queryTerms(query: string): string[] {
  const normalized = normalizeQuery(query)
  return normalized === '' ? [] : normalized.split(' ')
}

/** 某个下标是否是一段词的起点（字段开头或前面不是英文字母 / 数字）。 */
function isWordStart(field: string, index: number): boolean {
  if (index <= 0) return true
  return !/[a-z0-9]/.test(field[index - 1] as string)
}

/**
 * 子序列匹配的得分：查询词的每个字符按顺序出现在字段里（允许跳过字符）。
 *
 * 连续命中的片段越长、起点越靠前、跳过的字符越少，得分越高。这是命中排序用的次要信息
 * 目前只用来区分「命中」与「没命中」（得分 ≥ 0 即命中），调用方保持原顺序。
 * @param field - 归一化后的字段。
 * @param term - 归一化后的查询词（非空）。
 * @returns 得分；不匹配时 -1。
 */
export function subsequenceScore(field: string, term: string): number {
  let from = 0
  let first = -1
  let previous = -2
  let gaps = 0
  let run = 0
  let longest = 0
  for (let index = 0; index < term.length; index += 1) {
    const at = field.indexOf(term[index] as string, from)
    if (at < 0) return -1
    if (first < 0) first = at
    else if (at !== previous + 1) gaps += at - previous - 1
    run = at === previous + 1 ? run + 1 : 1
    longest = Math.max(longest, run)
    previous = at
    from = at + 1
  }
  const score = 400 + longest * 20 - gaps * 4 - Math.min(first, 200) * 2
  return Math.max(1, score)
}

/**
 * 一个字段与一个查询词的匹配得分。
 *
 * 优先级：整字段相等 → 前缀 → 子串（越靠前越好，词首再加分）→ 子序列。
 * @param field - 归一化后的字段。
 * @param term - 归一化后的查询词（非空）。
 * @returns 得分；不匹配时 -1。
 */
export function matchScore(field: string, term: string): number {
  if (field === term) return 1000 + Math.min(term.length, 40)
  const at = field.indexOf(term)
  if (at === 0) return 900 + Math.min(term.length, 40)
  if (at > 0) {
    return 800 - Math.min(at, 200) + (isWordStart(field, at) ? 60 : 0) + Math.min(term.length, 40)
  }
  return subsequenceScore(field, term)
}

/**
 * 一行里参与匹配的字段：标题、副标题、稳定 key 与角标。
 *
 * 稳定 key 也参与匹配是故意的：入口行是 `panel:<id>`、快捷操作行是 `action:worktree`、
 * 模型行是 `[provider, model, effort]` 的 JSON —— 用户输入的英文面板名 / 模型 id / provider
 * 本来就在这里，不必为每一行再单独维护一份搜索别名。
 * @param row - 菜单行。
 * @returns 归一化后的字段列表。
 */
export function searchFields(row: PaletteRow): string[] {
  const fields = [row.title, row.subtitle, row.key, ...(row.badges ?? [])]
  return fields.map((field) => normalizeQuery(field))
}

/**
 * 一行对一组查询词的得分：每个词取它在某个字段里的最高分，全部命中才算命中。
 * @param row - 菜单行。
 * @param terms - 归一化后的查询词，非空。
 * @returns 得分；有任意一个词没命中时 -1。
 */
export function rowScore(row: PaletteRow, terms: readonly string[]): number {
  if (terms.length === 0) return 0
  const fields = searchFields(row)
  let total = 0
  for (const term of terms) {
    let best = -1
    for (const field of fields) {
      const score = matchScore(field, term)
      if (score > best) best = score
    }
    if (best < 0) return -1
    total += best
  }
  return total
}

/**
 * 按查询词过滤菜单行，**保持原顺序**。
 *
 * 查询词为空（或只有空白）时原样返回同一个数组，调用方可以据此跳过重投影。
 * @param rows - 全部候选。
 * @param query - 输入框里的原文。
 * @returns 命中的行；没有查询词时是原数组。
 */
export function filterRows(rows: readonly PaletteRow[], query: string): readonly PaletteRow[] {
  const terms = queryTerms(query)
  if (terms.length === 0) return rows
  return rows.filter((row) => rowScore(row, terms) >= 0)
}

/** 菜单标题位置那个输入框的状态。 */
export interface QueryStore {
  /** 当前查询词（输入框里原样的文本）。 */
  getSnapshot(): string
  subscribe(listener: () => void): () => void
  /** 换成新的查询词；与当前值相同时不通知。 */
  set(text: string): void
  /** 清空查询词（打开 / 关闭菜单、进入下一步、按 `Esc` 清除筛选）。 */
  clear(): void
}

/** `Esc` 在浮层里的去向。 */
export type EscapeAction = 'clear-filter' | 'back' | 'close'

/**
 * `Esc` 该做什么：有筛选词时先清筛选（浮层不关），否则退回上一步或关闭浮层。
 *
 * 顺序是固定的 —— 才能保证「按一次清筛选、再按一次退出」不会因为所处步骤不同而跳步；
 * 组字过程中的 `Esc` 归输入法（`paletteAction` 已经把 `isComposing` 的按键放行）。
 * @param query - 输入框里的原文。
 * @param options - `canBack` 为 true 表示当前有「上一步」可退（思考等级 → 模型列表）。
 * @returns 清筛选 / 退回 / 关闭。
 */
export function escapeAction(query: string, options: { readonly canBack?: boolean } = {}): EscapeAction {
  if (normalizeQuery(query) !== '') return 'clear-filter'
  return options.canBack === true ? 'back' : 'close'
}

/**
 * 造一个查询词存储：内容就是一个字符串，变化时同步通知订阅者。
 *
 * 与浮层 store 不同，这里不做微任务批处理：一次按键就应当立刻重投影，晚了反而会让
 * 输入与列表错开一拍。
 * @param initial - 初始查询词，默认空。
 * @returns 查询词存储。
 */
export function createQueryStore(initial = ''): QueryStore {
  let text = initial
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => text,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      if (next === text) return
      text = next
      notify()
    },
    clear() {
      if (text === '') return
      text = ''
      notify()
    },
  }
}
