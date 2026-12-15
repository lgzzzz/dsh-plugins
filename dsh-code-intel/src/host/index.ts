/**
 * Host 入口：配置 schema、装配认证 WebSocket 路由与语言服务管理器。
 *
 * 生命周期挂在插件 fiber 的 `ctx.effect` 上：卸载/禁用时先移除升级路由，再关闭
 * 全部 WebSocket 连接，最后停止所有语言服务子进程并清理监听。
 */
import { Config, resolveConfig } from './config.ts'
import type { HostContext } from './contracts.ts'
import { CodeIntelHost, type CodeIntelHostOptions } from './host.ts'
import { WebSocketLayer } from './websocket.ts'

export { Config, resolveConfig } from './config.ts'
export { CodeIntelHost } from './host.ts'

/** 需要的 DSH Host 服务。 */
export const inject = ['webServer', 'workspaceFiles', 'subprocess']

/**
 * 创建语言服务管理器（测试或适配可直接使用，不注册路由）。
 * @param options - 服务句柄与配置（可传原始 config，由 schema 归一）。
 * @returns 语言服务 Host 管理器。
 */
export function createCodeIntelHost(
  options: Omit<CodeIntelHostOptions, 'config'> & { readonly config?: unknown },
): CodeIntelHost {
  return new CodeIntelHost({
    ...options,
    config: resolveConfig(options.config ?? {}),
  })
}

/**
 * 装配整份宿主半部。
 * @param ctx - 携带 webServer、workspaceFiles、subprocess 的 Host Context。
 * @param config - patch 里这一行的 config；省略为 `{}`。
 */
export function apply(ctx: HostContext, config: unknown): void {
  const resolved = resolveConfig(config)
  const host = createCodeIntelHost({
    subprocess: ctx.subprocess,
    workspaceFiles: ctx.workspaceFiles,
    config: resolved,
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
  })
  const layer = new WebSocketLayer({
    host,
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
  })
  ctx.effect(() => {
    const disposeRoute = ctx.webServer.registerUpgrade(layer.route())
    return async () => {
      disposeRoute()
      layer.dispose()
      await host.shutdown()
    }
  }, 'dsh-code-intel: /code-intel/lsp')
}
