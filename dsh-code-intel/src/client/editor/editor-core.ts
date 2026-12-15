/**
 * CodeMirror 只读查看器的核心控制器：EditorView 生命周期、外部文档更新、
 * 光标回报、导航定位、hoverTooltip、定义请求/取消以及诊断同步。
 *
 * 这里不依赖 React；React 包装只负责挂载容器、展示提示/多目标浮层和转发
 * CodeEditorHandle。所有 LSP 位置都使用 0 基行、UTF-16 列，只有导航输入是
 * 1 基行列。
 */
import { standardKeymap } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap } from '@codemirror/language'
import { lintGutter, setDiagnostics } from '@codemirror/lint'
import {
  closeSearchPanel,
  getSearchQuery,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search'
import { Compartment, EditorSelection, EditorState } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import {
  closeHoverTooltips,
  drawSelection,
  EditorView,
  hoverTooltip,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import type { Tooltip, TooltipView, ViewUpdate } from '@codemirror/view'
import type { NavigationRequest } from '../contracts.ts'
import type { CodeEditorProps } from '../contracts.ts'
import type { DefinitionRequestResult } from '../contracts.ts'
import type { DiagnosticItem, HoverInfo, LocationItem, Position } from '../../shared/protocol.ts'
import { toCodeMirrorDiagnostics } from './diagnostics.ts'
import { documentChange, normalizeLineEndings } from './document-diff.ts'
import type { TextChange } from './document-diff.ts'
import { isDefinitionClick, isMacPlatform, normalizeDefinitionResult } from './definition.ts'
import {
  editorLabelExtensions,
  lineHighlightField,
  setLineHighlight,
  syntaxHighlightExtensions,
} from './editor-state.ts'
import { renderHoverHtml } from './hover-markdown.ts'
import { readOnlyKeyBindings } from './keymap.ts'
import { labelsEqual } from './labels.ts'
import { languageSupportFor } from './language.ts'
import { lspRangeToOffsets, navigationOffset, offsetToLspPosition } from './position.ts'
import styles from './CodeViewer.module.css'

/** 控制器需要的 props（组件 ref 除外）。 */
export type EditorOptions = Omit<CodeEditorProps, 'ref'>

/** 短暂提示的种类；文案由 React 包装按最新 labels 渲染。 */
export type EditorNotice = 'noDefinitions' | 'definitionFailed'

/** 多目标浮层的锚点（视口坐标，来自 coordsAtPos）。 */
export interface DefinitionAnchor {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** 多目标定义选择浮层状态。 */
export interface DefinitionPickerState {
  readonly items: readonly LocationItem[]
  readonly truncated: boolean
  readonly anchor: DefinitionAnchor | null
}

/** React 包装提供的 UI 回调。 */
export interface EditorCallbacks {
  readonly onNotice: (notice: EditorNotice | null) => void
  readonly onDefinitionPicker: (state: DefinitionPickerState | null) => void
}

const HIGHLIGHT_DURATION_MS = 2000
const HOVER_DELAY_MS = 300

/** 只保留搜索面板相关的键（Mod-f/F3/Mod-g/Escape），与 DSH 预览一致，避免抢占宿主快捷键。 */
const readOnlySearchKeymap = searchKeymap.filter(binding => binding.scope !== undefined)

/** standardKeymap 中只保留光标移动/选区命令，剔除插入、删除、换行等改文档命令。 */
const readOnlyStandardKeymap = readOnlyKeyBindings(standardKeymap)

function detectMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const platform = nav.userAgentData?.platform ?? nav.platform ?? ''
  if (platform.length > 0) return isMacPlatform(platform)
  return isMacPlatform(nav.userAgent ?? '')
}

function navigationKey(address: string, navigation: NavigationRequest): string {
  return `${address}\u0000${navigation.revision}`
}

/**
 * 只读 CodeMirror 查看器控制器。
 * 由 React 包装创建和销毁；shell 通过 CodeEditorHandle 调用三个公开方法。
 */
export class CodeEditorController {
  /** CodeMirror 视图；React 包装只持有它来挂载/销毁。 */
  readonly view: EditorView

  private options: EditorOptions
  private callbacks: EditorCallbacks
  private readonly languageCompartment = new Compartment()
  private readonly labelCompartment = new Compartment()
  private readonly isMac: boolean
  private destroyed = false
  /** 文档/地址/版本变化时递增，用于丢弃迟到的 hover/definition 响应。 */
  private epoch = 0
  private hoverSeq = 0
  private hoverAbort: AbortController | null = null
  private definitionSeq = 0
  private definitionAbort: AbortController | null = null
  private highlightTimer: ReturnType<typeof setTimeout> | undefined
  private highlightToken = 0
  private lastCursorKey: string | null = null
  private lastDiagnosticsInput: readonly DiagnosticItem[] | null = null
  private lastNavigationKey: string | null = null

  constructor(parent: HTMLElement, options: EditorOptions, callbacks: EditorCallbacks) {
    this.options = options
    this.callbacks = callbacks
    this.isMac = detectMacPlatform()

    const hoverExtension = hoverTooltip((view, pos) => this.hoverAt(view, pos), {
      hoverTime: HOVER_DELAY_MS,
      hideOnChange: true,
    })

    const extensions: Extension[] = [
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorState.allowMultipleSelections.of(true),
      lineNumbers(),
      foldGutter(),
      bracketMatching(),
      drawSelection(),
      ...syntaxHighlightExtensions,
      search({ top: true }),
      lintGutter(),
      lineHighlightField,
      hoverExtension,
      this.languageCompartment.of(languageSupportFor(options.languageId)),
      this.labelCompartment.of(editorLabelExtensions(options.labels)),
      keymap.of([
        {
          key: 'F12',
          run: () => {
            this.requestDefinitionAtCursor()
            return true
          },
          preventDefault: true,
        },
        ...readOnlySearchKeymap,
        ...foldKeymap,
        ...readOnlyStandardKeymap,
      ]),
      EditorView.updateListener.of(update => { this.handleUpdate(update) }),
      EditorView.domEventHandlers({
        mousedown: (event, view) => this.handleMouseDown(event, view),
      }),
    ]

    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: options.text,
        extensions,
      }),
    })
    this.view.dom.addEventListener('mouseleave', this.handleMouseLeave)

    this.applyDiagnostics(options.diagnostics)
    this.lastDiagnosticsInput = options.diagnostics
    this.reportCursor(true)
    if (options.navigation !== null) {
      this.lastNavigationKey = navigationKey(options.address, options.navigation)
      this.revealNavigation(options.navigation)
    }
  }

  /**
   * 响应 props 变化：更新文本、语言、词条、诊断、导航与请求函数。
   * 同一地址的文本更新使用最小 changes，让 CodeMirror 映射 selection/viewport；
   * 切换地址时重置选区与滚动并清理所有瞬时状态。
   * @param nextOptions - 最新 props。
   * @param nextCallbacks - 最新 UI 回调。
   */
  update(nextOptions: EditorOptions, nextCallbacks: EditorCallbacks): void {
    if (this.destroyed) return
    const previous = this.options
    this.options = nextOptions
    this.callbacks = nextCallbacks

    const addressChanged = previous.address !== nextOptions.address
    const versionChanged = previous.version !== nextOptions.version
    const textPropChanged = previous.text !== nextOptions.text
    const languageChanged = previous.languageId !== nextOptions.languageId
    const labelsChanged = !labelsEqual(previous.labels, nextOptions.labels)
    const canHoverDisabled = previous.canHover && !nextOptions.canHover
    const canDefinitionDisabled = previous.canDefinition && !nextOptions.canDefinition

    let change: TextChange | null = null
    if (!addressChanged && textPropChanged) {
      change = documentChange(this.view.state.doc.toString(), nextOptions.text)
    }
    const documentChanged = addressChanged || change !== null

    if (addressChanged || versionChanged || change !== null) {
      this.epoch += 1
      this.invalidateHover()
      this.invalidateDefinition()
      this.callbacks.onDefinitionPicker(null)
      if (documentChanged) this.callbacks.onNotice(null)
    }

    if (addressChanged) {
      this.clearHighlightTimer()
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: normalizeLineEndings(nextOptions.text) },
        selection: EditorSelection.cursor(0),
        effects: [
          setLineHighlight.of(null),
          EditorView.scrollIntoView(0, { y: 'start' }),
          closeHoverTooltips,
        ],
      })
      this.view.scrollDOM.scrollTop = 0
    } else if (change !== null) {
      this.view.dispatch({
        changes: change,
        effects: closeHoverTooltips,
      })
    } else if (versionChanged) {
      this.view.dispatch({ effects: closeHoverTooltips })
    }

    if (languageChanged) {
      this.view.dispatch({
        effects: this.languageCompartment.reconfigure(languageSupportFor(nextOptions.languageId)),
      })
    }

    if (labelsChanged) {
      this.reconfigureLabels(nextOptions.labels)
    }

    if (canHoverDisabled) {
      this.invalidateHover()
      this.view.dispatch({ effects: closeHoverTooltips })
    }
    if (canDefinitionDisabled) {
      this.invalidateDefinition()
      this.callbacks.onDefinitionPicker(null)
    }

    const diagnosticsChanged = nextOptions.diagnostics !== this.lastDiagnosticsInput
    if (diagnosticsChanged) {
      this.applyDiagnostics(nextOptions.diagnostics)
    } else if (documentChanged) {
      this.clearDiagnostics()
    }
    this.lastDiagnosticsInput = nextOptions.diagnostics

    if (nextOptions.onCursorChange !== undefined && nextOptions.onCursorChange !== previous.onCursorChange) {
      this.reportCursor(true)
    }

    const navigation = nextOptions.navigation
    if (navigation !== null) {
      const key = navigationKey(nextOptions.address, navigation)
      if (key !== this.lastNavigationKey) {
        this.lastNavigationKey = key
        this.revealNavigation(navigation)
      }
    }

    // 地址切换后即使事务没有显式触发选区事件，也要把新文档（或空文档）的光标回报给 shell。
    if (addressChanged) this.reportCursor(false)
  }

  /** 请求当前位置（主选区 head）的定义；供 shell 页头按钮调用。 */
  gotoDefinition(): void {
    if (this.destroyed) return
    this.requestDefinitionAtCursor()
  }

  /** 读取当前主选区 head 的 0 基 LSP 位置；没有文档或已卸载返回 null。 */
  getCursorPosition(): Position | null {
    if (this.destroyed || !this.hasDocument()) return null
    const { state } = this.view
    return offsetToLspPosition(state.doc, state.selection.main.head)
  }

  /** 将键盘焦点交还编辑器。 */
  focus(): void {
    if (this.destroyed) return
    this.view.focus()
  }

  /** 释放视图、定时器与所有在途请求，并通知 shell 光标为空。 */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.invalidateHover()
    this.invalidateDefinition()
    this.clearHighlightTimer()
    this.view.dom.removeEventListener('mouseleave', this.handleMouseLeave)
    this.view.destroy()
    this.lastCursorKey = 'null'
    this.options.onCursorChange?.(null)
  }

  private hasDocument(): boolean {
    return this.options.address.length > 0
  }

  private handleUpdate(update: ViewUpdate): void {
    if (update.selectionSet || update.docChanged) this.reportCursor(false)
  }

  private reportCursor(force: boolean): void {
    if (this.destroyed) return
    const callback = this.options.onCursorChange
    if (callback === undefined) return
    const position = this.hasDocument()
      ? offsetToLspPosition(this.view.state.doc, this.view.state.selection.main.head)
      : null
    const key = position === null
      ? 'null'
      : `${this.options.address}\u0000${position.line}:${position.character}`
    if (!force && key === this.lastCursorKey) return
    this.lastCursorKey = key
    callback(position)
  }

  private applyDiagnostics(items: readonly DiagnosticItem[]): void {
    if (this.destroyed) return
    const mapped = toCodeMirrorDiagnostics(this.view.state.doc, items)
    this.view.dispatch(setDiagnostics(this.view.state, mapped))
  }

  private clearDiagnostics(): void {
    if (this.destroyed) return
    this.view.dispatch(setDiagnostics(this.view.state, []))
  }

  private reconfigureLabels(labels: EditorOptions['labels']): void {
    const wasOpen = searchPanelOpen(this.view.state)
    const query = wasOpen ? getSearchQuery(this.view.state) : null
    if (wasOpen) closeSearchPanel(this.view)
    this.view.dispatch({
      effects: this.labelCompartment.reconfigure(editorLabelExtensions(labels)),
    })
    if (wasOpen && query !== null) {
      openSearchPanel(this.view)
      this.view.dispatch({ effects: setSearchQuery.of(query) })
    }
  }

  private revealNavigation(navigation: NavigationRequest): void {
    const { offset } = navigationOffset(this.view.state.doc, navigation)
    this.clearHighlightTimer()
    const token = ++this.highlightToken
    this.view.dispatch({
      selection: EditorSelection.cursor(offset),
      effects: [
        setLineHighlight.of({ offset, token }),
        EditorView.scrollIntoView(offset, { y: 'center' }),
      ],
    })
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = undefined
      if (this.destroyed) return
      this.view.dispatch({ effects: setLineHighlight.of(null) })
    }, HIGHLIGHT_DURATION_MS)
  }

  private clearHighlightTimer(): void {
    if (this.highlightTimer !== undefined) {
      clearTimeout(this.highlightTimer)
      this.highlightTimer = undefined
    }
  }

  private invalidateHover(): void {
    this.hoverSeq += 1
    const abort = this.hoverAbort
    this.hoverAbort = null
    abort?.abort()
  }

  private invalidateDefinition(): void {
    this.definitionSeq += 1
    const abort = this.definitionAbort
    this.definitionAbort = null
    abort?.abort()
  }

  private readonly handleMouseLeave = (): void => {
    // 鼠标离开编辑器时取消尚未返回的悬停请求。
    this.invalidateHover()
  }

  private async hoverAt(view: EditorView, pos: number): Promise<Tooltip | null> {
    if (this.destroyed || !this.options.canHover) return null
    this.invalidateHover()
    const seq = this.hoverSeq
    const controller = new AbortController()
    this.hoverAbort = controller
    const epoch = this.epoch
    const position = offsetToLspPosition(view.state.doc, pos)
    let result: HoverInfo | null
    try {
      result = await this.options.requestHover(position, controller.signal)
    } catch {
      if (this.hoverAbort === controller) this.hoverAbort = null
      return null
    }
    if (this.hoverAbort === controller) this.hoverAbort = null
    if (this.destroyed || seq !== this.hoverSeq || epoch !== this.epoch || controller.signal.aborted) return null
    if (result === null || result === undefined || typeof result.markdown !== 'string') return null
    if (result.markdown.trim().length === 0) return null

    const doc = view.state.doc
    const range = result.range === undefined ? null : lspRangeToOffsets(doc, result.range)
    let tooltipPos = pos
    let tooltipEnd: number | undefined
    if (range !== null && range.to > range.from && range.from <= pos && pos <= range.to) {
      tooltipPos = range.from
      tooltipEnd = range.to
    }
    const markdown = result.markdown
    return {
      pos: tooltipPos,
      ...(tooltipEnd === undefined ? {} : { end: tooltipEnd }),
      create: () => this.createHoverTooltip(markdown),
    }
  }

  private createHoverTooltip(markdown: string): TooltipView {
    const dom = document.createElement('div')
    dom.className = styles.hoverTooltip ?? 'dci-hover-tooltip'
    dom.setAttribute('role', 'tooltip')
    dom.innerHTML = renderHoverHtml(markdown)
    dom.addEventListener('click', event => {
      if (event.target instanceof Element && event.target.closest('a') !== null) event.preventDefault()
    })
    dom.addEventListener('mousedown', event => { event.stopPropagation() })
    return { dom }
  }

  private handleMouseDown(event: MouseEvent, view: EditorView): boolean {
    if (!isDefinitionClick({
      button: event.button,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    }, this.isMac)) return false
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
    if (pos === null) return false
    event.preventDefault()
    this.requestDefinitionAt(offsetToLspPosition(view.state.doc, pos), pos)
    return true
  }

  private requestDefinitionAtCursor(): void {
    if (this.destroyed) return
    const head = this.view.state.selection.main.head
    this.requestDefinitionAt(offsetToLspPosition(this.view.state.doc, head), head)
  }

  private requestDefinitionAt(position: Position, anchorOffset: number): void {
    if (this.destroyed) return
    this.invalidateDefinition()
    this.callbacks.onDefinitionPicker(null)
    this.callbacks.onNotice(null)
    if (!this.options.canDefinition) {
      this.callbacks.onNotice('definitionFailed')
      return
    }

    const seq = this.definitionSeq
    const controller = new AbortController()
    this.definitionAbort = controller
    const epoch = this.epoch
    const anchorPos = Math.max(0, Math.min(Math.trunc(anchorOffset), this.view.state.doc.length))
    let pending: Promise<DefinitionRequestResult>
    try {
      pending = Promise.resolve(this.options.requestDefinition(position, controller.signal))
    } catch {
      if (this.definitionAbort === controller) this.definitionAbort = null
      this.callbacks.onNotice('definitionFailed')
      return
    }

    pending.then((result) => {
      if (this.definitionAbort === controller) this.definitionAbort = null
      if (this.destroyed || seq !== this.definitionSeq || epoch !== this.epoch || controller.signal.aborted) return
      const outcome = normalizeDefinitionResult(result)
      if (outcome.kind === 'failed') {
        this.callbacks.onNotice('definitionFailed')
        return
      }
      if (outcome.kind === 'empty') {
        this.callbacks.onNotice('noDefinitions')
        return
      }
      if (outcome.kind === 'single') {
        this.options.onNavigate(outcome.item)
        return
      }
      this.callbacks.onDefinitionPicker({
        items: outcome.items,
        truncated: outcome.truncated,
        anchor: this.definitionAnchor(anchorPos),
      })
    }, () => {
      if (this.definitionAbort === controller) this.definitionAbort = null
      if (this.destroyed || seq !== this.definitionSeq || epoch !== this.epoch || controller.signal.aborted) return
      this.callbacks.onNotice('definitionFailed')
    })
  }

  private definitionAnchor(offset: number): DefinitionAnchor {
    const pos = Math.max(0, Math.min(offset, this.view.state.doc.length))
    const coords = this.view.coordsAtPos(pos)
    if (coords !== null) {
      return { left: coords.left, top: coords.top, right: coords.right, bottom: coords.bottom }
    }
    const rect = this.view.dom.getBoundingClientRect()
    return { left: rect.left, top: rect.top, right: rect.left, bottom: rect.top }
  }
}
