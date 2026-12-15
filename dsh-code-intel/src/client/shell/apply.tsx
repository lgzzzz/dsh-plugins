/**
 * 浏览器半部的装配：注册词条、代码标签类型与 keyed 页面组件，并创建页面级连接管理器。
 *
 * 页面组件通过 keyed `sidebar.right.pane.tab` 插槽按 `dsh-code-intel` 接收，
 * 会话由插槽运行时传入；只有 `slots` / `locale` / `sidebarRightTabs` / `sidebarRight`
 * 四个服务是必需的。所有 DSH 包均为类型导入，运行时的 React 与共享工具由构建基线提供。
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { CODE_INTEL_ID } from '../../shared/protocol.ts'
import { CODE_FILE_PATTERNS, languageForPath } from '../../shared/languages.ts'
import { NS, en, zh } from '../locale.ts'
import { LspConnectionManager } from './connection.ts'
import { splitPath } from './logic.ts'
import type { PreviewAvailability, ShellInjected } from './types.ts'
import { CodeIntelBody } from './CodeIntelBody.tsx'

/** 必需的浏览器服务：插槽、词条、右栏标签注册表与右栏导航面。 */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight']

/**
 * Client 插件入口。
 * @param ctx - 浏览器根上下文。
 */
export function apply(ctx: ClientContext): void {
  const manager = new LspConnectionManager()
  const previewAvailability: PreviewAvailability = {
    getSnapshot: () => ctx.sidebarRightTabs.get('text') !== undefined,
    subscribe: listener => ctx.sidebarRightTabs.subscribe(listener),
  }

  ctx.effect(() => () => { manager.dispose() }, 'code-intel: connection manager')
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'code-intel: dictionaries')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: CODE_INTEL_ID,
    kind: CODE_INTEL_ID,
    patterns: CODE_FILE_PATTERNS,
    priority: 'extension',
    canOpen: (address) => {
      const file = parseFileAddress(address)
      return file?.scope === 'session' && languageForPath(file.path) !== undefined
    },
    title: (address) => {
      const file = parseFileAddress(address)
      return splitPath(file?.path ?? address).name
    },
  }), 'code-intel: tab type')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: CODE_INTEL_ID,
    locale: NS,
    inject: (sessionId: SessionId): ShellInjected => ({
      manager,
      previewAvailability,
      openStandardPreview: (address, tabId) => {
        if (ctx.sidebarRightTabs.get('text') === undefined) return false
        try {
          ctx.sidebarRight.openResourceIn(sessionId, address, { kind: 'text', replaceTab: tabId })
          return true
        } catch (error) {
          console.error('dsh-code-intel: failed to open the standard preview', error)
          return false
        }
      },
    }),
  }, CodeIntelBody)), 'code-intel: tab body')
}
