/**
 * 文件列表宽度固定：隐藏文件树分隔条并把绘制宽度改成 280px 的样式表、安装 / 卸载，
 * 以及没有样式能力时的降级。
 *
 * 运行：`node test/tree-fixed.test.mjs`（或 pnpm test 跑全部）。
 */
import { CSS, MARKER_ATTRIBUTE, installFixedTreeWidth } from '../src/tree-fixed.ts'
import { FakeRootElement, check, checkTrue, finish } from './card-helpers.mjs'
import { FullDocument } from './full-document.mjs'

console.log('--- F① 样式：隐藏分隔条，并把文件树与工具栏对齐列改成 280px ---')
{
  checkTrue('命中 role + aria-controls', CSS.includes('[data-forge-changes] [role="separator"][aria-controls]'))
  checkTrue('用 display:none 隐藏', CSS.includes('display: none !important'))
  checkTrue('作用域限定在 forge 根里', CSS.trimStart().startsWith('[data-forge-changes] '))
  checkTrue('工具栏对齐列改成 280px', CSS.includes('[data-forge-changes] [data-tree]') && CSS.includes('--forge-tree-width: 280px !important'))
  checkTrue('树根最小宽 280px', CSS.includes('[data-forge-changes] [data-position="left"]')
    && CSS.includes('[data-forge-changes] [data-position="right"]')
    && CSS.includes('min-width: 280px !important'))
  check('三条声明块', CSS.split('{').length - 1, 3)
  checkTrue('不写固定 width（保留 least 的内联宽度）', !/(^|[^-])width\s*:/.test(CSS))
  checkTrue('不读写存储', !/localStorage|storage/.test(CSS))
}

console.log('--- F② 安装：注入 style、写插件标记与文档根标记 ---')
{
  const doc = new FullDocument()
  const dispose = installFixedTreeWidth(doc)
  check('样式写进 head', doc.head.child?.textContent, CSS)
  check('样式元素带插件标记', doc.head.child?.dataset?.plugin, 'dsh-changes-behavior')
  check('文档根标记', doc.documentElement.getAttribute(MARKER_ATTRIBUTE), '')

  dispose()
  check('卸载移除样式', doc.head.child?.removed, true)
  check('卸载移除标记', doc.documentElement.getAttribute(MARKER_ATTRIBUTE), null)
}

console.log('--- F③ 没有样式能力：只写标记，不抛错 ---')
{
  const doc = { documentElement: new FakeRootElement() }
  const dispose = installFixedTreeWidth(doc)
  check('只留标记', doc.documentElement.getAttribute(MARKER_ATTRIBUTE), '')
  dispose()
  check('卸载移除标记', doc.documentElement.getAttribute(MARKER_ATTRIBUTE), null)
}

console.log('--- F④ 没有文档：空操作 ---')
{
  const dispose = installFixedTreeWidth(undefined)
  checkTrue('返回可调用卸载函数', typeof dispose === 'function')
  dispose()
}

finish()
