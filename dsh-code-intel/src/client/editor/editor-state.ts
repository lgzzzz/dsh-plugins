/**
 * CodeMirror 编辑器状态层的扩展与装饰：语法高亮器、临时行高亮 StateField、
 * 搜索/本地面板词条与 content 属性。这里不负责 LSP 请求或 React 生命周期。
 */
import { EditorState, StateEffect, StateField } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { syntaxHighlighting } from '@codemirror/language'
import { Decoration, EditorView } from '@codemirror/view'
import type { DecorationSet } from '@codemirror/view'
import { classHighlighter, tagHighlighter, tags } from '@lezer/highlight'
import type { CodeEditorLabels } from '../contracts.ts'
import { searchPhrasesFromLabels } from './labels.ts'

/**
 * 临时行高亮效果；value 为 null 表示清除，token 用于强制重放 CSS 动画。
 */
export type LineHighlight = {
  readonly offset: number
  readonly token: number
}

export const setLineHighlight = StateEffect.define<LineHighlight | null>()

/** 行高亮装饰集合，随文档 changes 映射；切文件或外部更新时不会落到随机行。 */
export const lineHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    let next = marks.map(transaction.changes)
    for (const effect of transaction.effects) {
      if (!effect.is(setLineHighlight)) continue
      if (effect.value === null) {
        next = Decoration.none
        continue
      }
      const offset = Math.max(0, Math.min(effect.value.offset, transaction.state.doc.length))
      const line = transaction.state.doc.lineAt(offset)
      next = Decoration.set([
        Decoration.line({
          attributes: { 'data-dci-highlight': String(effect.value.token) },
        }).range(line.from),
      ])
    }
    return next
  },
  provide: field => EditorView.decorations.from(field),
})

/**
 * 与 DSH 预览一致的函数名高亮：classHighlighter 没有 function 类，
 * 这里把函数声明/调用/属性调用映射到 tok-function。
 */
const functionHighlighter = tagHighlighter([
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    class: 'tok-function',
  },
])

/** 基础语法高亮扩展。颜色由 CSS 中的 --shiki-token-* 令牌随亮/暗主题切换。 */
export const syntaxHighlightExtensions: readonly Extension[] = [
  syntaxHighlighting(classHighlighter),
  syntaxHighlighting(functionHighlighter),
]

/**
 * 构造与词条绑定的扩展：搜索面板 phrases 与 content 的无障碍属性。
 * 通过 Compartment 重新配置即可更新 label，不需要重建 EditorView。
 * @param labels - 当前本地化词条。
 * @returns 扩展数组。
 */
export function editorLabelExtensions(labels: CodeEditorLabels): Extension[] {
  return [
    EditorState.phrases.of(searchPhrasesFromLabels(labels.searchPhrases)),
    EditorView.contentAttributes.of({
      tabindex: '0',
      'aria-label': labels.ariaLabel,
    }),
  ]
}
