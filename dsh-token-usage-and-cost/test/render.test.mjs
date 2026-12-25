/**
 * 真实 React 渲染：用 `react-dom/server` 渲染纯展示组件 `TodayUsageRows` 与 `MonthUsageRows`，
 * 验证行集合、读数、费用行、「切换本月 / 切换今日」两行按钮，以及峰谷价行与三枚徽章
 * （顺序、结构、文字无障碍名、红/绿主题底色、静态黑前景、OpenCode 重绘内联 SVG、固定时刻下的
 * 峰谷），且没有告警。
 *
 * 分区标题不在这里：标题由面板从注册项读（切到本月时重新注册换掉），与行渲染无关。
 * 数据获取（SSE 推送）由 `usage-client.test.mjs` 与 `plugin-apply.test.mjs` 覆盖。
 *
 * 运行：`node test/render.test.mjs`（或 pnpm test 跑全部；先 `pnpm build` 出 `lib/client.js`）。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'

import { zh } from '../src/locales.ts'
import { check, checkTrue, finish, pluginRoot } from './helpers.mjs'

const require = createRequire(import.meta.url)
const React = require('react')

/** 加载构建产物：组件用真 React 渲染，源码里的 JSX 模块不能被 Node 直接执行。 */
function loadBundle() {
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
  if (registration === null) throw new Error('bundle 没有注册到 __ModuleLoader__（先跑 pnpm build）')
  return registration.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return require(id)
    throw new Error(`产物要求了未声明的外部模块:${id}`)
  })
}

const { MonthUsageRows, TodayUsageRows } = loadBundle()

/** common 命名空间里本插件会落到的两个单位键（真实服务对本命名空间的缺键会落到 common）。 */
const COMMON = { 'number.thousand': '{value}K', 'number.million': '{value}M' }

/**
 * 固定判定时刻：UTC 周三 02:00 = 北京周三 10:00。
 * 此时 Ollama 云端谷价、OpenCode Go 峰价、DeepSeek 官方 API 峰价。
 */
const NOW = Date.UTC(2026, 10, 25, 2)

/** 按本插件中文词典（+ common 兜底）做插值。 */
const t = (key, params) => {
  const template = zh[key] ?? COMMON[key]
  if (typeof template !== 'string') throw new Error(`缺少字典键:${key}`)
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name) => (params[name] === undefined ? `{${name}}` : String(params[name])))
}

/** 一份面板合计（费用默认 ¥4.60）。 */
function totals({
  requests = 1234,
  uncachedInput = 250_000,
  output = 250_000,
  cacheRead = 750_000,
  cacheWrite = 0,
  cost = { total: 4.6, peak: 3.2, offPeak: 1.4, unpricedRequests: 0 },
} = {}) {
  const prompt = uncachedInput + cacheRead + cacheWrite
  return { uncachedInput, cacheRead, cacheWrite, output, prompt, total: prompt + output, requests, cost }
}

/** 渲染并收集 React 的告警（渲染期不该有）。 */
function renderElement(element) {
  const messages = []
  const originalError = console.error
  const originalWarn = console.warn
  console.error = (...args) => messages.push(args.map(String).join(' '))
  console.warn = (...args) => messages.push(args.map(String).join(' '))
  try {
    const html = renderToStaticMarkup(element)
    return { html, warnings: messages }
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }
}

/** 渲染今日视图。 */
function render(value, onSwitchMonth = () => {}, now = NOW) {
  return renderElement(React.createElement(TodayUsageRows, { totals: value, t, onSwitchMonth, now }))
}

/** 渲染本月视图。 */
function renderMonth(value, onSwitchToday = () => {}, now = NOW) {
  return renderElement(React.createElement(MonthUsageRows, { totals: value, t, onSwitchToday, now }))
}

/** 从 HTML 里取标签文本，确认顺序。 */
function labels(html) {
  return [...html.matchAll(/data-row-part="content">([^<]*)</g)].map(match => match[1])
}

