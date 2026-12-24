/**
 * 插件装配与产物：清单字段、导出、宿主 apply 注册的内容、构建产物检查。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANSWER_PATH, PENDING_PATH } from '../src/protocol.ts'
import { name, inject, apply, Config } from '../index.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

function fakeContext({ withSystemPrompt = false } = {}) {
  const registeredTools = []
  const routes = []
  const listeners = []
  const sections = []
  const effects = []
  const services = new Map()
  if (withSystemPrompt) {
    services.set('systemPrompt', {
      section(section) {
        sections.push(section)
        return () => {}
      },
      getSectionOrder(sectionName) {
        assert.equal(sectionName, 'TOOL_BASH')
        return 1000
      },
    })
  }
  const scope = {
    get: serviceName => services.get(serviceName),
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    inject() {},
    tools: {
      register(definition) {
        registeredTools.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
  }
  const ctx = {
    ...scope,
    inject(names, callback) {
      callback(scope)
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, registeredTools, routes, listeners, sections, effects }
}

test('清单字段、导出资源与引擎范围', () => {
  assert.equal(manifest.name, 'dsh-root-password')
  assert.equal(name, manifest.name)
  assert.equal(manifest.engines.dsh, '>=0.4.0-alpha.1 <0.4.1-0')
  assert.ok([...manifest.description].length <= 80)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  for (const file of ['cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'index.ts']) {
    assert.ok(existsSync(resolve(root, file)), `${file} 应存在`)
  }
  assert.ok(manifest.files.includes('icon.svg'))
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.files.includes('lib/client.js'))
  assert.ok(manifest.files.includes('README.md'))
  const zh = JSON.parse(readFileSync(resolve(root, 'locale/zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(resolve(root, 'locale/en.json'), 'utf8'))
  assert.ok(zh.meta.title.length > 0 && zh.meta.description.length > 0)
  assert.ok(en.meta.title.length > 0 && en.meta.description.length > 0)
  assert.match(readFileSync(resolve(root, 'icon.svg'), 'utf8'), /^<svg /)
})

test('宿主导出：name / inject / apply / Config', () => {
  assert.deepEqual(inject, ['tools', 'webServer'])
  assert.equal(typeof apply, 'function')
  assert.equal(typeof Config, 'function')
})

test('apply 注册 sudo_bash、两条路由、bash 守卫与系统提示', () => {
  const fake = fakeContext({ withSystemPrompt: true })
  apply(fake.ctx, {})
  assert.equal(fake.registeredTools.length, 1)
  const tool = fake.registeredTools[0]
  assert.equal(tool.name, 'sudo_bash')
  assert.equal(tool.host, 'bound')
  assert.equal(tool.isConcurrencySafe(), false)
  assert.match(tool.description, /root/i)
  assert.match(tool.description, /password/i)
  assert.deepEqual(tool.parameters.required, ['description', 'command'])
  assert.ok(tool.parameters.properties.command.description.includes('sudo'))
  assert.deepEqual(fake.routes.map(route => [route.kind, route.path, route.auth]), [
    ['exact', PENDING_PATH, 'required'],
    ['exact', ANSWER_PATH, 'required'],
  ])
  assert.equal(fake.listeners.length, 1)
  assert.equal(fake.listeners[0].event, 'tools/pre-execute')
  assert.equal(fake.sections.length, 1)
  assert.equal(fake.sections[0].name, 'tool:sudo_bash')
  assert.equal(fake.sections[0].order, 1001)
  assert.match(fake.sections[0].text, /sudo_bash/)
  // 关闭时执行全部 effect 清理函数不应抛错。
  for (const dispose of fake.effects) dispose()
})

test('redirectBashSudo=false 时不安装 bash 守卫', () => {
  const fake = fakeContext()
  apply(fake.ctx, { redirectBashSudo: false })
  assert.equal(fake.listeners.length, 0)
  assert.equal(fake.registeredTools.length, 1)
})

test('客户端产物：模块加载格式、必要的 UI 字符串与不使用浏览器存储', () => {
  const bundle = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  assert.match(bundle, /window\.__ModuleLoader__\.load\(/)
  assert.match(bundle, /id:\s*"dsh-root-password"/)
  assert.ok(bundle.includes('/root-password-api/pending'))
  assert.ok(bundle.includes('"dialog"') || bundle.includes("'dialog'"))
  assert.ok(!bundle.includes('localStorage'))
  assert.ok(!bundle.includes('sessionStorage'))
  assert.ok(!bundle.includes('indexedDB'))
  assert.equal(typeof Config, 'function')
})

test('客户端 bundle 作为 ModuleLoader 工厂可在无 DOM 环境下加载', () => {
  const bundle = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  let registration
  runInNewContext(bundle, {
    window: { __ModuleLoader__: { load(value) { registration = value } } },
    console,
  }, { filename: 'lib/client.js' })
  assert.equal(registration.id, 'dsh-root-password')
  const require = createRequire(import.meta.url)
  const react = require('react')
  const jsxRuntime = require('react/jsx-runtime')
  const clientExports = registration.factory(specifier => {
    if (specifier === 'react') return react
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    throw new Error(`unexpected require: ${specifier}`)
  })
  assert.equal(clientExports.name, 'dsh-root-password')
  assert.deepEqual(Array.from(clientExports.inject), ['slots', 'locale'])
  assert.equal(typeof clientExports.apply, 'function')
})
