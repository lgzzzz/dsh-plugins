/**
 * 行为测试的共享装置：假 ctx（on / inject）、插件装配、以及只保留相关部件的 harness。
 *
 * 依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */
import { apply } from '../index.ts'

/**
 * 装配一个假 ctx 并调用插件的 apply。
 * @returns 捕获到的监听器、提示词区段与 inject 请求。
 */
export function createHarness() {
  /** 事件名 → { callback, options }（本插件每个事件只注册一次）。 */
  const listeners = new Map()
  /** 注册的系统提示词区段。 */
  const sections = []
  /** 每次 ctx.inject 请求的依赖名。 */
  const injected = []

  const ctx = {
    on(eventName, callback, options) {
      listeners.set(eventName, { callback, options })
      return () => true
    },
    inject(dependencies, callback) {
      injected.push(dependencies)
      callback({
        systemPrompt: {
          section(section) {
            sections.push(section)
            return () => true
          },
          getSectionOrder(sectionName) {
            return sectionName === 'TEAM_POLICY' ? 600 : 0
          },
        },
      })
      return () => true
    },
  }

  apply(ctx)
  return { listeners, sections, injected }
}

/**
 * 取某个事件的监听器，缺失时直接失败。
 * @param harness - createHarness() 的结果。
 * @param eventName - 事件名。
 * @returns 该事件的 { callback, options }。
 */
export function listenerOf(harness, eventName) {
  const entry = harness.listeners.get(eventName)
  if (entry === undefined) throw new Error(`监听器未注册: ${eventName}`)
  return entry
}