/** 从 HTML 里取每行的 data-today-token-usage 键，确认行顺序。 */
function rowKeys(html) {
  return [...html.matchAll(/data-today-token-usage="([^"]+)"/g)].map(match => match[1])
}

/** 从 HTML 里取出峰谷价那一行的标记。 */
function peakRowOf(html) {
  return html.match(/<div data-session-panel-row="" data-today-token-usage="peak">[\s\S]*?<\/div>/)?.[0] ?? ''
}

/**
 * 从峰谷行里取出三枚徽章的属性。
 * @returns {{ title: string, ariaLabel: string, provider: string, period: string, style: string }[]}
 */
function badgesOf(html) {
  return [...html.matchAll(/<span role="img" title="([^"]*)" aria-label="([^"]*)" data-provider="([^"]*)" data-period="([^"]*)" style="([^"]*)">/g)]
    .map(match => ({
      title: match[1],
      ariaLabel: match[2],
      provider: match[3],
      period: match[4],
      style: match[5],
    }))
}

console.log('--- R① 今日视图：切换本月 + 峰谷价 + 七项读数 + 费用 ---')
const filled = render(totals())
check('标签顺序', labels(filled.html), ['切换本月', '峰谷价', '总用量', '请求数', '缓存命中', '未缓存输入', '缓存读取', '输出', '费用'])
check('行键顺序', rowKeys(filled.html), ['switch-month', 'peak', 'total', 'requests', 'cache-hit', 'uncached-input', 'cache-read', 'output', 'cost'])
check('行数', (filled.html.match(/data-session-panel-row/g) ?? []).length, 9)
checkTrue('总用量 1.3M', filled.html.includes('>1.3M<'))
checkTrue('请求数完整显示 1,234', filled.html.includes('>1,234<'))
checkTrue('缓存命中 75%', filled.html.includes('>75%<'))
checkTrue('未缓存输入 250K', filled.html.includes('>250K<'))
checkTrue('费用只显示总额 ¥4.60', filled.html.includes('>¥4.60<'))
checkTrue('不再显示峰谷拆分', !filled.html.includes('高峰'))
// 切换行 1 个 + 峰谷行 1 个时钟字形 + 3 个品牌图标 + 七项读数各 1 个。
check('图标数（含三枚品牌图标）', (filled.html.match(/<svg/g) ?? []).length, 12)
check('渲染期无告警', filled.warnings, [])

console.log('--- R② 有缓存写入：多一行 ---')
const withWrite = render(totals({ cacheWrite: 1111 }))
check('十行', (withWrite.html.match(/data-session-panel-row/g) ?? []).length, 10)
check('写入行标签', labels(withWrite.html), ['切换本月', '峰谷价', '总用量', '请求数', '缓存命中', '未缓存输入', '缓存读取', '缓存写入', '输出', '费用'])
checkTrue('写入值 1.1K', withWrite.html.includes('>1.1K<'))
// 命中率 = 750000 / (250000 + 750000 + 1111)
checkTrue('命中率按三桶算', withWrite.html.includes('>75%<'))
check('无告警', withWrite.warnings, [])

console.log('--- R③ 有输入但没有命中：命中行显示 0% ---')
const noHit = render(totals({ uncachedInput: 10, output: 5, cacheRead: 0 }))
check('标签', labels(noHit.html), ['切换本月', '峰谷价', '总用量', '请求数', '缓存命中', '未缓存输入', '缓存读取', '输出', '费用'])
checkTrue('0%', noHit.html.includes('>0%<'))
checkTrue('总用量 15', noHit.html.includes('>15<'))

console.log('--- R④ 只有输出、没有输入：不显示命中行 ---')
const outputOnly = render(totals({ uncachedInput: 0, output: 5, cacheRead: 0, requests: 1 }))
check('标签', labels(outputOnly.html), ['切换本月', '峰谷价', '总用量', '请求数', '未缓存输入', '缓存读取', '输出', '费用'])

