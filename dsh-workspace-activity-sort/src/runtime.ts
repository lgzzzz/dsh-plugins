/** 插件名（日志前缀；与包名、patch id、导出名同一个字符串）。 */
export const name = 'dsh-workspace-activity-sort'

/**
 * 一条客户端告警，带包名前缀，浏览器控制台里看得出是谁。
 * @param message - 告警正文。
 * @param detail - 附带的对象或错误；省略时只打一行。
 */
export function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[${name}] ${message}`)
  else console.warn(`[${name}] ${message}`, detail)
}
