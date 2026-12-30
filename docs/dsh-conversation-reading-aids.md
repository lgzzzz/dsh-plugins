# dsh-conversation-reading-aids：对话区阅读增强

> **概述**：这个插件调整对话区的呈现与可点区域：轮次导航轨道常显、手机端把轨道换成三枚小圆钮（上一轮 / 折叠中间步骤 / 下一轮）、提问卡片整条标题栏都能开合、编辑 / 写入 / apply_patch 工具行不再显示体量后缀、用户消息气泡里插件引用胶囊的标签文字与相邻正文基线对齐。不改字号，也不改布局宽度。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 轮次导航轨道 | 上游在 `@container (width<48px)`（主对话变体另有 `<74px`）里隐藏整条轨道；插件把 `[data-conversation-scroll]` 里的 `nav[class*="_frame"]` 恢复为 `display:block`，悬停预览与点击跳转不变 |
| 手机端轮次按钮 | 粗指针且视口 ≤1023px 时，轨道整条 `visibility: hidden`（刻度留在 DOM 里，虚拟列表照常渲染），左侧空档中段竖排三枚 24px 小圆钮（图标 16px，间距 10px），水平居中于左侧空档：`left: calc((max(32px, calc((100% - var(--dsh-chat-content-width, 680px)) / 2)) - var(--dsh-turn-control-size)) / 2)`（`100%` 是 ChatView 浮动层宽，`--dsh-chat-content-width` 从 Conversation 主体继承、只读不覆盖；390px 视口下空档 32px → left 4px，767px 下 8px，768–1023px 粗指针档空档 52px → left 14px）；上一轮 / 下一轮点当前刻度的相邻刻度（与桌面点轨道同一条路径，未加载轮次照常翻页）；折叠中间步骤调用 `dsh-turn-process-display-control` 的客户端服务 `turnProcessDisplayControl`，与 `⌘⌥.` 完全一致。到首 / 尾、没有当前轮或折叠服务缺席时置灰。控件挂在 ChatView 浮动层第一个子位置（sticky 零高容器 + 绝对定位竖排），不占正文、不遮字 |
| 提问卡片热区 | 折叠热区从右侧 24px 箭头按钮扩到整条 `header`；X 关闭与计时卡按钮不受影响 |
| 工具行体量后缀 | `[data-tool="edit"|"write"|"apply_patch"] [class*="_summarySuffix"]:not([class*="_diffStat"])` 置 `display:none`，保留 +/− 统计 |
| 消息内插件引用胶囊基线 | `[data-message-bubble] [class*="_chip"][title^="@["]`（UserContent 气泡里的 PluginReference 胶囊，内部是带 `[data-tone]` 的 Tag 与 `_content`）：chip / Tag / content 三层都改成 `align-items: baseline`，`_content > svg` 图标 `align-self: center` 退出基线对齐。上游的 inline-flex 基线取自首个 flex 项（14px SVG 图标的底边），11px / 17px 的标签文字比同排 14px 正文高 2.5px；修复后无头 Chrome 实测基线差 0px（气泡字号 14 / 16 / 20px 都是 0px），胶囊 19px 高、图标中心（相对标签基线 −4.5px）与标签行高 17px 不变，气泡回到 22px 行高 + 20px 上下 padding 的自然高度（上游图标底边基线会把行盒多撑高 0.5px）。不用 `vertical-align: middle`：它按「行内基线 + x-height/2」摆放整个 19px 胶囊，实测仍差 0.81px |

过程组展开体的平铺规则（`[data-step-process] > [data-step-process-body]` 取消内层限高）归 [`dsh-turn-process-display-control`](dsh-turn-process-display-control.md)，不在本插件的规则表内。

