/**
 * 「设置 → 模型」页里 DeepSeek API 那一行的隐藏契约：槽键、注册键、路由 id、标记属性与注册选项。
 *
 * 上游把每个提供方画成一张 `<li>` 卡片，并在卡片内部渲染 `settings.models.provider-card`
 * 子槽；子槽按卡片所属适配器的命名空间分键（上游派发时传 `entryKey: row.adapterNs`）。
 * DeepSeek API 行由 `@deepseek-ai/dsh-llm-deepseek-api-key` 提供，provider 是
 * `deepseek-official`；它在 base patch 里的行 id 是 `llm-deepseek`，而行的设置命名空间
 * 取自行 id（`ctx.fiber.entry.options.id`），所以适配器命名空间也是 `llm-deepseek`。
 * 注册这一格的条目只会渲染在 DeepSeek API 的卡片里；DeepSeek 账号与其它提供方各用各的
 * 键，不受影响。
 */

/** 提供方卡片内部的子槽。 */
export const SLOT = 'settings.models.provider-card'

/** 本插件的注册键：DeepSeek API 行的适配器命名空间（即 base patch 里的行 id）。 */
export const REGISTRATION_KEY = 'llm-deepseek'

/** DeepSeek API 的路由 id（`@deepseek-ai/dsh-llm-deepseek-api-key` 注册的 provider）。 */
export const DEEPSEEK_API_PROVIDER = 'deepseek-official'

/** 标记元素上的属性；样式表按它定位要隐藏的那张卡片。 */
export const MARKER_ATTRIBUTE = 'data-dsh-models-page-hide-deepseek-api'

/** 交给 `slots.register()` 的注册选项。 */
export interface ProviderCardRegistrationOptions {
  /** 目标子槽。 */
  readonly name: typeof SLOT
  /** 子槽里只出现一次的那一格：DeepSeek API 的适配器命名空间。 */
  readonly key: typeof REGISTRATION_KEY
}

/**
 * 构造子槽注册选项。
 *
 * 条目没有可见文案，因此不声明 `locale` 座位，也不用 `order` / `id` 这类列表槽字段。
 * @returns 只认 `llm-deepseek` 这一格的注册选项。
 */
export function registrationOptions(): ProviderCardRegistrationOptions {
  return { name: SLOT, key: REGISTRATION_KEY }
}
