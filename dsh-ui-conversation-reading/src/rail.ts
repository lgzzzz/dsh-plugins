/**
 * 手机端轮次控件与轨道隐藏共用的选择器、媒体条件与 DOM 标记。
 *
 * 所有字符串都在样式表（`css-reading.ts`）与运行时代码（`turn-controls.ts`）之间共用：
 * 媒体条件写进 CSS 也交给 `matchMedia`，选择器写进 CSS 也交给 `querySelector`。
 */

/**
 * 手机 / 平板判定：粗指针且视口 ≤1023px。
 *
 * 两个条件缺一不可：细指针（普通桌面，含以鼠标为主、带触屏的桌面）不匹配，≥1024 的触屏
 * 设备也不匹配——那两类设备保留今天的轨道：常显、悬停预览、点击跳转与键盘操作都不变。
 */
export const TOUCH_QUERY = '(pointer: coarse) and (max-width: 1023px)'

/**
 * 轮次轨道 `<nav>`：与 `css-reading.ts` 里「轨道常显」的两条选择器逐字相同。
 *
 * 手机档把它整条藏起来（`visibility: hidden`），但刻度仍在 DOM 里：`turn-controls.ts` 点
 * 这些刻度完成「上一轮 / 下一轮」。
 */
export const RAIL_QUERY
  = '[data-conversation-scroll] nav[class*="_frame"], [class*="_slot"] > nav[class*="_frame"]'

/**
 * 会话正文里的稳定标记：ChatView 的消息列与每个过程组内容都带 `data-chat-flow`。
 *
 * 控件只把它当成「这里有一个聊天视图」的线索——真正决定挂哪里的，是它最近的 div.frame
 * （见 `CHAT_FRAME_SELECTOR`），同一个 frame 里的多个标记会去重成一份控件。
 */
export const CHAT_COLUMN_QUERY = '[data-chat-flow]'

/**
 * ChatView 的浮动层容器（`div.frame`）：三按钮挂进它的第一个子位置，与轨道同层。
 *
 * `closest` 从正文列往上找最近的一个带 `_frame` 局部类名的祖先——`.scroll` / `.root` 的
 * 局部名都不含 `_frame`，命中的就是 ChatView 的 `.frame`。契约钉住该类名。
 */
export const CHAT_FRAME_SELECTOR = '[class*="_frame"]'

/** 三按钮容器与内部分组的标记：样式与运行时代码共用。 */
export const CONTROLS_ATTRIBUTE = 'data-turn-controls'
export const CONTROLS_STACK_ATTRIBUTE = 'data-turn-controls-stack'

/** 三个按钮的动作键，同时写进 `data-turn-step`。 */
export type TurnStep = 'previous' | 'collapse' | 'next'
