/**
 * `@` 会话排序：工作目录亲和优先、标题宽松匹配、会话 id 只收子串、上限。
 */
import assert from 'node:assert/strict'
import { rankSessionCandidates } from '../src/session-rank.ts'

const session = (id, label, cwd, displayTitle = label) => ({
  record: { header: { id, cwd, createdAt: 1 } },
  label,
  displayTitle,
})

const targetCwd = '/work/current'

// ---- 标题宽松匹配：缩写可以从任意位置起跳 ----

{
  const items = [
    session('sess-a', 'Input trigger menu', '/work/current'),
    session('sess-b', '会话搜索', '/work/other'),
  ]
  const ranked = rankSessionCandidates(items, 'npu', targetCwd, 10)
  assert.deepEqual(ranked.map(item => item.sessionId), ['sess-a'], '标题里的跳字母缩写命中（上游要求词首，这里不需要）')
}

// ---- 会话 id 只收连续子串 ----

{
  const items = [session('sess-xyz', 'sess-xyz', '/work/current')]
  assert.deepEqual(rankSessionCandidates(items, 'sxyz', targetCwd, 10), [], 'id 在标题等于自身时不参与宽松匹配')
  assert.deepEqual(
    rankSessionCandidates(items, 'ss-x', targetCwd, 10).map(item => item.sessionId),
    ['sess-xyz'],
    'id 仍然按连续子串命中',
  )
}

// ---- 工作目录亲和优先于相关度 ----

{
  const items = [
    session('sess-other', 'alpha target', '/work/other'),
    session('sess-same', 'target alpha', '/work/current'),
  ]
  const ranked = rankSessionCandidates(items, 'target', targetCwd, 10)
  assert.deepEqual(ranked.map(item => item.sessionId), ['sess-same', 'sess-other'], '同工作区排前')
  assert.equal(ranked[0]?.sameWorkspace, true, '候选带上同工作区标记')
}

// ---- 投影字段原样带出 ----

{
  const ranked = rankSessionCandidates([session('sess-a', 'Alpha', '/work/current')], 'alpha', targetCwd, 10)
  assert.deepEqual(ranked[0], {
    sessionId: 'sess-a',
    label: 'Alpha',
    displayTitle: 'Alpha',
    cwd: '/work/current',
    sameWorkspace: true,
    createdAt: 1,
  })
  const unknownCwd = rankSessionCandidates([session('sess-b', 'Beta')], 'beta', targetCwd, 10)
  assert.equal(unknownCwd[0]?.sameWorkspace, false, '工作目录未知时不算同工作区')
  assert.equal(unknownCwd[0]?.cwd, undefined, '未知工作目录不写字段')
}

// ---- 上限 ----

{
  const items = Array.from({ length: 30 }, (_, index) => session(`sess-${index}`, `target ${index}`, '/work/current'))
  assert.equal(rankSessionCandidates(items, 'target', targetCwd, 5).length, 5, '按 limit 截断')
}
