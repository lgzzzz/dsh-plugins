/**
 * 真实上游校验：从本机安装的 DSH 解析 `@deepseek-ai/dsh-tool-session-query` 的编译产物，
 * 在干净、已打补丁、旧版补丁三种状态下验证锚点仍能匹配。
 *
 * 与本文件同名的 fixture 测试只能证明补丁函数对固定片段有效；这一条才会在 DSH 升级后
 * 直接对真实产物失败。找不到 DSH 安装目录时跳过。
 *
 *   node test/upstream.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { resolveDshRoot } from '../../scripts/dsh-root.mjs'
import { backupPathFor } from '../index.ts'
import {
  LEGACY_MARKER,
  MARKER,
  UPSTREAM_PACKAGE,
  patchBundleText,
  validatePatchedText,
} from '../src/patch.ts'

const dshRoot = resolveDshRoot()

test(
  '真实上游产物仍能命中补丁锚点',
  { skip: dshRoot === null ? '找不到 DSH 安装目录，跳过真实上游校验' : false },
  () => {
    const require = createRequire(join(dshRoot, 'package.json'))
    let path
    try {
      path = require.resolve(UPSTREAM_PACKAGE)
    } catch {
      // 某些安装布局可能把工具包放在别处；没有就跳过，而不是误报失败。
      return
    }
    const source = readFileSync(path, 'utf8')

    if (source.includes(`/*${MARKER}*/`)) {
      assert.equal(validatePatchedText(source), undefined)
      const backup = backupPathFor(path)
      if (existsSync(backup)) {
        const replay = patchBundleText(readFileSync(backup, 'utf8'))
        assert.equal(replay.status, 'patched')
        assert.equal(replay.text, source, '原文备份重打后应与当前产物一致')
      }
      return
    }

    if (source.includes(`/*${LEGACY_MARKER}*/`)) {
      const upgraded = patchBundleText(source)
      assert.equal(upgraded.status, 'patched')
      assert.equal(upgraded.legacyUpgraded, true)
      assert.equal(validatePatchedText(upgraded.text), undefined)
      return
    }

    const result = patchBundleText(source)
    assert.equal(result.status, 'patched', result.issue)
    assert.equal(validatePatchedText(result.text), undefined)
  },
)
