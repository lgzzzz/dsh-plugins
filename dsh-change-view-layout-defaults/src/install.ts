/**
 * 改动视图默认呈现的总装：三条彼此独立的默认行为装在同一个客户端插件里。
 *
 *   1. **打开呈现策略**（`presentation.ts`）：指定入口（改动卡片标题、会话面板那行
 *      「本地变更」）默认全屏，其余打开一律非全屏；会话面板那一行的判定在 `session-panel.ts`；
 *   2. **改动卡片入口**（`card.ts`）：标题打开「本地变更」并切全屏；
 *   3. **审查分栏 / 换行默认**（`split-default.ts` / `wrap-default.ts`）：非全屏单栏、全屏左右对比；
 *      新审查标签页默认自动换行。
 *
 * 单条失败只告警，不阻断其余行为。收起 / 悬停 / 字号 / 文件树宽度 / 评论键盘分别在
 * `dsh-compact-change-cards` / `dsh-unified-font-sizes` / `dsh-lock-layout` /
 * `dsh-comment-box-shortcuts`。
 *
 * 上游锚点、覆盖边界与手工验证方式见 docs/dsh-change-view-layout-defaults.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installCardBehavior, serviceOf } from './card.ts'
import { installOpenPolicy } from './presentation.ts'
import { isSessionPanelLocalOpen } from './session-panel.ts'
import { installReviewSplitDefault } from './split-default.ts'
import { installReviewWrapDefault } from './wrap-default.ts'
import type { DocumentLike } from 'dsh-dom-anchor-utils/dom.ts'
import { name } from './runtime.ts'

/** 文档根上的总生效标记：装上时写入，卸载时移除。 */
export const MARKER_ATTRIBUTE = 'data-dsh-changes-open-defaults'

/** 右栏服务面（`ctx.sidebarRight`）。 */
type Sidebar = Context['sidebarRight']

/** 运行期可注入项（测试接缝）：上游没有对应类型，测试用它替换告警输出。 */
export interface BehaviorRuntime {
  /** 输出一条带插件前缀的诊断。 */
  readonly warn?: (message: string) => void
}

/** 默认告警：统一加插件前缀。 */
function defaultWarn(message: string): void {
  console.warn(`[${name}] ${message}`)
}

/** 提取错误消息，避免把 `unknown` 直接拼进诊断。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 装上全部默认呈现行为。
 *
 * @param ctx - 浏览器 Context（或其注入子作用域），已具备 `sidebarRight`。
 * @param runtime - 测试可注入的告警输出。
 * @param doc - 目标文档；非浏览器环境省略时整体为空操作。
 * @returns 卸载函数：逆序清理全部行为与文档标记。
 */
export function installChangesOpenDefaults(
  ctx: Context,
  runtime: BehaviorRuntime = {},
  doc: DocumentLike | undefined = typeof document === 'undefined'
    ? undefined
    : document as unknown as DocumentLike,
): () => void {
  if (doc === undefined) return () => {}
  const warn = runtime.warn ?? defaultWarn
  const disposers: Array<() => void> = []

  /**
   * 安装一条行为；单条失败只告警，不阻断其余行为。
   * @param label - 诊断用名称。
   * @param install - 安装函数。
   */
  const add = (label: string, install: () => (() => void)): void => {
    try {
      disposers.push(install())
    } catch (error) {
      warn(`${label} install failed: ${messageOf(error)}`)
    }
  }

  doc.documentElement?.setAttribute(MARKER_ATTRIBUTE, '')

  const sidebar = serviceOf<Sidebar>(ctx, 'sidebarRight')
  if (sidebar === undefined) {
    warn('sidebarRight is unavailable; the open presentation policy is not installed')
  } else {
    add('open policy', () => installOpenPolicy(sidebar, doc, {
      warn,
      // 会话面板那一行：打开的是当前会话的本地变更页、且面板可见时，按指定入口切成全屏。
      designated: (address, sessionId) => isSessionPanelLocalOpen(address, sessionId, doc),
    }))
  }
  add('card behavior', () => installCardBehavior(ctx, { warn }, doc))
  add('review split default', () => installReviewSplitDefault(doc as unknown as Parameters<typeof installReviewSplitDefault>[0], { warn }))
  add('review wrap default', () => installReviewWrapDefault(doc as unknown as Parameters<typeof installReviewWrapDefault>[0], { warn }))

  return () => {
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try {
        disposers[index]?.()
      } catch (error) {
        warn(`dispose failed: ${messageOf(error)}`)
      }
    }
    disposers.length = 0
    doc.documentElement?.removeAttribute(MARKER_ATTRIBUTE)
  }
}
