/**
 * 浏览器半部：一次上浮请求落在某个工作区时，把侧栏的工作区列表送回最上面。
 *
 * 上浮请求有三种可见形态：
 *
 *   - **顺序增量**：宿主把某个工作区排到了第一位，浏览器经工作区控制器的 `follow()` 跟随这份
 *     顺序，`frontArrival` 判定第一名换成了一个本来就在列表里的工作区；
 *   - **活动事实**：工作区本来就在第一位时宿主不写顺序（`frontMove` 返回 undefined），顺序里
 *     没有增量可看。浏览器改用自己也能读到的同一批事实——用户消息、回合结束、开始等用户——
 *     只要活动落在某个工作区里，就当作一次上浮请求（见 `src/activity.ts`）；
 *   - **动作**：「新建会话」「选择工作区」「fork」本身就是一次上浮请求，与是否真的建出了一个新
 *     会话对象无关——DSH 的「新建会话」会复用已有的空白会话，那时宿主看不到任何事件，只能由
 *     浏览器在导航入口上记（见 `src/actions.ts`）。动作落在不是第一位的工作区时，先把顺序写回
 *     最前（客户端控制器自己的 `insertBefore`），再排一帧滚动。
 *
 * 三类变化不动滚动位置：
 *
 *   - **断线恢复的基线**：控制器在载体失联时把 `state` 置为 `loading`（随后可能 `error`），
 *     恢复后整份投影被替换。恢复后的第一份顺序因此只是新基线——断线期间另一边造成的第一名
 *     换人不是一次可观察的上浮；会话目录的第一份完整投影同理，只当基线；
 *   - **本地工作区拖拽**：拖拽期间与结束后的一小段窗口（`DRAG_GRACE_MS`）不滚。拖拽会把
 *     侧栏边缘自动滚动，把第一名往下拖时松手后再跳回顶部，刚放下的行会被甩出视野；
 *   - **工作区分组不可见**：单列表视图、搜索中、侧栏收起成 rail 时没有分组行，顺序不可见，
 *     由 `scroll.ts` 的判断跳过。
 *
 * 判定（`frontArrival`、`activitySessions`、`arrivedInteractions`）与 DOM 触点（两个上游
 * `data-*` 锚点）都在 `scroll.ts` 与 `activity.ts`；「动作 → 哪一次 `insertBefore`」复用宿主
 * 半部的 `frontMove`（`bump.ts`）。这里只负责订阅、取出 id、按帧合并一次滚动写入。写入排到
 * 下一帧：顺序增量先到、React 提交在后，隔一帧看到的才是新顺序下的 DOM（分组是否还在、行是否
 * 已挂载）。
 *
 * 工作区控制器缺席时本插件整体不挂载（`inject`）；会话目录、待答交互表、导航服务缺席时只少掉
 * 各自那条路（活动事实 / 动作），顺序这条照常。
 *
 * 触发条件与已知边界见 docs/dsh-workspace-activity-sort.md。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入：加载工作区控制器的 Context 合并（`ctx.workspaces`），不引入运行时导入。
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
// 空类型导入：加载导航服务的 Context 合并（`ctx.uiWorkspace`），不引入运行时导入。
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { installActionRequests, type ActionNavigation } from './actions.ts'
import {
  activitySessions,
  arrivedInteractions,
  sessionFacts,
  type SessionDirectorySnapshot,
} from './activity.ts'
import { frontMove } from './bump.ts'
import {
  DRAG_GRACE_MS,
  DRAG_STALE_MS,
  frontArrival,
  scrollWorkspaceSectionToTop,
  workspaceRowOf,
} from './scroll.ts'

/** 插件标识（浏览器里的日志名，与包名一致）。 */
export const name = 'dsh-workspace-activity-sort'

/** 依赖的客户端服务：工作区控制器就绪前不挂载。 */
export const inject = ['workspaces']

/**
 * 会话目录的最小面（`ctx.sessions.list`）。
 *
 * 宿主半部与浏览器半部共用一个 tsconfig，宿主会话存储（`SessionStore`）会占用 `ctx.sessions`
 * 的合并类型（它的 `list` 是个方法），浏览器控制器的那份因此按结构声明。
 */
interface SessionDirectory {
  readonly list: {
    getSnapshot(): SessionDirectorySnapshot
    subscribe(listener: () => void): () => void
  }
}

