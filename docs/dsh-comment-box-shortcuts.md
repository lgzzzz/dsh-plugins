# dsh-comment-box-shortcuts：评论框快捷键

> **概述**：改动视图的行内评论框按「留言框」的习惯处理按键：`Enter` 与「添加到输入框」按钮等价、`Shift+Enter` 换行、`Esc` 取消。输入法组字中与空文本不接管。

-----

## 作用范围与边界

| 键 | 行为 |
|---|---|
| `Enter` | 与点「添加到输入框」一致：经 fiber 取到按钮的 `onClick` 调用（找不到按钮时退回 `actions.addToInput` 的同一路径） |
| `Shift+Enter` | 放行，textarea 自己换行 |
| `Esc` | 调评论框的 `close`（取消） |

**边界**：只在 `[data-forge-comment]` section 内、且焦点在评论框 textarea 上时生效；输入法组合中（`isComposing` / `keyCode 229`）全部放行；文本为空时 `Enter` 不动作；上游没有暴露公开的 props 出口，`close` / `actions` / 文案 key 都从 fiber 上取，找不到就降级为不接管（契约会盯住结构）。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/comment-keys.ts` | 键位映射、归属判定、按钮 / props 读取与 document 捕获监听 |
| `src/client.ts` | 浏览器入口：装 / 卸评论框快捷键 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-comment-box-shortcuts/contract.json)（7 条）：评论框 section 锚点、`ReviewComposer` props、textarea、`review.addToInput` 文案与按钮渲染、`settleQuote(actions.addToInput(...))` 路径、取消按钮的 `close`。

## 验证

- 单元：`comment-keys.test.mjs` 覆盖按键映射、归属、fiber 取按钮 / props、输入法与空文本放行、结构不符时的降级、安装与卸载。
- 手工：在改动 diff 行内评论框里输入文字，`Enter` 加入输入框、`Shift+Enter` 换行、`Esc` 取消。

## 进一步探索

- [dsh-change-view-layout-defaults](dsh-change-view-layout-defaults.md)、[dsh-compact-change-cards](dsh-compact-change-cards.md) —— 同一个改动视图的另外两组行为。
- [DSH 插件需求族与作用边界](plugin-scope.md)
