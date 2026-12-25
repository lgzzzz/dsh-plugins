/**
 * 本插件在会话面板里两栏的注册契约：槽键、注册 id、排序与选项构造。
 *
 * 独立成纯模块，测试可以直接 import，不必拉进 React 或浏览器环境。
 */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentParentInjected } from './component.tsx'
import type { SubagentSiblingInjected } from './siblings-component.tsx'
import type { NS } from './locales.ts'

/** 会话面板的分区槽：每一节自带标题与正文，正文渲染为空的那节连标题一起隐藏。 */
export const SECTION_SLOT = 'conversation.session.panel.section'

/** 「主智能体」一栏在面板里的分区 id，与上游 `environment` / `subagents` 等区分开。 */
export const SECTION_ID = 'subagent-parent'

/** 「同级智能体」一栏的分区 id。 */
export const SIBLING_SECTION_ID = 'subagent-siblings'

/** 排在上游「改动请求」(100) 之后、「子智能体」(200) 之前：读的时候上级在子级之前。 */
export const SECTION_ORDER = 190

/** 紧接上级之后、仍在「子智能体」(200) 之前：从上往下依次是上级、同级、下级。 */
export const SIBLING_SECTION_ORDER = 195

/** 交给 `slots.register()` 的注册选项（本插件自己的注册契约）。 */
export interface SectionRegisterOptions<I extends object = SubagentParentInjected> {
  /** 目标槽键。 */
  readonly name: typeof SECTION_SLOT
  /** 注册 id。 */
  readonly id: string
  /** 槽内显示顺序。 */
  readonly order: number
  /** 分区标题；按当前语言现取，切换语言后不必重新注册。 */
  readonly label: () => string
  /** 本插件字典命名空间。 */
  readonly locale: typeof NS
  /** 注册项的业务面：把主视图切到某个会话，必要时补读投影。 */
  readonly inject: () => I
}

/**
 * 构造「主智能体」一栏的注册选项。
 *
 * @param t - 本插件命名空间的翻译函数。
 * @param open - 把主视图切到某个会话（由 `ctx.uiWorkspace.openSession` 提供），返回是否成功。
 * @returns 注册选项。
 */
export function sectionRegisterOptions(
  t: TranslateNS<typeof NS>,
  open: (sessionId: SessionId) => boolean,
): SectionRegisterOptions<SubagentParentInjected> {
  return {
    name: SECTION_SLOT,
    id: SECTION_ID,
    order: SECTION_ORDER,
    label: () => t('section.title'),
    locale: 'dsh-subagent-parent-nav',
    inject: () => ({ open }),
  }
}

/**
 * 构造「同级智能体」一栏的注册选项。
 *
 * @param t - 本插件命名空间的翻译函数。
 * @param open - 把主视图切到某个会话（由 `ctx.uiWorkspace.openSession` 提供），返回是否成功。
 * @param prepareCatalog - 补读某个会话的投影，让父会话目录可能被补上。
 * @returns 注册选项。
 */
export function siblingSectionRegisterOptions(
  t: TranslateNS<typeof NS>,
  open: (sessionId: SessionId) => boolean,
  prepareCatalog: (sessionId: SessionId) => Promise<void>,
): SectionRegisterOptions<SubagentSiblingInjected> {
  return {
    name: SECTION_SLOT,
    id: SIBLING_SECTION_ID,
    order: SIBLING_SECTION_ORDER,
    label: () => t('sibling.title'),
    locale: 'dsh-subagent-parent-nav',
    inject: () => ({ open, prepareCatalog }),
  }
}
