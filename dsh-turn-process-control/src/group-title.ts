/**
 * 流式封口组头的静态标题：从 ui-conversation 的分组快照读取整组 counts，复刻上游
 * `processTitle(...)`，由 `collapse-seal.ts` 写到流式 tail 组的组头按钮上，在组仍流式时用
 * CSS 替代上游的动态标题（“正在…”由仍可见的活跃成员自己的行内标题显示）。
 *
 * 不重新计算或裁剪 `summary.counts`：上游按整组统计（可能包含仍在输出的活跃工具类别），
 * 这里只负责把同一份摘要映射成静态文案，保持上游统计口径；任何缺失 / 异常返回 null，调用方
 * 保留上游动态标题或不设静态属性。
 */
import { sessionIdOf } from './anchors.ts'

/** 上游 chat 命名空间翻译函数（`locale.bind('chat')`）。 */
export type ChatTranslate = (key: string, params?: Record<string, unknown>) => string

/** `groupSource(key).getSnapshot().data` 里静态标题用到的摘要。 */
export interface GroupTitleData {
  readonly summary?: {
    readonly counts?: ReadonlyArray<{ readonly kind: string; readonly count: number }>
  }
}

/** ui-conversation 分组视图的最小读写结构（只用到 `grouped('chat').groupSource(key)`）。 */
export interface UiConversationLike {
  binding(sessionId: string): {
    readonly snapshot: {
      getSnapshot(): {
        readonly views: {
          grouped(target: 'chat'): {
            groupSource(key: string): {
              getSnapshot(): { readonly data?: GroupTitleData } | undefined
            } | undefined
          } | undefined
        }
      }
    }
  }
}

/** 为流式封口组头提供静态标题。 */
export interface GroupTitleProvider {
  /** @param group - `[data-step-process]` 过程组根；取不到摘要时返回 null。 */
  titleFor(group: Element): string | null
}

/**
 * 复刻上游 `processTitle(summary, t)`：取 counts 前 3 个映射到 `message.stepProcess.done.<kind>`，
 * 空则 `done.thinking`；第二项起首字母小写；两项且共享 `sharedPrefix` 时去掉第二项该前缀并用
 * `joinTwo` 拼接；三项用 `comma` 拼接；counts 多于 3 项时套 `more`。
 * @param counts - 按权重排序的过程类别计数（上游 summary.counts）。
 * @param t - chat 命名空间翻译函数。
 * @returns 静态摘要标题。
 */
export function processTitle(
  counts: ReadonlyArray<{ readonly kind: string }>,
  t: ChatTranslate,
): string {
  const labels = counts.slice(0, 3).map(({ kind }) => t(`message.stepProcess.done.${kind}`))
  const first = labels[0]
  if (first === undefined) return t('message.stepProcess.done.thinking')
  const continuation = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1)
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) {
    const prefix = t('message.stepProcess.sharedPrefix')
    const shared = prefix !== '' && first.startsWith(prefix) && second.startsWith(prefix)
    return t('message.stepProcess.joinTwo', { first, second: continuation(shared ? second.slice(prefix.length) : second) })
  }
  const title = [first, ...labels.slice(1).map(continuation)].join(t('message.stepProcess.comma'))
  return counts.length > 3 ? t('message.stepProcess.more', { title }) : title
}

/**
 * 创建组标题 provider：从组根读 `data-chat-group-key` 与会话 id，经 `uiConversation.binding(...)`
 * 的分组快照取 counts，再按 `processTitle` 生成静态标题。
 * @param uiConversation - ui-conversation 客户端服务（或结构等价的假实现）。
 * @param t - chat 命名空间翻译函数。
 * @returns 按组根取静态标题的 provider。
 */
export function createGroupTitleProvider(uiConversation: UiConversationLike, t: ChatTranslate): GroupTitleProvider {
  return {
    titleFor(group: Element): string | null {
      try {
        if (uiConversation === null || uiConversation === undefined) return null
        if (typeof group?.getAttribute !== 'function') return null
        const groupKey = group.getAttribute('data-chat-group-key')
        if (groupKey === null || groupKey === '') return null
        const sessionId = sessionIdOf(group)
        if (sessionId === '') return null
        const binding = uiConversation.binding(sessionId)
        const view = binding?.snapshot?.getSnapshot?.()?.views?.grouped('chat')
        const data = view?.groupSource(groupKey)?.getSnapshot()?.data
        const counts = data?.summary?.counts
        if (!Array.isArray(counts)) return null
        if (counts.some((item) => item === null || typeof item !== 'object' || typeof item.kind !== 'string')) return null
        return processTitle(counts, t)
      } catch {
        return null
      }
    },
  }
}
