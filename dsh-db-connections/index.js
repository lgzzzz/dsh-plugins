/**
 * 宿主半部装配：一个 service 实例（工具与 HTTP 共用）+ 事件与路由注册。
 *
 * 依赖边界：只用 node 内置模块与相对路径的 `./lib/*.js`。本地 `link:` 安装的包解析不到
 * profile 的 `node_modules`，任何 `@deepseek-ai/dsh-*` 的**值**导入都会在加载期失败。
 *
 * 生命周期：`store.load()` 在 `apply` 里 await 完再对外提供能力；所有注册都挂在插件自己的
 * fiber 上（`ctx.effect`），禁用/卸载时自动收回。本插件只读写本机 JSON 配置，不连接数据库。
 */

import { registerApi } from './lib/http.js'
import { connectionsFile } from './lib/paths.js'
import { createService } from './lib/service.js'
import { createConnectionStore } from './lib/store.js'
import { registerTools } from './lib/tools.js'

/** 插件标识：patch 行、客户端 bundle id、诊断前缀都用它（包名是 `dsh-db-connections`）。 */
export const name = 'dsh-db-connections'

/** 硬依赖：没有 `tools` 就不加载，而不是半死不活地运行。 */
export const inject = ['tools']

/**
 * 装配整份插件。
 * @param {{effect: Function, inject: Function, get: Function, logger?: {warn?: Function}}} ctx 宿主 Context。
 * @param {unknown} config `cordis.patch.yml` 里这一行的 config；本插件没有可调项。
 * @returns {Promise<void>} 装配完成。
 */
export async function apply(ctx, config) {
  void config

  /**
   * 统一告警出口：存储损坏留档、路由内部错误都走这里。
   * @param {string} message 消息。
   * @param {unknown} [error] 关联异常。
   */
  const warn = (message, error) => {
    const detail = error === undefined ? '' : `：${error instanceof Error ? error.message : String(error)}`
    try {
      ctx.logger?.warn?.(`[${name}] ${message}${detail}`)
    } catch {
      // 日志服务不可用时不要因此打断插件加载。
    }
  }

  const store = createConnectionStore({ file: connectionsFile(), onError: warn })
  await store.load()
  const service = createService({ store })

  ctx.effect(() => registerTools(ctx, service), `${name}: tools`)

  // webServer 只在 Web composition 里存在。用 ctx.inject 而不是硬依赖：服务缺席时这段回调
  // 根本不执行，CLI / headless 下照常提供 7 个工具；服务后到（重载、懒挂载）时会重新执行。
  ctx.inject(['webServer'], webCtx => {
    const webServer = webCtx.get('webServer')
    if (webServer === undefined || webServer === null) {
      warn('webServer 服务不可用，跳过 /db-connections-api 注册')
      return
    }
    webCtx.effect(
      () => registerApi(webServer, service, { onError: warn }),
      `${name}: /db-connections-api`,
    )
  })
}
