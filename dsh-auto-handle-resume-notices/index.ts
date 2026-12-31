/**
 * 宿主半部：跟随官方「会话续跑」的公开 `sessionAutoResume` 服务，主动处理恢复通知。
 *
 * 与浏览器半部（src/client.ts）同属本插件：这里逐帧 `watch(signal)`——待决定 → `decide({resume})`，
 * 当前 run 已落定 → `dismiss`，历史 run → `acknowledge`；官方 view 清空后卡片自然不渲染。
 * 浏览器半部在 `shell.overlay` 用 priority -1 占住恢复卡片兜底；续跑策略覆盖在本包 `cordis.patch.yml`。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-auto-resume'
import { watchAutoResume } from './src/handler.ts'

export const name = 'dsh-auto-handle-resume-notices'

/**
 * 官方包可能未安装或稍晚到位：用 ctx.inject 现等，服务缺席时本插件保持无操作。
 * 服务就绪后跟随其 watch 流；effect 卸载时中止流并清掉定时器。
 * @param ctx - Host 插件上下文。
 */
export function apply(ctx: Context): void {
  ctx.inject(['sessionAutoResume'], (scope) => {
    scope.effect(() => {
      const handle = watchAutoResume(scope.sessionAutoResume, { logger: scope.logger })
      void handle.done.catch((error: unknown) => {
        scope.logger.warn('dsh-auto-handle-resume-notices: the recovery-notification handler stopped', error)
      })
      return () => { handle.dispose() }
    }, 'dsh-auto-handle-resume-notices: handle recovery notifications')
  })
}
