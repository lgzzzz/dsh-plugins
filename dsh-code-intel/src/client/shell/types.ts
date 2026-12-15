/** shell 组件与 apply 装配之间的契约类型。 */
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { LspConnectionManager } from './connection.ts'

/** 是否有可切换的内置普通预览类型；随标签类型注册变化。 */
export interface PreviewAvailability {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}

/** 注入到页面组件的业务面。 */
export interface ShellInjected {
  /** 页面级 WebSocket 与文档订阅管理器。 */
  readonly manager: LspConnectionManager
  /** 内置 `text` 标签类型是否存在（控制“用普通预览打开”动作）。 */
  readonly previewAvailability: PreviewAvailability
  /**
   * 用内置普通预览替换当前标签页。
   * @param address - 文件资源地址。
   * @param tabId - 当前代码标签页 id。
   * @returns 是否已发起替换。
   */
  readonly openStandardPreview: (address: string, tabId: TabId) => boolean
}
