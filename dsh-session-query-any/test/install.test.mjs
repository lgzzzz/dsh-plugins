/**
 * 宿主安装与恢复测试：原文备份、跨「重启」恢复、旧版升级与失败路径。
 *
 *   node test/install.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { backupPathFor, installSessionQueryAnyPatch } from '../index.ts'
import { MARKER, patchBundleText } from '../src/patch.ts'
import { UPSTREAM, legacyText } from './fixture.mjs'

/** 诊断收集器。 */
function diagnostics() {
  const lines = { info: [], warn: [] }
  return {
    lines,
    info: message => { lines.info.push(message) },
    warn: message => { lines.warn.push(message) },
  }
}

/** 每个用例一个临时目录。 */
function tempFile(name = 'index.js') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-session-query-any-'))
  const path = join(dir, name)
  writeFileSync(path, UPSTREAM)
  return {
    dir,
    path,
    backup: backupPathFor(path),
    cleanup() { rmSync(dir, { recursive: true, force: true }) },
  }
}

test('首次安装写入补丁与原文备份，卸载后两者都恢复 / 清掉', () => {
  const file = tempFile()
  const log = diagnostics()
  try {
    const installed = installSessionQueryAnyPatch(log, file.path)
    assert.equal(installed?.changed, true)
    const patched = readFileSync(file.path, 'utf8')
    assert.equal(patchBundleText(patched).status, 'already')
    assert.ok(patched.includes(`/*${MARKER}*/`))
    assert.equal(readFileSync(file.backup, 'utf8'), UPSTREAM)
    assert.equal(log.lines.warn.length, 0)
    installed.dispose()
    assert.equal(readFileSync(file.path, 'utf8'), UPSTREAM)
    assert.equal(existsSync(file.backup), false)
  } finally {
    file.cleanup()
  }
})

test('进程重启后只看到已打补丁，仍能凭备份恢复', () => {
  const file = tempFile()
  const firstLog = diagnostics()
  const secondLog = diagnostics()
  try {
    const first = installSessionQueryAnyPatch(firstLog, file.path)
    assert.equal(first?.changed, true)
    // 不调用 first.dispose()，模拟进程直接退出；第二次安装等价于重启后重新挂载。
    const second = installSessionQueryAnyPatch(secondLog, file.path)
    assert.equal(second?.changed, false)
    assert.ok(secondLog.lines.info.some(line => line.includes('已在')))
    assert.ok(second)
    second.dispose()
    assert.equal(readFileSync(file.path, 'utf8'), UPSTREAM)
    assert.equal(existsSync(file.backup), false)
    first.dispose()
  } finally {
    file.cleanup()
  }
})

test('缺少原文备份时明确告警，卸载不误写文件', () => {
  const file = tempFile()
  const log = diagnostics()
  try {
    const patch = patchBundleText(UPSTREAM)
    assert.equal(patch.status, 'patched')
    writeFileSync(file.path, patch.text)
    const installed = installSessionQueryAnyPatch(log, file.path)
    assert.equal(installed?.changed, false)
    assert.ok(log.lines.warn.some(line => line.includes('原文备份不存在')))
    installed.dispose()
    assert.equal(readFileSync(file.path, 'utf8'), patch.text)
  } finally {
    file.cleanup()
  }
})

test('旧版补丁升级会还原干净原文、写回新补丁与备份，卸载可恢复', () => {
  const file = tempFile()
  const legacy = legacyText()
  writeFileSync(file.path, legacy)
  const log = diagnostics()
  try {
    const installed = installSessionQueryAnyPatch(log, file.path)
    assert.equal(installed?.changed, true)
    const patched = readFileSync(file.path, 'utf8')
    assert.equal((patched.match(/\/\*dsh-session-query-any:v2\*\//g) ?? []).length, 5)
    assert.ok(!/cwd === void 0/.test(patched))
    assert.equal(readFileSync(file.backup, 'utf8'), UPSTREAM)
    installed.dispose()
    assert.equal(readFileSync(file.path, 'utf8'), UPSTREAM)
    assert.equal(existsSync(file.backup), false)
  } finally {
    file.cleanup()
  }
})

test('锚点缺失只告警，不写补丁也不写备份', () => {
  const file = tempFile()
  writeFileSync(file.path, 'const other = 1;\n')
  const log = diagnostics()
  try {
    const installed = installSessionQueryAnyPatch(log, file.path)
    assert.equal(installed?.changed, false)
    assert.equal(readFileSync(file.path, 'utf8'), 'const other = 1;\n')
    assert.equal(existsSync(file.backup), false)
    assert.ok(log.lines.warn.some(line => line.includes('未打补丁')))
  } finally {
    file.cleanup()
  }
})
