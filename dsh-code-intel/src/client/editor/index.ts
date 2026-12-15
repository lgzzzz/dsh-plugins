/**
 * 编辑器模块公开入口；shell 从 '../editor/index.ts' 导入 CodeEditor。
 */
export { CodeEditor } from './CodeEditor.tsx'
export type {
  CodeEditorHandle,
  CodeEditorLabels,
  CodeEditorProps,
  DefinitionRequestResult,
  EditorSearchPhrases,
  NavigationRequest,
} from '../contracts.ts'
