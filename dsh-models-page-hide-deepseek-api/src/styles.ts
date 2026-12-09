/**
 * 本插件的唯一一条样式：隐藏带标记的那张提供方卡片。
 *
 * 渲染器把每个槽条目的输出包在一个 `display: contents` 的 `<div data-slot=槽键
 * data-plugin=注册方模块>` 里，所以卡片 `<li>` 的直接子元素是那个包装 div，标记元素在
 * 它里面。`:has(> div[data-slot=…][data-plugin=本插件] > [标记])` 于是精确落在「本插件
 * 注册的、且渲染了标记（即 provider 是 DeepSeek API）」的那一行上，不会误伤同一张列表里
 * 的其它提供方，也不会匹配更外层的 li。选择器特异度 (0,2,1) 高于上游 `.rowCard` /
 * `.setupCard` 的 (0,1,0)，因此不需要 `!important`。
 */
import { MARKER_ATTRIBUTE, SLOT } from './registration.ts'

/** 样式表节点上的标记；重复 ensure 不会挂第二张。 */
export const STYLE_TAG_ID = 'dsh-models-page-hide-deepseek-api/provider.css'

/** 本插件在顶层注册表里的模块 id；渲染器把它写在槽包装 div 的 `data-plugin` 上。 */
const PLUGIN_MODULE = 'dsh-models-page-hide-deepseek-api'

const CSS = `
/* 设置 → 模型：DeepSeek API 提供方那一行不再出现。 */
li:has(> [data-slot="${SLOT}"][data-plugin="${PLUGIN_MODULE}"] > [${MARKER_ATTRIBUTE}]) {
  display: none;
}
`

/**
 * 确保样式表已挂到文档；重复调用是幂等的。
 * @param doc - 目标文档。
 */
export function ensureStyles(doc: Document): void {
  if (doc.querySelector(`style[data-plugin-css="${STYLE_TAG_ID}"]`) !== null) return
  const tag = doc.createElement('style')
  tag.dataset.plugin = PLUGIN_MODULE
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = CSS
  doc.head.appendChild(tag)
}
