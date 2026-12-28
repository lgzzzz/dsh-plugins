/**
 * 轨迹页的输入框隐藏规则。
 *
 * 0.4.0 移除了视图根上的 `data-conversation-composer-overlay`：轨迹视图根现在自己就是撑满
 * 滚动口的普通 flex 项（`z-index: 1`、`flex: 1 1 0`、`min-height: 0`、
 * `margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px))`、`overflow: hidden`），
 * 靠负下边距延伸到输入框下方；输入框座位仍是滚动口的第二个子节点，靠 sticky 贴底
 * （`z-index: 9`）叠在轨迹视图上。
 *
 * 本插件按槽位渲染器写出的 list 行根识别当前视图：
 * `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` 只在
 * `conversation.view` 选中轨迹视图（注册 id `trajectory`、提供方包名）时存在，切回对话或
 * 别的视图即消失。命中时把座位整块藏掉，同时把滚动口上的 `--dsh-composer-height` 归零：
 * 轨迹视图的负下边距与账本按该变量让出的下沿空白会一起收回，不归零会在输入框消失后留下空带。
 *
 * 两条声明都带 `!important`：上游的座位显示 / sticky 规则不带 `!important`；而
 * `--dsh-composer-height` 由会话外壳的 ResizeObserver 写成滚动口上的行内样式，不靠
 * `!important` 压不过它。
 */
export const TRAJECTORY_VIEW_ANCHOR = '[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]'

export const CSS = `
[data-conversation-scroll]:has(${TRAJECTORY_VIEW_ANCHOR}) > [data-composer-seat] {
  display: none !important;
}

[data-conversation-scroll]:has(${TRAJECTORY_VIEW_ANCHOR}) {
  --dsh-composer-height: 0px !important;
}
`
