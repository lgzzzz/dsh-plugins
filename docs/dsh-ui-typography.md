# dsh-ui-typography：字号统一 14px

> **概述**：这个插件把 Web UI 里分散在几十个 CSS Module 的字号统一到 14px：右栏预览 / 文档 / 计划、对话卡片、触发条、后台任务区、子智能体会话树、过程组成员区、改动文件卡片、侧栏时间戳、命令结果行、授权卡小字与会话面板整棵子树，以及 forge 的「本地变更」「变更请求」两页。它只改 `font-size`，行高、字重、字体族与颜色保持上游。

-----

## 作用范围与边界

| 区域 | 锚点 / 做法 |
|---|---|
| 右栏预览与文档 | `[data-textpreview-body]`、`[data-document-markdown]`、`[data-plan-preview]`、`[data-plan-card]`；代码块令牌与表格字号一并跟随 14px |
| 对话卡片 | `[data-chat-flow-kind]`、`[data-tool]`、`[data-sample]`、`[data-changed-files="true"]`、`[data-step-process-content]`、`[data-slot="conversation.chat.commandview"]` |
| 会话面板 | `[data-session-panel]` 自身与整棵子树、面板行详情 `[data-session-panel-details]` |
| 其它零散区域 | `[data-jobs-section]`、`[role="tree"][aria-label="子智能体会话"]`、`[data-turn-trigger]`、`[data-approval-key]`、`[class*="_time"]` |
| forge 两页 | `[data-forge-changes]` / `[data-forge-panel]` 自身与整棵子树（`font-14.ts`） |

**边界**：字号随主题的 `--dsh-content-font-size` 变化（默认 14px）；侧栏时间戳固定 13px、不跟随。上游模块样式与插件 `<style>` 的挂载顺序不归插件掌握，因此规则一律带 `!important`，并在契约里用 `forbid` 钉住「上游也开始用 `!important` 钉字号」这类会翻盘的退化——真发生时校验失败，需要重新核对特异性。portal 到 `document.body` 的浮层（右键菜单、tooltip）不在作用域内。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-typography.ts` | 全部字号规则（根 + 全部后代、`!important`） |
| `src/font-14.ts` | forge「本地变更」「变更请求」两页的 14px 覆盖与生效标记 |
| `src/client.ts` | 浏览器入口：两条样式表都挂上，卸载时各自移除 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-ui-typography/css-contract.json)（45 条）：锚点属性、`role` / `aria-label` 的中英文文案、CSS 令牌、槽位键、反向 `!important` 契约。构建后由 `pnpm check:css` 逐条校验。

## 验证

- 单元：`css-typography.test.mjs` 断言覆盖锚点齐全、只改字号、不越界改布局；`font-14` 的安装 / 卸载标记由旧包测试沿用（随本包迁移）。
- 浏览器级联：`dsh-ui-layout-pins/test/cascade.test.mjs` 会把四包样式合成一份，用上游真实 Markdown / 工具行 / 轨道 / 右栏 / 面板规则验证 14px、KB 后缀隐藏等计算值。
- 手工：右栏预览、计划卡片、后台任务、会话面板、授权卡、命令结果行、变更两页均为 14px；改动文件卡片的 KB 后缀消失而 +/− 统计保留。

## 进一步探索

- [DSH 插件需求族与作用边界](plugin-scope.md)
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 为什么平局要靠特异性或 `!important`。
- [dsh-ui-layout-pins](dsh-ui-layout-pins.md) —— 同一批补丁里与字号同时调整的布局。
