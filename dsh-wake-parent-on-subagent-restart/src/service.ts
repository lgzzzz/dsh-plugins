/**
 * Host 服务：持久记录未处理的子智能体，启动时给空闲的主会话补一条恢复通知。
 *
 * 约束：
 * - 不自动启动子智能体；只唤醒主智能体，由它决定是否用 send_message 冷恢复。
 * - 主会话自己有未结束/被中断回合时交给官方 session-auto-resume，不重复唤醒。
 * - 子智能体结束时只标记 settled，不立即删除；父会话 turn/end 才确认处理。
 *   这样优雅重启触发 subagent/end 时也不会误删待恢复条目。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-query'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { SubagentDescendantListEntry, SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import {
  acknowledgeTurn,
  boundFinalText,
  dropFrozenRoot,
  freezeEntries,
  reconcileSettled,
  recordEnd,
  recordStart,
  type EntryMap,
  type PendingEntry,
} from './ledger.ts'
import { buildWakeMessage, shouldSkipWake, type WakeItem } from './recovery.ts'
import { wakeTurnProjection, type WakeTurnState } from './turn.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /** 重启后发给空闲主会话的恢复通知，不是用户输入，也不是子智能体消息。 */
    'subagent-restart-wake': {
      readonly kind: 'subagent-restart-wake'
      /** 以单行通知形式显示，不冒充用户或子智能体发言。 */
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

const LOG_PREFIX = '[dsh-wake-parent-on-subagent-restart]'

const entrySchema: z.ZodType<PendingEntry> = z.object({
  rootSessionId: z.string(),
  parentSessionId: z.string(),
  local: z.boolean(),
  state: z.enum(['active', 'settled']),
  frozen: z.boolean().optional(),
  stopReason: z.string().optional(),
  finalText: z.string().optional(),
  rootSeqAtSettle: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative(),
}).strict()

/** 本插件独占的持久域：pending 表按子会话 id 存放待处理条目。 */
export const restartWakeDomain = defineDomain({
  name: 'subagent_restart_wake',
  version: 1,
  tables: {
    pending: domainTable<string, PendingEntry>(entrySchema),
  },
})

type RestartWakeDomain = Domain<typeof restartWakeDomain>

function finalTextOf(blocks: readonly ContentBlock[] | undefined): string | undefined {
  if (blocks === undefined) return undefined
  const text = blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  return boundFinalText(text)
}

/** Host 侧的启动恢复协调器。 */
export class SubagentRestartWake {
  private readonly ctx: Context
  private readonly entries: EntryMap = new Map()
  private domain: RestartWakeDomain | undefined
  private turns: ProjectionHandle<WakeTurnState> | undefined
  private writes: Promise<void> = Promise.resolve()
  private events: Promise<void> = Promise.resolve()
  private recovery: Promise<void> = Promise.resolve()
  private readonly ready: Promise<void>
  private readonly markReady: () => void
  private stopping = false

  /**
   * @param ctx - 宿主上下文，提供 Agent、会话、子智能体、投影和存储服务。
   */
  constructor(ctx: Context) {
    this.ctx = ctx
    let resolveReady: (() => void) | undefined
    this.ready = new Promise<void>((resolve) => { resolveReady = resolve })
    // 调用方保证 ready 只会被兑现一次（start 或 stop）。
    this.markReady = () => { resolveReady?.() }
    ctx.on('subagent/start', (info) => { this.enqueue(() => this.onStart(info)) })
    ctx.on('subagent/end', (info) => { this.enqueue(() => this.onEnd(info)) })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      this.enqueue(() => { this.onTurnEnd(session.id) })
    }, { global: true })
  }

  /**
   * 打开存储、载入旧条目并开始异步启动恢复。
   * @returns 存储与首次事件排空完成后 resolve；唤醒在后台继续。
   */
  async start(): Promise<void> {
    try {
      this.turns = await this.ctx.sessionProjections.register(wakeTurnProjection)
      const domain = await this.ctx.storageDomain.open(restartWakeDomain)
      if (this.stopping) {
        await domain.close()
        this.markReady()
        return
      }
      this.domain = domain
      const storedIds: string[] = []
      for (const [childSessionId, stored] of domain.table('pending').entries()) {
        // 插件重载时子智能体可能仍在本进程运行：保留活跃记录，不走启动唤醒。
        if (this.ctx.agents.get(childSessionId as SessionId) !== undefined) {
          const { frozen: _frozen, ...live } = stored
          this.entries.set(childSessionId, live)
          continue
        }
        this.entries.set(childSessionId, stored)
        storedIds.push(childSessionId)
      }
      const frozen = freezeEntries(this.entries, storedIds)
      for (const childSessionId of frozen) this.queuePersist(childSessionId)
      this.markReady()
      // 排空在存储就绪前排队的事件，再开始只看旧批次的启动恢复。
      await this.events
      await this.writes
      if (!this.stopping) {
        this.recovery = this.recoverAll().catch((error: unknown) => {
          this.ctx.logger.warn(`${LOG_PREFIX}: startup recovery failed`, error)
        })
      }
    } catch (error: unknown) {
      this.markReady()
      await this.closeDomain()
      throw error
    }
  }

  /** 停止事件处理、排空写入并关闭存储；卸载后不再唤醒。 */
  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.markReady()
    await this.events.catch(() => undefined)
    await this.writes.catch(() => undefined)
    await this.closeDomain()
  }

  /** 供测试与诊断等待当前事件、写入和启动恢复全部落定。 */
  async whenIdle(): Promise<void> {
    await this.ready
    await this.events
    await this.writes
    await this.recovery
    await this.events
    await this.writes
  }

  private enqueue(task: () => Promise<void> | void): void {
    const run = async (): Promise<void> => {
      await this.ready
      if (this.stopping) return
      await task()
    }
    this.events = this.events.then(run).catch((error: unknown) => {
      this.ctx.logger.warn(`${LOG_PREFIX}: handling a subagent event failed`, error)
    })
  }

  private async onStart(info: SubagentRunInfo): Promise<void> {
    const rootSessionId = await this.resolveRootId(info.parentSessionId)
    if (rootSessionId === undefined) {
      this.ctx.logger.debug(`${LOG_PREFIX}: cannot resolve the root session of subagent ${info.id}; it is not tracked`)
      return
    }
    if (this.isArchived(rootSessionId)) return
    recordStart(this.entries, {
      childSessionId: info.id,
      rootSessionId,
      parentSessionId: info.parentSessionId,
      local: info.local,
      now: Date.now(),
    })
    this.queuePersist(info.id)
  }

  private onEnd(info: SubagentRunEndInfo): void {
    const current = this.entries.get(info.id)
    if (current === undefined || current.state !== 'active') return
    const rootSession = this.ctx.sessions.get(current.rootSessionId as SessionId)
    const rootSeq = rootSession === undefined ? undefined : Number(rootSession.seq)
    const finalText = finalTextOf(info.lastAssistantMessage)
    const next = recordEnd(this.entries, {
      childSessionId: info.id,
      stopReason: info.stopReason,
      ...(finalText === undefined ? {} : { finalText }),
      ...(rootSeq === undefined ? {} : { rootSeq }),
      now: Date.now(),
    })
    if (next !== undefined) this.queuePersist(info.id)
  }

  private onTurnEnd(sessionId: SessionId): void {
    const removed = acknowledgeTurn(this.entries, sessionId)
    for (const childSessionId of removed) this.queuePersist(childSessionId)
  }

  private queuePersist(childSessionId: string): void {
    if (this.stopping) return
    const operation = async (): Promise<void> => {
      if (this.stopping) return
      const domain = this.domain
      if (domain === undefined) return
      const table = domain.table('pending')
      const entry = this.entries.get(childSessionId)
      if (entry === undefined) await table.delete(childSessionId)
      else await table.put(childSessionId, entry)
    }
    this.writes = this.writes.then(operation).catch((error: unknown) => {
      this.ctx.logger.warn(`${LOG_PREFIX}: writing the pending-subagent ledger failed`, error)
    })
  }

  private async closeDomain(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    if (domain === undefined) return
    try {
      await domain.close()
    } catch (error: unknown) {
      this.ctx.logger.warn(`${LOG_PREFIX}: closing the pending-subagent domain failed`, error)
    }
  }

  private async recoverAll(): Promise<void> {
    const roots = new Set<string>()
    for (const entry of this.entries.values()) {
      if (entry.frozen === true) roots.add(entry.rootSessionId)
    }
    for (const rootSessionId of roots) {
      if (this.stopping) return
      await this.recoverRoot(rootSessionId)
    }
    await this.writes
  }

  private async recoverRoot(rootSessionId: string): Promise<void> {
    if (this.frozenItems(rootSessionId).length === 0) return
    if (this.isArchived(rootSessionId)) {
      this.ctx.logger.debug(`${LOG_PREFIX}: parent session ${rootSessionId} is archived; dropping its recovery markers`)
      this.dropRoot(rootSessionId)
      return
    }
    let resolved
    try {
      resolved = await this.ctx.sessionController.resolveAgent(rootSessionId as SessionId)
    } catch (error: unknown) {
      this.ctx.logger.warn(`${LOG_PREFIX}: resolving parent session ${rootSessionId} failed; dropping its recovery markers`, error)
      this.dropRoot(rootSessionId)
      return
    }
    if (this.stopping) return
    if ('error' in resolved) {
      const code = resolved.error.code
      if (code === 'session/writer-held') {
        this.ctx.logger.warn(`${LOG_PREFIX}: parent session ${rootSessionId} is held by another writer; keeping its recovery markers`)
        return
      }
      if (code === 'session/not-found') {
        this.ctx.logger.debug(`${LOG_PREFIX}: parent session ${rootSessionId} no longer exists; dropping its recovery markers`)
      } else {
        this.ctx.logger.warn(`${LOG_PREFIX}: resolving parent session ${rootSessionId} failed (${code}): ${resolved.error.message}; dropping its recovery markers`)
      }
      this.dropRoot(rootSessionId)
      return
    }
    const turns = this.turns
    if (turns === undefined) return
    const state = turns.stateOf(resolved.agent.session)
    const reconciled = reconcileSettled(this.entries, rootSessionId, state.lastTurnEndSeq)
    for (const childSessionId of reconciled) this.queuePersist(childSessionId)
    if (this.frozenItems(rootSessionId).length === 0) return
    if (shouldSkipWake(state)) {
      this.ctx.logger.debug(`${LOG_PREFIX}: parent session ${rootSessionId} has an unfinished or interrupted turn; session auto-resume owns it`)
      this.dropRoot(rootSessionId)
      return
    }
    const names = await this.childNames(rootSessionId)
    if (this.stopping) return
    const items = this.frozenItems(rootSessionId)
    if (items.length === 0) return
    const message = buildWakeMessage(items, names)
    try {
      const outcome = await this.ctx.agents.withoutInitiator(async (): Promise<'sent' | 'gone' | 'stopped'> => {
        if (this.stopping) return 'stopped'
        if (this.frozenItems(rootSessionId).length === 0) return 'gone'
        resolved.agent.followup(createUserMessage({
          content: [{ type: 'text', text: message }],
          source: {
            kind: 'subagent-restart-wake',
            form: 'notice',
            summary: boundContextSummary(`background subagents interrupted by Host restart (${items.length})`),
          },
        }))
        try {
          const saved = await this.ctx.sessions.flush(resolved.agent.session)
          if (!saved) {
            this.ctx.logger.warn(`${LOG_PREFIX}: parent session ${rootSessionId} did not confirm persistence of its recovery notice`)
          }
        } catch (error: unknown) {
          this.ctx.logger.warn(`${LOG_PREFIX}: flushing parent session ${rootSessionId} after waking failed`, error)
        }
        return 'sent'
      })
      if (outcome === 'sent') {
        this.ctx.logger.info(`${LOG_PREFIX}: woke parent session ${rootSessionId} for ${items.length} pending subagent(s)`)
      }
    } catch (error: unknown) {
      this.ctx.logger.warn(`${LOG_PREFIX}: waking parent session ${rootSessionId} failed; dropping its recovery markers`, error)
      this.dropRoot(rootSessionId)
    }
  }

  private frozenItems(rootSessionId: string): WakeItem[] {
    const items: WakeItem[] = []
    for (const [childSessionId, entry] of this.entries) {
      if (entry.frozen === true && entry.rootSessionId === rootSessionId) {
        items.push({ childSessionId, entry })
      }
    }
    return items
  }

  private dropRoot(rootSessionId: string): void {
    const removed = dropFrozenRoot(this.entries, rootSessionId)
    for (const childSessionId of removed) this.queuePersist(childSessionId)
  }

  private isArchived(sessionId: string): boolean {
    const registry = this.ctx.get('workspaceRegistry')
    return registry?.archivedSessionIds.includes(sessionId as SessionId) === true
  }

  private async childNames(rootSessionId: string): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    try {
      const rows: SubagentDescendantListEntry[] = await this.ctx.subagents.listDescendants(rootSessionId as SessionId)
      for (const row of rows) {
        if (row.path !== undefined) names.set(row.id, row.path)
      }
    } catch (error: unknown) {
      this.ctx.logger.debug(`${LOG_PREFIX}: listing subagent names for ${rootSessionId} failed`, error)
    }
    return names
  }

  private async resolveRootId(parentSessionId: SessionId): Promise<string | undefined> {
    const parent = this.ctx.agents.get(parentSessionId)
    if (parent !== undefined) {
      try {
        return this.ctx.subagents.rootOf(parent).id
      } catch {
        // Cold-resumed deep children can have a non-resident direct creator; fall back to header ancestry.
      }
    }
    let current: string | undefined = parentSessionId
    const seen = new Set<string>()
    while (current !== undefined && !seen.has(current) && seen.size < 64) {
      seen.add(current)
      const header = await this.readHeader(current)
      if (header === undefined) return undefined
      if (header.origin !== 'subagent') return header.id
      current = header.parentSession
    }
    return undefined
  }

  private async readHeader(sessionId: string): Promise<SessionHeader | undefined> {
    const live = this.ctx.sessions.get(sessionId as SessionId)
    if (live !== undefined) return live.header
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return undefined
    let observation: SessionObservation | undefined
    try {
      observation = await query.observeSession(sessionId as SessionId)
      return observation.header
    } catch {
      return undefined
    } finally {
      observation?.[Symbol.dispose]()
    }
  }
}
