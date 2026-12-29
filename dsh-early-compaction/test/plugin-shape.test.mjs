/**
 * 插件形状、Host 清单、补丁、契约与 tsconfig 的静态检查。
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

test('Host 导出只有 name / inject / apply：无 Config 与配置入口', () => {
  assert.equal(plugin.name, 'dsh-early-compaction')
  assert.equal(manifest.name, plugin.name)
  assert.deepEqual(plugin.inject, ['agents'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(plugin.apply.length, 1, 'apply 只接收 ctx，无 config 参数')
  assert.equal('Config' in plugin, false)
  assert.deepEqual(Object.keys(plugin).sort(), ['apply', 'inject', 'name'])
})

test('package.json：纯 Host 清单、脚本与依赖（无客户端声明、lib 产物或 schemastery）', () => {
  const descriptionLength = [...manifest.description].length
  assert.ok(descriptionLength > 0 && descriptionLength <= 80, `description ${descriptionLength} 字符须不超过 80`)
  assert.match(manifest.description, /0\.5/)
  assert.match(manifest.description, /pressure/)
  assert.equal(manifest.private, true)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.main, 'index.ts')
  assert.equal(manifest.engines?.dsh, '>=0.4.0-alpha.1 <0.4.1-0')
  assert.equal(manifest.exports?.['.']?.default, './index.ts')
  assert.equal(manifest.exports?.['./package.json'], './package.json')
  assert.equal(manifest.exports?.['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports?.['./icon'], './icon.svg')
  assert.equal(manifest.exports?.['./client'], undefined, '不导出 client 入口')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh?.client, undefined, '不声明 dsh.client')
  for (const entry of [
    'index.ts', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg',
    'README.md', 'contract.json', 'docs',
  ]) {
    assert.ok(manifest.files?.includes(entry), `files 应包含 ${entry}`)
  }
  assert.ok(manifest.files.every(entry => !entry.startsWith('lib')), 'files 不含 lib 产物')
  for (const script of ['typecheck', 'test', 'check', 'check:css']) {
    assert.equal(typeof manifest.scripts?.[script], 'string', `scripts 应包含 ${script}`)
    assert.ok(manifest.scripts[script].length > 0)
  }
  assert.equal(manifest.scripts?.build, undefined, '不再有客户端 build 脚本')
  assert.equal(manifest.scripts['typecheck'], 'tsc --noEmit')
  assert.equal(manifest.scripts['check:css'], 'node ../scripts/check-css.mjs')
  assert.equal(manifest.scripts['test'], 'node test/run-all.mjs')
  assert.equal(
    manifest.scripts['check'],
    'node --check index.ts && node --check src/threshold.ts && node --check src/engine.ts && node --check test/run-all.mjs',
  )
  assert.equal(manifest.dependencies?.['@deepseek-ai/schemastery'], undefined, '无 schemastery 运行时依赖')
  assert.equal(manifest.dependencies, undefined, '无运行时依赖')
  for (const dependency of [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-agent-preset-registry',
    '@types/node',
    'typescript',
  ]) {
    assert.ok(manifest.devDependencies?.[dependency], `devDependencies 应包含 ${dependency}`)
  }
  for (const dependency of [
    '@deepseek-ai/cordis-plugin-loader',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-slots',
    '@types/react',
    '@types/react-dom',
    'react',
    'react-dom',
    'tsdown',
  ]) {
    assert.equal(manifest.devDependencies?.[dependency], undefined, `devDependencies 不应再包含 ${dependency}`)
  }
})

test('cordis.patch.yml：patch id 与 name 都是 dsh-early-compaction，纯 Host 固定 0.5 注释与 insert', () => {
  assert.match(patch, /^\s*-\s+id:\s*dsh-early-compaction\s*$/m)
  assert.match(patch, /^\s*name:\s*dsh-early-compaction\s*$/m)
  assert.match(patch, /^\s*-\s+insert:\s*$/m)
  assert.match(patch, /#.*[\u4e00-\u9fff]/, '含中文说明注释')
  assert.match(patch, /纯 Host/)
  assert.match(patch, /固定为 0\.5/)
  assert.doesNotMatch(patch, /volatile|设置页/)
})

test('tsconfig.json：纯 Host，noEmit strict erasableSyntaxOnly，无 DOM/JSX/tsx，只含 index.ts 与 src/**/*.ts', () => {
  const tsconfig = readFileSync(join(root, 'tsconfig.json'), 'utf8')
  assert.match(tsconfig, /"noEmit":\s*true/)
  assert.match(tsconfig, /"strict":\s*true/)
  assert.match(tsconfig, /"erasableSyntaxOnly":\s*true/)
  assert.doesNotMatch(tsconfig, /"jsx"/, '不启用 JSX')
  assert.doesNotMatch(tsconfig, /"dom"/, '不包含 DOM lib')
  assert.match(tsconfig, /"include":\s*\[[^\]]*"index\.ts"[^\]]*"src\/\*\*\/\*\.ts"[^\]]*\]/)
  assert.doesNotMatch(tsconfig, /"src\/\*\*\/\*\.tsx"/, '不包含 tsx')
  assert.match(tsconfig, /"exclude":\s*\[[^\]]*"lib"/)
})

test('contract.json：18 条上游契约覆盖阈值、preset 与 Agent 生命周期', () => {
  assert.ok(Array.isArray(contract.checks))
  assert.equal(contract.checks.length, 18)
  const ids = contract.checks.map(check => check.id)
  assert.equal(new Set(ids).size, ids.length, '契约 id 不重复')
  const expectedIds = [
    'engine-config-class-field',
    'engine-constructor-resolves-config',
    'native-pre-step-listener',
    'native-pre-step-pressure',
    'compact-step-pressure-reads-config',
    'compact-pressure-reads-config',
    'resolve-compact-spec-threshold-formula',
    'resolve-target-policy-inherits-threshold',
    'compaction-service-key',
    'compaction-engine-compact-if-needed',
    'compaction-engine-compact-now',
    'preset-service-for',
    'preset-service-for-mount-lookup',
    'agents-list-contract',
    'agent-scoped-context',
    'agent-created-lifecycle',
    'agent-status-lifecycle',
    'agent-status-running-literal',
  ]
  assert.deepEqual([...ids].sort(), [...expectedIds].sort(), '契约 id 列表与预期完全一致')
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
