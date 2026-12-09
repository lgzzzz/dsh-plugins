/**
 * 样式：只挂一张 `<style>`，规则只认带标记的直接子元素，并且不靠 `!important`。
 *
 * 规则落空时页面「什么都不发生」——DeepSeek API 卡片照常显示，不会有报错。所以这里把
 * 选择器、声明与幂等性都钉住。
 *
 * 运行：`node test/styles.test.mjs`（或 pnpm test 跑全部）。
 */
import { STYLE_TAG_ID, ensureStyles } from '../src/styles.ts'
import { MARKER_ATTRIBUTE, SLOT } from '../src/registration.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/** 造一个最小文档：记录 appendChild 与 querySelector 的调用。 */
function documentStub() {
  const appended = []
  const existing = []
  const queries = []
  return {
    appended,
    existing,
    queries,
    querySelector: (selector) => {
      queries.push(selector)
      return existing.find((tag) => selector.includes(tag.dataset.pluginCss)) ?? null
    },
    createElement: (tag) => ({ tag, dataset: {}, textContent: '' }),
    head: { appendChild: (element) => { appended.push(element) } },
  }
}

console.log('--- S① 首次挂载 ---')
{
  const doc = documentStub()
  ensureStyles(doc)
  check('只挂一张样式表', doc.appended.length, 1)
  const tag = doc.appended[0]
  check('元素是 <style>', tag.tag, 'style')
  check('样式表标记', tag.dataset.pluginCss, STYLE_TAG_ID)
  check('样式表归属', tag.dataset.plugin, 'dsh-models-page-hide-deepseek-api')

  console.log('--- S② 规则内容 ---')
  checkTrue('按槽包装与标记定位卡片所在行', tag.textContent.includes(
    `li:has(> [data-slot="${SLOT}"][data-plugin="dsh-models-page-hide-deepseek-api"] > [${MARKER_ATTRIBUTE}])`,
  ))
  checkTrue('整行不显示', tag.textContent.includes('display: none'))
  checkTrue('不靠 !important（特异度已高于上游卡片类）', !tag.textContent.includes('!important'))
  checkTrue('不误伤其它 li（选择器要求直接子元素带标记）', !/\bli\s*\{/.test(tag.textContent))

  console.log('--- S③ 幂等 ---')
  doc.existing.push(tag)
  ensureStyles(doc)
  check('已有样式表时不再追加', doc.appended.length, 1)
  check('用样式表标记查询', doc.queries.at(-1), `style[data-plugin-css="${STYLE_TAG_ID}"]`)
}

finish()
