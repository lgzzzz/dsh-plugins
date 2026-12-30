/**
 * 宿主半部：启动期给上游 `dsh-client-ui-tool` 的客户端产物打补丁，让 `run_code`
 * 去掉程序头行，把描述并入源代码行，让源代码行与直接子调用同级显示；失败时仍显示描述。
 * 补丁逻辑与边界见 src/patch.ts 与 docs/dsh-run-code-verbose-display.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installRunCodeVerbosePatch } from './src/patch.ts'
import type { ClientModulesFace, Diagnostics } from './src/patch.ts'

/** 插件 id：patch 行、诊断前缀与导出名都用它。 */
export const name = 'dsh-run-code-verbose-display'

/**
 * 宿主依赖：`clientModules` 登记好客户端产物之后才应用本插件。
 * 用静态 inject 而不是 `ctx.inject(...)`：服务刚注册时产物表可能还是空的，
 * 静态依赖让 cordis 等到服务真正可用再调用 `apply`。
 */
export const inject = ['clientModules']

/**
 * 安装启动期 run_code 扁平显示补丁。
 *
 * 诊断统一走 `console.error`（stderr）：`dsh web` 的日志里能看到插件用 console 打的行。
 * @param ctx - 宿主 Context。
 */
export function apply(ctx: Context): void {
  const modules = ctx.get('clientModules') as ClientModulesFace | undefined
  if (modules === undefined) {
    console.error('[dsh-run-code-verbose-display] clientModules 缺席，跳过 run_code 扁平显示补丁')
    return
  }
  const diagnostics: Diagnostics = {
    info: message => { console.error(message) },
    warn: message => { console.error(message) },
  }
  ctx.effect(
    () => installRunCodeVerbosePatch(modules, diagnostics, { retryMs: 100, timeoutMs: 15_000 }),
    'dsh-run-code-verbose-display: run_code flat row patch',
  )
}
