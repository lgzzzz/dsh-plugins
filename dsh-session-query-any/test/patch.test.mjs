/**
 * 补丁文本改写的单元测试：四态、锚点次数、结构校验、旧版升级与幂等。
 *
 *   node test/patch.test.mjs
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { MARKER, patchBundleText, validatePatchedText } from '../src/patch.ts'
import { UPSTREAM, legacyText } from './fixture.mjs'

/** 计数辅助：文本里某个固定标记出现几次。 */
function count(text, needle) {
  return text.split(needle).length - 1
}

/** 把 fixture 里第二处 cwd 子句的收尾改坏，模拟「只改了一半」的上游漂移。 */
function oneClauseDrifted() {
  const clause = '\t}, {\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t}]'
  const first = UPSTREAM.indexOf(clause)
  const second = UPSTREAM.indexOf(clause, first + 1)
  return UPSTREAM.slice(0, second) + clause.replace('}]', '} ]') + UPSTREAM.slice(second + clause.length)
}

test('改写全部锚点并留下五个版本标记', () => {
  const result = patchBundleText(UPSTREAM)
  assert.equal(result.status, 'patched')
  const text = result.text
  assert.equal(count(text, `/*${MARKER}*/`), 5)
  assert.ok(!/kind: "cwd"/.test(text), 'cwd 过滤子句已全部删除')
  assert.ok(!/cwd === void 0/.test(text), 'cwd 守卫已全部删除')
  assert.ok(text.includes('function headerAuthorized(header, caller) {\n\treturn true;'))
  assert.ok(text.includes('across every workspace'), '工具描述已改')
  assert.ok(text.includes('cover every workspace'), '提示词已改')
  assert.equal(validatePatchedText(text), undefined)
  assert.deepEqual(result.applied, [
    'search-cwd-filter',
    'authorize-cwd-clause',
    'header-cwd-equality',
    'target-cwd-guard',
    'ids-cwd-guard',
    'search-cwd-guard',
    'tool-description',
    'prompt-text',
  ])
})

test('出现第三处 cwd 子句时整体放弃，避免过度删除', () => {
  const twoClauses = UPSTREAM.replace(
    '\t}], signal))).length !== 1) throw serviceBoundary.unauthorizedTarget();',
    '\t}], signal))).length !== 1) throw serviceBoundary.unauthorizedTarget();\n'
    + '\tconst others = await serviceBoundary.call(ctx, signal, "x", () => ctx.sessionQuery.filterSessions([{\n'
    + '\t\tkind: "id",\n\t\tvalues: [other]\n\t}, {\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t}], signal));',
  )
  const result = patchBundleText(twoClauses)
  assert.equal(result.status, 'missing', '第三处 cwd 子句超过预期，应整份放弃')
  assert.match(result.issue, /authorize-cwd-clause/)
})

test('只改坏两处 cwd 子句中的一处时整体放弃，不写半套补丁', () => {
  const result = patchBundleText(oneClauseDrifted())
  assert.equal(result.status, 'missing')
  assert.equal(result.text, undefined)
  assert.match(result.issue, /authorize-cwd-clause 命中 1 处，应为 2 处/)
})

test('缺必选锚点时整体放弃，不返回半套补丁', () => {
  const withoutSearch = UPSTREAM.replace(/\tsessionFilters\.push\(\{[\s\S]*?\}\);/, '')
  const result = patchBundleText(withoutSearch)
  assert.equal(result.status, 'missing')
  assert.equal(result.text, undefined)
  assert.match(result.issue, /search-cwd-filter/)
})

test('可选锚点缺失仍可打补丁', () => {
  const withoutCopy = UPSTREAM.replace('Search prior sessions in the caller workspace', 'Search prior sessions')
  const result = patchBundleText(withoutCopy)
  assert.equal(result.status, 'patched')
  assert.ok(!result.applied.includes('tool-description'))
  assert.ok(result.applied.includes('prompt-text'))
})

test('已打过当前版本补丁时幂等返回 already', () => {
  const first = patchBundleText(UPSTREAM)
  assert.equal(first.status, 'patched')
  assert.equal(patchBundleText(first.text).status, 'already')
})

test('标记存在但结构被改坏时返回 invalid，不假装已完成', () => {
  const first = patchBundleText(UPSTREAM)
  const broken = first.text.replace('return true;', 'return false;')
  const result = patchBundleText(broken)
  assert.equal(result.status, 'invalid')
  assert.match(result.issue, /headerAuthorized/)
})

test('旧版无版本标记的补丁可升级到当前版本并补上三处守卫', () => {
  const legacy = legacyText()
  assert.equal(count(legacy, '/*dsh-session-query-any*/'), 2)
  const result = patchBundleText(legacy)
  assert.equal(result.status, 'patched')
  assert.equal(result.legacyUpgraded, true)
  assert.equal(count(result.text, `/*${MARKER}*/`), 5)
  assert.ok(!/cwd === void 0/.test(result.text))
  assert.ok(!/kind: "cwd"/.test(result.text))
  assert.equal(validatePatchedText(result.text), undefined)
  assert.equal(result.original, UPSTREAM, '旧版补丁可反向还原出通过回放校验的干净原文')
})
