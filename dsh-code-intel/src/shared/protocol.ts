/**
 * 浏览器与 Host 之间的语义协议。
 *
 * 协议刻意不暴露原始 LSP：浏览器的请求按语义命名，Host 负责会话地址、
 * 文件读取、语言服务器选择、请求取消和结果规范化。两端的传输是同一源上的
 * JSON WebSocket 文本帧；每个请求带调用方生成的 id，响应按 id 对应。
 */
import type { LanguageId, LanguageProfile } from './languages.ts'

/** 语言标识与 profile 也从协议入口转出，客户端不必同时导入两个模块。 */
export type { LanguageId, LanguageProfile } from './languages.ts'

/** 插件在 Host 与 Client 两侧共用的稳定标识。 */
export const CODE_INTEL_ID = 'dsh-code-intel'

/** 已认证 WebSocket 路由；由 Host 注册，Client 用同源相对路径连接。 */
export const LSP_WS_PATH = '/code-intel/lsp'

/** 协议版本，随语义消息的不兼容变更递增。 */
export const PROTOCOL_VERSION = 1

/** LSP 位置：0 基行、UTF-16 代码单元列。 */
export interface Position {
  readonly line: number
  readonly character: number
}

/** LSP 范围，起止均为 0 基行、UTF-16 列。 */
export interface Range {
  readonly start: Position
  readonly end: Position
}

/** 请求失败时客户端可以本地化显示的稳定分类；message 供诊断与回退。 */
export type ErrorCode =
  | 'bad-request'
  | 'unsupported-language'
  | 'not-open'
  | 'file-not-found'
  | 'file-too-large'
  | 'file-not-text'
  | 'file-not-regular'
  | 'file-outside-workspace'
  | 'file-read-failed'
  | 'server-not-found'
  | 'server-start-failed'
  | 'server-initialize-failed'
  | 'server-crashed'
  | 'server-stopped'
  | 'capability-unsupported'
  | 'request-timeout'
  | 'request-cancelled'
  | 'request-failed'
  | 'internal'

/** 面向用户的结构化失败；UI 按 code 选择本地化文案，message 作技术回退。 */
export interface ErrorInfo {
  readonly code: ErrorCode
  readonly message: string
}

/** 一个可跳转的文件位置；path 是供界面显示的 `/` 分隔路径。 */
export interface LocationItem {
  /** 同会话文件地址，可直接交给右栏 openResource。 */
  readonly address: string
  /** 工作区相对路径，无法相对时退回地址中的路径。 */
  readonly path: string
  /** 目标符号或引用的范围。 */
  readonly range: Range
  /** 适合放置光标/选区的范围；通常等于或窄于 range。 */
  readonly selectionRange: Range
  /** 目标行附近的短文本，供定义选择与引用列表显示。 */
  readonly snippet?: string
}

/** 定义结果；超过上限时 truncated 为 true。 */
export interface DefinitionResult {
  readonly items: readonly LocationItem[]
  readonly truncated: boolean
}

/** 引用结果；total 是可达工作区内的有效引用总数。 */
export interface ReferencesResult {
  readonly items: readonly LocationItem[]
  readonly total: number
  readonly truncated: boolean
}

/** 悬停结果；null 表示该位置没有可显示内容。 */
export interface HoverInfo {
  /** Host 归一化后的 Markdown。 */
  readonly markdown: string
  /** 服务端给出的悬停范围，存在时 UI 可限定悬停工具提示的作用区域。 */
  readonly range?: Range
}

/** 大纲符号类别的稳定名称；LSP SymbolKind 在 Host 侧归一到这里。 */
export type OutlineKind =
  | 'file'
  | 'module'
  | 'namespace'
  | 'package'
  | 'class'
  | 'method'
  | 'property'
  | 'field'
  | 'constructor'
  | 'enum'
  | 'interface'
  | 'function'
  | 'variable'
  | 'constant'
  | 'string'
  | 'number'
  | 'boolean'
  | 'array'
  | 'object'
  | 'key'
  | 'null'
  | 'enumMember'
  | 'struct'
  | 'event'
  | 'operator'
  | 'typeParameter'
  | 'unknown'

/** 大纲节点，children 保留服务端的嵌套。 */
export interface OutlineSymbol {
  readonly name: string
  readonly detail?: string
  readonly kind: OutlineKind
  readonly range: Range
  readonly selectionRange: Range
  readonly children: readonly OutlineSymbol[]
  readonly deprecated?: boolean
}

/** 大纲结果。 */
export interface OutlineResult {
  readonly symbols: readonly OutlineSymbol[]
}

/** 诊断严重级别。 */
export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'

