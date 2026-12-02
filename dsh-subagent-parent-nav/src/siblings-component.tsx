/**
 * 「同级智能体」一栏：子智能体会话的会话面板里，列出同一个父会话下的全部子智能体，
 * **包括当前正在看的这一个**。
 *
 * 行的外观完全交给 DSH 原生会话面板：本组件只写行的标记与部件角色——
 * `[data-session-panel-row]` 行、`[data-row-part='body' | 'icon' | 'lines' | 'content' |
 * 'detail' | 'trailing']` 部件——由 `ui-session-panel` 的样式表统一排版，给出行高、悬停底色、
 * 焦点环与省略号截断；状态点、悬停卡与图标都取自原生 primitives（`StateDot` /
 * `HoverCard` / `IconCheckOutlineRegular` / `IconChevronRightOutlineRegular`），与上游
 * 「子智能体」一栏同源。整行（而不是行首按钮）是悬停卡的锚点，与上游一样，卡片跟手移动。
 *
 * 当前会话那一行是**选中态**：状态点照常报告运行状态，标题末尾换成勾选标记，行带
 * `aria-current`，并且不是按钮、点了也不会跳走（本来就在这）。其余行是按钮，点一下把主视图
 * 切到那个同级会话并收起面板浮层。
 *
 * 行序与父会话面板「子智能体」一栏逐行一致：运行中的排前面、其中回合开始更晚的更靠前，
 * 其余按最近活跃倒序，并列时保持目录顺序。判定运行中用的是同一份会话状态表
 * （`useSessionStatus`）与同一批会话列表行，所以「在主智能体面板里点进来」之后，这个
 * 子智能体在同级一栏里仍落在它刚才所在的位置。
 *
 * 没有同级（目录里只有自己）时整节渲染为空——面板会连标题一起隐藏，所以单打独斗的子智能体、
 * 以及根会话，面板与没有这一栏时完全一样。
 *
 * 父会话的目录投影不一定是现成的：页面重开后直接落在子会话里时，这个 Client 还没读过
 * 父会话的投影。那一轮先渲染为空，同时向 `ctx.sessions.refreshProjections` 催一次读取，
 * 读完由会话列表快照带着新投影重新渲染。催读只发生一次，失败也不重试——面板不会为空
 * 一栏反复打网络请求。
 */
