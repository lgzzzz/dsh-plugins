/**
 * 快捷键插件共用的运行时查询：主视图当前保留的 Session、固定输入类型收窄与诊断输出。
 *
 * 本模块属于共享包 `dsh-shortcut-utils`：`dsh-global-keyboard-shortcuts` 取主视图 / 固定输入查询，
 * `dsh-turn-process-display-control` 取固定输入收窄与诊断前缀；各包只保留自己的插件名与 `warn`
 * 前缀。构建时内联进各自 bundle，没有独立运行时。
 *
 * `mainViewSessionId` 读的是会话列表里 `retainedBy.mainView` 的计数，与上游
 * `UiSession.isMain` 同源。
 */
import type { ShortcutFixedInput } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
// 空导入：让 TS 加载该包的 `declare module` 增强 —— 它声明
// `SessionReferenceSourceMap` 上的 `mainView` 来源标记(使 `retainedBy.mainView` 合法)
// 与 `Context` 上的 `uiSession`。type-only 导入在打包前被擦除。
import type {} from '@deepseek-ai/dsh-client-ui-session/client'

/** Session 标识：直接取上游 `SessionSummary.id` 的类型（含品牌），不另定义。 */
export type SessionId = SessionSummary['id']

/** 注册表发布的固定输入中的一次 keydown。 */
export type KeydownInput = Extract<ShortcutFixedInput, { type: 'keydown' }>

/** 收窄固定输入联合类型，调用处不必各自断言。 */
export function isKeydown(input: ShortcutFixedInput): input is KeydownInput {
  return input.type === 'keydown'
}

/**
 * 主视图当前保留的唯一 Session id，无 DOM 焦点读取。
 *
 * 保留 id 多于一个表示 Session 正在切换，此时返回 undefined 而不做动作。
 */
export function mainViewSessionId(list: SessionListState): SessionId | undefined {
  const mains = list.ids.filter((id) => hasMainViewRetention(list.byId[id]?.retainedBy))
  return mains.length === 1 ? mains[0] : undefined
}

/** 一行的保留记录中 `mainView` 来源计数是否为正。 */
function hasMainViewRetention(retainedBy: SessionSummary['retainedBy'] | undefined): boolean {
  if (retainedBy === undefined) return false
  const count = retainedBy.mainView
  return typeof count === 'number' && count > 0
}

/**
 * 为某个插件名生成带前缀的诊断输出。
 * @param plugin - 插件名（写进 `[name]` 前缀）。
 * @returns 诊断函数：只有一条消息时输出消息，带 detail 时原样附加。
 */
export function warnWith(plugin: string): (message: string, detail?: unknown) => void {
  return (message: string, detail?: unknown): void => {
    if (detail === undefined) console.warn(`[${plugin}] ${message}`)
    else console.warn(`[${plugin}] ${message}`, detail)
  }
}
