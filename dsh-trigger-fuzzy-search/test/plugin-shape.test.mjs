/**
 * 插件形状：导出 name / apply / inject、manifest、patch 行、locale、icon、契约清单。
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, name } from '../index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

assert.equal(name, 'dsh-trigger-fuzzy-search', '导出 name 与包名一致')
assert.equal(manifest.name, name)
assert.equal(typeof apply, 'function', '导出 apply')
assert.ok([...manifest.description].length <= 80, 'manifest description 不超过 80 字符')
assert.equal(manifest.engines.dsh, '>=0.4.0-alpha.1 <0.4.1-0', 'engines.dsh 落在仓库统一的区间')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
assert.equal(manifest.dsh.client.platform, 'web')
assert.equal(manifest.dsh.client.immediately, true)

assert.ok(patch.includes('id: dsh-trigger-fuzzy-search'), 'patch 里有本插件的行')
assert.ok(patch.includes('name: dsh-trigger-fuzzy-search'), 'patch name 指向本包')
assert.ok(manifest.exports['./client'].default.endsWith('.js'), '客户端半部导出 .js 产物')
assert.ok(existsSync(join(root, 'lib/client.js')), '客户端半部已构建')

for (const [locale, title] of [['zh', '触发清单：宽松模糊搜索'], ['en', 'Trigger menus: lenient fuzzy search']]) {
  const dictionary = JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8'))
  assert.equal(dictionary.meta.title, title, `${locale} 标题`)
  assert.ok(typeof dictionary.meta.description === 'string' && dictionary.meta.description !== '')
  assert.equal(dictionary.meta.detail, 'docs/DETAIL.md', `${locale} 详情文档`)
  assert.ok(existsSync(join(root, dictionary.meta.detail)), `${locale} 详情文档存在`)
}

const icon = readFileSync(join(root, 'icon.svg'), 'utf8')
assert.ok(icon.startsWith('<svg'), '图标是 SVG')
assert.ok(icon.includes('viewBox="0 0 36 36"'), '图标按 36×36 画布')

const contract = JSON.parse(readFileSync(join(root, 'contract.json'), 'utf8'))
assert.ok(Array.isArray(contract.checks) && contract.checks.length > 0, '契约清单非空')
for (const check of contract.checks) {
  assert.equal(check.plugin, name, `${check.id} 的 plugin 字段`)
  assert.ok(typeof check.hint === 'string' && check.hint !== '', `${check.id} 写明后果`)
}
