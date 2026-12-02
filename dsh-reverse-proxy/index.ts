/**
 * 宿主半部：把本机 DSH Web UI 反向代理到局域网，并注册面板状态 API。
 * 浏览器半部在 `src/client.tsx`，由 tsdown 打包成 `lib/client.js`。
 *
 * 两侧都跟随 DSH 自己的 TLS：DSH 用 `--tls-cert` 启动时，上游按 HTTPS 走并用那张证书
 * 钉住；监听也复用同一张证书，浏览器才能保存 DSH 签发的 `Secure` 登录 cookie。
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：`ctx.fiber.entry` 与 `configEditor` 的服务契约来自这两个包。
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-config-editor'
// 仅类型：把 ctx.webServer 的服务契约合并进 Context。
import type {} from '@deepseek-ai/dsh-host-webserver'
import { resolveConfig, type RuntimeInfo } from './src/config.ts'
import { registerApi } from './src/http.ts'
import { ReverseProxy } from './src/proxy.ts'
import { tlsFilesFromArgv } from './src/runtime.ts'

/** 插件 id：patch 行、日志前缀与客户端 bundle 名都用它。 */
export const name = 'dsh-reverse-proxy'

/** 面板 API 需要 webServer；缺失时不半加载。 */
export const inject = ['webServer']

/**
 * 插件配置 schema：配置编辑器用它校验写回，Loader 用它补默认值。
 * 面板只改两个端口；其余字段通过 `cordis.patch.yml` 调整。
 */
export const Config = z.object({
  listenHost: z.string().default('0.0.0.0'),
  listenPort: z.number().step(1).min(1).max(65_535).default(8080),
  listenTls: z.union([
    z.const(false),
    z.object({
      certFile: z.string().required(),
      keyFile: z.string().required(),
    }),
  ]).default(undefined as never),
  // 这三项省略时必须保持 undefined：apply 用 ctx.webServer 补当前 DSH 的监听。
  // 在 schema 里写死默认值会先于 resolveConfig 生效，让「跟随 DSH」失效。
  targetHost: z.string().default(undefined as never),
  targetPort: z.number().step(1).min(1).max(65_535).default(undefined as never),
  targetProtocol: z.union([z.const('http'), z.const('https')]).default(undefined as never),
  targetVerify: z.union([z.const('ca'), z.const('fingerprint'), z.const('insecure')]).default(undefined as never),
  caFile: z.string().default(''),
  fingerprintSha256: z.string().default(''),
})

/**
 * 读 DSH 自己的监听。webServer 未绑定端口时 `port` 是 undefined，退回 3080。
 * @param ctx - 宿主 Context，已注入 `webServer`。
 * @returns 上游与监听 TLS 的默认值来源。
 */
function runtimeInfo(ctx: Context): RuntimeInfo {
  const webServer = ctx.webServer
  const tls = tlsFilesFromArgv()
  return {
    host: webServer.host,
    port: webServer.port ?? 3080,
    protocol: webServer.protocol === 'https:' ? 'https' : 'http',
    ...(tls.certFile === undefined ? {} : { certFile: tls.certFile }),
    ...(tls.keyFile === undefined ? {} : { keyFile: tls.keyFile }),
  }
}

/**
 * 装配插件：注册状态 API，启动监听，并在卸载时断开全部代理连接。
 * @param ctx - 宿主 Context。
 * @param config - `cordis.patch.yml` 里这一行的 config。
 */
export async function apply(ctx: Context, config: unknown): Promise<void> {
  const runtime = runtimeInfo(ctx)
  const proxy = new ReverseProxy(resolveConfig(config, runtime), {
    logger: {
      info: (message) => {
        ctx.logger.info(message)
      },
      warn: (message) => {
        ctx.logger.warn(message)
      },
    },
    ...(runtime.certFile === undefined ? {} : { runtimeCertFile: runtime.certFile }),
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