console.log('--- R⑤ 合计为 0：渲染为空 ---')
const empty = render(totals({ uncachedInput: 0, output: 0, cacheRead: 0, requests: 0 }))
check('空字符串', empty.html, '')
check('无告警', empty.warnings, [])

console.log('--- R⑥ 费用行：全部未计价时显示「—」，不写成 ¥0.00 ---')
const unpriced = render(totals({
  cost: { total: 0, peak: 0, offPeak: 0, unpricedRequests: 3 },
}))
checkTrue('显示「—」', unpriced.html.includes('>—<'))
checkTrue('不出现 ¥0.00', !unpriced.html.includes('¥0.00'))

console.log('--- R⑦ 「切换本月」行是按钮：紧贴标题、可点、有 aria-label ---')
checkTrue('body 是 button', /data-row-part="body"[^>]*aria-label="切换到本月用量"/.test(filled.html))
checkTrue('切换行排在最上面', labels(filled.html)[0] === '切换本月')
checkTrue('按钮可聚焦（type=button）', /<button[^>]*type="button"[^>]*data-row-part="body"/.test(filled.html))

console.log('--- R⑧ 本月视图：切换今日 + 同一套指标（没有「本月合计」行） ---')
const month = renderMonth(totals({ requests: 12_345, uncachedInput: 1_000_000, output: 500_000, cacheRead: 2_000_000, cost: { total: 12.34, peak: 9, offPeak: 3.34, unpricedRequests: 0 } }))
check('标签', labels(month.html), ['切换今日', '峰谷价', '总用量', '请求数', '缓存命中', '未缓存输入', '缓存读取', '输出', '费用'])
check('本月行键顺序', rowKeys(month.html), ['switch-today', 'peak', 'total', 'requests', 'cache-hit', 'uncached-input', 'cache-read', 'output', 'cost'])
checkTrue('本月请求数完整显示 12,345', month.html.includes('>12,345<'))
checkTrue('本月总用量 3.5M', month.html.includes('>3.5M<'))
checkTrue('本月未缓存输入 1M', month.html.includes('>1M<'))
checkTrue('没有「本月合计」行', !month.html.includes('本月合计'))
checkTrue('本月费用 ¥12.34', month.html.includes('>¥12.34<'))
checkTrue('本月费用同样只显示总额', !month.html.includes('高峰'))
checkTrue('切换今日是按钮', /aria-label="切换到今日用量"/.test(month.html))
/** 取第一行的图标（切换行排在最上面）。 */
const firstIcon = html => html.match(/<svg[\s\S]*?<\/svg>/)?.[0]
check('两种视图的切换行用同一个图标', firstIcon(filled.html), firstIcon(month.html))
check('渲染期无告警', month.warnings, [])

console.log('--- R⑨ 本月视图：当月为 0 时渲染为空 ---')
check('空字符串', renderMonth(totals({ uncachedInput: 0, output: 0, cacheRead: 0, requests: 0 })).html, '')

console.log('--- R⑩ 本月视图：未计价模型同样显示「—」 ---')
const monthUnpriced = renderMonth(totals({
  cost: { total: 0, peak: 0, offPeak: 0, unpricedRequests: 2 },
}))
checkTrue('显示「—」', monthUnpriced.html.includes('>—<'))

console.log('--- R⑪ 每一行都是单行：不再有 lines / detail 两行结构 ---')
checkTrue('今日视图没有两行行', !filled.html.includes('data-row-part="lines"') && !filled.html.includes('data-row-part="detail"'))
checkTrue('本月视图没有两行行', !month.html.includes('data-row-part="lines"') && !month.html.includes('data-row-part="detail"'))

