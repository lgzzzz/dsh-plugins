# dsh-change-view-layout-defaults：改动视图默认布局

> **概述**：这个插件决定改动视图被打开时的默认呈现：改动卡片标题与会话面板那行「本地变更」打开 changes 页面时默认全屏，其余任何打开右栏的入口（文件行、过程链接、上下文菜单、其它插件）默认非全屏；审查标签页按面板呈现方式默认分栏，并默认自动换行。

-----

## 作用范围与边界

| 行为 | 规则 |
|---|---|
| 指定入口全屏 | 改动卡片标题、会话面板「本地变更」行打开的是当前会话的本地变更页且面板可见时，先切全屏再放行 |
| 其余入口非全屏 | 任何其它 `openResource` / `openTab`（含 `…In(sessionId, …)`）在打开前切回非全屏 |
| 审查分栏 | 非全屏时默认单栏，全屏时默认左右对比；通过工具栏按钮的 `onClick` 直接写 review store |
| 审查换行 | 新审查标签页默认开启自动换行 |

**边界**：策略只作用于右栏（`ctx.sidebarRight`），不拦截浏览器自身的导航；窄窗口（<768px）由上游自动全屏，插件在非全屏策略里让位。`split` / `wrap` 只存在上游私有的 per-session review store，写入口是工具栏按钮的 `onClick`（fiber 上读），上游改按钮结构会整条落空——由契约在构建后报失效。单条行为安装失败只告警，不阻断其余三条。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/presentation.ts` | 全屏 / 非全屏策略：包住右栏的打开入口，读 `data-sidebar-right-panel` 现值 |
| `src/card.ts` | 改动卡片标题入口：打开「本地变更」并切全屏 |
| `src/session-panel.ts` | 识别会话面板「本地变更」行 |
| `src/split-default.ts` / `src/wrap-default.ts` | 审查分栏 / 换行的默认值（fiber 上取工具栏按钮的 `onClick`） |
| `src/install.ts` | 总装与文档根标记 `data-dsh-changes-open-defaults` |
| `src/client.ts` | 浏览器入口：`ctx.inject(['sidebarRight'])` 后安装 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-change-view-layout-defaults/contract.json)（29 条）：右栏四个打开入口 / `mounted` / `claim` / `commandTarget` / `isTargetCurrent` / `toggleFullscreen`、面板呈现标记、窄窗口断点、改动卡片根 `data-changed-files`、审查根 / 分栏 / 换行按钮与 review store seed、会话面板「本地变更」行的打开动作。

## 验证

- 单元：`card` / `session-panel` / `presentation` / `split-default` / `wrap-default` 覆盖点击改写、指定入口判定、窄窗口让位与 fiber 读按钮。
- 手工：点改动卡片标题与会话面板「本地变更」→ 全屏；点文件行 / 过程链接 → 非全屏；全屏审查默认左右对比、非全屏默认单栏；新标签页默认换行。

## 进一步探索

- [dsh-compact-change-cards](dsh-compact-change-cards.md) —— 卡片自身的悬停浮层与单文件汇总形制。
- [dsh-comment-box-shortcuts](dsh-comment-box-shortcuts.md) —— 行内评论框的键盘约定。
- [DSH 插件需求族与作用边界](plugin-scope.md)
