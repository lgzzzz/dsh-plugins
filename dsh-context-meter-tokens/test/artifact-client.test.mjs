/**
 * 产物装配：`lib/client.js` 以正确模块 id 注册；`apply` 在 dock 槽声明时注册条目并安装
 * 样式，卸载时撤销两者；条目组件按投影渲染 Token 读数并保留圆环与可访问名称。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FakeSlots,
  check,
  checkFalse,
  checkIncludes,
  checkNotIncludes,
  checkTrue,
  fakeDocument,
  finish,
  loadClientArtifact,
  platformRequire,
  pluginRoot,
} from './helpers.mjs'

const React = platformRequire('react')
const { renderToStaticMarkup } = platformRequire('react-dom/server')

const registration = loadClientArtifact()
check('模块 id', registration.id, 'dsh-context-meter-tokens')
const plugin = registration.factory((specifier) => platformRequire(specifier))
check('导出 name', plugin.name, 'dsh-context-meter-tokens')
check('导出 inject', plugin.inject, ['slots'])
checkTrue('apply 是函数', typeof plugin.apply === 'function')

console.log('--- A 产物不含旧宿主补丁 ---')
{
  const source = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  checkNotIncludes('不写原文备份', source, '.dsh-context-meter-tokens.orig')
  checkNotIncludes('不含宿主补丁函数', source, 'installContextMeterPatch')
  checkNotIncludes('不调用 clientPath', source, 'clientPath')
}

console.log('--- B 注册 dock 条目与样式 ---')
const slots = new FakeSlots()
const { doc, tags } = fakeDocument()
let reg
globalThis.document = doc
try {
  plugin.apply({ get: (name) => (name === 'slots' ? slots : undefined) })
  check('等待 dock 槽声明', slots.injections.map(item => item.key), ['conversation.composer.dock'])
  plugin.apply({ get: () => undefined })

  const dispose = slots.declare()
  check('注册一项', slots.registrations.length, 1)
  reg = slots.registrations[0]
  check('注册槽', reg.options.name, 'conversation.composer.dock')
  check('注册 id', reg.options.id, 'dsh-context-meter-tokens')
  check('注册 order 排在两个胶囊之后', reg.options.order, 10)
  check('复用 conversation 字典', reg.options.locale, 'conversation')
  checkTrue('样式已安装', tags.length === 1)
  checkIncludes('样式隐藏上游 meter', tags[0].textContent, '[data-composer-dock]:has([data-dsh-context-meter-tokens])')
  checkIncludes('隐藏规则排除自身', tags[0].textContent, ':not([data-dsh-context-meter-tokens])')
  checkIncludes('样式含插件前缀类名', tags[0].textContent, 'dsh-context-meter-tokens__root')

  dispose()
  checkTrue('卸载撤销注册', reg.disposed)
  checkTrue('卸载移除样式', tags.length === 0)
  check('撤销后无注册残留', slots.registrations.filter(item => !item.disposed).length, 0)
} finally {
  delete globalThis.document
}

console.log('--- C 控件渲染 ---')
const DICT = {
  'context.aria': params => `上下文已用 ${params.percent}`,
  'context.used': '上下文已用',
  'context.system': '系统提示词',
  'context.tools': '工具定义',
  'context.messages': '对话消息',
}
function fakeT(key, params = {}) {
  if (key === 'number.thousand') return `${params.value}K`
  if (key === 'number.million') return `${params.value}M`
  const entry = DICT[key]
  return typeof entry === 'function' ? entry(params) : entry ?? key
}
const Portal = ({ children }) => React.createElement('div', { 'data-portal': '' }, children)

const render = (props) => renderToStaticMarkup(React.createElement(reg.component, props))
{
  const html = render({
    t: fakeT,
    useProjection: (key) => {
      if (key === 'contextPressure') return { projectedTokens: 300_000, contextWindow: 500_000 }
      if (key === 'contextBreakdown') return { systemTokens: 20_000, toolsTokens: 80_000, messageTokens: 200_000 }
      return undefined
    },
    useDocumentPortal: () => Portal,
  })
  checkIncludes('读数为 300K/500K', html, '>300K/500K<')
  checkFalse('按钮文字不含百分比', html.includes('>60%<'))
  checkIncludes('aria-label 同步 Token 数', html, 'aria-label="上下文已用 300K/500K"')
  checkIncludes('圆环保留', html, '<svg')
  checkIncludes('根节点带插件标记', html, 'data-dsh-context-meter-tokens=""')
  checkIncludes('按钮带 dialog 语义', html, 'aria-haspopup="dialog"')
}

{
  const html = render({
    t: fakeT,
    useProjection: () => undefined,
    useDocumentPortal: () => Portal,
  })
  check('无投影时不渲染', html, '')
}

finish()
