/**
 * 「折叠中间步骤」的客户端服务：把本插件的折叠动作交给其它插件调用。
 *
 * 手机端轮次按钮（`dsh-conversation-reading-aids`）不需要复制折叠逻辑，也不需要合成一次
 * `⌘⌥.` 按键：它按服务名取到这份能力，直接调用同一个 `collapseCurrentConversation`，
 * 所以外层 / 单步的先后、锁定轮次跳过、平铺组封口与阅读线补偿都与按键完全一致。
 *
 * 服务随插件 fiber 注册与注销：`dsh-turn-process-display-control` 被关掉时名字随之消失，调用方
 * 据此把按钮置灰。行为与锚点见同目录 `collapse-steps.ts`。
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { collapseCurrentConversation } from './collapse-steps.ts'

/** 服务名：其它插件按这个名字取折叠能力。 */
export const COLLAPSE_SERVICE_NAME = 'turnProcessDisplayControl'

/** 其它插件用到的能力面。 */
export interface TurnProcessCollapseFace {
  /**
   * 折叠 target 所在会话里已展开的中间步骤：先收外层，外层都收起后再收单步详情。
   * @param target - 会话里的任意元素（按钮、消息、输入框）；缺省按主会话处理。
   * @returns 折了几个展开项；0 表示没有可折的目标（调用方不必区分）。
   */
  collapse(target?: Element | null): number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 折叠中间步骤的能力面；由本插件提供，未启用时不存在。 */
    turnProcessDisplayControl: TurnProcessCollapseFace
  }
}

/** 注册进浏览器上下文的折叠服务。 */
export class TurnProcessCollapseService extends Service implements TurnProcessCollapseFace {
  /**
   * @param ctx - 浏览器半部的 Client Context；服务注册在该插件的 fiber 上。
   */
  constructor(ctx: Context) {
    super(ctx, COLLAPSE_SERVICE_NAME)
  }

  collapse(target?: Element | null): number {
    return collapseCurrentConversation(target)
  }
}
