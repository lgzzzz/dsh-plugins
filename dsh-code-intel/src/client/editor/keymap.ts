/**
 * 只读 keymap 过滤：只保留移动光标、改变选区的标准命令，去掉插入/删除/换行等
 * 会修改文档的绑定。readOnly 状态本身也会拦截用户编辑，这里再显式过滤一层，
 * 避免把编辑命令注册进只读查看器。
 */

/** 键绑定里 run/shift 的运行时形状；CodeMirror 的命令是函数，函数名即命令名。 */
export interface KeyBindingLike {
  readonly run?: unknown
  readonly shift?: unknown
}

/**
 * 读取命令函数名；非函数或没有字符串 name 时返回 undefined。
 * @param command - 命令值。
 * @returns 命令名或 undefined。
 */
export function commandName(command: unknown): string | undefined {
  if (typeof command !== 'function') return undefined
  const name = (command as { name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}

/** 标准命令中允许出现在只读查看器的名称前缀：光标移动与选区操作。 */
const READ_ONLY_COMMAND = /^(?:cursor|select|simplifySelection)/

/**
 * 命令名是否属于只读导航/选区命令。
 * @param name - 命令函数名。
 * @returns 是否为只读命令。
 */
export function isReadOnlyCommandName(name: string | undefined): boolean {
  return typeof name === 'string' && READ_ONLY_COMMAND.test(name)
}

/**
 * 键绑定是否完全由只读命令组成（run 与 shift 均检查；没有命令名的绑定丢弃）。
 * @param binding - 键绑定。
 * @returns 是否可注册到只读查看器。
 */
export function isReadOnlyKeyBinding(binding: KeyBindingLike): boolean {
  const names: string[] = []
  for (const command of [binding.run, binding.shift]) {
    if (command === undefined) continue
    const name = commandName(command)
    if (name === undefined) return false
    names.push(name)
  }
  return names.length > 0 && names.every(isReadOnlyCommandName)
}

/**
 * 过滤键绑定列表，保留只读导航绑定（保持原类型）。
 * @param bindings - 原始键绑定。
 * @returns 过滤后的绑定。
 */
export function readOnlyKeyBindings<T extends KeyBindingLike>(bindings: readonly T[]): T[] {
  return bindings.filter(isReadOnlyKeyBinding)
}
