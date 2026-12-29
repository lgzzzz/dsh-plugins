/**
 * 包形状：导出 name、配置默认值、补丁挂载行与 docs/README.md 的插件表一致。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import plugin, { Config, name } from '../index.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

assert.equal(name, 'dsh-file-read-blocking', '导出 name 与包名一致')
assert.equal(plugin.name, name, '默认导出的 name 与具名导出一致')
assert.equal(typeof plugin.apply, 'function', '默认导出带 apply')

const config = Config({})
assert.deepEqual(config.paths, [], 'paths 默认为空')
assert.deepEqual(config.folders, [], 'folders 默认为空')
assert.equal(config.protectMutations, true, 'protectMutations 默认开启')
assert.equal(config.grepAncestor, 'deny', 'grepAncestor 默认 deny')
assert.equal(config.pathsAncestor, 'inherit', 'pathsAncestor 默认 inherit')

// pathsAncestor 合法值：allow / deny / inherit；非法值拒绝。
for (const value of ['allow', 'deny', 'inherit']) {
  assert.equal(Config({ pathsAncestor: value }).pathsAncestor, value, `pathsAncestor 接受 ${value}`)
}
assert.throws(() => Config({ pathsAncestor: 'bogus' }), /pathsAncestor/, 'pathsAncestor 拒绝非法值')

const named = Config({ folders: [{ root: '/tmp/example' }] })
assert.deepEqual(named.folders[0].names, ['tmp'], '目录名默认 tmp')
assert.equal(named.folders[0].listing, 'deny', '目录名列目录默认不允许')

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, name, 'package.json 的 name 与导出一致')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml', '声明了补丁文件')

const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
assert.match(patch, /^\s*-\s+id:\s+dsh-file-read-blocking\s*$/m, '补丁里有本插件 id')
assert.match(patch, /^\s*name:\s+dsh-file-read-blocking\s*$/m, '补丁里的 name 指向本包')
