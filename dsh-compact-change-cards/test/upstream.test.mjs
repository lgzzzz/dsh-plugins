/**
 * 真实上游校验：从本机安装的 DSH 解析改动卡片客户端产物，在干净、已打补丁、旧版补丁
 * 三种状态下验证锚点仍能匹配。找不到 DSH 安装目录时跳过。
 *
 *   node test/upstream.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { resolveDshRoot } from '../../scripts/dsh-root.mjs'
import {
  LEGACY_MARKER,
  LEGACY_V2_MARKER,
  MARKER,
  UPSTREAM_ID,
  backupPathFor,
  isInsertionOnly,
  patchBundleText,
  validatePatchedText,
} from '../src/single-card.ts'

const dshRoot = resolveDshRoot()

test(
  '真实上游改动卡片产物仍能命中补丁锚点',
  { skip: dshRoot === null ? '找不到 DSH 安装目录，跳过真实上游校验' : false },
  () => {
    const require = createRequire(join(dshRoot, 'package.json'))
    let path
    try {
      path = require.resolve(`${UPSTREAM_ID}/client`)
    } catch {
      return
    }
    const source = readFileSync(path, 'utf8')

    if (source.includes(`/*${MARKER}*/`)) {
      assert.equal(validatePatchedText(source), undefined)
      const backup = backupPathFor(path)
      if (existsSync(backup)) {
        const backupText = readFileSync(backup, 'utf8')
        const replay = patchBundleText(backupText)
        assert.equal(replay.status, 'patched')
        assert.equal(replay.text, source, '原文备份重打后应与当前产物一致')
        assert.equal(isInsertionOnly(backupText, source), true, '当前产物应只是在原文备份上原位插入')
      }
      return
    }

    if (source.includes(`/*${LEGACY_MARKER}*/`) || source.includes(`/*${LEGACY_V2_MARKER}*/`)) {
      const upgraded = patchBundleText(source)
      assert.equal(upgraded.status, 'patched', upgraded.issue)
      assert.equal(upgraded.legacyUpgraded, true)
      assert.equal(validatePatchedText(upgraded.text), undefined)
      assert.equal(upgraded.original === undefined ? undefined : patchBundleText(upgraded.original).text, upgraded.text)
      assert.equal(upgraded.original === undefined || upgraded.text === undefined ? false : isInsertionOnly(upgraded.original, upgraded.text), true, 'v3 结果应只是在干净原文上原位插入')
      const backupPath = backupPathFor(path)
      if (existsSync(backupPath)) {
        assert.equal(patchBundleText(readFileSync(backupPath, 'utf8')).text, upgraded.text)
      }
      return
    }

    const result = patchBundleText(source)
    assert.equal(result.status, 'patched', result.issue)
    assert.equal(validatePatchedText(result.text), undefined)
    assert.equal(isInsertionOnly(source, result.text), true)
  },
)