console.log('--- R⑫ 峰谷行结构：紧跟切换行、位于指标行之前，body 含 icon + content，trailing 含三枚徽章 ---')
for (const [view, html] of [['今日', filled.html], ['本月', month.html]]) {
  const peak = peakRowOf(html)
  checkTrue(`${view}：有峰谷行`, peak !== '')
  checkTrue(`${view}：body 是 span（不可点）`, peak.startsWith('<div data-session-panel-row="" data-today-token-usage="peak"><span data-row-part="body">'))
  checkTrue(`${view}：icon 内是时钟字形`, /<span data-row-part="icon" aria-hidden="true"><svg[^>]*viewBox="0 0 16 16"/.test(peak))
  checkTrue(`${view}：content 文案是「峰谷价」`, peak.includes('<span data-row-part="content">峰谷价</span>'))
  checkTrue(`${view}：trailing 包着三枚徽章`, /<span data-row-part="trailing">[\s\S]*<\/span><\/div>$/.test(peak) && badgesOf(peak).length === 3)
  check(`${view}：行内 svg 数 = 时钟 1 + 品牌 3`, (peak.match(/<svg/g) ?? []).length, 4)
  check(`${view}：没有 <img>（OpenCode 为内联 SVG）`, (peak.match(/<img\b/g) ?? []).length, 0)
  check(`${view}：徽章顺序`, badgesOf(peak).map(badge => badge.provider), ['ollama', 'opencode-go', 'deepseek'])
  checkTrue(`${view}：徽章都带非空的 title 与 aria-label 文案`, badgesOf(peak).every(badge => badge.title.length > 0 && badge.ariaLabel.length > 0))
  checkTrue(`${view}：图标本身对读屏隐藏（4 个 svg）`, (peak.match(/<svg[^>]*aria-hidden="true"/g) ?? []).length === 4)
  check(`${view}：OpenCode 徽章内是内联 <svg>`, (peak.match(/<span role="img"[^>]*data-provider="opencode-go"[^>]*>([\s\S]*?)<\/span>/)?.[1] ?? '').includes('<svg'), true)
}

