/**
 * 宽松匹配核心：折叠、分层打分、描述只收子串、宽松缩写能从中段起跳。
 */
import assert from 'node:assert/strict'
import {
  foldText, fuzzyFieldScore, looseScore, queryTerms, scoreFields, SUBSTRING_ONLY,
} from '../src/search.ts'

// ---- 折叠 ----

assert.equal(foldText('Łódź'), 'lodz', '带笔画的字母归一成基字母')
assert.equal(foldText('ＷＥＢ'), 'web', '全角字母归一成半角')
assert.equal(foldText('Café'), 'cafe', '变音符号被去掉')
assert.equal(foldText('DeepSeek'), 'deepseek', '大小写不敏感')

// ---- 切词 ----

assert.deepEqual(queryTerms('  DeepSeek   Chat '), ['deepseek', 'chat'], '按空白切词并折叠')
assert.deepEqual(queryTerms('压缩 上下文'), ['压缩', '上下文'], '中文按用户输入的空白切')
assert.deepEqual(queryTerms('   '), [], '只有空白时没有词')

// ---- 分层 ----

assert.equal(fuzzyFieldScore('compact', 'compact'), 1000, '整词最高')
assert.equal(fuzzyFieldScore('compact', 'com'), 900, '前缀其次')
assert.ok((fuzzyFieldScore('compact', 'pact') ?? 0) < 900, '子串低于前缀')
assert.ok((fuzzyFieldScore('compact', 'cmp') ?? 0) < 800, '子序列低于子串')

// ---- 宽松缩写：上游要求词首，这里任意位置起跳 ----

assert.ok(fuzzyFieldScore('workspace-quick-switch', 'aceq') !== undefined, '可以从词中间起跳')
assert.equal(looseScore('stats-ttft', 'stfft'), undefined, '字段里没有第二个 f 时仍然不命中')
assert.ok(looseScore('stats-ttft', 'stft') !== undefined, '单字母缩写命中')
assert.ok(looseScore('session-search', 'ssrch') !== undefined, '跳字母子序列命中')
assert.ok(
  (looseScore('docs/stats-ttft.ts', 'stft') ?? 0) > (looseScore('xstatsx/xxttftx', 'stft') ?? 99),
  '越紧凑的对齐得分越高',
)

// ---- 描述只收连续子串 ----

assert.equal(
  scoreFields({ fuzzy: ['other'], substring: ['Manage the fragile behaviour'] }, ['fragile']),
  SUBSTRING_ONLY,
  '描述里的连续子串命中',
)
assert.equal(
  scoreFields({ fuzzy: ['other'], substring: ['Manage the fragile behaviour'] }, ['fgl']),
  undefined,
  '描述不参与子序列匹配',
)
assert.equal(scoreFields({ fuzzy: ['alpha'], substring: ['first thing'] }, ['alpha', 'first']), 1100, '多个词都要命中')
assert.equal(scoreFields({ fuzzy: ['alpha'], substring: ['first thing'] }, ['alpha', 'missing']), undefined, '有一个词没命中就不算')
assert.equal(scoreFields({ fuzzy: ['alpha'] }, []), 0, '空查询得分为 0')
