/**
 * 节点展示顺序：有可用延迟的排前面，失败与未测节点按库存顺序垫后。
 *
 * 只用于展示排序，不改节点库存、规则出口或任何稳定标识。
 */

import type { LatencyResult } from './api.ts'

/**
 * 按测速结果对节点排序（不修改入参）。
 *
 * 分组顺序：可用且带数字 `ms`（按 `ms` 升序）→ 可用但没有 `ms` → 不可用 → 没有结果；
 * 同组内（含相同 `ms`）保持原库存相对顺序。没有任何结果时原样保持库存顺序。
 * @param nodes - 当前节点库存。
 * @param results - 逐节点测速结果；不属于当前库存的 nodeId 会被忽略。
 * @returns 排序后的新数组。
 */
export function sortNodesByLatency<T extends { id: string }>(
  nodes: readonly T[],
  results: readonly LatencyResult[],
): T[] {
  const byId = new Map<string, LatencyResult>()
  for (const result of results) byId.set(result.nodeId, result)

  const ranked = nodes.map((node, index) => {
    const result = byId.get(node.id)
    if (result === undefined) return { node, group: 3, ms: 0, index }
    if (result.ok) {
      if (typeof result.ms === 'number' && Number.isFinite(result.ms)) {
        return { node, group: 0, ms: result.ms, index }
      }
      return { node, group: 1, ms: 0, index }
    }
    return { node, group: 2, ms: 0, index }
  })

  ranked.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group
    if (a.group === 0 && a.ms !== b.ms) return a.ms - b.ms
    return a.index - b.index
  })
  return ranked.map((entry) => entry.node)
}
