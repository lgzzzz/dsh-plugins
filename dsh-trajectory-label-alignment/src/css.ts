/**
 * 轨迹页时间线左侧三行泳道标签（「输入 / 模型 / 工具」）的横向居中规则。
 *
 * 上游把这三行做成 44px 标签列的绝对定位 `span`：`right: 3px` + `justify-content: flex-end`
 * + `text-align: right`，宽度收缩到文字本身，于是三行字都贴着列右缘排。本插件把每个 `span`
 * 拉满整列（`left: 0; right: 0`）再让内容居中，列的宽度、三行的纵向位置（7 / 21 / 35px）、
 * 字号、颜色与右侧分隔线都不动。
 *
 * 选择器只认轨迹视图根上的 `data-conversation-composer-overlay`（目前只有轨迹视图输出它）
 * 加标签列的 CSS Module 局部类名 `_labels`：切到对话或别的视图时整条规则不命中；上游其它
 * 视图里的 `_labels` 类（会话包、forge 包里也有）被根锚点挡在外面。
 *
 * 特异性 (0,2,1) 高于上游 `.…_labels span` 的 (0,1,1)，不依赖样式注入顺序，因此不带
 * `!important`；上游若改成 `!important`，`contract.json` 的 forbid 条目会在构建后报失效。
 */
export const CSS = `
[data-conversation-composer-overlay] [class*="_labels"] > span {
  left: 0;
  right: 0;
  white-space: nowrap;
  justify-content: center;
  text-align: center;
}
`
