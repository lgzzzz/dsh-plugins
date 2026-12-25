/**
 * 宿主半部：把 `ui-chat.performanceUsage` 锁定为 `detailed`（`settings-lock.ts` 持续回写）。
 * 其余行为全在浏览器半部（`src/client.tsx`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installSettingsLock } from './settings-lock.ts'

export const name = 'dsh-performance-context-usage'

export function apply(ctx: Context): void {
  installSettingsLock(ctx)
}
