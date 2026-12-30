/**
 * 真实上游校验：从本机安装的 DSH 解析 dsh-client-ui-tool 客户端产物，在干净、v1 / v2 旧补丁、
 * v3 新补丁三种状态下验证锚点仍能匹配。找不到 DSH 安装目录时跳过。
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
  LEGACY_V1_MARKER_COMMENT,
  LEGACY_V2_MARKER_COMMENT,
  MARKER_COMMENT,
  UPSTREAM_ID,
  backupPathFor,
  patchBundleText,
  validatePatchedText,
} from '../src/patch.ts'

const dshRoot = resolveDshRoot()

test(
  '真实上游 dsh-client-ui-tool 产物仍能命中补丁锚点',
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
    const backupPath = backupPathFor(path)

    if (source.includes(MARKER_COMMENT)) {
      assert.equal(validatePatchedText(source), undefined)
      if (existsSync(backupPath)) {
        const replay = patchBundleText(readFileSync(backupPath, 'utf8'))
        assert.equal(replay.status, 'patched')
        assert.equal(replay.text, source, '原文备份重打后应与当前产物一致')
      }
      return
    }

    if (source.includes(LEGACY_V1_MARKER_COMMENT) || source.includes(LEGACY_V2_MARKER_COMMENT)) {
      const upgraded = patchBundleText(source)
      assert.equal(upgraded.status, 'patched', upgraded.issue)
      assert.equal(upgraded.legacyUpgraded, true)
      assert.equal(validatePatchedText(upgraded.text), undefined)
      assert.equal(upgraded.original === undefined ? undefined : patchBundleText(upgraded.original).text, upgraded.text)
      if (existsSync(backupPath)) {
        assert.equal(patchBundleText(readFileSync(backupPath, 'utf8')).text, upgraded.text)
      }
      return
    }

    const result = patchBundleText(source)
    assert.equal(result.status, 'patched', result.issue)
    assert.equal(validatePatchedText(result.text), undefined)
  },
)