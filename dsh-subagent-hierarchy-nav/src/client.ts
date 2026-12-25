/**
 * 浏览器半部：在会话面板里注册「主智能体」与「同级智能体」两栏。
 *
 * 面板的分区槽由 `@deepseek-ai/dsh-client-ui-session-panel` 声明，可能在页面加载后才就位；
 * `ctx.slots.inject` 负责等它，声明撤下时注册项随之收回。「切到某个会话」走
 * `ctx.uiWorkspace.openSession(sessionId)`：与点「子智能体」一行、点标题栏血缘面包屑是同一条
 * 主视图导航。
 *
 * 「同级智能体」还需要父会话的 `subagentCatalog` 投影：页面重开后直接落在子会话里时，这个 Client
 * 可能还没读过它。那一栏会通过注入面回调 `ctx.sessions.refreshProjections` 补一次读取，读完由
 * 会话列表快照带着新投影重新渲染。这个服务按需取（`ctx.get`），缺席时只是补读不了，两栏照常显示。
 *
 * 会话状态表（`uiSession:sessionStatus`）是硬依赖：同级栏的运行中判定必须与父会话面板「子智能体」
 * 一栏同源，排序分档才不会分叉。上游 `ui-subagent` 也把它列在 `inject` 里，所以它在任何装了会话
 * 面板的 web profile 里都在。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入(不引入任何名字):加载 cordis 对 `sessions` / `slots` / `locale` /
// `uiWorkspace` 的服务声明,以及 session-panel 对分区槽的 SlotMap 声明。
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SubagentParentSection } from './component.tsx'
import { NS, en, zh } from './locales.ts'
import { SECTION_SLOT, sectionRegisterOptions, siblingSectionRegisterOptions } from './registration.ts'
import { SubagentSiblingSection } from './siblings-component.tsx'
import { ensureStyles } from './styles.ts'

export const name = 'dsh-subagent-hierarchy-nav'

/**
 * 需要的客户端服务：分区槽、字典，以及「切到某个会话」的主视图导航。
 * `uiSession:sessionStatus` 提供同级栏与父会话面板共用的运行中状态表。
 * 会话层（`sessions`）按需取：它只用于补读父会话目录，缺席不该让两栏整项消失。
 */
export const inject = ['slots', 'locale', 'uiWorkspace', 'uiSession:sessionStatus']

/** 跳转与补读失败时的告警前缀。 */
const WARN_PREFIX = '[dsh-subagent-hierarchy-nav]'

/**
 * 把主视图切到另一个会话；失败只在控制台告警，不把异常抛回 React 的事件处理。
 *
 * @param ctx - 浏览器半部的 Client Context。
 * @param sessionId - 要打开的会话。
 * @returns 是否切换成功；失败时调用方不收起面板浮层。
 */
function openSession(ctx: Context, sessionId: SessionId): boolean {
  try {
    ctx.uiWorkspace.openSession(sessionId)
    return true
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`${WARN_PREFIX} 无法切换到会话 ${sessionId}：${message}`)
    return false
  }
}

/**
 * 读一次某个会话的投影。父会话的 `subagentCatalog` 可能就在这一步之后：
 * 投影读取是幂等的，已读过的会话立即返回。
 *
 * @param ctx - 浏览器半部的 Client Context。
 * @param sessionId - 要补读投影的会话。
 * @returns 读取完成；失败只告警，不把异常抛回渲染。
 */
async function prepareCatalog(ctx: Context, sessionId: SessionId): Promise<void> {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return
  try {
    await sessions.refreshProjections(sessionId)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`${WARN_PREFIX} 无法读取会话 ${sessionId} 的投影：${message}`)
  }
}

/**
 * 注册字典、样式与两栏分区。
 *
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${name}: dictionaries`)
  if (typeof document !== 'undefined') ensureStyles(document)
  ctx.slots.inject(SECTION_SLOT, () => [
    ctx.slots.register(
      sectionRegisterOptions(t, (sessionId: SessionId) => openSession(ctx, sessionId)),
      SubagentParentSection,
    ),
    ctx.slots.register(
      siblingSectionRegisterOptions(
        t,
        (sessionId: SessionId) => openSession(ctx, sessionId),
        (sessionId: SessionId) => prepareCatalog(ctx, sessionId),
      ),
      SubagentSiblingSection,
    ),
  ])
}
