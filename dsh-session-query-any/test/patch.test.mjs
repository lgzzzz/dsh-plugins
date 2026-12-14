/**
 * 补丁文本改写的单元测试：三态、四个锚点、幂等与「缺必选锚点不写半套」。
 *
 *   node test/patch.test.mjs
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { MARKER, patchBundleText } from '../src/patch.ts'

/** 与上游 0.3.0-rc.1 编译产物同形的片段（缩进为 tab，字符串用双引号）。 */
const UPSTREAM = [
  'function authorizeTarget(ctx, caller, target, signal) {',
  '\tif (target === caller.id) return;',
  '\tconst cwd = caller.header.cwd;',
  '\tif (cwd === void 0) throw serviceBoundary.unauthorizedTarget();',
  '\tif ((await serviceBoundary.call(ctx, signal, "target authorization", () => ctx.sessionQuery.filterSessions([{',
  '\t\tkind: "id",',
  '\t\tvalues: [target]',
  '\t}, {',
  '\t\tkind: "cwd",',
  '\t\tvalues: [cwd]',
  '\t}], signal))).length !== 1) throw serviceBoundary.unauthorizedTarget();',
  '}',
  'function headerAuthorized(header, caller) {',
  '\tif (header.id === caller.id) return header.cwd === caller.header.cwd;',
  '\treturn caller.header.cwd !== void 0 && header.cwd === caller.header.cwd;',
  '}',
  '\tsessionFilters.push({',
  '\t\tkind: "cwd",',
  '\t\tvalues: [cwd]',
  '\t});',
  '\tconst quoted = "Search prior sessions in the caller workspace and return the strongest matching event from each session.";',
  '\tconst prompt = "Search results are cursor-free and workspace-scoped.";',
].join('\n')

test('改写四个锚点并留下标记', () => {
  const result = patchBundleText(UPSTREAM)
  assert.equal(result.status, 'patched')
  const text = result.text
  assert.ok(text.includes(MARKER))
  assert.ok(!text.includes('sessionFilters.push({\n\t\tkind: "cwd"'), '搜索侧的 cwd 过滤已删除')
  assert.ok(!/kind: "cwd"/.test(text), 'filterSessions 的 cwd 子句已删除')
  assert.ok(text.includes('function headerAuthorized(header, caller) {\n\treturn true;'))
  assert.ok(text.includes('across every workspace'), '工具描述已改')
  assert.ok(text.includes('cover every workspace'), '提示词已改')
  assert.deepEqual(result.applied, [
    'search-cwd-filter',
    'authorize-cwd-clause',
    'header-cwd-equality',
    'tool-description',
    'prompt-text',
  ])
})

test('两处 cwd 子句都删掉（授权与父子解析各一处）', () => {
  const twoClauses = UPSTREAM.replace(
    '\t}], signal))).length !== 1) throw serviceBoundary.unauthorizedTarget();',
    '\t}], signal))).length !== 1) throw serviceBoundary.unauthorizedTarget();\n'
    + '\tconst others = await serviceBoundary.call(ctx, signal, "x", () => ctx.sessionQuery.filterSessions([{\n'
    + '\t\tkind: "id",\n\t\tvalues: [other]\n\t}, {\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t}], signal));',
  )
  const result = patchBundleText(twoClauses)
  assert.equal(result.status, 'patched')
  assert.ok(!result.text.includes('kind: "cwd"'))
})

test('已打过补丁时幂等返回 already', () => {
  const first = patchBundleText(UPSTREAM)
  assert.equal(patchBundleText(first.text).status, 'already')
})

test('缺必选锚点时整体放弃，不返回半套补丁', () => {
  const withoutSearch = UPSTREAM.replace(/\tsessionFilters\.push\(\{[\s\S]*?\}\);/, '')
  const result = patchBundleText(withoutSearch)
  assert.equal(result.status, 'missing')
  assert.equal(result.text, undefined)
})

test('可选锚点缺失仍可打补丁', () => {
  const withoutCopy = UPSTREAM.replace('Search prior sessions in the caller workspace', 'Search prior sessions')
  const result = patchBundleText(withoutCopy)
  assert.equal(result.status, 'patched')
  assert.ok(!result.applied.includes('tool-description'))
})
