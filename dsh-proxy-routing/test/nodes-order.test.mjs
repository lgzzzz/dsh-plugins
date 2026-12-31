/**
 * 节点按延迟排序：可用有延迟在前、失败与未测垫后，同组保持库存相对顺序。
 */

import { sortNodesByLatency } from '../src/ui/latency-order.ts'
import { check, checkEqual, finish } from './helpers.mjs'

console.log('latency-order: 分组排序与稳定性')

const nodes = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
  { id: 'c', name: 'C' },
  { id: 'd', name: 'D' },
  { id: 'e', name: 'E' },
  { id: 'f', name: 'F' },
  { id: 'g', name: 'G' },
]

const results = [
  { nodeId: 'a', tag: 'a', name: 'A', ok: true, ms: 120 },
  { nodeId: 'b', tag: 'b', name: 'B', ok: false, error: '超时' },
  { nodeId: 'c', tag: 'c', name: 'C', ok: true, ms: 40 },
  { nodeId: 'e', tag: 'e', name: 'E', ok: true, ms: 40 },
  { nodeId: 'f', tag: 'f', name: 'F', ok: true },
  { nodeId: 'g', tag: 'g', name: 'G', ok: false, error: '连接失败' },
]

const nodesBefore = JSON.stringify(nodes)
const resultsBefore = JSON.stringify(results)
const sorted = sortNodesByLatency(nodes, results)

checkEqual(
  sorted.map((node) => node.id),
  ['c', 'e', 'a', 'f', 'b', 'g', 'd'],
  '可用按 ms 升序在前（相同 ms 保持库存顺序），其次可用无 ms、失败、无结果',
)
check(sorted[0] === nodes[2], '返回的是原节点对象引用')
check(sorted !== nodes, '返回新数组')
checkEqual(JSON.stringify(nodes), nodesBefore, '不修改节点入参数组')
checkEqual(JSON.stringify(results), resultsBefore, '不修改结果入参数组')

checkEqual(
  sortNodesByLatency(nodes, []).map((node) => node.id),
  nodes.map((node) => node.id),
  '没有任何结果时保持库存顺序',
)

checkEqual(
  sortNodesByLatency(
    [{ id: 'x' }, { id: 'y' }, { id: 'z' }],
    [
      { nodeId: 'x', tag: 'x', name: 'X', ok: false, ms: 1 },
      { nodeId: 'y', tag: 'y', name: 'Y', ok: true },
      { nodeId: 'z', tag: 'z', name: 'Z', ok: true, ms: 0 },
    ],
  ).map((node) => node.id),
  ['z', 'y', 'x'],
  'ms 为 0 仍参与数值排序；可用无 ms 排在失败节点之前，失败即使带 ms 也不提前',
)

checkEqual(
  sortNodesByLatency(
    [{ id: 'first' }, { id: 'second' }, { id: 'third' }],
    [
      { nodeId: 'second', tag: 'second', name: 'S', ok: true, ms: 10 },
      { nodeId: 'unknown', tag: 'unknown', name: 'U', ok: true, ms: 1 },
    ],
  ).map((node) => node.id),
  ['second', 'first', 'third'],
  '库存外节点的结果被忽略，未测节点保持相对顺序',
)

checkEqual(
  sortNodesByLatency([], results),
  [],
  '空节点列表返回空数组',
)

finish('节点按延迟排序')
