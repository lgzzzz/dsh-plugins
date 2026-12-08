/**
 * 插件形状：导出 name / apply / orderSkills，profile 挂载行、显示元数据与描述长度。
 *
 * 运行：`node test/plugin-shape.test.mjs`（或 pnpm test 跑全部）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { apply, name, orderSkills } from '../index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const zh = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'))
const en = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'))

assert.equal(name, 'dsh-skill-list-model-first', '导出 name 与包名一致')
assert.equal(manifest.name, name)
assert.equal(typeof apply, 'function', '导出 apply')
assert.equal(typeof orderSkills, 'function', '导出 orderSkills')
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'bundle 指向 patch')
assert.match(patch, /id:\s*dsh-skill-list-model-first\b/, 'patch 行带本插件 id')
assert.equal(manifest.engines?.dsh, '>=0.2.3-alpha.4 <0.2.4-0', '声明适用的 dsh 版本（不含下一补丁的预发布）')
assert.ok([...manifest.description].length <= 80, '描述不超过 80 字符')
assert.equal(typeof zh.meta?.title, 'string', '中文 locale 有 meta.title')
assert.equal(typeof en.meta?.title, 'string', '英文 locale 有 meta.title')

console.log('plugin-shape checks passed')
