/**
 * 浏览器半部：在「设置 → 通用设置 → 会话偏好」注册「提前自动压缩」设置行。
 *
 * 行读写本插件 Host entry `dsh-early-compaction` 的 volatile 配置 `thresholdRatio`：
 * `configForms.get` 取得 ConfigForm，`whileServed` 只在 Host 确实提供该命名空间时把行注册进
 * `settings.general.group.display.item`（未提供时整行不出现）；字典与注册的生命周期都由
 * `ctx.effect` 管理。没有 window / document（非浏览器环境）时直接返回，不注册任何东西。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入（不引入任何运行时值）：加载 ctx.locale / ctx.slots / ctx.configForms 的服务声明。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { NS, en, zh } from './client-locales.ts'
import { EarlyCompactionSettingsRow, type EarlyCompactionSettingsInjected } from './settings.tsx'

/** 插件名，同时是 Host entry id 与 configForms 命名空间。 */
export const name = 'dsh-early-compaction'

/** 需要的客户端服务：槽位、locale 字典与设置配置表单。 */
export const inject = ['slots', 'locale', 'configForms']

const SETTINGS_SLOT = 'settings.general.group.display.item'
const SETTINGS_ITEM_ID = 'early-compaction'
// 会话偏好里现有 permission 的 order 为 0；-10 确保「提前自动压缩」排在第一项。
const SETTINGS_ITEM_ORDER = -10

/**
 * 注册字典与设置行。
 * @param ctx - 客户端插件上下文。
 */
export function apply(ctx: Context): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${name}: dictionaries`)

  const form = ctx.configForms.get<{ thresholdRatio: number }>(name)
  ctx.effect(() => ctx.configForms.whileServed([name], () => ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register({
    name: SETTINGS_SLOT,
    id: SETTINGS_ITEM_ID,
    order: SETTINGS_ITEM_ORDER,
    locale: NS,
    inject: (): EarlyCompactionSettingsInjected => ({ form }),
  }, EarlyCompactionSettingsRow))), `${name}: settings row`)
}
