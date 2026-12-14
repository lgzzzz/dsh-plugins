# dsh-turn-process-collapse：轮次过程折叠

> **概述**：`⌘⌥.` / `Ctrl+Alt+.` 一次收掉当前会话里已展开的轮次过程（带锁的除外）与过程组标题；外层都收完后，再收单步详情。它还会把仍在平铺的明细封口成历史轮次的组头形态（同时有多轮平铺时一次收完，运行中的轮次保留正在输出的那一组），并按阅读线补偿滚动位置，折叠后阅读位置不跳。同一份折叠实现以客户端服务 `turnProcessCollapse` 暴露给其它插件（手机端轮次按钮的「折叠中间步骤」直接调用它）。

-----

## 作用范围与边界

| 环节 | 做法 |
|---|---|
| 目标会话 | 按键落点所在会话：主视图，或右栏里的子智能体会话页 / 浮窗页；按 `data-conversation-content` / `data-sidebar-right-session` / dockkit pane 判定 |
| 折叠顺序 | 先收过程组标题，再收单步详情；轮次过程整块在已结束时随组头收起 |
| 锁定轮次 | 标题带 `data-turn-process-locked` 时跳过（锁由 `dsh-turn-process-pin` 维护），只做封口 |
| 运行中回合 | 只收已输出完毕的过程组，正在输出的那一组保留 |
| 封口 | 所有仍平铺的组改成历史轮次的组头形态：多轮同时平铺时一次收完；上游已折起的轮次跳过，运行中的轮次保留正在输出的那一组。隐藏成员、保留组头 |
| 阅读线 | 折叠前后按锚点行补偿 `scrollTop`，跟随尾部时不补偿 |
| 跨插件能力 | 客户端服务 `turnProcessCollapse`（`collapse(target?)`）：按目标元素所在会话执行上面整套折叠，返回折了几个；服务随插件 fiber 注册 / 注销，未启用时名字不存在 |

**边界**：穿插输入的轮次上游不可折，只封口；上游动画进行中不叠加二次滚动；找不到聊天行 / 轮次归属时折叠仍生效、补偿退化为 no-op。固定行 id 是 `dsh-turn-process-collapse.collapse-steps`，只在终端里也生效（window 捕获阶段）。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/collapse-steps.ts` | 固定行注册、按键归属、目标收集与折叠执行 |
| `src/collapse-seal.ts` | 封口：平铺组 → 组头形态、样式与标记 |
| `src/reading-anchor.ts` | 折叠前后的阅读位置补偿 |
| `src/capture.ts` / `src/binding.ts` | `dsh-shortcut-utils` 的本地入口 |
| `src/service.ts` | 客户端服务 `turnProcessCollapse`：把折叠动作交给其它插件调用，与按键共用同一份实现 |
| `src/client.ts` | 浏览器入口：挂服务，装封口与折叠桥 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-turn-process-collapse/css-contract.json)（24 条）：标题与轮次值、`hasContent` / `aria-expanded` 门控、`answerStep`、会话内容盒、右栏会话 / dockkit pane / 浮窗、过程组标题、单步详情标记、聊天行 / 轮次 / 跟随尾部 / 上游动画标记、平铺模式与滚动体、流式标记；另重复登记主会话槽位、会话作用域与滚动口三条与锁定包共用的锚点。

## 验证

- 单元：`collapse-targets` / `collapse-seal` / `collapse-bridge` / `collapse-interleaved` / `collapse-running` / `collapse-reading` 覆盖目标收集、封口形态、运行中与穿插输入、阅读线补偿；`altgr` 覆盖非组合键判定；`service` 覆盖服务名、注册与折叠委托（两次按层级收外层与单步详情、无目标返回 0）。
- 手工：在长会话里按 `⌘⌥.`，已展开的组与明细逐层收起、平铺的组收成组头；锁定过的轮次不参与；阅读位置不跳。

## 分册目录

| 分册 | 内容 |
|---|---|
| [1. 折叠步骤与封口](dsh-turn-process-collapse/01-collapse-steps.md) | 目标层级、封口形态、阅读线补偿、运行中 / 穿插输入边界与 CDP 验证 |

## 进一步探索

- [轮次过程锁定](dsh-turn-process-pin.md) —— 锁标记的来源与「带锁跳过」的约定。
- [DSH 插件需求族与作用边界](plugin-scope.md)
