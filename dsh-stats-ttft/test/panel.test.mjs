/**
 * 明细面板的服务端渲染：百分比标题 + 精确 Token 数字 + 三行明细。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ContextMeterPanel } from '../src/panel.ts'
import { check, checkIncludes, checkNotIncludes, finish } from './helpers.mjs'

const DICT = {
  'context.used': '上下文已用',
  'context.system': '系统提示词',
  'context.tools': '工具定义',
  'context.messages': '对话消息',
}

function fakeT(key, params = {}) {
  if (key === 'number.thousand') return `${params.value}K`
  if (key === 'number.million') return `${params.value}M`
  return DICT[key] ?? key
}

function render(props = {}) {
  return renderToStaticMarkup(createElement(ContextMeterPanel, {
    percent: 62,
    usedText: '300K',
    windowText: '500K',
    headBefore: '上下文已用',
    headAfter: '',
    breakdown: { systemTokens: 20_000, toolsTokens: 80_000, messageTokens: 200_000 },
    t: fakeT,
    panelRef: null,
    anchorName: '--meter',
    ...props,
  }))
}

console.log('--- A 标题与精确数字 ---')
{
  const html = render()
  checkIncludes('标题保留百分比', html, '>62%<')
  checkIncludes('右侧精确数字', html, '~300K / 500K')
  checkIncludes('标题前缀', html, '上下文已用')
  checkIncludes('标题百分比槽与共享读数解耦', html, '<span class="dsh-context-meter-tokens__percent">62%</span>')
  checkIncludes('面板可访问名称', html, 'aria-label="上下文已用"')
  checkIncludes('role dialog', html, 'role="dialog"')
  checkNotIncludes('面板标题不再出现 Token 读数', html, '上下文已用 300K/500K')
}

console.log('--- B 三行明细与分段条 ---')
{
  const html = render()
  checkIncludes('系统提示词行', html, '系统提示词')
  checkIncludes('工具定义行', html, '工具定义')
  checkIncludes('对话消息行', html, '对话消息')
  checkIncludes('明细 Token 取整格式', html, '~20K')
  checkIncludes('明细 Token 取整格式（大数）', html, '~200K')
  check('分段条段数', (html.match(/dsh-context-meter-tokens__segment/g) ?? []).length, 3)
}

console.log('--- C 无明细 ---')
{
  const html = render({ breakdown: undefined })
  checkIncludes('无明细仍有标题', html, '~300K / 500K')
  checkIncludes('无明细只有总量段', html, 'dsh-context-meter-tokens__segment')
  check('无明细不渲染 rows', html.includes('dsh-context-meter-tokens__rows'), false)
}

finish()
