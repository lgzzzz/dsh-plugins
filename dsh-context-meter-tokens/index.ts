/**
 * 宿主半部：启动期给上游上下文占用读数打补丁，把输入框下方的百分比换成 Token 数
 * （补丁逻辑与边界见 src/context-meter-patch.ts 与 docs/dsh-context-meter-tokens.md）。
 *
 * 本插件没有客户端半部：改写的是上游 `@deepseek-ai/dsh-client-ui-conversation`
 * 的已构建客户端产物，宿主通过 `clientModules.rebuilt()` 触发 HMR。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installContextMeterPatch } from './src/context-meter-patch.ts'
import type { ClientModulesFace } from './src/context-meter-patch.ts'

/** 插件 id：patch 行与诊断前缀都用它。 */
export const name = 'dsh-context-meter-tokens'

/**
 * 宿主依赖：`clientModules` 登记好客户端产物之后才应用本插件。
 *
 * 用静态 inject 而不是 `ctx.inject(...)`：服务刚注册时产物表可能还是空的，
 * 静态依赖让 cordis 等到服务真正可用再调用 `apply`，产物登记前的空窗由安装函数轮询兜底。
 */
export const inject = ['clientModules']

/** 启动期安装上下文读数补丁。 */
export function apply(ctx: Context): void {
  const modules = ctx.get('clientModules') as ClientModulesFace | undefined
  if (modules === undefined) {
    console.error(`[${name}] clientModules 缺席，跳过上下文读数补丁`)
    return
  }
  ctx.effect(() => installContextMeterPatch(modules, {
    info: message => { console.error(message) },
    warn: message => { console.error(message) },
  }, { retryMs: 100, timeoutMs: 15_000 }))
}
