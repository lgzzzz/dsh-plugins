/**
 * 浏览器半部的纯逻辑：提示排序、倒计时、回答体构造与明文传输判定。
 * 不依赖 DOM 或 React，便于 Node 测试直接导入验证。
 */
import type { AnswerRequest, PromptAction, PromptView } from '../protocol.ts'

/** 按创建时间排序，最早的在前；时间相同按 id 稳定排序。 */
export function sortPrompts(prompts: readonly PromptView[]): PromptView[] {
  return [...prompts].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
}

/** 当前提示在本地的剩余毫秒数；`receivedAt` 是拿到该提示的本地时间。 */
export function remainingMs(prompt: PromptView, receivedAt: number, now: number): number {
  return Math.max(0, receivedAt + prompt.remainingMs - now)
}

/** 把毫秒格式化为 `mm:ss`。 */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/**
 * 根据当前提示构造回答体；本地先做与宿主一致的基本校验，不合法返回 `null`。
 * @param prompt - 当前提示。
 * @param action - 用户动作。
 * @param password - 密码输入框当前值（仅密码提示的提交使用）。
 * @returns 请求体，或 `null` 表示该动作当前不可发送。
 */
export function buildAnswer(prompt: PromptView, action: PromptAction, password: string): AnswerRequest | null {
  if (action === 'cancel') return { id: prompt.id, action: 'cancel' }
  if (prompt.kind === 'confirm') {
    return action === 'confirm' ? { id: prompt.id, action: 'confirm' } : null
  }
  if (action !== 'submit' || password.length === 0) return null
  return { id: prompt.id, action: 'submit', password }
}

/**
 * 页面是否经由非本机的明文 HTTP 打开（此时密码会明文过网）。
 * @param protocol - `window.location.protocol`（如 `http:` / `https:`）。
 * @param hostname - `window.location.hostname`。
 * @returns 需要显示明文传输警告时为 `true`。
 */
export function isInsecureTransport(protocol: string, hostname: string): boolean {
  if (protocol !== 'http:') return false
  const host = hostname.toLowerCase()
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]'
}