**已知边界**：视口 <768px 时正文限宽交回上游（`dsh-lock-layout` 不覆盖宽度变量），正文列左右各留 32px 内边距，桌面轨道 12..40px 的命中区会贴住正文最左 8px（接近 768px、正文列居中后左缘最多让开到 40px）；这是上游那条窄空档阈值想避开的场景，轨道常显后成为已知代价。手机端三按钮在所有粗指针档都居中于左侧空档：<768px 时空档至少 32px（390px 视口 V=383、内容宽 680 时空档 32px，按钮占 4..28px；767px 视口 V=760、内容宽 680 时空档 40px，按钮占 8..32px），768–1023px 装 `dsh-lock-layout` 时空档 52px（正文列左缘 52px），按钮占 14..38px（留 14px）；位置只依赖继承的 `--dsh-chat-content-width` 与包含块宽，不覆盖正文宽度。按钮只在手机档安装：细指针与 ≥1024 的触屏设备既不挂按钮也不挂观察器，轨道保持可见与原有交互。体量后缀规则依赖上游 `summarySuffix` / `diffStat` 两个 CSS Module 局部类名，改名即整条落空（契约会报失效）。插件引用胶囊规则依赖 `data-message-bubble` 气泡锚点、`PluginReference.module.css` 的 `_chip` / `_content` 局部类名、`title^="@["` 前缀、Tag 的 `data-tone`，以及 content 直接子元素是 14px SVG 图标 + 文字 span 的结构；任一项改名或改结构，规则整条落空（标签文字回到偏上 2.5px），由契约报失效。它只作用于用户消息气泡里的插件引用胶囊：会话 / 文件引用胶囊是 `data-ref-chip` 的原生 inline，输入框的 ReferenceChip 不在气泡里，都不受影响。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-reading.ts` | 五条规则：轨道常显、手机端轨道隐藏与三按钮外观 / 左侧空档居中位置、提问热区、体量后缀隐藏、消息内插件引用胶囊基线对齐 |
| `src/rail.ts` | 媒体条件（`TOUCH_QUERY`）与选择器常量：样式表与运行时代码共用同一份字符串 |
| `src/turn-steps.ts` | 「上一轮 / 下一轮」：读轨道的 `aria-current` 当前刻度与相邻刻度，点击即跳转 |
| `src/turn-controls.ts` | 三按钮的 DOM 控制器：挂载位置、置灰、点击、跟随 React 重排回位、观察器与卸载 |
| `src/collapse.ts` | 折叠服务名与能力面（跨插件只走服务，不 import 另一个插件的 `src`） |
| `src/locales.ts` | 三按钮与工具栏的 zh / en 文案 |
| `src/client.ts` | 浏览器入口：挂样式表；手机档装轮次按钮，并注入 locale 与折叠服务 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-conversation-reading-aids/css-contract.json)（26 条）：轮次导航 frame / slot 局部类名与窄容器隐藏规则、刻度的 `data-index` / `aria-current`、会话里的 `data-chat-flow`（消息列与过程组内容）与 ChatView 浮动层 `_frame` 类名、`--dsh-conversation-viewport-height` / `--dsh-composer-height` 两个布局变量（按钮水平位置另读取 Conversation 主体继承的 `--dsh-chat-content-width`，只读不覆盖，未列契约）、`data-question-key` 与折叠按钮、`data-tool` 注册键与 summarySuffix / diffStat 类名、`data-conversation-scroll`、消息气泡 `data-message-bubble` 与插件引用胶囊的 `_chip` / `_content` 类名、`title^="@["` 前缀、Tag `data-tone`、`PluginReference` 的 chip > Tag > content > 14px 图标 + 文字结构、`formatPluginMention` 的 `@[` 前缀（六条胶囊契约）。折叠服务名与 `dsh-turn-process-display-control` 的一致性由单测对照（`check-css` 只扫 DSH 安装产物，扫不到本仓库的另一个插件）。

## 验证

- 单元：`css-reading.test.mjs` 断言五组锚点都在、手机端媒体块只藏轨道并给按钮定形、按钮 24×24（图标 16px）并在左侧空档水平居中（left 用 max(32px, (100% − 正文宽) / 2) 减按钮直径后对半）、只读取 `--dsh-chat-content-width` 不覆盖正文限宽、不碰字号与左右栏宽度，并断言胶囊三层都是 `align-items: baseline`、图标 `align-self: center`、不用 `vertical-align: middle`、不写死 CSS Module 构建哈希；`turn-steps.test.mjs` 覆盖当前轮 / 相邻刻度 / 边界 / 没有当前轮；`turn-controls.test.mjs` 用假 DOM 覆盖挂载位置、置灰、点击路径、服务委托与缺席、React 重排回位、多视图、卸载，并对照 `dsh-turn-process-display-control` 的服务名。
- 浏览器级联：`dsh-lock-layout/test/cascade.test.mjs` 用上游真实 TurnNavigator 与 ToolRow 规则验证轨道 `display`、体量后缀 `display`，并用触摸仿真验证：桌面与 ≥1024 触屏轨道 `visible`、按钮 `display:none`；手机档（390px，<768px，包含块 383px、内容宽 680px）轨道 `visibility:hidden`、按钮 `display:block`、容器 `sticky`、按钮在左侧空档居中（left 4px）、按可见带中线居中、24×24（图标 16px）、间距 10px；768–1023px 粗指针档（800px，包含块 737px、内容宽 633px）按钮在左侧空档居中（left 14px）。`chip-baseline.test.mjs` 装入上游真实的 `UserMessageBubble` / `UserText` / `UserTextRun` / `PluginReference` / `Tag` 模块 CSS（插件 `<style>` 在前、模块样式在后），在无头 Chrome 里用 0×0 的 inline-block 基线探针实测：上游单独作用时胶囊标签基线比正文高 2.5px（图标中心在标签基线上方 4.5px、胶囊高 19px、气泡被基线撑高 0.5px）；插件生效后基线差 0px（气泡字号 14 / 16 / 20px 都是 0px），图标中心 −4.5px、标签相对胶囊顶部 1px、胶囊高 19px、标签行高 17px 都不变，气泡回到自然高度 42px。同一测试还量 `vertical-align: middle` 的对照（基线差 0.81px，不是 0），证明不采用它。
- 手工：右栏占轨、容器变窄时桌面轨道仍在；手机上左侧空档里出现三枚按钮（在各档空档内水平居中、不压正文），上一轮 / 下一轮跳转、折叠中间步骤与 `⌘⌥.` 结果一致、到首尾与无折叠插件时置灰；点提问卡片标题栏任意位置能开合；编辑行摘要后没有 KB；用户消息里的插件引用胶囊「数据库工作台」与旁侧正文齐平，胶囊内图标仍在文字垂直中心、胶囊没有下沉到下一行。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md)
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [dsh-turn-process-display-control](dsh-turn-process-display-control.md) —— 轮次过程锁定、折叠与展开体平铺；手机端轮次按钮的折叠能力来自它的 `turnProcessDisplayControl` 服务。
