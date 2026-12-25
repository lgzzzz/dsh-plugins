/**
 * dsh-qq-mail 宿主入口：装配 QQ 邮箱服务、邮件工具 / `email` 技能门控与 `/email-api`。
 *
 * 浏览器半部在 `src/client/client.tsx`（由 tsdown 打包成 `lib/client.js`），负责左侧栏
 * 「邮箱」入口与整个邮箱面板。宿主侧运行时从 `@deepseek-ai/schemastery`（Config 定义）与
 * `@deepseek-ai/dsh-tools/pipeline`（按 Agent 门控用的 `AgentToolRegistry`）这两个
 * `@deepseek-ai/*` 包导入值，其余 DSH 服务与类型都通过 `inject` / `import type` 注入；
 * 其余依赖只用 Node 内置模块、第三方纯库（imapflow / nodemailer / mailparser / sanitize-html）
 * 与本插件自己的模块；这两个运行时 `@deepseek-ai/*` 包都声明在 `dependencies`。
 *
 * 生命周期：所有注册都挂在插件自己的 fiber 上，禁用 / 卸载时依次收回 HTTP 路由、工具与
 * 技能、IMAP/SMTP 连接。账户授权码只存在 DSH 凭据服务的 `dsh-email/qq` 记录里，从不进入
 * 配置、日志或 HTTP 响应。
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：把下面几个服务的契约合并进 Context，运行时不会加载这些包。
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-credentials'
import { registerEmailApi } from './src/host/http.ts'
import { createContactService } from './src/host/contacts.ts'
import { createMailService } from './src/host/mail-service.ts'
import { installEmailTools } from './src/host/tools.ts'
import {
  DEFAULT_INBOX_POLL_INTERVAL_MS,
  MAX_INBOX_POLL_INTERVAL_MS,
  MIN_INBOX_POLL_INTERVAL_MS,
  PLUGIN_ID,
} from './src/protocol.ts'

/** 插件 id：patch 行、客户端 bundle 名、日志前缀都用它。 */
export const name = 'dsh-qq-mail'

// 运行时自检：协议里的插件 id 必须与导出的 name 一致。
if (PLUGIN_ID !== name) throw new Error(`dsh-qq-mail: PLUGIN_ID (${PLUGIN_ID}) 与 name (${name}) 不一致`)

/**
 * 宿主依赖：缺任何一个都不激活，避免半残地加载。
 * `credentials` 用来读写 QQ 邮箱授权码；`skills` 用来注册可供模型发现并按需加载的 `email` 技能；
 * `tools` 承载门控后的邮件工具；`webServer` 承载同源 `/email-api`。
 */
export const inject = ['tools', 'webServer', 'skills', 'credentials']

/**
 * 插件配置 schema：新邮件监听轮询兜底间隔 `pollIntervalMs`（毫秒）。
 * 默认 60000，范围 30000–600000，步进 1000；省略 config 时用默认值。
 */
export const Config = z.object({
  pollIntervalMs: z.number()
    .step(1000)
    .min(MIN_INBOX_POLL_INTERVAL_MS)
    .max(MAX_INBOX_POLL_INTERVAL_MS)
    .default(DEFAULT_INBOX_POLL_INTERVAL_MS),
})

/**
 * 装配整份插件。
 * @param ctx - 宿主 Context，携带上面四个服务。
 * @param config - 插件配置（可省略）；经 `Config` 校验并补默认值。
 */
export function apply(ctx: Context, config?: unknown): void {
  const options = Config(config ?? {})

  /** 统一告警出口；只写消息，不写请求内容或授权码。 */
  const onError = (message: string, error?: unknown): void => {
    const detail = error === undefined ? '' : `：${error instanceof Error ? error.message : String(error)}`
    try {
      ctx.logger?.warn?.(`[${name}] ${message}${detail}`)
    } catch {
      // 日志服务不可用时不要因此打断插件加载。
    }
  }

  const service = createMailService({
    credentials: ctx.credentials,
    env: process.env,
    onWarn: onError,
    pollIntervalMs: options.pollIntervalMs,
  })
  const contacts = createContactService({
    credentials: ctx.credentials,
    env: process.env,
  })

  // 先挂关闭钩子：即使后面的注册抛错，已创建的连接也会随 fiber 释放。
  ctx.effect(() => () => {
    void service.close().catch(error => onError('关闭邮箱连接失败', error))
  }, 'dsh-qq-mail: service')

  // 注册 email 技能、按 Agent 门控的 12 个工具（7 邮件 + 5 联系人）与解锁监听；全部卸载时自动收回。
  ctx.effect(() => installEmailTools(ctx, service, contacts), 'dsh-qq-mail: tools')

  // 同源、仅 owner 可访问的 HTTP API；面板的读取与写操作全部走它。
  ctx.effect(() => registerEmailApi(ctx, service, { onError, contacts }), 'dsh-qq-mail: email-api')

  try {
    ctx.logger?.info?.(`[${name}] 已加载：左侧栏「邮箱」入口可用；模型可发现并加载 email 技能，加载后向该 Agent 暴露邮件与联系人工具`)
  } catch {
    // 日志服务不可用时不要因此打断插件加载。
  }
}
