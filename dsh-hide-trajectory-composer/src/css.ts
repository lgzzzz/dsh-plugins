/**
 * 轨迹页的输入框隐藏规则。
 *
 * 上游会话外壳把「输入框座位」当成滚动口的第二个子节点，默认留在文档流里。只有某个视图的
 * 根上出现 `data-conversation-composer-overlay` 时（当前只有轨迹视图这么做），外壳才把座位
 * 从文档流里取出、绝对定位到滚动口下沿浮在内容上，并让视图撑满整个滚动口。
 *
 * 本插件就在该标记存在时把座位整块藏掉，同时把滚动口上的 `--dsh-composer-height` 归零：
 * 轨迹视图按这个变量给自己让出下沿空白，不归零会在输入框消失后还留一条 152px 的空带。
 * 两条声明都带 `!important`，因此与上游模块样式的注入顺序无关——上游的座位显示与定位规则
 * 不带 `!important`，同特异性时也翻不了盘。
 */
export const CSS = `
[data-conversation-scroll]:has([data-conversation-composer-overlay]) > [data-composer-seat] {
  display: none !important;
}

[data-conversation-scroll]:has([data-conversation-composer-overlay]) {
  --dsh-composer-height: 0px !important;
}
`
