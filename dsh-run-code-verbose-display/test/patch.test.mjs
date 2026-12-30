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
  MARKER,
  MARKER_COMMENT,
  ORIGINAL_EXPRESSION,
  PATCHED_EXPRESSION,
  UPSTREAM_ID,
  backupPathFor,
  installRunCodeVerbosePatch,
  patchBundleText,
  validatePatchedText,
} from '../src/patch.ts'

const SOURCE = `const ProgramCallBranch=(0,react.memo)(function ProgramCallBranch({toolName,block}){return(0,jsx)(ProgramCallRow,{toolName,block,${ORIGINAL_EXPRESSION},onToggle:toggle})});`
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

test('patchBundleText 把唯一锚点改成只针对 run_code 的展开表达式', () => {
  assert.equal(typeof PATCHED, 'string')
  const result = patchBundleText(SOURCE)
  assert.equal(result.status, 'patched', result.issue)
  assert.equal(validatePatchedText(result.text), undefined)
  assert.ok(result.text.includes(PATCHED_EXPRESSION))
  assert.ok(result.text.includes(`/*${MARKER}*/`))
  assert.equal(result.text.includes(ORIGINAL_EXPRESSION), false)
  assert.ok(result.text.includes(`toolName===\`run_code\``))
  assert.equal(result.text.includes('cua_run_code'), false)
})

test('patchBundleText 对已打补丁的产物返回 already', () => {
  assert.equal(patchBundleText(PATCHED).status, 'already')
})

test('patchBundleText 找不到锚点时返回 missing', () => {
  const result = patchBundleText('const untouched = true')
  assert.equal(result.status, 'missing')
  assert.ok(result.issue)
})

test('patchBundleText 拒绝重复锚点与残缺补丁', () => {
  assert.equal(patchBundleText(`${ORIGINAL_EXPRESSION};${ORIGINAL_EXPRESSION}`).status, 'invalid')
  const broken = `/*${MARKER}*/ ${SOURCE}`
  const result = patchBundleText(broken)
  assert.equal(result.status, 'invalid')
  assert.ok(result.issue.includes('没有 run_code 展开补丁表达式'))
  const doubleMarker = `${PATCHED} /*${MARKER}*/`
  assert.equal(patchBundleText(doubleMarker).status, 'invalid')
})

test('validatePatchedText 检查标记与结构', () => {
  assert.equal(validatePatchedText(PATCHED), undefined)
  assert.ok(validatePatchedText(SOURCE)?.includes('最新标记 0 处'))
  assert.ok(validatePatchedText(`/*${MARKER}*/ ${SOURCE}`)?.includes('没有 run_code 展开补丁表达式'))
  assert.ok(validatePatchedText(`${PATCHED} ${ORIGINAL_EXPRESSION}`)?.includes('原 ProgramCallBranch 表达式仍然存在'))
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
  assert.ok(info.some(message => message.includes('run_code 行已按完全展开')))

  dispose()
  assert.equal(readFileSync(path, 'utf8'), SOURCE)
  assert.equal(existsSync(backupPathFor(path)), false)
  assert.deepEqual(rebuilt, [UPSTREAM_ID, UPSTREAM_ID])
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