/** 诊断的相关位置；目标在工作区外时只保留 message。 */
export interface DiagnosticRelated {
  readonly message: string
  readonly address?: string
  readonly path?: string
  readonly range?: Range
}

/** 一条诊断。 */
export interface DiagnosticItem {
  readonly range: Range
  readonly severity: DiagnosticSeverity
  readonly message: string
  readonly source?: string
  readonly code?: string
  readonly related?: readonly DiagnosticRelated[]
}

/** Client 可向当前打开的文件发起的语义请求。 */
export type ClientRequest =
  | { readonly kind: 'hover'; readonly position: Position }
  | { readonly kind: 'definition'; readonly position: Position }
  | { readonly kind: 'references'; readonly position: Position; readonly includeDeclaration: boolean }
  | { readonly kind: 'documentSymbol' }

/** 请求种类；响应与请求按 id 关联，kind 用于静态分派结果。 */
export type ClientRequestKind = ClientRequest['kind']

/** 按请求种类区分的成功响应结果。 */
export type RequestResult =
  | { readonly kind: 'hover'; readonly value: HoverInfo | null }
  | { readonly kind: 'definition'; readonly value: DefinitionResult }
  | { readonly kind: 'references'; readonly value: ReferencesResult }
  | { readonly kind: 'documentSymbol'; readonly value: OutlineResult }

/** 浏览器发给 Host 的语义消息。 */
export type ClientMessage =
  | { readonly type: 'open'; readonly address: string }
  | { readonly type: 'close'; readonly address: string }
  | {
    readonly type: 'request'
    readonly id: string
    readonly address: string
    readonly request: ClientRequest
  }
  | { readonly type: 'cancel'; readonly id: string }
  | { readonly type: 'restart'; readonly address: string }
  | { readonly type: 'reload'; readonly address: string }

/** 语言服务初始化后的实际能力；未完成初始化时全部为 false。 */
export interface ServerCapabilities {
  readonly hover: boolean
  readonly definition: boolean
  readonly references: boolean
  readonly documentSymbol: boolean
}

/** 语言服务器在某个订阅上的生命周期状态。 */
export type ServerState = 'starting' | 'initializing' | 'ready' | 'failed' | 'stopped'

/** 服务端 $/progress 的 UI 摘要。 */
export interface ServerProgress {
  readonly title: string
  readonly message?: string
  readonly percentage?: number
}

/** 某个文件当前所用语言服务的状态。 */
export interface ServerStatus {
  readonly state: ServerState
  readonly capabilities: ServerCapabilities
  readonly error?: ErrorInfo
  readonly progress?: ServerProgress | null
}

/** 新打开文件的完整文本。 */
export interface DocumentMessage {
  readonly type: 'document'
  readonly address: string
  readonly profile: LanguageProfile
  readonly languageId: LanguageId
  /** 本次打开的文档版本；后续 documentChanged 递增。 */
  readonly version: number
  readonly text: string
}

/** 文件被外部修改后的完整替换文本。 */
export interface DocumentChangedMessage {
  readonly type: 'documentChanged'
  readonly address: string
  readonly version: number
  readonly text: string
}

/** 文件已删除；订阅仍保留，重建后可恢复。 */
export interface FileGoneMessage {
  readonly type: 'fileGone'
  readonly address: string
}

/** 文件存在但当前不能作为代码文本打开；阅读器据 code 显示空状态。 */
export interface FileErrorMessage {
  readonly type: 'fileError'
  readonly address: string
  readonly error: ErrorInfo
}

/** 文件服务端状态变化；仅发给已订阅该地址的连接。 */
export interface ServerStatusMessage {
  readonly type: 'serverStatus'
  readonly address: string
  readonly profile: LanguageProfile
  readonly status: ServerStatus
}

/** 某打开文件的一组诊断；空数组表示清除。 */
export interface DiagnosticsMessage {
  readonly type: 'diagnostics'
  readonly address: string
  readonly diagnostics: readonly DiagnosticItem[]
}

/** 对应一次 request 的响应。 */
export type ResponseMessage =
  | { readonly type: 'response'; readonly id: string; readonly ok: true; readonly result: RequestResult }
  | { readonly type: 'response'; readonly id: string; readonly ok: false; readonly error: ErrorInfo }

/** Host 发给浏览器的语义消息。 */
export type HostMessage =
  | DocumentMessage
  | DocumentChangedMessage
  | FileGoneMessage
  | FileErrorMessage
  | ServerStatusMessage
  | DiagnosticsMessage
  | ResponseMessage

/** 未完成初始化或服务未启动时的能力表。 */
export const NO_CAPABILITIES: ServerCapabilities = Object.freeze({
  hover: false,
  definition: false,
  references: false,
  documentSymbol: false,
})
