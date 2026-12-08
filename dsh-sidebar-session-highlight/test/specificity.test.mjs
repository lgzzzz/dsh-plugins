/**
 * 级联位置：本插件的行选择器必须在特异性上严格压过上游那两条同值底色
 * （`.…_sessionRow.…_selected` 与 `.…_sessionRow:hover`，都是 (0,2,0) 且不带 !important），
 * 否则插件 `<style>` 与模块样式谁先挂上决定胜负，高亮会时有时无。
 *
 * 上游选择器不是抄来的：从本机安装的 `@deepseek-ai/dsh-client-ui-workspace` 构建产物里读出真实
 * 选择器文本，按 CSS 特异性规则算 (id, 类/属性/伪类, 元素/伪元素) 三元组再比较。
 * 本机没有安装 DSH 时跳过（`DSH_CSS_STRICT=1` 时改为失败，与 check-css 同一口径）。
 *
 * 运行：`node test/specificity.test.mjs`。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshRoot } from '../../scripts/dsh-root.mjs'
import {
  CSS,
  SEARCH_RESULT_ROW_SELECTOR,
  SESSION_ROW_SELECTOR,
} from '../src/css-highlight.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}
function checkTrue(label, value) { check(label, value === true, true) }

/**
 * 算一个选择器的特异性。
 * @param {string} selector - 单条选择器（不含前导逗号与 `{}`）。
 * @returns {[number, number, number]} (id, 类/属性/伪类, 元素/伪元素)。
 */
function specificity(selector) {
  let ids = 0
  let classes = 0
  let elements = 0
  let index = 0
  const readIdent = () => {
    while (index < selector.length && /[\w-]/.test(selector[index])) index += 1
  }
  while (index < selector.length) {
    const char = selector[index]
    if (char === '#') {
      ids += 1
      index += 1
      readIdent()
    } else if (char === '.') {
      classes += 1
      index += 1
      readIdent()
    } else if (char === '[') {
      classes += 1
      let depth = 0
      do {
        if (selector[index] === '[') depth += 1
        else if (selector[index] === ']') depth -= 1
        index += 1
      } while (index < selector.length && depth > 0)
    } else if (char === ':') {
      if (selector[index + 1] === ':') {
        elements += 1
        index += 2
        readIdent()
      } else {
        classes += 1
        index += 1
        readIdent()
        if (selector[index] === '(') {
          let depth = 0
          do {
            if (selector[index] === '(') depth += 1
            else if (selector[index] === ')') depth -= 1
            index += 1
          } while (index < selector.length && depth > 0)
        }
      }
    } else if (/[A-Za-z]/.test(char)) {
      elements += 1
      readIdent()
    } else {
      index += 1
    }
  }
  return [ids, classes, elements]
}

/** 三元组的字典序比较；`a` 严格大于 `b` 时为 true。 */
function greater(a, b) {
  for (let at = 0; at < 3; at += 1) {
    if (a[at] !== b[at]) return a[at] > b[at]
  }
  return false
}

// 自己的选择器：三元组按公式断言，与上游无关的那部分先钉死。
check('会话行选择器 (0,3,0)', JSON.stringify(specificity(SESSION_ROW_SELECTOR)), JSON.stringify([0, 3, 0]))
check('搜索结果行选择器 (0,3,0)', JSON.stringify(specificity(SEARCH_RESULT_ROW_SELECTOR)), JSON.stringify([0, 3, 0]))
check('深色主题行选择器 (0,4,1)', JSON.stringify(specificity(`body[data-ds-dark-theme] ${SESSION_ROW_SELECTOR}`)), JSON.stringify([0, 4, 1]))

/** 上游构建产物里的选择器文本；读不到对应规则时返回 null。 */
function upstreamSelector(text, pattern, label) {
  const match = text.match(pattern)
  if (match === null) {
    console.log(`FAIL 上游 ${label} 选择器没读到 — 上游构建产物结构变了，本测试需要更新`)
    failures += 1
    return null
  }
  return match[1]
}

const dshRoot = resolveDshRoot()
const lib = dshRoot === null ? null : join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-workspace', 'lib')
const clientFile = lib === null ? null : join(lib, 'client.js')

if (clientFile === null || !existsSync(clientFile)) {
  const reason = '本机没有安装 DSH 或找不到 dsh-client-ui-workspace 的构建产物，跳过上游特异性对照。'
  if (process.env.DSH_CSS_STRICT === '1') {
    console.log(`FAIL ${reason}`)
    process.exitCode = 1
  } else {
    console.log(`skip ${reason}`)
  }
} else {
  const text = readFileSync(clientFile, 'utf8')
  const selected = upstreamSelector(text, /(\.[A-Za-z0-9_-]+_sessionRow\.[A-Za-z0-9_-]+_selected)\{/, '会话行选中态')
  const hover = upstreamSelector(text, /(\.[A-Za-z0-9_-]+_sessionRow:hover)\{/, '会话行悬停态')
  const searchSelected = upstreamSelector(text, /(\.[A-Za-z0-9_-]+_searchResultRow\.[A-Za-z0-9_-]+_selected)\{/, '搜索结果行选中态')

  if (selected !== null && hover !== null && searchSelected !== null) {
    check('上游选中态是 (0,2,0)', JSON.stringify(specificity(selected)), JSON.stringify([0, 2, 0]))
    check('上游悬停态是 (0,2,0)', JSON.stringify(specificity(hover)), JSON.stringify([0, 2, 0]))
    check('上游搜索结果选中态是 (0,2,0)', JSON.stringify(specificity(searchSelected)), JSON.stringify([0, 2, 0]))
    checkTrue('会话行选择器压过上游选中态', greater(specificity(SESSION_ROW_SELECTOR), specificity(selected)))
    checkTrue('会话行选择器压过上游悬停态', greater(specificity(SESSION_ROW_SELECTOR), specificity(hover)))
    checkTrue('搜索结果行选择器压过上游选中态', greater(specificity(SEARCH_RESULT_ROW_SELECTOR), specificity(searchSelected)))
  }
}

checkTrue('样式表里没有 !important', !CSS.replace(/\/\*[\s\S]*?\*\//g, '').includes('!important'))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
