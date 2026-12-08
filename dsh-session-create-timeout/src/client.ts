/**
 * 浏览器半部：「新建会话」的创建请求最多等 `CREATE_TIMEOUT_MS`，超时按失败结束。
 *
 * 包住的是客户端会话控制器的公开入口 `sessions.create`——`ui-workspace` 的
 * `connectBlank` 每次新会话都调它。超时后此次 create 以失败 settle，上游
 * `connectBlank` 的 `finally` 清掉按工作区缓存的卡死尝试，`openWorkspaceSession` 的 catch
 * 通过自有 `createFailed` 通道弹出提示；下一次点击就是一次全新请求，不再需要刷新页面。
 *
 * 健康路径零改动：正常创建 &lt; 1s 就 settle，超时定时器随即清掉。
 * 只包这一个入口（不碰 `fork` / `prompt`），失败语义与上游原本的创建失败完全一致。
 *
 * 触发场景与已知边界见 docs/dsh-session-create-timeout.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { NS, en, translateZh, zh, type TimeoutTranslate } from './locales.ts'
import { name, warn } from './runtime.ts'
import { CREATE_TIMEOUT_MS, SessionCreateTimeoutError, installCreateTimeout, type CreateSurface } from './timeout.ts'

export { name }

/** 依赖的客户端服务：会话控制器缺席时整体不安装；locale 只影响提示语言。 */
export const inject = ['sessions']

/** 测试与产物检查用的再导出：纯判定与安装器仍从入口取。 */
export { CREATE_TIMEOUT_MS, SessionCreateTimeoutError, boundCreate, installCreateTimeout } from './timeout.ts'
export type { CreateSurface, InstallOptions, LateOutcome } from './timeout.ts'

/**
 * 安装超时兜底。
 * @param ctx - 浏览器半部的根上下文。
 */
export function apply(ctx: Context): void {
  install(ctx, CREATE_TIMEOUT_MS)
}

/**
 * 以给定上限安装超时兜底；`apply` 用默认值，测试用短上限验证整条装配路径。
 * @param ctx - 浏览器半部的根上下文。
 * @param timeoutMs - 一次 create 的等待上限（毫秒）。
 */
export function install(ctx: Context, timeoutMs: number): void {
  ctx.inject(inject, (scope) => {
    const sessions = scope.get('sessions')
    if (sessions === undefined || typeof sessions.create !== 'function') {
      warn('sessions.create 不可用：「新建会话」超时兜底未安装')
      return
    }
    // 可见文案走 Client locale；字典登记在 scope 上，随插件 fiber 卸载一起撤回。
    const locale = readLocale(scope)
    if (locale !== undefined) {
      scope.effect(() => locale.register(NS, { zh, en }), `${name}: dictionaries`)
    }
    const t: TimeoutTranslate = locale === undefined ? translateZh : locale.bind(NS)
    const surface = sessions as unknown as CreateSurface

    scope.effect(() => installCreateTimeout(surface, {
      timeoutMs,
      makeError: () => new SessionCreateTimeoutError(
        timeoutMs,
        t('timedOut', { seconds: timeoutMs / 1000 }),
      ),
      onLate: (outcome) => {
        if (outcome.ok) {
          warn(`超时之后 Host 才回包：会话 ${String(outcome.value)} 已创建，下一次点击会复用它`)
        } else {
          warn('超时之后 Host 才回包：这次创建仍然失败', outcome.error)
        }
      },
    }), `${name}: create timeout`)
  })
}

/** 从上下文里取 locale 服务；服务、或它那两个方法缺席时返回 undefined（退回简体中文）。 */
function readLocale(scope: Context): Context['locale'] | undefined {
  const value = scope.get('locale')
  if (typeof value !== 'object' || value === null) return undefined
  if (typeof value.bind !== 'function' || typeof value.register !== 'function') return undefined
  return value as Context['locale']
}
