/**
 * 包形状：五种名字一致、挂载行可解析、engines 落在仓库统一区间、形状校验需要的
 * locale / icon / exports 齐备。仓库级的 `scripts/check-plugin-shape.mjs` 覆盖同一批约定，
 * 这里先在本包内失败，避免整仓校验才发现。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from '../index.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

assert.equal(name, 'dsh-approval-reject-stops-turn')
assert.equal(manifest.name, name)
assert.equal(typeof apply, 'function')
assert.deepEqual(inject, ['agents'])
assert.equal(manifest.engines.dsh, '>=0.2.3-alpha.4 <0.2.4-0')
assert.ok(manifest.description.length <= 80, 'description 必须不超过 80 个字符')
assert.equal(manifest.exports['.'].default, './index.ts')

// 挂载行：patch 文件存在，id 与 name 都是包名。
const patchPath = join(root, manifest.dsh.bundle.patch)
assert.ok(existsSync(patchPath), 'patch 文件缺失')
const patch = readFileSync(patchPath, 'utf8')
assert.match(patch, new RegExp(`^\\s*- id: ${name}$`, 'm'))
assert.match(patch, new RegExp(`^\\s*name: ${name}$`, 'm'))

// 形状校验要求的资源。
for (const locale of ['zh', 'en']) {
  const dict = JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8'))
  assert.ok(typeof dict.meta?.title === 'string' && dict.meta.title.length > 0, `locale/${locale}.json 缺 meta.title`)
}
assert.ok(existsSync(join(root, 'icon.svg')), 'icon.svg 缺失')

// 契约清单可解析，且每条都写了命中失败时的后果。
const contract = JSON.parse(readFileSync(join(root, 'contract.json'), 'utf8'))
assert.ok(Array.isArray(contract.checks) && contract.checks.length > 0)
for (const check of contract.checks) {
  assert.ok(typeof check.id === 'string' && typeof check.hint === 'string' && Array.isArray(check.paths))
  assert.ok(typeof check.token === 'string' || typeof check.pattern === 'string')
}
