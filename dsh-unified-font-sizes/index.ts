/**
 * 宿主半部：把 `ui-theme.fontSize` 锁定为 14px（`settings-lock.ts` 持续回写）。
 * 其余行为全在浏览器半部（`src/client.ts`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installSettingsLock } from './settings-lock.ts'

export const name = 'dsh-unified-font-sizes'

export function apply(ctx: Context): void {
  installSettingsLock(ctx)
}
