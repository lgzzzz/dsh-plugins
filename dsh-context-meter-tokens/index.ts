/**
 * 退役兼容空壳：功能已合并到 `dsh-performance-context-usage`（见 docs/dsh-context-meter-tokens.md）。
 * 宿主 `apply` 为空，不注册服务、监听或定时器。
 */
export const name = 'dsh-context-meter-tokens'

/** 无操作入口。 */
export function apply(): void {}
