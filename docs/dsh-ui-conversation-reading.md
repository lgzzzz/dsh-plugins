# dsh-ui-conversation-reading：对话区阅读辅助

> **概述**：这个插件调整对话区的呈现与可点区域：轮次导航轨道常显、手机端把轨道换成三枚大按钮（上一轮 / 折叠中间步骤 / 下一轮）、过程组展开体平铺、提问卡片整条标题栏都能开合、编辑 / 写入 / apply_patch 工具行不再显示体量后缀。不改字号，也不改布局宽度。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 轮次导航轨道 | 上游在 `@container (width<48px)`（主对话变体另有 `<74px`）里隐藏整条轨道；插件把 `[data-conversation-scroll]` 里的 `nav[class*="_frame"]` 恢复为 `display:block`，悬停预览与点击跳转不变 |
| 手机端轮次按钮 | 粗指针且视口 ≤1023px 时，轨道整条 `visibility: hidden`（刻度留在 DOM 里，虚拟列表照常渲染），左缘中段竖排三枚 30px 小圆钮（间距 10px）：上一轮 / 下一轮点当前刻度的相邻刻度（与桌面点轨道同一条路径，未加载轮次照常翻页）；折叠中间步骤调用 `dsh-turn-process-collapse` 的客户端服务 `turnProcessCollapse`，与 `⌘⌥.` 完全一致。到首 / 尾、没有当前轮或折叠服务缺席时置灰。控件挂在 ChatView 浮动层第一个子位置（sticky 零高容器 + 绝对定位竖排），不占正文、不遮字 |
| 过程组展开体 | `[data-step-process] > [data-step-process-body]` 取消内层 `max-height: min(400px, 50vh)` 与 `overflow-y: auto`，展开即平铺 |
| 提问卡片热区 | 折叠热区从右侧 24px 箭头按钮扩到整条 `header`；X 关闭与计时卡按钮不受影响 |
| 工具行体量后缀 | `[data-tool="edit"|"write"|"apply_patch"] [class*="_summarySuffix"]:not([class*="_diffStat"])` 置 `display:none`，保留 +/− 统计 |

**已知边界**：窗口窄到正文限宽参考下限以下（约 407px 视口）时，桌面轨道 12..40px 的命中区会贴住正文最左 8px；这是上游那条窄空档阈值想避开的场景，轨道常显后成为已知代价。手机端三按钮在 8..52px 的左缘带里，正文列左缘 52px（`dsh-ui-layout-pins` 的限宽规则）时按原样留 0 缝隙；不装 `dsh-ui-layout-pins` 时正文可能更靠左，按钮会压住正文最左一小条（与轨道原来的已知边界同源）。按钮只在手机档安装：细指针与 ≥1024 的触屏设备既不挂按钮也不挂观察器，轨道保持可见与原有交互。体量后缀规则依赖上游 `summarySuffix` / `diffStat` 两个 CSS Module 局部类名，改名即整条落空（契约会报失效）。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-reading.ts` | 五条规则：轨道常显、手机端轨道隐藏与三按钮外观、过程组平铺、提问热区、体量后缀隐藏 |
| `src/rail.ts` | 媒体条件（`TOUCH_QUERY`）与选择器常量：样式表与运行时代码共用同一份字符串 |
| `src/turn-steps.ts` | 「上一轮 / 下一轮」：读轨道的 `aria-current` 当前刻度与相邻刻度，点击即跳转 |
| `src/turn-controls.ts` | 三按钮的 DOM 控制器：挂载位置、置灰、点击、跟随 React 重排回位、观察器与卸载 |
| `src/collapse.ts` | 折叠服务名与能力面（跨插件只走服务，不 import 另一个插件的 `src`） |
| `src/locales.ts` | 三按钮与工具栏的 zh / en 文案 |
| `src/client.ts` | 浏览器入口：挂样式表；手机档装轮次按钮，并注入 locale 与折叠服务 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-ui-conversation-reading/css-contract.json)（22 条）：轮次导航 frame / slot 局部类名与窄容器隐藏规则、刻度的 `data-index` / `aria-current`、会话里的 `data-chat-flow`（消息列与过程组内容）与 ChatView 浮动层 `_frame` 类名、`--dsh-conversation-viewport-height` / `--dsh-composer-height` 两个布局变量、`data-step-process` / `data-step-process-body`、`data-question-key` 与折叠按钮、`data-tool` 注册键与 summarySuffix / diffStat 类名、`data-conversation-scroll`。折叠服务名与 `dsh-turn-process-collapse` 的一致性由单测对照（`check-css` 只扫 DSH 安装产物，扫不到本仓库的另一个插件）。

## 验证

- 单元：`css-reading.test.mjs` 断言五组锚点都在、手机端媒体块只藏轨道并给按钮定形、不碰字号与正文限宽；`turn-steps.test.mjs` 覆盖当前轮 / 相邻刻度 / 边界 / 没有当前轮；`turn-controls.test.mjs` 用假 DOM 覆盖挂载位置、置灰、点击路径、服务委托与缺席、React 重排回位、多视图、卸载，并对照 `dsh-turn-process-collapse` 的服务名。
- 浏览器级联：`dsh-ui-layout-pins/test/cascade.test.mjs` 用上游真实 TurnNavigator 与 ToolRow 规则验证轨道 `display`、体量后缀 `display`，并用触摸仿真验证三档：桌面与 ≥1024 触屏轨道 `visible`、按钮 `display:none`；手机档轨道 `visibility:hidden`、按钮 `display:block`、容器 `sticky`、竖排左缘 8px、按可见带中线居中、30×30、间距 10px。
- 手工：右栏占轨、容器变窄时桌面轨道仍在；手机上左缘出现三枚按钮，上一轮 / 下一轮跳转、折叠中间步骤与 `⌘⌥.` 结果一致、到首尾与无折叠插件时置灰；过程组展开平铺无内层滚动；点提问卡片标题栏任意位置能开合；编辑行摘要后没有 KB。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md)
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [dsh-turn-process-collapse](dsh-turn-process-collapse.md) —— 同样是「轮次过程」，但改的是开合行为而不是呈现。
