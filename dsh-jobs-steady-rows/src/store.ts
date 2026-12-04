/**
 * 「前台任务」分区自己的存储座位。
 *
 * 分区里的行组件是复用上游那一份的，它读三个状态键、调三个 action：
 *
 * | 座位 | 上游用法 |
 * | --- | --- |
 * | `cleared` | 「清空」已结束行时记下被清掉的 id |
 * | `settledOpen` | 读者对「已结束 N」组的开合选择 |
 * | `unfolded.{live,settled}` | 两个分组各自是否展开到全部行 |
 * | `cleared(keys)` / `settledOpened(open)` / `unfoldedSet(group, unfolded)` | 对应的写入口 |
 *
 * 自己声明一份而不是抄上游注册项：两个分区各有一份开合 / 清空状态，互不牵连（抄同一个 handle
 * 会让两个分区共享同一份状态）。
 */

import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { EngineStoreHandle } from '@deepseek-ai/dsh-client-store'

/** 分区里的两个行分组。 */
export type ForegroundJobGroup = 'live' | 'settled'

/** 分区状态。 */
export interface ForegroundSectionState {
  /** 读者清掉的已结束行。 */
  cleared: Record<string, true>
  /** 读者对「已结束」组的开合选择；`null` 表示还没选过。 */
  settledOpen: boolean | null
  /** 两个分组是否展开到全部行。 */
  unfolded: Record<ForegroundJobGroup, boolean>
}

/**
 * 分区的写入口。
 *
 * 用类型别名而不是 interface：`defineStore` 的 `ActionsDecl` 要求带字符串索引签名，interface 不会
 * 隐式获得它（对象字面量类型会）。
 */
export type ForegroundSectionActions = {
  /**
   * 清掉已结束行（只影响本分区视图）。
   * @param draft - 草稿状态。
   * @param keys - 要清掉的行 key。
   */
  cleared: (draft: ForegroundSectionState, keys: readonly string[]) => void
  /**
   * 记录读者对「已结束」组的开合选择。
   * @param draft - 草稿状态。
   * @param open - 是否展开。
   */
  settledOpened: (draft: ForegroundSectionState, open: boolean) => void
  /**
   * 记录某个分组是否展开到全部行。
   * @param draft - 草稿状态。
   * @param group - 分组。
   * @param unfolded - 是否展开到全部。
   */
  unfoldedSet: (draft: ForegroundSectionState, group: ForegroundJobGroup, unfolded: boolean) => void
}

/** 存储座位句柄的类型别名。 */
export type ForegroundStoreHandle = EngineStoreHandle<ForegroundSectionState, ForegroundSectionActions>

/**
 * 声明「前台任务」分区的存储座位。
 * @returns 交给 `slots.register()` 的存储句柄。
 */
export function createForegroundStore(): ForegroundStoreHandle {
  return defineStore({
    init: (): ForegroundSectionState => ({ cleared: {}, settledOpen: null, unfolded: { live: false, settled: false } }),
    actions: {
      cleared: (draft, keys) => {
        for (const key of keys) draft.cleared[key] = true
        draft.unfolded.settled = false
      },
      settledOpened: (draft, open) => {
        draft.settledOpen = open
      },
      unfoldedSet: (draft, group, unfolded) => {
        draft.unfolded[group] = unfolded
      },
    },
  })
}
