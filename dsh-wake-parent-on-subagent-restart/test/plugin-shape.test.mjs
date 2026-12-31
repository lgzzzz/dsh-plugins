/**
 * 包形状：五种名字一致、挂载行可解析、engines 落在仓库统一区间、locale / icon / exports / contract 齐备。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from '../index.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

assert.equal(name, 'dsh-wake-parent-on-subagent-restart')
assert.equal(manifest.name, name)
assert.equal(typeof apply, 'function')
assert.deepEqual(inject, ['agents', 'sessions', 'sessionController', 'storageDomain', 'sessionProjections', 'subagents'])
assert.equal(manifest.engines.dsh, '>=0.4.1-alpha.1 <0.4.2-0')
assert.ok([...manifest.description].length <= 80, 'description 必须不超过 80 个字符')
assert.equal(manifest.exports['.'].default, './index.ts')
assert.equal(manifest.dsh?.client, undefined, 'Host-only 插件不应声明客户端半部')

const patchPath = join(root, manifest.dsh.bundle.patch)
assert.ok(existsSync(patchPath), 'patch 文件缺失')
const patch = readFileSync(patchPath, 'utf8')
assert.match(patch, new RegExp(`^\\s*- id: ${name}$`, 'm'))
assert.match(patch, new RegExp(`^\\s*name: ${name}$`, 'm'))

for (const locale of ['zh', 'en']) {
  const dict = JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8'))
  assert.ok(typeof dict.meta?.title === 'string' && dict.meta.title.length > 0, `locale/${locale}.json 缺 meta.title`)
}
assert.ok(existsSync(join(root, 'icon.svg')), 'icon.svg 缺失')

const contract = JSON.parse(readFileSync(join(root, 'contract.json'), 'utf8'))
assert.ok(Array.isArray(contract.checks) && contract.checks.length >= 10)
for (const check of contract.checks) {
  assert.ok(typeof check.id === 'string' && typeof check.hint === 'string' && Array.isArray(check.paths))
  assert.ok(typeof check.token === 'string' || typeof check.pattern === 'string')
}

console.log('plugin shape checks passed')
