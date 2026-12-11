/**
 * 包形状：导出 name、配置默认值、补丁挂载行与本插件自洽。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import plugin, { Config, name } from '../index.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

assert.equal(name, 'dsh-prompt-single-responsibility', '导出 name 与包名一致')
assert.equal(plugin.name, name, '默认导出的 name 与具名导出一致')
assert.equal(typeof plugin.apply, 'function', '默认导出带 apply')

const config = Config({})
assert.equal(config.enabled, true, 'enabled 默认开启')
assert.equal(config.order, 650, 'order 默认 650')
assert.equal(config.extraRules, '', 'extraRules 默认为空')

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, name, 'package.json 的 name 与导出一致')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml', '声明了补丁文件')

const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
assert.match(patch, /^\s*-\s+id:\s+dsh-prompt-single-responsibility\s*$/m, '补丁里有本插件 id')
assert.match(patch, /^\s*name:\s+dsh-prompt-single-responsibility\s*$/m, '补丁里的 name 指向本包')
