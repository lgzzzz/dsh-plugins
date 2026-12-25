/**
 * 平铺样式：规则文本、安装（data-plugin 为新插件名）与卸载移除。
 *
 * 只构造最小假 document；规则语义由 `FLATTEN_CSS` 文本断言，真实几何由文档里的浏览器验证覆盖。
 */
import { FLATTEN_CSS, installFlattenStyle } from '../src/flatten.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/** 只带 `<style>` 安装所需能力的最小假 document。 */
function fakeDocument() {
  const doc = {
    head: {
      nodes: [],
      appendChild(node) {
        doc.head.nodes.push(node)
        return node
      },
    },
    createElement(tag) {
      return {
        tag,
        dataset: {},
        textContent: '',
        removed: false,
        remove() { this.removed = true },
      }
    },
  }
  return doc
}

console.log('--- F① 规则文本：取消过程组展开体的内层限高滚动口 ---')
{
  check(
    '规则内容',
    FLATTEN_CSS,
    '[data-step-process] > [data-step-process-body] { max-height: none; overflow: visible; scrollbar-gutter: auto; }',
  )
  checkTrue('锚在过程组根的直接子组体上', FLATTEN_CSS.includes('[data-step-process] > [data-step-process-body]'))
  checkTrue('取消限高', FLATTEN_CSS.includes('max-height: none;'))
  checkTrue('取消内层滚动', FLATTEN_CSS.includes('overflow: visible;'))
  checkTrue('滚动条槽位交还 auto', FLATTEN_CSS.includes('scrollbar-gutter: auto;'))
}

console.log('--- F② 安装：一条样式，带新插件名 ---')
{
  const doc = fakeDocument()
  const uninstall = installFlattenStyle(doc)
  check('只插一条', doc.head.nodes.length, 1)
  check('标签是 style', doc.head.nodes[0]?.tag, 'style')
  check('样式内容', doc.head.nodes[0]?.textContent, FLATTEN_CSS)
  check('data-plugin 用新插件名', doc.head.nodes[0]?.dataset?.plugin, 'dsh-turn-process-display-control')

  console.log('--- F③ 卸载：移除样式，重复调用安全 ---')
  uninstall()
  check('卸载移除样式', doc.head.nodes[0]?.removed, true)
  uninstall()
  check('重复卸载无副作用', doc.head.nodes.length, 1)
}

console.log('--- F④ 文档能力缺失：跳过安装，返回空卸载函数 ---')
{
  const noop = installFlattenStyle(undefined)
  check('undefined 文档返回函数', typeof noop, 'function')
  noop()
  const headless = installFlattenStyle({ createElement: fakeDocument().createElement })
  headless()
  check('没有 head 不抛错', true, true)
}

finish()
