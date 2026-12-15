/**
 * 冻结契约中的 React 19 CodeEditor 组件：把 CodeEditorProps 接到
 * CodeMirror 控制器，渲染短暂提示与多目标定义浮层，并通过 ref 暴露编辑命令。
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { CodeEditorProps } from '../contracts.ts'
import type { LocationItem } from '../../shared/protocol.ts'
import { CodeEditorController } from './editor-core.ts'
import type {
  DefinitionPickerState,
  EditorCallbacks,
  EditorNotice,
  EditorOptions,
} from './editor-core.ts'
import { DefinitionPicker } from './DefinitionPicker.tsx'
import styles from './CodeViewer.module.css'

const NOTICE_DURATION_MS = 2800

/**
 * 只读代码查看器。
 * @param props - 冻结的 CodeEditorProps（包含 React 19 ref）。
 * @returns 编辑器容器、短暂提示与定义选择浮层。
 */
export function CodeEditor(props: CodeEditorProps): ReactNode {
  const { ref, ...editorProps } = props
  const hostRef = useRef<HTMLDivElement | null>(null)
  const controllerRef = useRef<CodeEditorController | null>(null)
  const latestOptions = useRef<EditorOptions>(editorProps)
  latestOptions.current = editorProps

  const [notice, setNotice] = useState<{ kind: EditorNotice; id: number } | null>(null)
  const noticeId = useRef(0)
  const [picker, setPicker] = useState<DefinitionPickerState | null>(null)

  const callbacksRef = useRef<EditorCallbacks>({
    onNotice: () => {},
    onDefinitionPicker: () => {},
  })
  callbacksRef.current = {
    onNotice: (kind) => {
      if (kind === null) {
        setNotice(null)
        return
      }
      noticeId.current += 1
      setNotice({ kind, id: noticeId.current })
    },
    onDefinitionPicker: (next) => { setPicker(next) },
  }

  useLayoutEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const controller = new CodeEditorController(host, latestOptions.current, callbacksRef.current)
    controllerRef.current = controller
    return () => {
      controllerRef.current = null
      controller.destroy()
    }
  }, [])

  useLayoutEffect(() => {
    controllerRef.current?.update(latestOptions.current, callbacksRef.current)
  })

  useEffect(() => {
    if (notice === null) return
    const timer = window.setTimeout(() => {
      setNotice(current => (current !== null && current.id === notice.id ? null : current))
    }, NOTICE_DURATION_MS)
    return () => { window.clearTimeout(timer) }
  }, [notice])

  useImperativeHandle(ref, () => ({
    gotoDefinition: () => { controllerRef.current?.gotoDefinition() },
    getCursorPosition: () => controllerRef.current?.getCursorPosition() ?? null,
    focus: () => { controllerRef.current?.focus() },
  }), [])

  const handleSelect = useCallback((item: LocationItem): void => {
    setPicker(null)
    latestOptions.current.onNavigate(item)
    controllerRef.current?.focus()
  }, [])

  const handlePickerClose = useCallback((restoreFocus: boolean): void => {
    setPicker(null)
    if (restoreFocus) controllerRef.current?.focus()
  }, [])

  const labels = editorProps.labels
  const noticeText = notice === null
    ? null
    : notice.kind === 'noDefinitions'
      ? labels.noDefinitions
      : labels.definitionFailed

  return (
    <div className={styles.root}>
      <div ref={hostRef} className={styles.editor} />
      {noticeText !== null && (
        <div className={styles.notice} role="status" aria-live="polite">{noticeText}</div>
      )}
      {picker !== null && (
        <DefinitionPicker
          state={picker}
          labels={labels}
          onSelect={handleSelect}
          onClose={handlePickerClose}
        />
      )}
    </div>
  )
}
