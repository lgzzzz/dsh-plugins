/**
 * 「当前会话」高亮的样式表：两处选中态都带品牌色浅底、深色主题单独一档；
 * 只改背景色——不碰字号 / 字重 / 行高 / 字色 / 尺寸 / 内边距 / 边框，也不带 !important。
 *
 * 运行：`node test/css-highlight.test.mjs`（或 pnpm test）。
 */
import {
  CSS,
  DARK_THEME_SELECTOR,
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

const declarations = CSS.replace(/\/\*[\s\S]*?\*\//g, '').trim()
const blocks = [...declarations.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((match) => ({
  selectors: match[1].split(',').map((selector) => selector.trim()).filter((selector) => selector !== ''),
  body: match[2].trim(),
}))
const selectors = blocks.flatMap((block) => block.selectors)

check('两段规则（浅色 / 深色）', blocks.length, 2)
checkTrue('会话行选中态锚点', CSS.includes(SESSION_ROW_SELECTOR))
checkTrue('搜索结果行选中态锚点', CSS.includes(SEARCH_RESULT_ROW_SELECTOR))
checkTrue('两处选中态都有 aria-selected 标记', selectors.filter((selector) => selector.includes('[aria-selected="true"]')).length === 4)
checkTrue('深色主题用 body 属性选择', CSS.includes(`body[data-ds-dark-theme] `))
check('深色主题标记', DARK_THEME_SELECTOR, 'body[data-ds-dark-theme]')
checkTrue('浅色主题 24% 品牌色底', CSS.includes('color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, var(--dsw-specific-sidebar-fill))'))
checkTrue('深色主题 36% 品牌色底', CSS.includes('color-mix(in srgb, var(--dsw-alias-state-business-primary) 36%, var(--dsw-specific-sidebar-fill))'))
checkTrue('底色混进左栏底色（不透明，三端同色）', blocks.every((block) => block.body.includes('var(--dsw-specific-sidebar-fill)')))
checkTrue('底色不含 transparent（结果不随底座变化）', !declarations.includes('transparent'))
checkTrue('底色是唯一的声明属性', blocks.every((block) => /^background-color:[^;]+;$/.test(block.body)))
checkTrue('不钉 !important', !declarations.includes('!important'))
checkTrue('不碰字重', !/(?:^|[^-\w])font-weight\s*:/.test(declarations))
checkTrue('不碰字号', !/(?:^|[^-\w])font-size\s*:/.test(declarations))
checkTrue('不碰行高', !/(?:^|[^-\w])line-height\s*:/.test(declarations))
checkTrue('不碰字色', !/(?:^|[^-\w])color\s*:/.test(declarations))
checkTrue('不碰高度', !/(?:^|[^-\w])height\s*:/.test(declarations))
checkTrue('不碰宽度', !/(?:^|[^-\w])width\s*:/.test(declarations))
checkTrue('不碰内边距', !/(?:^|[^-\w])padding(?:-[a-z]+)?\s*:/.test(declarations))
checkTrue('不碰外边距', !/(?:^|[^-\w])margin(?:-[a-z]+)?\s*:/.test(declarations))
checkTrue('不声明边框（不画左缘亮边）', !/(?:^|[^-\w])border(?:-[a-z]+)*\s*:/.test(declarations))
checkTrue('不碰显示与否', !/(?:^|[^-\w])display\s*:/.test(declarations))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
