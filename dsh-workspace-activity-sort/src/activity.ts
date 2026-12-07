/**
 * 浏览器侧能看到的「一次上浮请求」：这一拍里哪些会话刚有活动，值得把侧栏滚回最上面。
 *
 * 宿主半部的上浮判定在宿主进程里，浏览器只能跟随结果——顺序。工作区本来就在第一位时宿主
 * 一次写盘都不做（`frontMove` 返回 undefined），顺序里没有任何增量，浏览器因此看不到「这一次
 * 上浮请求」。本文件用侧栏自己也读得到的同一批活动事实补上这个缺口：
 *
 *   - {@link activitySessions}：用户消息（会话目录行的 `updatedAt` 前进）与回合结束
 *     （`running` 由 true 转 false）；
 *   - {@link arrivedInteractions}：开始等用户（待答交互表里出现新的请求）。
 *
 * 口径差异只有一处：浏览器看不到回合的终止原因，「任务完成」与「用户取消 / 策略阻断 /
 * token 上限截断」都会让 `running` 回到 false，而宿主只为前者上浮。这一条比宿主宽。
 *
 * 「活动落在哪个工作区」与「要不要真的写滚动位置」都不在本文件：前者由 `src/client.ts` 用
 * 注册表的 `sessionIds` 判定，后者由 `src/scroll.ts` 判定。
 */

/**
 * 会话目录快照里插件读到的部分（上游 `SessionListState` 的子集）。
 *
 * 不直接导入上游类型：本插件的宿主半部与浏览器半部共用一个 tsconfig，宿主会话存储
 * （`SessionStore`）会占用 `ctx.sessions` 的合并类型，浏览器半部因此按结构声明自己读到的面。
 */
export interface SessionDirectorySnapshot {
  /** 目录的生命周期；`pending` 时还没有完整投影。 */
  readonly phase: string
  /** 会话 id → 该行的事实。 */
  readonly byId: Record<string, SessionFacts | undefined>
}

/** 插件读的一行会话事实（上游 `SessionSummary` 的子集）：活动时间与运行状态。 */
export interface SessionFacts {
  /** 会话目录行上的最后一条用户消息时间（epoch ms）。 */
  readonly updatedAt: number
  /** 宿主确认的 agent 运行状态。 */
  readonly running: boolean
}

/**
 * 把会话目录快照投影成本文件比较用的字符串键事实表。
 * @param snapshot - `ctx.sessions.list` 的快照。
 * @returns 会话 id 的字符串形态 → 活动时间与运行状态。
 */
export function sessionFacts(snapshot: SessionDirectorySnapshot): Map<string, SessionFacts> {
  const facts = new Map<string, SessionFacts>()
  for (const [sessionId, row] of Object.entries(snapshot.byId)) {
    if (row === undefined) continue
    facts.set(sessionId, { updatedAt: row.updatedAt, running: row.running })
  }
  return facts
}

/**
 * 这一拍里「刚有活动」的会话：活动时间前进，或从运行回到空闲。
 *
 * 新出现的行（新建会话、目录刷新补齐）不算活动——它没有旧值可比较；从列表里消失的行也不算。
 * @param previous - 上一份会话事实。
 * @param next - 这一份会话事实。
 * @returns 有活动的会话 id，按快照顺序。
 */
export function activitySessions(
  previous: ReadonlyMap<string, SessionFacts>,
  next: ReadonlyMap<string, SessionFacts>,
): string[] {
  const sessions: string[] = []
  for (const [sessionId, facts] of next) {
    const before = previous.get(sessionId)
    if (before === undefined) continue
    if (facts.updatedAt > before.updatedAt || (before.running && !facts.running)) sessions.push(sessionId)
  }
  return sessions
}

/**
 * 这一拍里新开始等用户的会话：该会话在待答交互表里的值换了一份（首次出现，或换成另一条请求）。
 *
 * 值本身是上游的交互对象：仍挂着同一条请求时对象引用不变，换一条请求才换对象，所以引用比较
 * 就够了，不需要读它的字段。
 * @param previous - 上一份待答交互表。
 * @param next - 这一份待答交互表。
 * @returns 开始等用户的会话 id，按快照顺序。
 */
export function arrivedInteractions(
  previous: ReadonlyMap<unknown, unknown>,
  next: ReadonlyMap<unknown, unknown>,
): string[] {
  const sessions: string[] = []
  for (const [sessionId, interaction] of next) {
    if (previous.get(sessionId) === interaction) continue
    sessions.push(String(sessionId))
  }
  return sessions
}
