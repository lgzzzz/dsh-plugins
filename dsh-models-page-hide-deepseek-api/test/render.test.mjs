/**
 * 真实 React 渲染：用 `react-dom/server` 把产物里的标记组件渲染成 HTML，验证它在真 React
 * （自动 JSX 运行时与属性序列化）下输出只有那个不可见的标记元素，其它提供方输出为空。
 *
 * 元素树的逐项断言在 `artifact.test.mjs`；这里补的是「真 React 不抛」与「没有任何可见文字」。
 *
 * 运行：`node test/render.test.mjs`（或 pnpm test 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'

import { check, checkTrue, finish, pluginRoot } from './helpers.mjs'
import { DEEPSEEK_API_PROVIDER, MARKER_ATTRIBUTE } from '../src/registration.ts'

const require = createRequire(import.meta.url)

const documentStub = {
  querySelector: () => null,
  createElement: (tag) => ({ tag, dataset: {}, textContent: '' }),
  head: { appendChild: () => {} },
}

/** 载入产物并返回它的插件对象；`react` 交给真 React。 */
function loadPlugin() {
  let registration = null
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => { registration = value },
    },
  }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    delete globalThis.window
  }
  if (registration === null) throw new Error('bundle 没有注册到 __ModuleLoader__')
  return registration.factory((id) => {
    if (id === 'react') return require('react')
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return require(id)
    throw new Error(`产物要求了未声明的外部模块:${id}`)
  })
}

const plugin = loadPlugin()
const registrations = []
const ctx = {
  slots: {
    inject: (slot, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  },
}

globalThis.document = documentStub
try {
  plugin.apply(ctx)
} finally {
  delete globalThis.document
}

const component = registrations[0]?.component

/** 渲染一次并收集 React 的告警（渲染期不该有）。 */
function render(providerId) {
  const messages = []
  const originalError = console.error
  const originalWarn = console.warn
  console.error = (...args) => messages.push(args.map(String).join(' '))
  console.warn = (...args) => messages.push(args.map(String).join(' '))
  try {
    const html = renderToStaticMarkup(require('react').createElement(component, {
      provider: { provider: providerId, displayName: providerId, settingsNs: 'ns', settingsPath: [], active: true },
      configured: true,
      keyConfigured: false,
    }))
    return { html, messages }
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }
}

console.log('--- R① DeepSeek API：只有一个不可见标记 ---')
{
  const { html, messages } = render(DEEPSEEK_API_PROVIDER)
  check('渲染无告警', messages, [])
  checkTrue('输出 span', html.startsWith('<span'))
  checkTrue('元素 hidden', /\shidden(?:="")?(?=[\s>])/.test(html))
  checkTrue('对读屏隐藏', html.includes('aria-hidden="true"'))
  checkTrue('带隐藏标记属性', html.includes(`${MARKER_ATTRIBUTE}=""`))
  check('没有文字内容', html.replace(/<span[^>]*>/, ''), '</span>')
}

console.log('--- R② 其它提供方：输出为空 ---')
{
  check('DeepSeek 账号', render('deepseek-account').html, '')
  check('第三方提供方', render('opencode-go').html, '')
}

finish()
