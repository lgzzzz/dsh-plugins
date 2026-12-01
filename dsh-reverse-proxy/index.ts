/**
 * 宿主半部：启动 0.0.0.0:8080 → 127.0.0.1:3080 的反向代理，并注册面板状态 API。
 * 浏览器半部在 `src/client.tsx`，由 tsdown 打包成 `lib/client.js`。
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：`ctx.fiber.entry` 与 `configEditor` 的服务契约来自这两个包。
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-config-editor'
// 仅类型：把 ctx.webServer 的服务契约合并进 Context。
import type {} from '@deepseek-ai/dsh-host-webserver'
import { resolveConfig } from './src/config.ts'
import { registerApi } from './src/http.ts'
import { ReverseProxy } from './src/proxy.ts'

/** 插件 id：patch 行、日志前缀与客户端 bundle 名都用它。 */
export const name = 'dsh-reverse-proxy'

/** 面板 API 需要 webServer；缺失时不半加载。 */
export const inject = ['webServer']

/**
 * 插件配置 schema：配置编辑器用它校验写回，Loader 用它补默认值。
 * 面板只改两个端口；监听地址与上游主机仍通过 `cordis.patch.yml` 调整。
 */
export const Config = z.object({
  listenHost: z.string().default('0.0.0.0'),
  listenPort: z.number().step(1).min(1).max(65_535).default(8080),
  targetHost: z.string().default('127.0.0.1'),
  targetPort: z.number().step(1).min(1).max(65_535).default(3080),
})

/**
 * 装配插件：注册状态 API，启动监听，并在卸载时断开全部代理连接。
 * @param ctx - 宿主 Context。
 * @param config - `cordis.patch.yml` 里这一行的 config。
 */
export async function apply(ctx: Context, config: unknown): Promise<void> {
  const resolved = resolveConfig(config)
  const proxy = new ReverseProxy(resolved, {
    info: (message) => {
      ctx.logger.info(message)
    },
    warn: (message) => {
      ctx.logger.warn(message)
    },
  })

  ctx.effect(() => registerApi(ctx, proxy), 'dsh-reverse-proxy: status api')
  ctx.effect(
    () => () => proxy.stop(),
    'dsh-reverse-proxy: listener',
  )

  // 端口占用等启动失败只记录并显示在面板；插件保留，用户改配置后重试即可。
  try {
    await proxy.start()
  } catch {
    // ReverseProxy 已经把原因写进 lastError 并打过日志。
  }
}
