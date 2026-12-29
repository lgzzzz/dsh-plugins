/**
 * 插件形状、Host/Client 清单、补丁、契约与配置 schema 的静态检查。
 * 不读取由文档成员维护的文件内容，避免并发写入造成偶发失败。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import * as plugin from '../index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const contract = JSON.parse(readFileSync(join(root, 'contract.json'), 'utf8'))

test('Host 导出：name / inject / apply / Config', () => {
  assert.equal(plugin.name, 'dsh-early-compaction')
  assert.equal(manifest.name, plugin.name)
  assert.deepEqual(plugin.inject, ['agents'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function')
  assert.equal(plugin.Config({}).thresholdRatio.get(), 0.5)
})

test('package.json：描述、engines、入口、exports、files、client 与脚本', () => {
  const descriptionLength = [...manifest.description].length
  assert.ok(descriptionLength > 0 && descriptionLength <= 80, `description ${descriptionLength} 字符须不超过 80`)
  assert.equal(manifest.private, true)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.main, 'index.ts')
  assert.equal(manifest.engines?.dsh, '>=0.4.0-alpha.1 <0.4.1-0')
  assert.equal(manifest.exports?.['.']?.default, './index.ts')
  assert.equal(manifest.exports?.['./client']?.default, './lib/client.js')
  assert.equal(manifest.exports?.['./package.json'], './package.json')
  assert.equal(manifest.exports?.['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports?.['./icon'], './icon.svg')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.deepEqual(manifest.dsh?.client, { platform: 'web', immediately: true })
  for (const entry of [
    'index.ts', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg',
    'README.md', 'contract.json', 'docs', 'lib/client.js', 'lib/client.js.map',
  ]) {
    assert.ok(manifest.files?.includes(entry), `files 应包含 ${entry}`)
  }
  for (const script of ['build', 'typecheck', 'test', 'check', 'check:css']) {
    assert.equal(typeof manifest.scripts?.[script], 'string', `scripts 应包含 ${script}`)
    assert.ok(manifest.scripts[script].length > 0)
  }
  assert.equal(manifest.scripts['build'], 'tsdown')
  assert.equal(manifest.scripts['check:css'], 'node ../scripts/check-css.mjs')
  assert.equal(manifest.scripts['test'], 'node test/run-all.mjs')
  assert.ok(manifest.dependencies?.['@deepseek-ai/schemastery'], '运行时依赖 schemastery')
  for (const dependency of [
    '@deepseek-ai/cordis',
    '@deepseek-ai/cordis-plugin-loader',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-agent-preset-registry',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-slots',
    '@types/react',
    '@types/react-dom',
    'react',
    'react-dom',
    'tsdown',
  ]) {
    assert.ok(manifest.devDependencies?.[dependency], `devDependencies 应包含 ${dependency}`)
  }
})

test('cordis.patch.yml：patch id 与 name 都是 dsh-early-compaction，带中文注释与 insert', () => {
  assert.match(patch, /^\s*-\s+id:\s*dsh-early-compaction\s*$/m)
  assert.match(patch, /^\s*name:\s*dsh-early-compaction\s*$/m)
  assert.match(patch, /^\s*-\s+insert:\s*$/m)
  assert.match(patch, /#.*[\u4e00-\u9fff]/, '含中文说明注释')
})

test('tsconfig.json：noEmit、strict、DOM/JSX、include src/**/*.tsx，且不编译 lib', () => {
  const tsconfig = readFileSync(join(root, 'tsconfig.json'), 'utf8')
  assert.match(tsconfig, /"noEmit":\s*true/)
  assert.match(tsconfig, /"strict":\s*true/)
  assert.match(tsconfig, /"erasableSyntaxOnly":\s*true/)
  assert.match(tsconfig, /"jsx":\s*"react-jsx"/)
  assert.match(tsconfig, /"lib":\s*\[[^\]]*"dom"[^\]]*"dom\.iterable"/)
  assert.match(tsconfig, /"include":\s*\[[^\]]*"index\.ts"[^\]]*"src\/\*\*\/\*\.ts"[^\]]*"src\/\*\*\/\*\.tsx"/)
  assert.match(tsconfig, /"exclude":\s*\[[^\]]*"lib"/)
})

test('contract.json：21 条上游契约覆盖阈值、preset、Agent 生命周期与 volatile 更新', () => {
  assert.ok(Array.isArray(contract.checks))
  assert.equal(contract.checks.length, 21)
  const ids = contract.checks.map(check => check.id)
  assert.equal(new Set(ids).size, ids.length, '契约 id 不重复')
  for (const id of [
    'engine-config-class-field',
    'engine-constructor-resolves-config',
    'native-pre-step-listener',
    'native-pre-step-pressure',
    'compact-step-pressure-reads-config',
    'compact-pressure-reads-config',
    'resolve-compact-spec-threshold-formula',
    'resolve-target-policy-inherits-threshold',
    'retain-ratio-load-validation',
    'preset-service-for',
    'preset-service-for-mount-lookup',
    'agents-list-contract',
    'agent-created-lifecycle',
    'agent-status-lifecycle',
    'agent-status-running-literal',
    'loader-volatile-update-event',
    'loader-volatile-update-dispatch',
  ]) {
    assert.ok(ids.includes(id), `契约应包含 ${id}`)
  }
  for (const check of contract.checks) {
    assert.equal(typeof check.plugin, 'string')
    assert.ok(check.plugin.length > 0)
    assert.ok(Array.isArray(check.paths) && check.paths.length > 0)
    assert.ok(typeof check.hint === 'string' && check.hint.length > 0)
    assert.ok(typeof check.token === 'string' || typeof check.pattern === 'string')
  }
})

test('基础文件存在（不读取队友维护文件的内容）', () => {
  for (const file of ['index.ts', 'package.json', 'tsconfig.json', 'cordis.patch.yml', 'contract.json', 'src/threshold.ts', 'src/engine.ts']) {
    assert.ok(existsSync(join(root, file)), `${file} 存在`)
  }
})