console.log('--- R⑬ 峰谷徽章文案与颜色：UTC 周三 02:00（北京 10:00）---')
{
  const badges = badgesOf(peakRowOf(filled.html))
  check('数据属性：Ollama 谷 / OpenCode 峰 / DeepSeek 峰', badges.map(badge => [badge.provider, badge.period]), [
    ['ollama', 'off-peak'],
    ['opencode-go', 'peak'],
    ['deepseek', 'peak'],
  ])
  check('title 与 aria-label 含提供商与峰/谷', badges.map(badge => [badge.title, badge.ariaLabel]), [
    ['Ollama 云端：谷价', 'Ollama 云端：谷价'],
    ['OpenCode Go：峰价', 'OpenCode Go：峰价'],
    ['DeepSeek 官方 API：峰价', 'DeepSeek 官方 API：峰价'],
  ])
  checkTrue('谷价用亮绿 success 底 + 静态黑前景', badges[0].style.includes('background:var(--dsw-alias-state-success-primary)') && badges[0].style.includes('color:var(--dsw-static-neutral-1000)'))
  checkTrue('峰价用亮红 error 底 + 静态黑前景', badges[1].style.includes('background:var(--dsw-alias-state-error-primary)') && badges[2].style.includes('background:var(--dsw-alias-state-error-primary)') && badges[1].style.includes('color:var(--dsw-static-neutral-1000)') && badges[2].style.includes('color:var(--dsw-static-neutral-1000)'))
  checkTrue('三枚徽章前景统一用静态黑 --dsw-static-neutral-1000', badges.every(badge => badge.style.includes('color:var(--dsw-static-neutral-1000)')))
  checkTrue('徽章样式不硬编码色值', badges.every(badge => !/#[0-9a-fA-F]{3,8}\b/.test(badge.style)))
  const peak = peakRowOf(filled.html)
  check('Ollama / DeepSeek 保持 24 格 14px 图标', (peak.match(/<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"/g) ?? []).length, 2)
  const openCodeMatch = peak.match(/<svg width="16" height="9" viewBox="0 0 64 36" fill="currentColor" aria-hidden="true" focusable="false">([\s\S]*?)<\/svg>/)
  const openCodeSvg = openCodeMatch?.[1] ?? ''
  checkTrue('OpenCode 是内联 SVG（viewBox 0 0 64 36，width 16 / height 9，fill currentColor）', openCodeMatch !== null)
  check('OpenCode 的矩形数量', (openCodeSvg.match(/<rect /g) ?? []).length, 9)
  check('OpenCode 内没有 path', (openCodeSvg.match(/<path /g) ?? []).length, 0)
  const openCodeRects = [...openCodeSvg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)]
    .map(match => match.slice(1, 5).map(Number))
  check('OpenCode 9 个矩形的坐标与 G / O 网格一致', openCodeRects, [
    [0, 0, 29, 8],
    [0, 8, 8, 20],
    [0, 28, 29, 8],
    [14, 14, 15, 8],
    [21, 22, 8, 6],
    [35, 0, 29, 8],
    [35, 28, 29, 8],
    [35, 8, 8, 20],
    [56, 8, 8, 20],
  ])
  checkTrue('OpenCode 内部没有 image / 外部引用', !openCodeSvg.includes('<image') && !openCodeSvg.includes('href') && !openCodeSvg.includes('url('))
  checkTrue('旧 OpenCode SVG path 不再出现（新图形为矩形重绘）', !peak.includes('M180 240H60V120H180V240Z')
    && !peak.includes('M180 60H60V240H180V60ZM240 300H0V0H240V300Z')
    && !peak.includes('M8.40005')
    && !peak.includes('viewBox="0 0 240 300"'))
  checkTrue('峰谷行不再出现 <img> / PNG data URL', !peak.includes('<img') && !peak.includes('data:image'))
  checkTrue('三枚品牌 SVG 都填充 currentColor', (peak.match(/fill="currentColor"/g) ?? []).length === 3)
  checkTrue('不再出现旧的 inverted 前景 token', !peak.includes('--dsw-alias-label-primary-inverted'))
  checkTrue('不再出现 OpenCode 的硬编码颜色 #1F1F1F', !peak.includes('#1F1F1F'))
}

console.log('--- R⑭ 同一组件随传入时刻换状态：UTC 周三 12:30 与周六 12:30 ---')
{
  const noon = badgesOf(peakRowOf(render(totals(), () => {}, Date.UTC(2026, 10, 25, 12, 30)).html))
  check('周三 12:30：Ollama 峰 / OpenCode 谷 / DeepSeek 谷', noon.map(badge => [badge.provider, badge.period]), [
    ['ollama', 'peak'],
    ['opencode-go', 'off-peak'],
    ['deepseek', 'off-peak'],
  ])
  check('周三 12:30 文案', noon.map(badge => badge.title), ['Ollama 云端：峰价', 'OpenCode Go：谷价', 'DeepSeek 官方 API：谷价'])
  checkTrue('峰/谷底色随状态翻转', noon[0].style.includes('var(--dsw-alias-state-error-primary)') && noon[1].style.includes('var(--dsw-alias-state-success-primary)') && noon[2].style.includes('var(--dsw-alias-state-success-primary)'))
  const weekend = badgesOf(peakRowOf(render(totals(), () => {}, Date.UTC(2026, 10, 28, 12, 30)).html))
  check('周六 12:30 三家全谷价', weekend.map(badge => badge.period), ['off-peak', 'off-peak', 'off-peak'])
  const weekendMonth = badgesOf(peakRowOf(renderMonth(totals(), () => {}, Date.UTC(2026, 10, 28, 12, 30)).html))
  check('本月视图同样显示三家徽章', weekendMonth.map(badge => [badge.provider, badge.period]), [
    ['ollama', 'off-peak'],
    ['opencode-go', 'off-peak'],
    ['deepseek', 'off-peak'],
  ])
}

finish()
