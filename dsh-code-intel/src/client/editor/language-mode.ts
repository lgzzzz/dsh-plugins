/**
 * LSP languageId 到 CodeMirror 语法模式的纯映射（不加载 CodeMirror 语言包）。
 */
import type { LanguageId } from '../../shared/languages.ts'

/** 四种受支持语言的语法模式；react 变体单独区分 JSX 与 TypeScript 语法。 */
export type SyntaxMode =
  | 'go'
  | 'rust'
  | 'python'
  | 'javascript'
  | 'javascriptreact'
  | 'typescript'
  | 'typescriptreact'

/**
 * 根据冻结的 LanguageId 选择语法模式；未知值返回 null（按纯文本显示）。
 * @param languageId - LSP languageId。
 * @returns 语法模式或 null。
 */
export function syntaxModeForLanguage(languageId: LanguageId | string): SyntaxMode | null {
  switch (languageId) {
    case 'go': return 'go'
    case 'rust': return 'rust'
    case 'python': return 'python'
    case 'javascript': return 'javascript'
    case 'javascriptreact': return 'javascriptreact'
    case 'typescript': return 'typescript'
    case 'typescriptreact': return 'typescriptreact'
    default: return null
  }
}
