/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 /
 * inject 声明、样式注入、子槽注册，以及标记组件对「DeepSeek API」与其它提供方的不同输出。
 *
 * 运行：`node test/artifact.test.mjs`（或 pnpm test 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { check, checkTrue, finish, pluginRoot } from './helpers.mjs'
import { DEEPSEEK_API_PROVIDER, MARKER_ATTRIBUTE, REGISTRATION_KEY, SLOT } from '../src/registration.ts'

const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() }
  },
  Fragment: Symbol.for('react.fragment'),
}

/** 自动 JSX 运行时的桩：与真运行时同形，props 原样保留、children 摊平。 */
function jsxElement(type, props) {
  const { children, ...rest } = props ?? {}
  return {
    type,
    props: rest,
    children: children === undefined ? [] : (Array.isArray(children) ? children.flat() : [children]),
  }
}

const jsxRuntimeStub = { Fragment: reactStub.Fragment, jsx: jsxElement, jsxs: jsxElement, jsxDEV: jsxElement }

const styleTags = []
const documentStub = {
  querySelector: (selector) => styleTags.find((tag) => selector.includes(tag.dataset.pluginCss)) ?? null,
  createElement: (tag) => ({ tag, dataset: {}, textContent: '' }),
  head: { appendChild: (element) => { styleTags.push(element) } },
}

/** 载入产物并返回它的插件对象。 */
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
    if (id === 'react') return reactStub
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntimeStub
    throw new Error(`产物要求了未声明的外部模块:${id}`)
  })
}

console.log('--- B① bundle 注册 / 插件声明 ---')
const plugin = loadPlugin()
check('模块 id', plugin.name, 'dsh-models-page-hide-deepseek-api')
check('inject 声明', plugin.inject, ['slots'])

console.log('--- B② apply：样式与子槽注册 ---')
const registrations = []
const injections = []
const ctx = {
  slots: {
    inject: (slot, callback) => {
      injections.push(slot)
      return callback()
    },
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

check('样式注入一次', styleTags.length, 1)
checkTrue('样式按槽包装与标记隐藏卡片所在行', styleTags[0]?.textContent?.includes(
  `li:has(> [data-slot="${SLOT}"][data-plugin="dsh-models-page-hide-deepseek-api"] > [${MARKER_ATTRIBUTE}])`,
) === true)
check('等待提供方卡片子槽', injections, [SLOT])
check('只注册一项', registrations.length, 1)
check('注册选项', registrations[0]?.options, { name: SLOT, key: REGISTRATION_KEY })

console.log('--- B③ 标记组件：DeepSeek API 与其它提供方 ---')
const component = registrations[0]?.component

/** 按子槽 owner props 造一次渲染。 */
function marker(providerId) {
  return component({
    provider: { provider: providerId, displayName: providerId, settingsNs: 'ns', settingsPath: [], active: true },
    configured: true,
    keyConfigured: false,
  })
}

const deepseekApi = marker(DEEPSEEK_API_PROVIDER)
check('DeepSeek API：渲染一个标记元素', deepseekApi?.type, 'span')
check('DeepSeek API：元素不可见', deepseekApi?.props?.hidden, true)
check('DeepSeek API：对读屏隐藏', deepseekApi?.props?.['aria-hidden'], 'true')
check('DeepSeek API：带隐藏标记', deepseekApi?.props?.[MARKER_ATTRIBUTE], '')
check('DeepSeek API：无子节点（不渲染文字）', deepseekApi?.children, [])

check('DeepSeek 账号：渲染为空', marker('deepseek-account'), null)
check('其它提供方：渲染为空', marker('opencode-go'), null)

finish()
