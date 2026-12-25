/**
 * 列表 / listbox 键盘导航的纯逻辑（方向键 / Home / End 与 Enter / Space 激活）。
 */

/** 返回方向键 / Home / End 的目标索引；不是导航键时返回 null。 */
export function moveListOption(key: string, currentIndex: number, count: number): number | null {
  if (count <= 0) return null
  const safe = Math.min(Math.max(0, Math.floor(currentIndex)), count - 1)
  if (key === 'ArrowDown') return Math.min(count - 1, safe + 1)
  if (key === 'ArrowUp') return Math.max(0, safe - 1)
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return null
}

/** Enter 或 Space 是否用于激活当前 option。 */
export function isListSelectKey(key: string): boolean {
  return key === 'Enter' || key === ' '
}
