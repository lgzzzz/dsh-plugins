/**
 * 宿主半部：强制锁定三项 `ui-chat` 设置（transcriptView=detailed、
 * collapseTiming=next-input、foldedReplies=all），由 `settings-lock.ts` 持续回写。
 * 浏览器半部见 `src/client.ts`（锁定轮次过程、折叠、平铺与设置页禁用）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installSettingsLock } from './settings-lock.ts'

export const name = 'dsh-turn-process-display-control'

export function apply(ctx: Context): void {
  installSettingsLock(ctx)
}
