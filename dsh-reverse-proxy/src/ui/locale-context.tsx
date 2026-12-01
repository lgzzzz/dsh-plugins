/**
 * 面板语言上下文：把 Client locale 服务的「按命名空间绑定 + 快照订阅」包成 React 面，
 * 让插槽里的组件在切换语言时立即重渲染。
 */

import { createContext, useContext, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：把 ctx.locale 的服务契约合并进 Context。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import type { LocaleKey } from './locale.ts'

/** 组件树消费的翻译面。 */
export interface LocaleFace {
  readonly translate: (key: LocaleKey) => string
  readonly subscribe: (onChange: () => void) => () => void
  readonly getSnapshot: () => LocaleSnapshot
}

/**
 * 为一个命名空间建立稳定的翻译面。
 * @param ctx - 客户端 Context，携带 `locale` 服务。
 * @param ns - 已注册的字典命名空间。
 * @returns 可放进 {@link LocaleProvider} 的翻译面。
 */
export function createLocaleFace(ctx: Context, ns: string): LocaleFace {
  const bound = ctx.locale.bind(ns)
  return {
    translate: (key) => bound(key),
    subscribe: (onChange) => ctx.locale.subscribe(onChange),
    getSnapshot: () => ctx.locale.getSnapshot(),
  }
}

const LocaleContext = createContext<LocaleFace | null>(null)

/**
 * 把翻译面注入组件树。
 * @param props.face - {@link createLocaleFace} 的产物。
 * @param props.children - 需要语言信息的子树。
 * @returns provider 元素。
 */
export function LocaleProvider({ face, children }: { face: LocaleFace; children: ReactNode }) {
  return <LocaleContext.Provider value={face}>{children}</LocaleContext.Provider>
}

/**
 * 读取翻译函数并订阅语言变化。
 * @returns 当前语言的 `t`。
 * @throws 组件不在 {@link LocaleProvider} 之内时抛出。
 */
export function useTranslate(): (key: LocaleKey) => string {
  const face = useContext(LocaleContext)
  if (face === null) throw new Error('dsh-reverse-proxy: <LocaleProvider> is missing above the panel')
  useSyncExternalStore(face.subscribe, face.getSnapshot, face.getSnapshot)
  return face.translate
}
