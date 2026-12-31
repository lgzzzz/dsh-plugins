/**
 * 重启后唤醒等待后台子智能体的主智能体。
 *
 * 官方「会话续跑」只续跑主会话自身未结束的回合，且明确不标记子智能体会话。
 * 当主智能体派发子智能体后正常结束回合、随后 Host 重启时，主会话空闲、
 * 子智能体被停掉且不会自行回复，任务就停住了。本插件持久记录未处理的
 * 子智能体运行，启动时给空闲的主会话补一条恢复通知；由主智能体决定
 * 用 send_message 冷恢复子智能体，还是重新委派。
 */
import type { Context } from '@deepseek-ai/cordis'
import { SubagentRestartWake } from './src/service.ts'

/** 插件标识（与包名一致）。 */
export const name = 'dsh-wake-parent-on-subagent-restart'

/** 需要的宿主服务。 */
export const inject = [
  'agents',
  'sessions',
  'sessionController',
  'storageDomain',
  'sessionProjections',
  'subagents',
]

/**
 * 启动插件：订阅子智能体生命周期与父会话回合边界，打开持久账本并唤醒因重启失去父回合的会话。
 * @param ctx - 宿主根上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  const service = new SubagentRestartWake(ctx)
  ctx.effect(() => async () => { await service.stop() }, `${name}: stop`)
  try {
    await service.start()
  } catch (error) {
    await service.stop()
    throw error
  }
}
