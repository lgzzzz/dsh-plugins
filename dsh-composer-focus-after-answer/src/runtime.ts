/**
 * 本包的运行时基础：插件名与诊断前缀。
 *
 * 插件 id 同时是浏览器模块表里的 id、诊断行的前缀与文档标题用的名字。
 */
export const name = 'dsh-composer-focus-after-answer'

/**
 * 输出一行带插件前缀的诊断信息。
 * @param message - 诊断正文。
 * @param detail - 附带的原因（异常对象等）；省略时只输出正文。
 */
export function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[${name}] ${message}`)
  else console.warn(`[${name}] ${message}`, detail)
}
