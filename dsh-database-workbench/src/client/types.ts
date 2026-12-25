/** 浏览器半部共享类型：标签、视图 props、轻提示。 */

import type { ConnectionView } from '../protocol.ts'
import type { DataApi } from './api.ts'
import type { Translate } from './format.ts'
import type { PortalComponent } from './ui.tsx'

/** 标签类型。 */
export type TabKind = 'data' | 'structure' | 'sql' | 'mongo' | 'redis' | 'history'

/** 一个打开的标签。 */
export interface Tab {
  id: string
  kind: TabKind
  connectionId: string
  connectionName: string
  database?: string
  schema?: string
  table?: string
  title: string
  /** SQL 标签的初始文本（例如从历史里恢复）。 */
  initialSql?: string
}

/** 视图公共 props。 */
export interface ViewProps {
  tab: Tab
  api: DataApi
  /** 当前连接（来自 Panel 的连接列表）；写开关与类型判断用。 */
  connection?: ConnectionView
  t: Translate
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
  /** 打开一个新标签（不带 id，由 Panel 分配）。 */
  onOpenTab: (tab: Omit<Tab, 'id'>) => void
  /** 上报当前标签是否有未保存内容；Panel 关闭标签前据此确认。 */
  onDirtyChange?: (dirty: boolean) => void
  Portal?: PortalComponent | null
}

/** 轻提示。 */
export interface ToastState {
  kind: 'ok' | 'error' | 'info'
  text: string
}
