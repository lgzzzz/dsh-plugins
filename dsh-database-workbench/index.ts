/**
 * 宿主半部装配：存储 + 连接服务 + 适配器池 + 数据服务 + 工具 + 审批 + HTTP 路由。
 *
 * 依赖边界：只用 node 内置模块、相对路径的 `./src/host/*.ts` 与生产依赖里的数据库驱动
 * （驱动全部懒加载，缺依赖时工具返回 DRIVER_UNAVAILABLE，插件本身仍可加载）。
 *
 * 生命周期：store / history 在 `apply` 里 await 完再对外提供能力；所有注册都挂在插件
 * 自己的 fiber 上（`ctx.effect`），禁用 / 卸载时自动收回连接池、worker 与定时器。
 */

import { createConnectionsService, emptyConnections, sanitizeConnections, type ConnectionsState } from './src/host/connections.ts'
import { createDataService } from './src/host/data.ts'
import { createHistoryStore } from './src/host/history.ts'
import { createPoolManager } from './src/host/pool.ts'
import { decidePreExecute, type PreToolExec } from './src/host/approval.ts'
import { registerApi } from './src/host/http.ts'
import { createConfirmationStore } from './src/host/http-confirmation.ts'
import { connectionsFile, historyFile } from './src/host/paths.ts'
import { STATE_VERSION, createJsonStore } from './src/host/store.ts'
import { registerTools } from './src/host/tools.ts'

/** 插件标识：客户端 bundle id 与诊断前缀用它；patch 行的 id 见 cordis.patch.yml 的命名例外。 */
export const name = 'dsh-database-workbench'

/** 硬依赖：没有 `tools` 就不加载。 */
export const inject = ['tools']

/** 宿主 Context 的最小契约（避免任何 `@deepseek-ai/*` 值导入）。 */
interface HostContext {
  effect: (callback: () => (() => void) | void, label?: string) => void
  inject: (names: string[], callback: (ctx: HostContext) => void) => void
  get: (name: string) => unknown
  on: (event: string, listener: (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>) => () => void
  logger?: { warn?: (message: string) => void }
  tools: { register: (definition: import('./src/host/tools.ts').ToolDefinition) => () => void }
}

/** 宿主 webServer 服务的最小契约。 */
interface WebServerLike {
  register: (route: {
    kind: 'prefix'
    path: string
    handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, peer?: unknown) => Promise<void>
  }) => () => void
}

/**
 * 装配整份插件。
 * @param ctx 宿主 Context。
 * @param config `cordis.patch.yml` 里这一行的 config；本插件没有可调项。
 */
export async function apply(ctx: HostContext, config: unknown): Promise<void> {
  void config

  /** 统一告警出口。 */
  const warn = (message: string, error?: unknown): void => {
    const detail = error === undefined ? '' : `：${error instanceof Error ? error.message : String(error)}`
    try {
      ctx.logger?.warn?.(`[${name}] ${message}${detail}`)
    } catch {
      // 日志服务不可用时不要因此打断插件加载。
    }
  }

  const store = createJsonStore<ConnectionsState>({
    file: connectionsFile(),
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
    onError: warn,
  })
  await store.load()

  const history = createHistoryStore({ file: historyFile(), onError: warn })
  await history.load()

  const pool = createPoolManager()
  const connections = createConnectionsService({ store, pool, history, onWarn: warn })
  const data = createDataService({ connections, pool, history, now: () => new Date() })
  // HTTP 二次确认票据只存在内存里；插件禁用 / 卸载时整表清空，避免旧票据跨生命周期复用。
  const confirmations = createConfirmationStore()

  ctx.effect(() => registerTools(ctx, { connections, data, history }), `${name}: tools`)

  ctx.effect(() => {
    pool.start()
    return () => {
      void pool.dispose()
    }
  }, `${name}: pool`)

  // 历史写盘是去抖批量；禁用 / 卸载时用同步落盘把还没写出的条目写完（清理函数不 await）。
  ctx.effect(() => () => {
    history.flushSync()
  }, `${name}: history`)

  ctx.effect(() => () => {
    confirmations.clear()
  }, `${name}: confirmations`)

  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decidePreExecute(exec as PreToolExec, connections)
    if (decision === undefined) return await next()
    return decision
  }), `${name}: approval`)

  // webServer 只在 Web composition 里存在；缺失时工具照常可用。
  ctx.inject(['webServer'], webCtx => {
    const webServer = webCtx.get('webServer') as WebServerLike | undefined | null
    if (webServer === undefined || webServer === null) {
      warn('webServer 服务不可用，跳过 /db-connections-api 注册')
      return
    }
    webCtx.effect(
      () => registerApi(webServer, { connections, data, history, confirmations, onError: warn }),
      `${name}: /db-connections-api`,
    )
  })
}
