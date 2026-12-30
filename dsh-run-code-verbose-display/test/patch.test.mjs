/**
 * 补丁纯函数与安装/恢复控制器测试。
 *
 *   node test/patch.test.mjs
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  BACKUP_SUFFIX,
  LEGACY_V1_MARKER_COMMENT,
  LEGACY_V1_PATCHED_EXPRESSION,
  LEGACY_V2_MARKER_COMMENT,
  LEGACY_V2_PATCHED_SOURCE_ROW,
  MARKER_BASE,
  MARKER_COMMENT,
  ORIGINAL_BRANCH_ANCHOR,
  ORIGINAL_CODE_BRANCH,
  ORIGINAL_EXPRESSION,
  ORIGINAL_SOURCE_ROW_ANCHOR,
  PATCHED_BRANCH_ANCHOR,
  PATCHED_SOURCE_ROW,
  UPSTREAM_ID,
  backupPathFor,
  installRunCodeVerbosePatch,
  patchBundleText,
  validatePatchedText,
} from '../src/patch.ts'

const SOURCE =
  'function SourceCodeRow({toolName,block}){return(0,react_jsx_runtime.jsx)(ToolRow,{title:t(model.titleKey),summary:``,bodyRaw:model.bodyRaw,output:model.output,errorSummary:model.errorSummary,state:model.state})}'
  + 'const ToolCallBranch=function({view,subCallRows,annotations}){return(0,react_jsx_runtime.jsx)(`div`,{children:classifyTool(toolName)===`code`?(0,react_jsx_runtime.jsx)(ProgramCallBranch,{toolName,block,expanded:programCallsOpen||opened,collapsible:!programCallsOpen,onToggle:toggle,children:(0,react_jsx_runtime.jsxs)(`div`,{className:clsx(ToolCallTree_module_css_default.nested,ToolCallTree_module_css_default.rows),children:[view,subCallRows]})}):(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.DisclosureAccessoryProvider,{accessory:annotations,children:view}),subCallRows]})});}'

const LEGACY_V1 = SOURCE.replace(ORIGINAL_EXPRESSION, LEGACY_V1_PATCHED_EXPRESSION)
const LEGACY_V2 = SOURCE
  .replace(ORIGINAL_SOURCE_ROW_ANCHOR, LEGACY_V2_PATCHED_SOURCE_ROW)
  .replace(ORIGINAL_BRANCH_ANCHOR, PATCHED_BRANCH_ANCHOR)
const PATCHED = patchBundleText(SOURCE).text

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-code-verbose-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeModules(path, rebuilt = []) {
  return {
    rebuilt,
    modules: {
      clientPath(id) {
        assert.equal(id, UPSTREAM_ID)
        return path
      },
      rebuilt(id) {
        rebuilt.push(id)
        return 'rev'
      },
    },
  }
}

function collectDiagnostics() {
  const info = []
  const warn = []
  return {
    info,
    warn,
    diagnostics: { info: message => info.push(message), warn: message => warn.push(message) },
  }
}

test('patchBundleText 把描述移到源代码行、失败时不覆盖描述并扁平化分支', () => {
  assert.equal(typeof PATCHED, 'string')
  const result = patchBundleText(SOURCE)
  assert.equal(result.status, 'patched', result.issue)
  assert.equal(validatePatchedText(result.text), undefined)
  assert.ok(result.text.includes(PATCHED_SOURCE_ROW))
  assert.ok(result.text.includes(PATCHED_BRANCH_ANCHOR))
  assert.ok(result.text.includes(MARKER_COMMENT))
  assert.equal(result.text.split(MARKER_COMMENT).length - 1, 1)
  assert.equal(result.text.includes(ORIGINAL_SOURCE_ROW_ANCHOR), false)
  assert.equal(result.text.includes(ORIGINAL_BRANCH_ANCHOR), false)
  assert.ok(result.text.includes(ORIGINAL_CODE_BRANCH))
  assert.ok(result.text.includes(ORIGINAL_EXPRESSION))
  assert.equal(result.text.includes('cua_run_code'), false)
  assert.ok(result.text.includes('errorSummary:toolName===`run_code`?null:model.errorSummary'))
})

test('patchBundleText 对已打补丁的产物返回 already', () => {
  assert.equal(patchBundleText(PATCHED).status, 'already')
})

test('patchBundleText 找不到锚点时返回 missing', () => {
  assert.equal(patchBundleText('const untouched = true').status, 'missing')
  const noSourceRow = SOURCE.replace(ORIGINAL_SOURCE_ROW_ANCHOR, 'title:t(model.titleKey)')
  assert.equal(patchBundleText(noSourceRow).status, 'missing')
  const noBranch = SOURCE.replace(ORIGINAL_BRANCH_ANCHOR, 'children:classifyTool(toolName)===`other`?')
  assert.equal(patchBundleText(noBranch).status, 'missing')
})

test('patchBundleText 拒绝重复锚点与残缺补丁', () => {
  assert.equal(patchBundleText(`${SOURCE}${ORIGINAL_SOURCE_ROW_ANCHOR}`).status, 'invalid')
  assert.equal(patchBundleText(`${SOURCE}${ORIGINAL_BRANCH_ANCHOR}`).status, 'invalid')
  const broken = `${MARKER_COMMENT} ${SOURCE}`
  const result = patchBundleText(broken)
  assert.equal(result.status, 'invalid')
  assert.ok(result.issue.includes('没有 run_code 源代码行改写'))
  assert.equal(patchBundleText(`${PATCHED} ${MARKER_COMMENT}`).status, 'invalid')
})

test('validatePatchedText 检查标记与结构', () => {
  assert.equal(validatePatchedText(PATCHED), undefined)
  assert.ok(validatePatchedText(SOURCE)?.includes('最新标记 0 处'))
  assert.ok(validatePatchedText(`${MARKER_COMMENT} ${SOURCE}`)?.includes('没有 run_code 源代码行改写'))
  assert.ok(validatePatchedText(`${PATCHED} ${ORIGINAL_SOURCE_ROW_ANCHOR}`)?.includes('原 SourceCodeRow 锚点仍然存在'))
  assert.ok(validatePatchedText(`${PATCHED} ${ORIGINAL_BRANCH_ANCHOR}`)?.includes('原 ToolCallBranch 代码分支锚点仍然存在'))
  assert.ok(validatePatchedText(`${PATCHED} ${LEGACY_V1_MARKER_COMMENT}`)?.includes('旧版 v1 标记仍然存在'))
  assert.ok(validatePatchedText(`${PATCHED} ${LEGACY_V2_MARKER_COMMENT}`)?.includes('旧版 v2 标记仍然存在'))
  assert.ok(validatePatchedText(PATCHED.replace('(0,react_jsx_runtime.jsx)(ProgramCallBranch,{', ''))?.includes('ProgramCallBranch 代码分支消失'))
})

test('patchBundleText 把完整 v1 旧补丁升级到 v3 并还原干净原文', () => {
  const result = patchBundleText(LEGACY_V1)
  assert.equal(result.status, 'patched', result.issue)
  assert.equal(result.legacyUpgraded, true)
  assert.equal(result.original, SOURCE)
  assert.equal(result.text, PATCHED)
  assert.equal(validatePatchedText(result.text), undefined)
  assert.equal(patchBundleText(result.original).text, result.text)
})

test('patchBundleText 把完整 v2 旧补丁升级到 v3 并还原干净原文', () => {
  const result = patchBundleText(LEGACY_V2)
  assert.equal(result.status, 'patched', result.issue)
  assert.equal(result.legacyUpgraded, true)
  assert.equal(result.original, SOURCE)
  assert.equal(result.text, PATCHED)
  assert.equal(validatePatchedText(result.text), undefined)
  assert.equal(patchBundleText(result.original).text, result.text)
})

test('patchBundleText 拒绝残缺 v1 / v2 补丁与未知标记', () => {
  const brokenV1 = LEGACY_V1.replace(LEGACY_V1_PATCHED_EXPRESSION, LEGACY_V1_PATCHED_EXPRESSION.replace('toolName', 'tool'))
  const brokenV1Result = patchBundleText(brokenV1)
  assert.equal(brokenV1Result.status, 'invalid')
  assert.ok(brokenV1Result.issue.includes('旧版 v1 补丁结构不完整'))
  assert.equal(patchBundleText(`${LEGACY_V1} ${LEGACY_V1_MARKER_COMMENT}`).status, 'invalid')

  const brokenV2 = LEGACY_V2.replace(LEGACY_V2_PATCHED_SOURCE_ROW, LEGACY_V2_PATCHED_SOURCE_ROW.replace('errorSummary:model.errorSummary', 'errorSummary:undefined'))
  const brokenV2Result = patchBundleText(brokenV2)
  assert.equal(brokenV2Result.status, 'invalid')
  assert.ok(brokenV2Result.issue.includes('旧版 v2 补丁结构不完整'))
  assert.equal(patchBundleText(`${LEGACY_V2} ${LEGACY_V2_MARKER_COMMENT}`).status, 'invalid')
  assert.equal(patchBundleText(`${LEGACY_V2} ${LEGACY_V1_MARKER_COMMENT}`).status, 'invalid')

  const unknown = patchBundleText(`/*${MARKER_BASE}:v9*/ ${SOURCE}`)
  assert.equal(unknown.status, 'invalid')
  assert.ok(unknown.issue.includes('无法识别的补丁标记'))
})

test('backupPathFor 使用稳定后缀', () => {
  assert.equal(backupPathFor('/x/client.js'), `/x/client.js${BACKUP_SUFFIX}`)
  assert.equal(BACKUP_SUFFIX, '.dsh-run-code-verbose.orig')
})

test('首次安装写入补丁与备份，卸载恢复原文并 rebuilt 两次', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'client.js')
  writeFileSync(path, SOURCE)
  const { rebuilt, modules } = fakeModules(path)
  const { info, warn, diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics)
  assert.equal(readFileSync(path, 'utf8'), PATCHED)
  assert.equal(readFileSync(backupPathFor(path), 'utf8'), SOURCE)
  assert.deepEqual(rebuilt, [UPSTREAM_ID])
  assert.equal(warn.length, 0)
  assert.ok(info.some(message => message.includes('run_code 行已按扁平形态渲染')))

  dispose()
  assert.equal(readFileSync(path, 'utf8'), SOURCE)
  assert.equal(existsSync(backupPathFor(path)), false)
  assert.deepEqual(rebuilt, [UPSTREAM_ID, UPSTREAM_ID])
})

test('v1 旧补丁安装时升级并刷新干净原文备份，卸载可恢复', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'client.js')
  writeFileSync(path, LEGACY_V1)
  writeFileSync(backupPathFor(path), 'stale backup')
  const { modules } = fakeModules(path)
  const { info, warn, diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics)
  assert.equal(readFileSync(path, 'utf8'), PATCHED)
  assert.equal(readFileSync(backupPathFor(path), 'utf8'), SOURCE)
  assert.equal(warn.length, 0)
  assert.ok(info.some(message => message.includes('已把旧版补丁升级到')))

  dispose()
  assert.equal(readFileSync(path, 'utf8'), SOURCE)
  assert.equal(existsSync(backupPathFor(path)), false)
})

test('v2 旧补丁安装时升级并刷新干净原文备份，卸载可恢复', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'client.js')
  writeFileSync(path, LEGACY_V2)
  writeFileSync(backupPathFor(path), 'stale backup')
  const { modules } = fakeModules(path)
  const { info, warn, diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics)
  assert.equal(readFileSync(path, 'utf8'), PATCHED)
  assert.equal(readFileSync(backupPathFor(path), 'utf8'), SOURCE)
  assert.equal(warn.length, 0)
  assert.ok(info.some(message => message.includes('已把旧版补丁升级到')))

  dispose()
  assert.equal(readFileSync(path, 'utf8'), SOURCE)
  assert.equal(existsSync(backupPathFor(path)), false)
})

test('卸载时若产物已被别的写入改过，不覆盖它', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'client.js')
  writeFileSync(path, SOURCE)
  const { modules } = fakeModules(path)
  const { diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics)
  writeFileSync(path, 'external update')
  dispose()
  assert.equal(readFileSync(path, 'utf8'), 'external update')
})

test('启动时已打补丁且备份完整：卸载仍能恢复原文', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'client.js')
  writeFileSync(path, SOURCE)
  writeFileSync(backupPathFor(path), SOURCE)
  writeFileSync(path, PATCHED)
  const { modules } = fakeModules(path)
  const { diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics)
  assert.equal(readFileSync(path, 'utf8'), PATCHED)
  dispose()
  assert.equal(readFileSync(path, 'utf8'), SOURCE)
  assert.equal(existsSync(backupPathFor(path)), false)
})

test('启动时已打补丁但缺备份：只告警，不破坏产物', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'client.js')
  writeFileSync(path, PATCHED)
  const { modules } = fakeModules(path)
  const { warn, diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics)
  assert.ok(warn.some(message => message.includes('原文备份不存在')))
  dispose()
  assert.equal(readFileSync(path, 'utf8'), PATCHED)
})

test('clientPath 暂时缺席时按 retryMs 轮询，超时后只告警', async (t) => {
  const { modules } = fakeModules(undefined)
  const { warn, diagnostics } = collectDiagnostics()
  const dispose = installRunCodeVerbosePatch(modules, diagnostics, { retryMs: 5, timeoutMs: 20 })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(warn.some(message => message.includes('没有已登记的客户端产物')))
  dispose()
})

test('产物目录不可写时只告警，不抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-code-verbose-'))
  try {
    const path = join(dir, 'client.js')
    writeFileSync(path, SOURCE)
    chmodSync(dir, 0o500)
    const { modules } = fakeModules(path)
    const { warn, diagnostics } = collectDiagnostics()
    assert.doesNotThrow(() => installRunCodeVerbosePatch(modules, diagnostics)())
    assert.ok(warn.some(message => message.includes('失败')))
    assert.equal(readFileSync(path, 'utf8'), SOURCE)
  } finally {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})