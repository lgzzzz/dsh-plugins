/**
 * 静态引入四种语言的 CodeMirror 语法支持，按 languageId 切换。
 * 这里不使用 @codemirror/language-data，避免把大量未使用的语法包进浏览器 bundle。
 */
import { javascript } from '@codemirror/lang-javascript'
import { go } from '@codemirror/lang-go'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import type { Extension } from '@codemirror/state'
import type { LanguageId } from '../../shared/languages.ts'
import { syntaxModeForLanguage } from './language-mode.ts'

/**
 * 取得 languageId 对应的 CodeMirror 语法扩展。
 * go/rust/python 直接使用各自语言包；javascript/typescript 共用 JS 包并区分 JSX。
 * @param languageId - LSP languageId。
 * @returns 语法扩展；未知 languageId 返回空扩展（纯文本）。
 */
export function languageSupportFor(languageId: LanguageId): Extension {
  switch (syntaxModeForLanguage(languageId)) {
    case 'go': return go()
    case 'rust': return rust()
    case 'python': return python()
    case 'javascript': return javascript()
    case 'javascriptreact': return javascript({ jsx: true, typescript: false })
    case 'typescript': return javascript({ typescript: true, jsx: false })
    case 'typescriptreact': return javascript({ typescript: true, jsx: true })
    default: return []
  }
}
