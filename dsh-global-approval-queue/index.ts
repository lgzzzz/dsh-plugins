/**
 * 宿主半部：root 权限密码输入框。
 *
 * 注册：
 * - `sudo_bash` 工具：需要 root 的命令，先探测目标，再经 Web 卡片请用户确认 / 输入 sudo 密码；
 * - `/root-password-api`：同源、owner-only 的待处理提示读取与回答接口，密码只走这一条通道；
 * - `tools/pre-execute` 守卫：拦截 `bash` 里直接写出的 `sudo`，提示模型改用 `sudo_bash`；
 * - 系统提示区段；浏览器半部在 `src/client/`，负责轮询与渲染模态卡片。
 *
 * 没有 `webServer` 时插件不激活（`inject`），避免注册出无法输入密码的工具。
 * 提示表与 sudo 密码短期缓存只存在内存里；插件卸载时等待中的提示全部拒绝、缓存清空并取消定时器。
 */
import { Config, resolveConfig } from './src/host/config.ts'
import type { HostContext, SystemPromptSurface, WorkingDirectoryLike } from './src/host/context.ts'
import { createExecutor } from './src/host/executor.ts'
import { installBashGuard } from './src/host/guard.ts'
import { registerApi } from './src/host/http.ts'
import { createPasswordCache } from './src/host/password-cache.ts'
import { createPromptStore } from './src/host/prompts.ts'
import { describeRequester } from './src/host/requester.ts'
import { createSudoTool, TOOL_SECTION_NAME, TOOL_SECTION_TEXT } from './src/host/tool.ts'

/** 插件 id：patch 行、日志前缀与客户端 bundle 名都用它。 */
export const name = 'dsh-global-approval-queue'

/** 工具与同源 API 都需要宿主工具服务与 Web 服务。 */
export const inject = ['tools', 'webServer']

export { Config }

/**
 * 装配插件。
 * @param ctx - 宿主 Context。
 * @param config - `cordis.patch.yml` 里这一行的 config。
 */
export function apply(ctx: HostContext, config: unknown): void {
  const resolved = resolveConfig(config)
  const prompts = createPromptStore({ timeoutMs: resolved.promptTimeoutMs })
  const passwordCache = createPasswordCache({ ttlMs: resolved.passwordCacheTtlMs })
  const executor = createExecutor(ctx)

  const report = (message: string, error?: unknown): void => {
    const detail = error === undefined
      ? ''
      : `: ${error instanceof Error ? error.message : String(error)}`
    try {
      ctx.logger?.warn?.(`[${name}] ${message}${detail}`)
    } catch {
      // 日志服务不可用时不因此打断插件。
    }
  }

  ctx.effect(() => () => prompts.dispose(), `${name}: pending prompts`)
  ctx.effect(() => () => passwordCache.dispose(), `${name}: password cache`)
  ctx.effect(
    () => registerApi(ctx.webServer, prompts, { onError: report }),
    `${name}: root-password-api`,
  )

  const tool = createSudoTool({
    config: resolved,
    prompts,
    executor,
    passwordCache,
    getWorkingDirectory: () => ctx.get('workingDirectory') as WorkingDirectoryLike | undefined,
    describeRequester,
  })
  ctx.effect(() => ctx.tools.register(tool), `${name}: sudo_bash tool`)

  if (resolved.redirectBashSudo) {
    ctx.effect(() => installBashGuard(ctx), `${name}: bash sudo guard`)
  }

  ctx.inject(['systemPrompt'], (scope) => {
    const service = scope.get('systemPrompt') as SystemPromptSurface | undefined
    if (service === undefined) return
    scope.effect(() => service.section({
      name: TOOL_SECTION_NAME,
      order: service.getSectionOrder('TOOL_BASH') + 1,
      text: TOOL_SECTION_TEXT,
      retirement: 'The sudo_bash tool is no longer available; root access requests no longer use the password card.',
    }), `${name}: system prompt section`)
  })

  ctx.logger?.info?.(
    `[${name}] ready (prompt timeout ${Math.round(resolved.promptTimeoutMs / 1000)}s, `
    + `${resolved.maxPasswordAttempts} password attempt${resolved.maxPasswordAttempts === 1 ? '' : 's'}`
    + (resolved.passwordCacheTtlMs > 0
      ? `, password cache ${Math.round(resolved.passwordCacheTtlMs / 1000)}s`
      : ', password cache off')
    + `${resolved.redirectBashSudo ? ', bash sudo guard on' : ''})`,
  )
}