/**
 * `uiSession.pendingInteractions` 的最小面：本插件只读「哪些会话正在等用户」。
 *
 * 插件的类型面不引入 `@deepseek-ai/dsh-client-ui-session`（只为一个字段多一个依赖不划算），
 * 因此按结构声明；服务或字段缺席时安静跳过这条通路。
 */
interface PendingInteractionTable {
  /** 当前每个会话最高优先级的待答交互。 */
  getSnapshot(): ReadonlyMap<unknown, unknown>
  /** 订阅这张表的变化。 */
  subscribe(listener: () => void): () => void
}

/** 从客户端上下文里取待答交互表；服务、字段或它的两个方法缺席时返回 undefined。 */
function pendingInteractions(scope: Context): PendingInteractionTable | undefined {
  const uiSession = (scope as unknown as {
    uiSession?: { pendingInteractions?: PendingInteractionTable }
  }).uiSession
  const table = uiSession?.pendingInteractions
  if (table === undefined) return undefined
  if (typeof table.getSnapshot !== 'function' || typeof table.subscribe !== 'function') return undefined
  return table
}

/** 挂载「一次上浮请求 → 滚回最上面」。 */
export function apply(ctx: Context): void {
  const doc = typeof document === 'undefined' ? undefined : document

  /** 宿主权威顺序的字符串投影。 */
  const order = (): string[] =>
    ctx.workspaces.list.getSnapshot().items.map((workspace) => String(workspace.workspaceId))

  // 挂载时先记下当前顺序，之后第一条通知也有得比较。
  let previous = order()
  // 控制器还没拿到第一份投影（page load / 断线）时，下一次「顺序」其实是整份替换，只更新基线。
  let resyncing = ctx.workspaces.list.getSnapshot().state !== 'idle'
  /** 已排上的滚动帧；同一帧里来多少条信号都只滚一次。 */
  let frame: number | undefined
  /** 本地工作区拖拽进行中。 */
  let dragging = false
  /** 这次拖拽的开始时刻，用于识别丢失 `dragend` 的拖拽。 */
  let dragStartedAt = 0
  /** 拖拽结束后继续不滚到的时刻。 */
  let mutedUntil = 0

  /** 当前是否处在「本地拖拽」的静默窗口里。 */
  const muted = (now: number): boolean =>
    (dragging && now - dragStartedAt < DRAG_STALE_MS) || now < mutedUntil

  const scroll = (): void => {
    frame = undefined
    if (muted(Date.now())) return
    scrollWorkspaceSectionToTop(doc)
  }

  /** 订一帧滚动：同一帧里的多条信号合并成一次写入。 */
  const scheduleScroll = (): void => {
    if (frame !== undefined) return
    frame = requestAnimationFrame(scroll)
  }

  /** 这个会话属于哪个工作区；不属于任何工作区（含 subagent）时为 undefined。 */
  const workspaceOf = (sessionId: string): string | undefined => {
    for (const workspace of ctx.workspaces.list.getSnapshot().items) {
      if (workspace.sessionIds.some((id) => String(id) === sessionId)) return String(workspace.workspaceId)
    }
    return undefined
  }

  /** 一次活动落在某个工作区里就订一帧；没有归属的会话不滚（宿主也不会为它上浮）。 */
  const noteActivity = (sessionIds: readonly string[]): void => {
    for (const sessionId of sessionIds) {
      if (workspaceOf(sessionId) === undefined) continue
      scheduleScroll()
      return
    }
  }

  /**
   * 一次动作落在某个工作区：订一帧滚动，并把顺序写回最前（需要时）。
   *
   * 「新建会话」落在不是第一位的工作区时，宿主半部看不到这次请求（复用空白会话不产生任何宿主
   * 事件），顺序得由浏览器自己写：控制器自己的 `insertBefore` 与宿主写的是同一份注册表顺序。
   * 工作区不在投影里（刚被删掉）时什么都不做；已经在最前、或载体不在 `idle` 时只滚不写。
   */
  const requestFront = (workspaceId: string): void => {
    const snapshot = ctx.workspaces.list.getSnapshot()
    const items = snapshot.items
    if (!items.some((workspace) => String(workspace.workspaceId) === workspaceId)) return
    scheduleScroll()
    if (snapshot.state !== 'idle') return
    const move = frontMove(items.map((workspace) => String(workspace.workspaceId)), workspaceId)
    if (move === undefined) return
    const target = items.find((workspace) => String(workspace.workspaceId) === move.id)
    const anchor = items.find((workspace) => String(workspace.workspaceId) === move.beforeId)
    if (target === undefined || anchor === undefined) return
    void ctx.workspaces.insertBefore(target.workspaceId, anchor.workspaceId).catch((error: unknown) => {
      warn(`把工作区 ${move.id} 写回最前失败`, error)
    })
  }

  // 顺序增量：第一名换成一个本来就在列表里的工作区。
  const unsubscribe = ctx.workspaces.list.subscribe(() => {
    const snapshot = ctx.workspaces.list.getSnapshot()
    const next = snapshot.items.map((workspace) => String(workspace.workspaceId))
    if (snapshot.state !== 'idle') {
      // 载体失联：顺序停留在断线前的样子，等恢复后的整份替换。
      resyncing = true
      previous = next
      return
    }
    if (resyncing) {
      // 恢复后的第一份顺序是新基线，不当作一次上浮。
      resyncing = false
      previous = next
      return
    }
    const arrived = frontArrival(previous, next)
    previous = next
    if (arrived === undefined) return
    scheduleScroll()
  })

  // 活动事实：工作区本来就在第一位时宿主不写顺序，只看顺序会漏掉这一次上浮请求。
  ctx.inject(['sessions'], (scope) => {
    const directory = (scope as unknown as { sessions?: SessionDirectory }).sessions
    if (directory === undefined) return
    const list = directory.list
    let facts = sessionFacts(list.getSnapshot())
    // 目录的第一份完整投影（page load）是基线：它看到的活动发生在挂载之前。
    let ready = list.getSnapshot().phase === 'ready'
    scope.effect(
      () => list.subscribe(() => {
        const snapshot = list.getSnapshot()
        const next = sessionFacts(snapshot)
        if (!ready) {
          facts = next
          ready = snapshot.phase === 'ready'
          return
        }
        const active = activitySessions(facts, next)
        facts = next
        noteActivity(active)
      }),
      `${name}.client.session-activity`,
    )
  })

  // 开始等用户：宿主的审批 / 提问上浮在浏览器里的对应事实。
  ctx.inject(['uiSession'], (scope) => {
    const table = pendingInteractions(scope)
    if (table === undefined) return
    let interactions = table.getSnapshot()
    scope.effect(
      () => table.subscribe(() => {
        const next = table.getSnapshot()
        const arrived = arrivedInteractions(interactions, next)
        interactions = next
        noteActivity(arrived)
      }),
      `${name}.client.pending-interactions`,
    )
  })

  // 动作事实：新建会话 / 选择工作区 / fork 本身就是一次上浮请求，与有没有真的建出新会话对象
  // 无关。DSH 的「新建会话」会复用该工作区里已有的空白会话，复用命中时宿主看不到这次请求，
  // 因此由浏览器在导航入口上记（见 `src/actions.ts`）。
  ctx.inject(['uiWorkspace'], (scope) => {
    const navigation = scope.get('uiWorkspace') as ActionNavigation | undefined
    if (navigation === undefined) return
    scope.effect(
      () => installActionRequests(navigation, {
        request: requestFront,
        workspaceOf,
      }),
      `${name}.client.action-requests`,
    )
  })

  // 只有从工作区分组行上开始的拖拽会改工作区顺序；从会话行开始的拖拽不算。
  const onDragStart = (event: Event): void => {
    if (!workspaceRowOf(event.target)) return
    dragging = true
    dragStartedAt = Date.now()
  }

  // `drop` 先于 `dragend`：两次都只延长静默窗口，第一次就已经离开「拖拽中」。
  const onDragEnd = (): void => {
    if (!dragging) return
    dragging = false
    mutedUntil = Date.now() + DRAG_GRACE_MS
  }

  doc?.addEventListener('dragstart', onDragStart, true)
  doc?.addEventListener('dragend', onDragEnd, true)
  doc?.addEventListener('drop', onDragEnd, true)

  ctx.effect(
    () => () => {
      unsubscribe()
      doc?.removeEventListener('dragstart', onDragStart, true)
      doc?.removeEventListener('dragend', onDragEnd, true)
      doc?.removeEventListener('drop', onDragEnd, true)
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
        frame = undefined
      }
    },
    `${name}.client`,
  )
}

/** 一条客户端告警，带包名前缀（浏览器控制台里看得出是谁）。 */
function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[${name}] ${message}`)
  else console.warn(`[${name}] ${message}`, detail)
}
