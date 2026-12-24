/**
 * 浏览器半部：注册词条、样式表、全局等待卡片与 composer 审批占位。
 *
 * 卡片组件订阅 `uiSession.pendingInteractions`（跨会话审批）与会话列表，并继续每秒轮询宿主
 * `/root-password-api/pending`（sudo 提示）。两类候选取合并在同一个模态队列里，一次只显示
 * 队首；只有 owner 会话能看到 sudo 提示，非 owner 收到的 403 会让 sudo 部分保持空。
 *
 * composer 链上另注册一条 priority 0 的占位，压过 dsh-client-ui-approval 的审批卡（priority 1），
 * 避免同一个审批在会话里和全局模态里各出现一次；question / plan-review 不受影响。
 */
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：加载各槽位 / 服务的模块声明，不产生运行时导入。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { PendingApproval } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import { ApprovalQueuePlaceholder } from './ApprovalQueuePlaceholder.tsx'
import { en, NS, zh } from './locale.ts'
import { PromptCard } from './PromptCard.tsx'
import { installStyleTag } from './style.ts'

/** 客户端插件 id（与客户端 bundle 名、locale 注册项一致）。 */
export const name = 'dsh-root-password'

/** 需要槽位、词条、待处理交互与会话列表服务；任一缺席就不激活。 */
export const inject = ['slots', 'locale', 'uiSession', 'sessions']

/** 纯展示组件，额外导出供无浏览器的 SSR 测试直接渲染参数夹具。 */
export { ApprovalArguments } from './ApprovalArguments.tsx'

/** 判断一条待处理交互是否是工具审批（question / plan-review 不归 root 队列）。 */
function isPendingApproval(interaction: SessionPendingInteraction | undefined): interaction is PendingApproval {
  return interaction !== undefined && interaction.kind === 'approval'
}

/**
 * 安装字典、样式、全局等待卡片与 composer 占位。
 * @param ctx - 浏览器 Context。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, 'zh', zh), `${name}: zh dictionary`)
  ctx.effect(() => ctx.locale.register(NS, 'en', en), `${name}: en dictionary`)
  ctx.effect(installStyleTag, `${name}: card styles`)
  ctx.effect(
    () => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'root-password.card',
      order: 80,
      locale: NS,
      inject: () => ({
        pendingInteractions: ctx.uiSession.pendingInteractions,
        sessionList: ctx.sessions.list,
        sessions: ctx.sessions,
        resolveText: (text: { readonly en: string; readonly [locale: string]: string }) => ctx.locale.resolveText(text),
      }),
    }, PromptCard)),
    `${name}: prompt card`,
  )
  ctx.effect(
    () => ctx.slots.inject('conversation.composer', () => ctx.slots.register({
      name: 'conversation.composer',
      priority: 0,
      select: ({ pendingInteraction }: ComposerChainProps): PendingApproval | null =>
        isPendingApproval(pendingInteraction) ? pendingInteraction : null,
      locale: NS,
    }, ApprovalQueuePlaceholder)),
    `${name}: approval queue placeholder`,
  )
}
