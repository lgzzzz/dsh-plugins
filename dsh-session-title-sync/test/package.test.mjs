/**
 * 包形状静态测试：cordis.patch.yml 的 disable/insert 关系与 package.json 的
 * bundle/files/dependencies 形状。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = relative => readFileSync(join(root, relative), 'utf8')

test('cordis.patch.yml：禁用 session-title-llm 与 optional-session-title-all-prompts，并唯一 insert 新插件', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /^- id: session-title-llm\n  disabled: true$/m)
  assert.match(patch, /^- id: optional-session-title-all-prompts\n  disabled: true$/m)
  assert.match(patch, /^- insert:\n    - id: dsh-session-title-sync\n      name: dsh-session-title-sync$/m)
  // disable 必须发生在 insert 之前（bundle patch 顺序）。
  assert.ok(patch.indexOf('- id: session-title-llm') < patch.indexOf('- insert:'))
  assert.ok(patch.indexOf('- id: optional-session-title-all-prompts') < patch.indexOf('- insert:'))
  assert.equal((patch.match(/- id: dsh-session-title-sync/g) ?? []).length, 1)
})

test('package.json：name/bundle patch/files/scripts 与合并依赖形状', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, 'dsh-session-title-sync')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.ts')
  assert.match(pkg.description, /所有会话/)
  assert.match(pkg.description, /agent-message/)
  assert.match(pkg.description, /直写/)
  assert.equal(pkg.description.includes('all-prompts provider'), false)
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  for (const entry of ['index.ts', 'src', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md']) {
    assert.ok(pkg.files.includes(entry), entry)
  }
  assert.equal(pkg.scripts?.typecheck, 'tsc --noEmit')
  assert.equal(pkg.scripts?.test, 'node test/run-all.mjs')

  const deps = pkg.devDependencies
  for (const dependency of [
    '@deepseek-ai/cordis',
    '@deepseek-ai/schemastery',
    '@deepseek-ai/dsh-auxiliary-model',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-session-persistence',
    '@deepseek-ai/dsh-session-store',
    '@deepseek-ai/dsh-session-title',
    '@deepseek-ai/dsh-session-title-llm',
    '@deepseek-ai/dsh-timeout',
    '@types/node',
    'typescript',
  ]) {
    assert.equal(typeof deps[dependency], 'string', dependency)
  }
  // 合并后不依赖旧包名。
  assert.ok(!Object.keys(deps).some(name => name.includes('dsh-session-title-window')))
  assert.ok(!Object.keys(deps).some(name => name.includes('dsh-subagent-title-sync')))
})

test('locale 与 README 存在，中英文描述体现主/子会话、双来源、字节预算，不再说 provider', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))
  assert.match(zh.meta.title + zh.meta.description, /主会话/)
  assert.match(zh.meta.description, /子智能体/)
  assert.match(zh.meta.description, /user/)
  assert.match(zh.meta.description, /agent-message/)
  assert.match(zh.meta.description, /4096/)
  assert.ok(!/provider/i.test(zh.meta.description))
  assert.match(en.meta.description, /subagent/)
  assert.match(en.meta.description, /agent-message/)
  assert.match(en.meta.description, /4096/)
  assert.ok(!/provider/i.test(en.meta.description))
  assert.ok(read('README.md').length > 1000)
})

test('不再注册 SessionTitleService provider：无 provider/main-refresh 模块与测试，index 不调用 register', () => {
  for (const removed of [
    'src/provider.ts',
    'src/main-refresh.ts',
    'test/provider.test.mjs',
    'test/main-refresh.test.mjs',
  ]) {
    assert.equal(existsSync(join(root, removed)), false, removed)
  }
  const index = read('index.ts')
  assert.equal(index.includes('sessionTitle.register'), false)
  assert.equal(index.includes('registerMainTitleProvider'), false)
  assert.equal(index.includes('installMainTitleRefresh'), false)
  assert.equal(index.includes('OUR_PROVIDER_ID'), false)
  assert.equal(index.includes('PROVIDER_ID'), false)
})
