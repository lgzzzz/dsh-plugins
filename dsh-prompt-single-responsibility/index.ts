/**
 * 单一职责提示词：向所有会话的系统提示词里注入一段「编写 / 修改代码时遵守单一职责原则」的要求。
 *
 * 通路只有一条：`ctx.inject(['systemPrompt'])` 拿到提示词服务后注册一个固定区段
 * （`prompt-single-responsibility:policy`）。区段文本是静态字符串，`interpolate: false`——
 * 配置里的 `extraRules` 按字面进入提示词，用户写的 `{{...}}` 不会被当成变量；未解析的变量会让
 * 整个提示词装配失败，这里从源头避免这种可能。
 *
 * 位置取 650：排在团队策略（`TEAM_POLICY`，600）之后、按工具划分的指引（`PTC_ONLY`，800 起）
 * 之前，属于「写代码前先读到的通用做法」，而不是某件工具的用法。`order` 可在配置里覆盖。
 *
 * 提示词只是「要求」，不是强制：模型仍可能不遵守，插件也不会检查产物。需要硬约束时另配
 * 静态检查（lint / 架构测试）。装与用的说明见 README.md 与 docs/dsh-prompt-single-responsibility.md。
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入：只为加载 ctx.systemPrompt 的类型增强，不引入运行时依赖。
import type {} from '@deepseek-ai/dsh-system-prompt'

/** 插件标识（日志名，与包名一致）。 */
export const name = 'dsh-prompt-single-responsibility'

/** 区段名：同一作用域内按名覆盖，改成别的名字等于换一条提示词。 */
export const SECTION_NAME = 'prompt-single-responsibility:policy'

/** 默认位置：团队策略（600）之后、工具指引（800 起）之前。 */
export const DEFAULT_ORDER = 650

/**
 * 标准正文。六条覆盖职责与粒度、函数、编排、模块边界、改旧代码范围与自检，
 * 每条都是可执行判断，不重复「遵守单一职责」这句话本身。
 */
export const SRP_PROMPT = `编写或修改代码时，遵守单一职责原则（SRP）：

- 一个模块 / 文件 / 类 / 函数 / 组件只做一件事、只为一个原因修改；按修改理由拆，不按行数，也不为拆而拆。
- 函数名要说清一件事，需要「并且 / 与 / 然后」连接两个动作就拆；新增职责时新增单元，不往已有单元加分支或开关，同一变化点只落在一个单元里。
- 编排只决定顺序与组合，不重复实现被调用单元的规则，不越界决定文案、权限与持久化；被调用单元不反向依赖编排层。
- 模块只导出与职责一致的少量 API，依赖用参数或注入传入，不共享可变内部状态；前端组件同样适用：数据、状态、展示、副作用分开，超过一屏即拆。
- 改旧代码只拆与本次改动相关的部分，不顺手重构无关代码；除非用户要求，不改变既有对外行为与测试。
- 交付前自检：每个单元能否用一句不带「并且」的话说清职责。`

/**
 * 把标准与配置里的补充要求合成区段正文。
 * @param extraRules - 追加在标准之后的项目补充要求；空串表示只注入标准。
 * @returns 区段正文；补充要求为空时末尾不带多余空行。
 */
export function composePrompt(extraRules: string): string {
  const extra = extraRules.trim()
  return extra === '' ? SRP_PROMPT : `${SRP_PROMPT}\n\n额外要求（来自 dsh-prompt-single-responsibility 配置）：\n${extra}`
}

/**
 * 插件配置：是否注入、区段位置、追加要求。
 *
 * `enabled: false` 时 `apply()` 直接返回，不注册区段——比卸载更容易恢复，也不会向模型发送空更新。
 */
export const Config = z.object({
  /** 是否注入这条提示词；默认开启。 */
  enabled: z.boolean().default(true),
  /** 区段排序位置；默认 650（团队策略之后、工具指引之前）。 */
  order: z.number().default(DEFAULT_ORDER),
  /** 追加到标准之后的项目补充要求；按字面注入，不解析 `{{变量}}`。 */
  extraRules: z.string().default(''),
})

/**
 * 装配插件：注册提示词区段。
 * @param ctx - 宿主 Context。
 * @param config - `cordis.patch.yml` 里这一行的 config。
 */
export function apply(ctx: Context, config: unknown): void {
  const options = Config(config ?? {})
  if (!options.enabled) return

  ctx.inject(['systemPrompt'], promptCtx => {
    promptCtx.systemPrompt.section({
      name: SECTION_NAME,
      order: options.order,
      text: () => composePrompt(options.extraRules),
      // 用户补充要求按字面进入提示词：未解析的 {{变量}} 会让整次装配失败。
      interpolate: false,
    })
  })
}

export default { name, apply }
