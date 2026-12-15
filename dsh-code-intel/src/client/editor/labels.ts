/**
 * 编辑器词条到 CodeMirror 短语表/属性表的纯转换与比较。
 */
import type { CodeEditorLabels, EditorSearchPhrases } from '../contracts.ts'

/**
 * 把保存的搜索词条转换成 CodeMirror 搜索面板使用的 phrases 键。
 * @param phrases - 冻结的本地化搜索词条。
 * @returns CodeMirror EditorState.phrases 需要的中文/英文键值表。
 */
export function searchPhrasesFromLabels(phrases: EditorSearchPhrases): Record<string, string> {
  return {
    Find: phrases.Find,
    next: phrases.next,
    previous: phrases.previous,
    all: phrases.all,
    'match case': phrases.matchCase,
    regexp: phrases.regexp,
    'by word': phrases.byWord,
    close: phrases.close,
    'current match': phrases.currentMatch,
    'on line': phrases.onLine,
  }
}

/**
 * 比较两份编辑器词条内容是否一致；shell 每轮传入新对象时避免无谓的 Compartment 重配置。
 * @param a - 旧词条。
 * @param b - 新词条。
 * @returns 所有字段与搜索词条是否相同。
 */
export function labelsEqual(a: CodeEditorLabels, b: CodeEditorLabels): boolean {
  if (a === b) return true
  if (a.ariaLabel !== b.ariaLabel
    || a.definitionsTitle !== b.definitionsTitle
    || a.noDefinitions !== b.noDefinitions
    || a.definitionFailed !== b.definitionFailed
    || a.definitionsTruncated !== b.definitionsTruncated
    || a.close !== b.close) return false
  const left = a.searchPhrases
  const right = b.searchPhrases
  return left.Find === right.Find
    && left.next === right.next
    && left.previous === right.previous
    && left.all === right.all
    && left.matchCase === right.matchCase
    && left.regexp === right.regexp
    && left.byWord === right.byWord
    && left.close === right.close
    && left.currentMatch === right.currentMatch
    && left.onLine === right.onLine
}
