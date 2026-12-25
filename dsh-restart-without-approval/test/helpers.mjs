/**
 * 行为测试的共享装置：假 ctx（on / inject / skills / logger）与插件装配，
 * 以及逐条驱动 `tools/pre-execute` 与 `approval/request` 的小工具。
 *
 * 依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */
import { apply } from '../index.ts'

/**
 * 装配一个假 ctx 并调用插件的 apply。
 * @returns 捕获到的监听器、系统提示词区段（本插件应当一个都不注册）、provider 工厂与日志。
 */
export function createHarness() {
  /** 事件名 → { callback, options }（本插件每个事件只注册一次）。 */
  const listeners = new Map()
  /** 注册的系统提示词区段。 */
  const sections = []
  /** 传进 registerProvider 的工厂。 */
  const providers = []
  /** 插件写过的日志。 */
  const logs = []

  const ctx = {
    logger: {
      info: message => logs.push(message),
      warn: message => logs.push(message),
    },
    on(eventName, callback, options) {
      listeners.set(eventName, { callback, options })
      return () => true
    },
    inject(dependencies, callback) {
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
    skills: {
      registerProvider(factory) {
        providers.push(factory)
        return () => true
      },
    },
  }

  apply(ctx)
  return { listeners, sections, providers, logs }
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

/**
 * 调用某个监听器，并把 next() 的返回值固定下来以便观察是否被交还。
 * @param harness - createHarness() 的结果。
 * @param eventName - 事件名。
 * @param payload - 事件参数。
 * @param terminal - next() 的返回值。
 * @returns { result, delegated }：结果与是否被交还给了应答链。
 */
export async function dispatch(harness, eventName, payload, terminal) {
  const { callback } = listenerOf(harness, eventName)
  let delegated = false
  const result = await callback(payload, () => {
    delegated = true
    return Promise.resolve(terminal)
  })
  return { result, delegated }
}
