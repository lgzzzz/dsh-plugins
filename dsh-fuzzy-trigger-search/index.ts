/**
 * `@` 与 `/` 候选清单的宽松模糊搜索。
 *
 * 两半分工：
 *   - 浏览器半部（`./client`）包住每个输入触发源，在直出结果后面补上「任意位置起跳的
 *     缩写」与「描述子串」命中（`/` 命令、`/` 技能、`@` 插件等通用）；
 *   - 宿主半部给 `@` 的文件候选与会话候选换一套更宽松的打分，二者都直接用上游本次
 *     已经建好的索引，不额外遍历工作区或重新列会话。
 *
 * 选择器 / 服务名 / 内部属性都按 DSH 0.4.0-alpha.1 的上游产物核对过；锚点缺失时只记一条
 * 诊断，保持上游行为，不把整个 Host 卡在缺依赖上。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installFileSearchPatch } from './src/file-patch.ts'
import { installSessionReferencePatch } from './src/session-patch.ts'

/** 插件 id：patch 行、日志前缀、客户端 bundle id 共用。 */
export const name = 'dsh-fuzzy-trigger-search'

/**
 * 装两处宿主补丁。
 *
 * 用 `ctx.inject` 现取服务：组合里没有文件引用 / 会话引用服务时本插件静默不生效，
 * 而不是让 Host 启动失败。
 * @param ctx - 宿主根上下文。
 */
export function apply(ctx: Context): void {
  // 服务在 Context 上的字段名由上游包的模块增强声明；本包不依赖那些包，按名字取值。
  ctx.inject(['fileReferences'], (scope) => {
    const service = (scope as unknown as { fileReferences: unknown }).fileReferences
    scope.effect(() => installFileSearchPatch(service), 'dsh-fuzzy-trigger-search: @ 文件候选')
  })
  ctx.inject(['sessionReferenceResolver'], (scope) => {
    const service = (scope as unknown as { sessionReferenceResolver: unknown }).sessionReferenceResolver
    scope.effect(() => installSessionReferencePatch(service), 'dsh-fuzzy-trigger-search: @ 会话候选')
  })
}
