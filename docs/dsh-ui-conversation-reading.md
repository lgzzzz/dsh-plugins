# dsh-ui-conversation-reading：对话区阅读辅助

> **概述**：这个插件只调整对话区的呈现与可点区域：轮次导航轨道常显、过程组展开体平铺、提问卡片整条标题栏都能开合、编辑 / 写入 / apply_patch 工具行不再显示体量后缀。不改字号，也不改布局宽度。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 轮次导航轨道 | 上游在 `@container (width<=900px)` 里隐藏整条轨道；插件把 `[data-conversation-scroll]` 里的 `nav[class*="_frame"]` 恢复为 `display:block`，悬停预览与点击跳转不变 |
| 过程组展开体 | `[data-step-process] > [data-step-process-body]` 取消内层 `max-height: min(400px, 50vh)` 与 `overflow-y: auto`，展开即平铺 |
| 提问卡片热区 | 折叠热区从右侧 24px 箭头按钮扩到整条 `header`；X 关闭与计时卡按钮不受影响 |
| 工具行体量后缀 | `[data-tool="edit"|"write"|"apply_patch"] [class*="_summarySuffix"]:not([class*="_diffStat"])` 置 `display:none`，保留 +/− 统计 |

**已知边界**：窗口窄到正文限宽参考下限以下（约 407px 视口）时，轨道 12..40px 的命中区会贴住正文最左 8px；这是上游 900px 阈值想避开的场景，轨道常显后成为已知代价。体量后缀规则依赖上游 `summarySuffix` / `diffStat` 两个 CSS Module 局部类名，改名即整条落空（契约会报失效）。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-reading.ts` | 四条规则：轨道常显、过程组平铺、提问热区、体量后缀隐藏 |
| `src/client.ts` | 浏览器入口：只挂样式表 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-ui-conversation-reading/css-contract.json)（16 条）：轮次导航 frame / slot 局部类名与窄容器隐藏规则、`data-step-process` / `data-step-process-body`、`data-question-key` 与折叠按钮、`data-tool` 注册键与 summarySuffix / diffStat 类名、`data-conversation-scroll`。

## 验证

- 单元：`css-reading.test.mjs` 断言四组锚点都在、不碰字号与正文限宽。
- 浏览器级联：`dsh-ui-layout-pins/test/cascade.test.mjs` 用上游真实 TurnNavigator 与 ToolRow 规则验证轨道 `display` 与体量后缀 `display`。
- 手工：右栏占轨、容器变窄时轨道仍在；过程组展开平铺无内层滚动；点提问卡片标题栏任意位置能开合；编辑行摘要后没有 KB。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md)
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [dsh-turn-process-collapse](dsh-turn-process-collapse.md) —— 同样是「轮次过程」，但改的是开合行为而不是呈现。
