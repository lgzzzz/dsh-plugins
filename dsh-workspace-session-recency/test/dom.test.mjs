/**
 * 页面层：文案识别与两个入口判定（用最小 DOM 替身，不引入 jsdom）。
 *
 * 运行：`node test/dom.test.mjs`
 */
import assert from 'node:assert/strict'
import {
  MANUAL_HIDDEN_ATTRIBUTE,
  isManualOptionClick,
  isSessionRowTarget,
  labelsUsable,
  readOrderLabels,
  releaseMenus,
  syncManualOption,
  syncMenus,
} from '../src/dom.ts'

const labels = { manual: 'Manual', updated: 'Last updated' }

console.log('--- 文案读取 ---')
assert.deepEqual(readOrderLabels((key) => ({ 'orderBy.manual': '手动', 'orderBy.updated': '最近更新' })[key]), {
  manual: '手动',
  updated: '最近更新',
})

console.log('--- 文案可用性 ---')
assert.equal(labelsUsable(labels), true)
assert.equal(labelsUsable({ manual: '', updated: 'Last updated' }), false)
assert.equal(labelsUsable({ manual: 'Same', updated: 'Same' }), false)

console.log('--- 会话行拖动目标 ---')
{
  const row = {}
  const child = { closest: (selector) => (selector === '[data-row-key^="session:"]' ? row : null) }
  assert.equal(isSessionRowTarget(child), true)
  assert.equal(isSessionRowTarget(null), false)
  assert.equal(isSessionRowTarget({ closest: () => null }), false)
}

function menuItem(text) {
  const item = {
    textContent: text,
    closest: (selector) => {
      if (selector === 'button[role="menuitem"]') return item
      if (selector === '[role="menu"]') return item.menu
      return null
    },
  }
  return item
}

function menuWith(texts) {
  const items = texts.map(menuItem)
  const menu = { querySelectorAll: () => items }
  for (const item of items) item.menu = menu
  return { menu, items }
}

console.log('--- 手动项点击判定 ---')
{
  const { items } = menuWith(['Manual', 'Last updated'])
  assert.equal(isManualOptionClick(items[0], labels), true)
  assert.equal(isManualOptionClick(items[1], labels), false)
}

console.log('--- 其它菜单里同名的项不吞 ---')
{
  const { items } = menuWith(['Manual', 'Rename'])
  assert.equal(isManualOptionClick(items[0], labels), false)
}

console.log('--- 文案不可用时不做匹配 ---')
{
  const { items } = menuWith(['Manual', 'Last updated'])
  assert.equal(isManualOptionClick(items[0], { manual: '', updated: '' }), false)
}

/** 带属性表的菜单项替身：`syncManualOption` 只碰 textContent / style / 四个属性操作。 */
function fakeItem(text) {
  const attributes = new Map()
  const style = {
    display: '',
    removeProperty(property) {
      if (property === 'display') style.display = ''
    },
  }
  return {
    textContent: text,
    style,
    setAttribute: (name, value) => attributes.set(name, value ?? ''),
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    hasAttribute: (name) => attributes.has(name),
  }
}

/** 一张菜单替身：`querySelectorAll` 只回菜单项列表。 */
function fakeMenu(texts) {
  const items = texts.map(fakeItem)
  return { items, querySelectorAll: (selector) => (selector === 'button[role="menuitem"]' ? items : []) }
}

console.log('--- 手动项隐藏：display + disabled + aria-hidden + 标记 ---')
{
  const menu = fakeMenu(['Manual', 'Last updated'])
  syncManualOption(menu, labels)
  const [manual, updated] = menu.items
  assert.equal(manual.style.display, 'none')
  assert.equal(manual.hasAttribute('disabled'), true)
  assert.equal(manual.getAttribute('aria-hidden'), 'true')
  assert.equal(manual.hasAttribute(MANUAL_HIDDEN_ATTRIBUTE), true)
  assert.equal(updated.style.display, '')
  assert.equal(updated.hasAttribute('disabled'), false)
}

console.log('--- 菜单里没有「最近更新」时不隐藏 ---')
{
  const menu = fakeMenu(['Manual', 'Rename'])
  syncManualOption(menu, labels)
  assert.equal(menu.items[0].style.display, '')
}

console.log('--- 文案变化后恢复旧隐藏项 ---')
{
  const menu = fakeMenu(['Manual', 'Last updated'])
  syncManualOption(menu, labels)
  syncManualOption(menu, { manual: 'Handmatig', updated: 'Last updated' })
  const manual = menu.items[0]
  assert.equal(manual.style.display, '')
  assert.equal(manual.hasAttribute('disabled'), false)
  assert.equal(manual.hasAttribute(MANUAL_HIDDEN_ATTRIBUTE), false)
  assert.equal(manual.hasAttribute('aria-hidden'), false)
}

console.log('--- syncMenus 扫所有打开的菜单 ---')
{
  const first = fakeMenu(['Manual', 'Last updated'])
  const second = fakeMenu(['Manual', 'Last updated'])
  const doc = { querySelectorAll: (selector) => (selector === '[role="menu"]' ? [first, second] : []) }
  syncMenus(doc, labels)
  assert.equal(first.items[0].style.display, 'none')
  assert.equal(second.items[0].style.display, 'none')
}

console.log('--- releaseMenus 在卸载时还原 ---')
{
  const menu = fakeMenu(['Manual', 'Last updated'])
  syncManualOption(menu, labels)
  const manual = menu.items[0]
  const doc = {
    querySelectorAll: (selector) => (selector === `[${MANUAL_HIDDEN_ATTRIBUTE}]` ? [manual] : []),
  }
  releaseMenus(doc)
  assert.equal(manual.style.display, '')
  assert.equal(manual.hasAttribute('disabled'), false)
  assert.equal(manual.hasAttribute(MANUAL_HIDDEN_ATTRIBUTE), false)
}

console.log('\n全部通过')
