/** 插件名（日志前缀；与包名、patch id、导出名同一个字符串）。 */
export const name = 'dsh-session-create-timeout'

/** 输出一行带插件前缀的诊断；detail 存在时原样附带。 */
export function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[${name}] ${message}`)
  else console.warn(`[${name}] ${message}`, detail)
}
