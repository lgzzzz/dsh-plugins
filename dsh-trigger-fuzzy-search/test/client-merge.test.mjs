/**
 * 浏览器半部的合并规则：直出结果在前、宽松补充在后、去重、描述命中、内联过滤、分区标题清理。
 */
import assert from 'node:assert/strict'
import { mergeCandidates } from '../src/client.ts'

const candidate = (name, extra = {}) => ({ name, ...extra })

// ---- 直出结果在前，补充结果按得分追加 ----

{
  const direct = [candidate('compact')]
  const pool = [
    candidate('compact', { description: 'Not used: duplicate of the direct row' }),
    candidate('stats-ttft', { description: 'Show the average time to first token', section: 'Commands' }),
    candidate('unrelated'),
  ]
  const merged = mergeCandidates(direct, pool, 'stft', 'leading', true)
  assert.deepEqual(merged.map(item => item.name), ['compact', 'stats-ttft'], '去重后追加宽松命中')
  assert.equal(merged[0], direct[0], '直出结果原样保留在前')
  assert.equal('section' in merged[1], false, '需要分组标题时补进来的行去掉分区')
}

// ---- 描述参与（只收连续子串） ----

{
  const pool = [
    candidate('alpha', { description: 'Manage the fragile behaviour of a session' }),
    candidate('beta', { description: 'f r a g i l e scattered letters' }),
  ]
  const merged = mergeCandidates([], pool, 'fragile', 'leading', true)
  assert.deepEqual(merged.map(item => item.name), ['alpha'], '描述里的连续子串命中，散落的子序列不算')
}

// ---- 多词：每个词都要命中 ----

{
  const pool = [
    candidate('alpha', { description: 'Compress the current context' }),
    candidate('beta', { description: 'Compress only' }),
  ]
  const merged = mergeCandidates([], pool, 'compress context', 'leading', true)
  assert.deepEqual(merged.map(item => item.name), ['alpha'], '有一个词没命中就不算')
}

// ---- 内联位置过滤需要参数的命令行 ----

{
  const pool = [candidate('export', { hint: '格式' }), candidate('compact')]
  assert.deepEqual(mergeCandidates([], pool, 'exp', 'inline', true), [], '内联位置不补需要参数的命令')
  assert.deepEqual(
    mergeCandidates([], pool, 'exp', 'leading', true).map(item => item.name),
    ['export'],
    '开头位置允许参数命令',
  )
}

// ---- 源没有自己的标题行时保留分区 ----

{
  const pool = [candidate('my-plugin', { section: 'Plugins', description: 'Plugin manager' })]
  const merged = mergeCandidates([], pool, 'myplg', 'leading', false)
  assert.equal(merged[0]?.section, 'Plugins', '分区标题原样保留')
}

// ---- 补充条数上限 ----

{
  const pool = Array.from({ length: 20 }, (_, index) => candidate(`compact-${index}`))
  const merged = mergeCandidates([], pool, 'cpt', 'leading', true)
  assert.equal(merged.length, 12, '每次击键最多补 12 条')
}

// ---- 空查询不走合并 ----

{
  const direct = [candidate('compact')]
  assert.equal(mergeCandidates(direct, [candidate('extra')], '   ', 'leading', true), direct, '空查询原样返回')
}
