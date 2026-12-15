/**
 * Client shell 与 CodeMirror 编辑器模块之间的冻结接口。
 *
 * shell 拥有连接、面板和导航；编辑器只处理文档显示、悬停、定义请求和
 * 光标位置。两者不互相读取 DOM，也不依赖 DSH 内部组件。
 */
import type { Ref } from 'react'
import type {
  DefinitionResult,
  DiagnosticItem,
  HoverInfo,
  LocationItem,
  Position,
} from '../shared/protocol.ts'

/** 页头“转到定义”/Cmd+Click 的负载：单目标直接跳转，多目标由编辑器弹出选择。 */
export type DefinitionRequestResult = DefinitionResult | null

/** 一次行号导航；revision 变化可让同一行再次触发定位。 */
export interface NavigationRequest {
  /** 1 基行号。 */
  readonly line: number
  /** 1 基列号；缺省落到行首。 */
  readonly column?: number
  /** 标签页导航修订；变化即重新执行（即使行列相同）。 */
  readonly revision: number
}

/** 编辑器命令句柄；shell 在页头按钮与快捷键中调用。 */
export interface CodeEditorHandle {
  /**
   * 以当前光标/主选区头部请求定义并处理结果：单目标交给 onNavigate，
   * 多目标先展示选择浮层。
   */
  gotoDefinition(): void
  /** 当前光标位置（0 基 LSP 位置）；编辑器未就绪时为 null。 */
  getCursorPosition(): Position | null
  /** 把键盘焦点交还给编辑器。 */
  focus(): void
}

/** CodeMirror 搜索面板需要的本地化词条。 */
export interface EditorSearchPhrases {
  readonly Find: string
  readonly next: string
  readonly previous: string
  readonly all: string
  readonly matchCase: string
  readonly regexp: string
  readonly byWord: string
  readonly close: string
  readonly currentMatch: string
  readonly onLine: string
}

/** 编辑器自己绘制的可见文案。 */
export interface CodeEditorLabels {
  /** 编辑器的 aria-label。 */
  readonly ariaLabel: string
  readonly searchPhrases: EditorSearchPhrases
  /** 多目标定义选择浮层的标题。 */
  readonly definitionsTitle: string
  /** 没有找到定义时的短暂提示。 */
  readonly noDefinitions: string
  /** 定义请求失败、服务不可用或结果无法跳转时的短暂提示。 */
  readonly definitionFailed: string
  /** 多目标定义被截断时的补充说明。 */
  readonly definitionsTruncated: string
  /** 关闭浮层的无障碍标签。 */
  readonly close: string
}

/** 编辑器组件收到的全部输入。 */
export interface CodeEditorProps {
  /** 文件资源地址；仅用于区分文档，不参与文件读取。 */
  readonly address: string
  /** LSP 语言标识，同时决定 CodeMirror 语法支持。 */
  readonly languageId: import('../shared/languages.ts').LanguageId
  /** 当前完整文本；变化时替换编辑器文档并尽量保留光标/视口。 */
  readonly text: string
  /** 文件内容版本，仅用于判断文档确实被替换；当前文本更小时也应更新。 */
  readonly version: number
  readonly diagnostics: readonly DiagnosticItem[]
  /** 待执行的导航；shell 负责从标签页导航参数构造。 */
  readonly navigation: NavigationRequest | null
  readonly canHover: boolean
  readonly canDefinition: boolean
  /**
   * 请求悬停；失败与无结果都返回 null，编辑器不弹出错误框。
   * signal 在鼠标离开/新悬停开始/编辑器卸载时中止。
   */
  readonly requestHover: (position: Position, signal?: AbortSignal) => Promise<HoverInfo | null>
  /**
   * 请求定义；失败返回 null（编辑器显示短暂提示），空列表表示没有定义。
   * signal 在新的定义请求开始或编辑器卸载时中止。
   */
  readonly requestDefinition: (position: Position, signal?: AbortSignal) => Promise<DefinitionRequestResult>
  /** 选择或直接命中一个位置时交给 shell 打开/聚焦目标标签页。 */
  readonly onNavigate: (target: LocationItem) => void
  /** 光标位置变化时通知 shell（状态栏显示 1 基行列）。 */
  readonly onCursorChange?: (position: Position | null) => void
  readonly labels: CodeEditorLabels
  /** React 19 ref：shell 借此调用页头操作并读取光标。 */
  readonly ref?: Ref<CodeEditorHandle>
}