import { useEffect, useMemo, useRef } from 'react'
import type { ReactNode } from 'react'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
// 空类型导入（不引入任何名字）：加载 `useSessionStatus` 标准 props 对
// `GlobalStandardProps` 的合并声明；运行时由 `ui-session-status` 经 `slots.provideRoot` 提供。
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import {
  HoverCard,
  HoverCardGroup,
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { PanelDetailsProps } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// 空类型导入(不引入任何名字):加载 ui-session 对标准 props 的合并
// (`useSession` / `useSessions` / `sessionId`)与 session-panel 对分区槽的 SlotMap 声明。
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { NS } from './locales.ts'
import { siblingRows, type SiblingRow } from './siblings.ts'

/** 注册项 `inject` 交出的业务面。 */
export interface SubagentSiblingInjected {
  /**
   * 把主视图切到该会话。
   * @returns 是否成功；成功时调用方才收起面板浮层。
   */
  readonly open: (sessionId: SessionId) => boolean
  /**
   * 读一次某个会话的投影，让父会话目录可能被补上。
   * @param sessionId - 要补读的会话。
   * @returns 读取完成；失败已在内部记过日志，调用方可以忽略。
   */
  readonly prepareCatalog: (sessionId: SessionId) => Promise<void>
}

/** 完整组件 props：分区槽的标准 props + 渲染工厂 + 注入面 + 本插件字典的 `t`。 */
export type SubagentSiblingSectionProps =
  PropsRuntime<'conversation.session.panel.section'>
  & PropsRenderFactories
  & InjectFace<SubagentSiblingInjected>
  & PropsLocale<typeof NS>

/** 列表容器：只补列表布局，行自身的排版全部来自原生面板样式。 */
const LIST_STYLE = { listStyle: 'none', margin: 0, padding: 0, minWidth: 0 } as const

/**
 * 这一行的状态点语义，与上游「子智能体」一栏同一套：运行中是 `ongoing`，其余是 `idle`。
 *
 * @param row - 同级行。
 * @returns 状态点状态。
 */
function dotStateOf(row: SiblingRow): StateDotState {
  return row.running ? 'ongoing' : 'idle'
}

/**
 * 一行的创建方式标签；「可继续」是常规情形，不加标签。
 *
 * @param row - 同级行。
 * @param t - 本插件字典。
 * @returns 标签文字，或 undefined。
 */
function modeLabelOf(row: SiblingRow, t: SubagentSiblingSectionProps['t']): string | undefined {
  return row.mode === 'one-shot' ? t('sibling.oneShot') : row.mode === 'unknown' ? t('sibling.unknown') : undefined
}

/**
 * 一行的悬停卡内容：全名、运行状态与创建方式。
 *
 * @param row - 同级行。
 * @param t - 本插件字典。
 * @returns 悬停卡 props。
 */
function detailsOf(row: SiblingRow, t: SubagentSiblingSectionProps['t']): PanelDetailsProps {
  const mode = modeLabelOf(row, t)
  return {
    title: row.title,
    status: {
      state: dotStateOf(row),
      label: [t(row.running ? 'activity.running' : 'activity.inactive'), mode].filter(value => value !== undefined).join(' · '),
    },
  }
}

/**
 * 行内正文：原生状态点列 + 标题（需要时带第二行创建方式）。
 *
 * 只交出 `icon` / `lines` 两个部件，不自己套一层 `body`：可点行的 `body` 是那个
 * `<button>`，选中行的 `body` 是 `<span>`，两者都由调用方按原生契约摆好。多套一层
 * 会让原生 `body` 的 `gap` 与 `height: 28px` 叠加两次，状态点与标题整体右移 8px、
 * 上下各溢出 5px——与同面板的原生行错位。
 *
 * @param row - 同级行。
 * @param t - 本插件字典。
 * @returns 行 body 里的两个部件。
 */
function rowParts(row: SiblingRow, t: SubagentSiblingSectionProps['t']): ReactNode {
  const mode = modeLabelOf(row, t)
  return (
    <>
      <span data-row-part="icon" aria-hidden="true">
        <StateDot state={dotStateOf(row)} />
      </span>
      <span data-row-part="lines">
        <span data-row-part="content">{row.title}</span>
        {mode === undefined ? null : <span data-row-part="detail">{mode}</span>}
      </span>
    </>
  )
}

/**
 * 一行同级：原生面板行、原生状态点与悬停卡。
 *
 * @param props - 这一行的数据、点击回调、悬停卡工厂与文案。
 * @returns 列表项。
 */
function siblingItem({ row, onOpen, hover, t }: {
  readonly row: SiblingRow
  readonly onOpen: (sessionId: SessionId) => void
  readonly hover: (row: SiblingRow) => ReactNode
  readonly t: SubagentSiblingSectionProps['t']
}) {
  // 当前会话那一行不提供跳转：跳回自己等于什么都不做，做成按钮反而让人以为点了会有反应。
  const rowElement = row.current
    ? (
      <div
        data-session-panel-row=""
        data-sibling-current=""
        // 原生行靠 title 看全名；选中行不是控件，读屏名称改用 aria-label 说明「这是我」。
        title={row.title}
        aria-current="true"
        aria-label={t(row.running ? 'row.currentRunning' : 'row.current', { title: row.title })}
      >
        <span data-row-part="body">{rowParts(row, t)}</span>
        <span data-row-part="trailing" aria-hidden="true">
          <IconCheckOutlineRegular size={16} />
        </span>
      </div>
    )
    : (
      <div data-session-panel-row="">
        <button
          type="button"
          data-row-part="body"
          // 标题可能被省略号截断，原生 title 是面板窄行里成本最低的看全名方式。
          title={row.title}
          aria-label={t(row.running ? 'row.jumpRunning' : 'row.jump', { title: row.title })}
          onClick={() => { onOpen(row.sessionId) }}
        >
          {rowParts(row, t)}
        </button>
        <span data-row-part="trailing" aria-hidden="true">
          <IconChevronRightOutlineRegular size={16} />
        </span>
      </div>
    )
  return (
    <li key={row.sessionId}>
      {/* 整行是锚点：卡片跟着行移动，与上游「子智能体」一栏的用法一致。 */}
      {row.current ? rowElement : <HoverCard grouped anchor={rowElement} content={hover(row)} />}
    </li>
  )
}

/**
 * 渲染「同级智能体」一栏。
 *
 * @param props - 当前会话、会话列表选择器、面板归属值、跳转与补读动作、悬停卡工厂、本地化文案。
 * @returns 同级列表（含当前会话）；没有同级会话时渲染空。
 */
export function SubagentSiblingSection({
  sessionId, useSession, useSessions, useSessionStatus, dismissOverlay, open, prepareCatalog, renderFactorySlot, t,
}: SubagentSiblingSectionProps): ReactNode {
  const address = useSession((snapshot: SessionSnapshot) => snapshot.subagent?.address ?? null)
  const summaries = useSessions((state: SessionListState) => state.byId)
  const projections = useSessions((state: SessionListState) => state.projectionsBySession)
  const statuses = useSessionStatus(value => value)
  const result = useMemo(
    () => siblingRows({ sessionId, address, summaries, projections, statuses }),
    [sessionId, address, summaries, projections, statuses],
  )
  // 已经催过读的父会话；换会话或目录补上后换个 key，下一轮该催时还能催。
  const prepared = useRef<SessionId | undefined>(undefined)
  const missing = result.parentId !== undefined && !result.catalogLoaded ? result.parentId : undefined
  useEffect(() => {
    if (missing === undefined || prepared.current === missing) return
    prepared.current = missing
    void prepareCatalog(missing).catch((error: unknown) => {
      console.warn('[dsh-subagent-parent-nav] 读取同级目录失败：', error)
    })
  }, [missing, prepareCatalog])
  // 只有自己一个时这一栏没有信息量：整节隐藏，面板连标题一起收起。
  if (result.rows.length <= 1) return null
  const jump = (target: SessionId): void => {
    // 跳转失败时面板留在原地：关掉浮层却不换会话，只会让人以为点丢了。
    if (open(target)) dismissOverlay()
  }
  // 悬停卡走原生 `conversation.session.panel.details` 工厂，与「子智能体」一栏同一张卡。
  const hover = (row: SiblingRow): ReactNode => renderFactorySlot('conversation.session.panel.details', detailsOf(row, t))
  return (
    // 移动行间悬停卡会立刻换内容，不必再等一次停留。
    <HoverCardGroup>
      <ul
        style={LIST_STYLE}
        // 面板的列表样式是 `list-style: none`，Safari / VoiceOver 会因此丢掉列表语义，显式补回。
        role="list"
        data-subagent-siblings=""
      >
        {result.rows.map(row => siblingItem({ row, onOpen: jump, hover, t }))}
      </ul>
    </HoverCardGroup>
  )
}
