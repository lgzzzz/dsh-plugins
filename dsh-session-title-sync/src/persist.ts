/**
 * 已 dispose（已离开 SessionStore）会话的标题持久化。
 *
 * 会话快速结算/失活时，`session/disposed` 会先于标题模型返回：此时原 Session
 * 已经不能再 append（"cannot append outside a SessionStore"），但已发出的请求
 * 不应被 abort。这里改用 SessionPersistence 的写句柄，把同样的合法
 * `session/title`（source.kind === 'user' + messageSeqs: []）和一条 ignorable 的
 * AUTO_RECORD（引用该标题 seq）追加到已存的会话日志，使会话之后恢复时该标题仍被
 * 识别为本插件的自动标题而不是旧改名 pin。写回与 live 路径一致：**marker 先行**，
 * 同批 `[AUTO_RECORD, session/title]`（marker.seq = last+1，title.seq = last+2，
 * marker.titleSeq 指向 title.seq）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { AUTO_RECORD } from './ids.ts'

/** 写一条已关闭会话标题的依赖签名；失败向上抛，由 state machine 统一 warn。 */
export type StoredTitleWriter = (session: Session, title: string) => Promise<void>

/**
 * 构造默认的持久化标题 writer：`ctx.get('sessionPersistence')`（不加入 inject）
 * → `open(id, 'write')` → `read()` 取下一 seq → `append` 一批
 * [AUTO_RECORD, session/title]（marker-first，seq 连续：marker = last+1，
 * title = last+2）→ `flush()` → `close()`。open 被其它 writer 占有等失败直接抛出，
 * 不重试；失败时仍在 finally close。
 *
 * @param ctx - 宿主 Context。
 * @returns 可注入 createTitleSync/installTitleSync 的 StoredTitleWriter。
 */
export function createStoredTitleWriter(ctx: Context): StoredTitleWriter {
  return async (session: Session, title: string): Promise<void> => {
    const persistence: SessionPersistence | undefined = ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('dsh-session-title-sync: sessionPersistence service is unavailable')
    }
    let handle: SessionHandle | undefined
    try {
      handle = await persistence.open(session.id, 'write')
      const { events } = await handle.read()
      const seq = SessionSeq((events.at(-1)?.seq ?? -1) + 1)
      const titleSeq = SessionSeq(seq + 1)
      const time = Date.now()
      const autoEvent = {
        type: AUTO_RECORD,
        seq,
        time,
        data: { titleSeq },
        ignorable: true,
      } as unknown as SessionEvent
      const event: SessionEvent<'session/title'> = {
        type: 'session/title',
        seq: titleSeq,
        time,
        data: { title, messageSeqs: [], source: { kind: 'user' } },
      }
      await handle.append([autoEvent, event])
      await handle.flush()
    } finally {
      if (handle !== undefined) await handle.close()
    }
  }
}
