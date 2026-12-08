/**
 * 「哪个会话刚刚被作答」的纯判定。
 *
 * 待答交互表（`uiSession.pendingInteractions`）是「会话 id → 该会话当前最高优先级的请求」。
 * 一次作答——允许 / 拒绝、提交答案、取消收起——会让该会话的那条记录消失；而同一个回合里
 * 紧接着的下一个请求是**换一条记录**，浮层还在、键盘仍归它。所以判定只认「这条记录没了」，
 * 不认「按键发生」，作答途径（面板按钮、提问卡片、别的客户端、别处的键盘桥）因此都不必知道。
 *
 * 表的来源与三种交互类别的落点见 docs/dsh-composer-focus-after-answer.md。
 */

/** 本插件认的待答交互类别：工具审批、用户提问与计划确认。 */
export const ANSWERED_KINDS: ReadonlySet<string> = new Set(['approval', 'question', 'plan-review'])

/** 一条待答交互的身份：请求键与类别，两者都由发布方给出。 */
export interface PendingRequest {
  readonly key: string
  readonly kind: string
}

/** 一个会话当前最高优先级的待答交互（待答交互表的只读视图）。 */
export type PendingTable<Id extends string = string> = ReadonlyMap<Id, PendingRequest>

/**
 * 上一帧到这一帧之间，哪些会话的待答交互**刚刚结束**。
 *
 * 只统计 {@link ANSWERED_KINDS} 里的类别：其他插件可能发布自己的浮层，它们收尾时不该把
 * 键盘拽去输入框。仍被另一条请求顶替的会话不算结束（浮层还在）；上一帧没有待答、这一帧才
 * 出现的是新请求，同样不算。
 *
 * @param previous - 上一帧发布的待答交互表。
 * @param next - 这一帧的待答交互表。
 * @returns 刚作答完毕的会话 id，按上一帧的遍历顺序；没有则空数组。
 */
export function answeredSessions<Id extends string>(
  previous: PendingTable<Id>,
  next: PendingTable<Id>,
): Id[] {
  const answered: Id[] = []
  for (const [sessionId, before] of previous) {
    if (!ANSWERED_KINDS.has(before.kind)) continue
    // 同一个会话又有待答请求（同一个 key 还在等，或已换成下一个）：浮层没走，键盘不归输入框。
    if (next.has(sessionId)) continue
    answered.push(sessionId)
  }
  return answered
}
