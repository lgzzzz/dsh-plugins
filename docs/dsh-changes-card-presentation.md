# dsh-changes-card-presentation：改动卡片呈现

> **概述**：这个插件管改动卡片的两个呈现细节：关掉 500ms 的悬停浮层；宿主启动时给上游产物打一行补丁，让单文件改动也按「已编辑 1 个文件 + 文件行」的汇总形制渲染。

-----

## 作用范围与边界

| 行为 | 做法 |
|---|---|
| 悬停浮层关闭 | 在 `document` 捕获阶段拦下落在卡片内的 `pointerover` 等事件并 `stopPropagation()`，`#root` 上的合成 `onPointerEnter` 收不到，浮层与定时器都不建立；另用 `MutationObserver` 在浮层进入 DOM 的微任务里置 `display:none` 兜底 |
| 单文件汇总形制 | 宿主半部在启动期找到上游改动卡片产物里的 `singleFile` 初始化锚点，改写成与多文件一致的「已编辑 N 个文件 + 文件行」结构；幂等、失败重试、卸载时恢复原产物 |

**边界**：悬停浮层只按 `[data-changed-files]` 限定作用域，卡片外不受影响；浮层是 portal 到 `document.body` 的上游节点，兜底只隐藏、不删除 React 拥有的节点。宿主补丁等 `clientModules` 服务就绪后最多轮询 15s；找不到锚点、产物不可写时只记诊断，不阻断启动。单文件形制的字段（标题、文件行、`aria-describedby`）若改名，补丁会失效——由契约盯住。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/hover-gate.ts` | 捕获阶段闸门与 `MutationObserver` 兜底 |
| `src/single-card.ts` | 宿主启动期补丁：定位 `singleFile` 初始化、改写、重读发布、恢复 |
| `index.ts` | 宿主入口：`inject: ['clientModules']` 后安装补丁 |
| `src/client.ts` | 浏览器入口：只装悬停闸门 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-changes-card-presentation/contract.json)（8 条）：改动卡片锚点、`singleFile` 初始化、文件行结构与 `aria-describedby` 模板、折叠按钮、悬停打开延迟（500ms）与浮层内容标记。

## 验证

- 单元：`hover-gate.test.mjs` 覆盖归属、消费 / 放行、观察器兜底与卸载；`single-card.test.mjs` 覆盖补丁文本改写、幂等与恢复。
- 手工：指针停在改动文件行上不再出现 diff 浮层；单文件改动卡片显示「已编辑 1 个文件」与文件行，而不是紧凑形态。

## 进一步探索

- [dsh-changes-open-defaults](dsh-changes-open-defaults.md) —— 打开改动视图时的全屏 / 分栏 / 换行默认。
- [插件挂载、卸载与生效](plugin-mounting.md) —— 带宿主启动补丁的插件如何被替换与恢复。
- [DSH 插件需求族与作用边界](plugin-scope.md)
