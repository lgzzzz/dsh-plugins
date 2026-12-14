/**
 * `@` 文件排序：同名目录优先、文件名内紧凑对齐优先于路径散落命中、隐藏条目过滤、上限与取消。
 */
import assert from 'node:assert/strict'
import { rankFileEntries } from '../src/file-rank.ts'

const entry = (path, kind = 'file') => ({ path, kind })

// ---- 文件名紧凑对齐优先于路径散落 ----

{
  const entries = [
    entry('docs/components/compact.md'),
    entry('compact/main.ts'),
    entry('src/other.ts'),
  ]
  const ranked = rankFileEntries(entries, 'cmp', 10)
  assert.equal(ranked[0]?.path, 'docs/components/compact.md', '文件名里的紧凑对齐排在路径散落命中前')
  assert.deepEqual(ranked.map(item => item.path), ['docs/components/compact.md', 'compact/main.ts'], '不匹配的条目被丢掉')
}

// ---- 分层：整名 > 前缀 > 名内子串 > 路径子串 ----

{
  const entries = [
    entry('a/zzz-compact.ts'),
    entry('compact-x/main.ts'),
    entry('compact.ts'),
  ]
  const ranked = rankFileEntries(entries, 'compact', 10)
  assert.deepEqual(
    ranked.map(item => item.path),
    ['compact.ts', 'a/zzz-compact.ts', 'compact-x/main.ts'],
    '整名、前缀、名内子串依次靠前',
  )
}

// ---- 目录优先 ----

{
  const ranked = rankFileEntries([entry('components'), entry('components/index.ts')], 'components', 10)
  assert.equal(ranked[0]?.path, 'components', '同名目录排在文件前')
}

// ---- 隐藏条目 ----

{
  const hidden = [entry('.git/config'), entry('src/config.ts')]
  assert.deepEqual(rankFileEntries(hidden, 'config', 10).map(item => item.path), ['src/config.ts'], '不搜隐藏路径')
  assert.ok(
    rankFileEntries(hidden, '.git', 10).some(item => item.path === '.git/config'),
    '查询自己以点开头时允许命中隐藏路径',
  )
}

// ---- 多词与上限 ----

{
  const entries = [entry('src/fuzzy/search.ts'), entry('src/fuzzy/other.ts')]
  assert.deepEqual(rankFileEntries(entries, 'fuzzy search', 10).map(item => item.path), ['src/fuzzy/search.ts'], '每个词都要命中')
  const many = Array.from({ length: 30 }, (_, index) => entry(`dir-${index}/target.ts`))
  assert.equal(rankFileEntries(many, 'target', 7).length, 7, '按 maxResults 截断')
}

// ---- 取消 ----

{
  const controller = new AbortController()
  controller.abort()
  const many = Array.from({ length: 900 }, (_, index) => entry(`dir-${index}/target.ts`))
  assert.deepEqual(rankFileEntries(many, 'target', 10, controller.signal), [], '取消后提前返回空数组')
}
