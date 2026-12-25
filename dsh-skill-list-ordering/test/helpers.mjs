/**
 * 行为测试的共享装置：假 ctx、假 sessionSkillCatalog 服务，以及补丁的安装 / 还原。
 *
 * 依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */
import { apply } from '../index.ts'

/**
 * 装配一个只提供 `inject` / `effect` 的假 ctx，并调用插件的 apply。
 *
 * @param service - 假的 `sessionSkillCatalog`，至少带 `list` 方法。
 * @returns 注入的依赖名、生效中的服务，以及 dispose（按逆序执行 effect 清理）。
 */
export function createHarness(service) {
  /** 每次 ctx.inject 请求的依赖名。 */
  const injected = []
  /** 当前 scope 的清理函数。 */
  const disposers = []

  const ctx = {
    inject(dependencies, callback) {
      injected.push(dependencies)
      callback({
        sessionSkillCatalog: service,
        effect(effect) {
          const dispose = effect()
          disposers.push(dispose)
          return dispose
        },
      })
      return () => true
    },
  }

  apply(ctx)
  return {
    injected,
    service,
    dispose() {
      for (const dispose of disposers.reverse()) dispose?.()
    },
  }
}

/**
 * 构造一条技能摘要。
 *
 * @param skillName - 技能名。
 * @param modelInvocable - 模型侧是否也能调用。
 * @returns 最小可见的 `SkillEntry`。
 */
export function skillOf(skillName, modelInvocable) {
  return { name: skillName, description: `${skillName} description`, modelInvocable }
}
