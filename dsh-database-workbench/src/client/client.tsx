/**
 * 浏览器半部入口：注册词条、侧栏入口（`sidebar.panellist`）与主面板（`main`）。
 *
 * 侧栏 id 与主面板 key 都是 `db-connections`，点侧栏图标即切到工作台。
 */

/** 面板样式：必须由入口 import，共享构建预设才会把 CSS 注入产物。 */
import './styles/theme.css'

import { EN, ZH } from './locale.ts'
import { PanelIcon } from './PanelIcon.tsx'
import { WorkspacePanel } from './Panel.tsx'

/** 侧栏 id 与主面板 key，必须一致。 */
const PANEL_ID = 'db-connections'

/** 词条命名空间。 */
const LOCALE_NS = 'db-connections.page'

/** 侧栏位置：排在已使用的 0 / 10 / 20 / 30 / 40 之后。 */
const PANEL_ORDER = 45

/** 客户端 Context 的最小契约。 */
interface ClientContext {
  effect: (callback: () => (() => void) | void, label?: string) => void
  locale: {
    bind: (ns: string) => (key: string, params?: Record<string, string | number>) => string
    register: (ns: string, locale: string, dictionary: Record<string, string>) => () => void
  }
  slots: {
    inject: (name: string, callback: () => unknown) => void
    register: (options: Record<string, unknown>, component: unknown) => unknown
  }
}

/** 客户端依赖：缺 slots 或 locale 时本插件不激活。 */
export const inject = ['slots', 'locale']

/** 注册词条、侧栏入口与主面板。 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(LOCALE_NS)
  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'zh', ZH), 'dsh-database-workbench: zh dictionary')
  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'en', EN), 'dsh-database-workbench: en dictionary')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: PANEL_ORDER,
    label: () => t('panel'),
    locale: LOCALE_NS,
  }, PanelIcon)), 'dsh-database-workbench: sidebar entry')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: LOCALE_NS,
  }, WorkspacePanel)), 'dsh-database-workbench: main panel')
}
