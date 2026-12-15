/**
 * 宿主 Context 与 Web 服务的最小结构契约。
 *
 * `http.ts` 只面向这里声明的结构注册路由，因此测试可以用一个假的 `webServer`
 * 直接调用 `registerApi(webServer, service)`，不需要启动真实 DSH 进程。
 * 真正的装配入口 `registerEmailApi(ctx, service)` 再把宿主的 `ctx.webServer` 传进来。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** 一次已准入请求的 Peer；只关心调用方是否本机 owner。 */
export interface WebPeerLike {
  readonly principal?: { readonly kind?: string } | undefined
}

/** 注册给 `webServer.register()` 的路由。 */
export interface WebRouteLike {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly auth?: 'anonymous' | 'required' | 'deny'
  readonly handler: (req: IncomingMessage, res: ServerResponse, peer?: WebPeerLike) => void | Promise<void>
}

/** `webServer` 里本插件用到的方法。 */
export interface WebServerLike {
  register(route: WebRouteLike): () => void
}

/** 日志服务的最小形状（宿主日志不可用时静默跳过）。 */
export interface LoggerLike {
  warn?(message: string): void
  info?(message: string): void
}
