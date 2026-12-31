/**
 * 主会话最近回合边界的宿主投影：只区分已结束、未结束/被中断，并记住最新 turn/end 的 seq。
 * 不注册客户端视图，也不持久化账本之外的数据。
 */
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 最近回合的归类。 */
export type LatestTurn = 'none' | 'open' | 'interrupted' | 'ended'

/** 主会话回合状态。 */
export interface WakeTurnState {
  readonly latestTurn: LatestTurn
  /** 最新 turn/end 的 seq；从未结束过回合时为 null。 */
  readonly lastTurnEndSeq: number | null
}

const NO_TURN: WakeTurnState = { latestTurn: 'none', lastTurnEndSeq: null }

const schema: z.ZodType<WakeTurnState> = z.object({
  latestTurn: z.enum(['none', 'open', 'interrupted', 'ended']),
  lastTurnEndSeq: z.number().int().nonnegative().nullable(),
}).strict()

function latestTurnOf(event: SessionEvent): 'open' | 'interrupted' | 'ended' | undefined {
  if (event.type === 'turn/start') return 'open'
  if (event.type !== 'turn/end') return undefined
  const reason = event.data.reason
  return reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason.kind === 'disposed')
    ? 'interrupted'
    : 'ended'
}

/** 只服务本插件的宿主投影。 */
export const wakeTurnProjection = {
  key: 'subagentWakeTurn',
  stateVersion: 1,
  stateSchema: schema,
  init: () => NO_TURN,
  apply: (state: WakeTurnState, event: SessionEvent): WakeTurnState => {
    if (event.type === 'turn/start') {
      return state.latestTurn === 'open' ? state : { ...state, latestTurn: 'open' }
    }
    const latest = latestTurnOf(event)
    if (latest === undefined) return state
    const seq = Number(event.seq)
    if (state.latestTurn === latest && state.lastTurnEndSeq === seq) return state
    return { ...state, latestTurn: latest, lastTurnEndSeq: seq }
  },
} satisfies ProjectionDefinition<'subagentWakeTurn', WakeTurnState>
