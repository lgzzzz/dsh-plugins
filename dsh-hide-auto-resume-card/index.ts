/**
 * 宿主半部：无实现。卡片遮蔽在浏览器半部（src/client.ts），续跑策略覆盖在本包 `cordis.patch.yml`；
 * 恢复通知的主动处理由独立插件 `dsh-auto-handle-resume-notices` 负责——停用本兜底插件也不影响它。
 */
export const name = 'dsh-hide-auto-resume-card'

export function apply(): void {}
