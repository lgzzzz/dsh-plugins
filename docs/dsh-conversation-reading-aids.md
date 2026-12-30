# dsh-conversation-reading-aids：对话区阅读增强

> **概述**：这个插件调整对话区的呈现与可点区域：轮次导航轨道常显、手机端把轨道换成三枚圆角方形按钮（上一轮 / 折叠中间步骤 / 下一轮；手机竖屏横排在输入栏内权限与模型之间，其它粗指针档竖排在左侧空档）、提问卡片整条标题栏都能开合、编辑 / 写入 / apply_patch 工具行不再显示体量后缀、用户消息气泡里插件引用胶囊的标签文字与相邻正文基线对齐。不改字号，也不改布局宽度。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 轮次导航轨道 | 上游在 `@container (width<48px)`（主对话变体另有 `<74px`）里隐藏整条轨道；插件把 `[data-conversation-scroll]` 里的 `nav[class*="_frame"]` 恢复为 `display:block`，悬停预览与点击跳转不变 |
| 手机端轮次按钮 | 粗指针且视口 ≤1023px 时，轨道整条 `visibility: hidden`（刻度留在 DOM 里，虚拟列表照常渲染），三枚圆角方形按钮（图标 16px、6px 圆角；常规 24px / 间距 10px）接管跳转。手机竖屏 `(width < 768px) and (orientation: portrait) and (pointer: coarse)` 下，插件注册上游 `conversation.input.right` 槽位（InputBar `.standardControls` 内、模型槽之前）并放入零布局宿主，按钮根挂进宿主横排在权限 / 计划与模型选择器之间；输入栏 `.row` 容器内容宽 ≤345px 时缩为 22px / 间距 4px（360px 保持单行，320px 自然换两行且无溢出），390 / 430px 维持 24px / 10px 单行。其余粗指针档（横屏手机、768–1023 触屏平板）仍把控件挂在 ChatView 浮动层第一个子位置（sticky 零高容器 + 绝对定位竖排），水平居中于左侧空档。上一轮 / 下一轮点当前刻度的相邻刻度（与桌面点轨道同一条路径，未加载轮次照常翻页）；折叠中间步骤调用 `dsh-turn-process-display-control` 的客户端服务 `turnProcessDisplayControl`，与 `⌘⌥.` 完全一致。到首 / 尾、没有当前轮或折叠服务缺席时置灰 |
| 提问卡片热区 | 折叠热区从右侧 24px 箭头按钮扩到整条 `header`；X 关闭与计时卡按钮不受影响 |
| 工具行体量后缀 | `[data-tool="edit"|"write"|"apply_patch"] [class*="_summarySuffix"]:not([class*="_diffStat"])` 置 `display:none`，保留 +/− 统计 |
| 消息内插件引用胶囊基线 | `[data-message-bubble] [class*="_chip"][title^="@["]`（UserContent 气泡里的 PluginReference 胶囊，内部是带 `[data-tone]` 的 Tag 与 `_content`）：chip / Tag / content 三层都改成 `align-items: baseline`，`_content > svg` 图标 `align-self: center` 退出基线对齐。上游的 inline-flex 基线取自首个 flex 项（14px SVG 图标的底边），11px / 17px 的标签文字比同排 14px 正文高 2.5px；修复后无头 Chrome 实测基线差 0px（气泡字号 14 / 16 / 20px 都是 0px），胶囊 19px 高、图标中心（相对标签基线 −4.5px）与标签行高 17px 不变，气泡回到 22px 行高 + 20px 上下 padding 的自然高度（上游图标底边基线会把行盒多撑高 0.5px）。不用 `vertical-align: middle`：它按「行内基线 + x-height/2」摆放整个 19px 胶囊，实测仍差 0.81px |

过程组展开体的平铺规则（`[data-step-process] > [data-step-process-body]` 取消内层限高）归 [`dsh-turn-process-display-control`](dsh-turn-process-display-control.md)，不在本插件的规则表内。

**已知边界**：手机竖屏下正文宽度与输入卡宽度由 `dsh-lock-layout` 负责，轨道隐藏后三按钮改在输入栏内，不再依赖左侧空档；桌面 / 平板档的正文限宽仍保持上游与 `dsh-lock-layout` 的规则，轨道常显时桌面轨道命中区与正文最左的贴近关系不变。横屏手机与 768–1023 粗指针平板仍竖排在左侧空档：767px 横屏视口空档 40px → left 8px，768–1023 装 `dsh-lock-layout` 时空档 52px → left 14px；位置只依赖继承的 `--dsh-chat-content-width` 与包含块宽，不覆盖正文宽度。按钮只在粗指针且 ≤1023 安装：细指针与 ≥1024 的触屏设备既不挂按钮也不挂观察器，轨道保持可见与原有交互。手机竖屏三按钮依赖上游 InputBar 的 `conversation.input.right` 槽位声明（list / session）、它在 `.standardControls` 内且渲染在 `conversation.input.model` 之前，以及 `[data-conversation-content]` 内容盒标记；任一变化由契约报失效，控制器找不到槽位宿主时不会退回浮动层（避免旧位置闪现），按钮在竖屏暂时消失。输入栏空间不足时上游 `flex-wrap` 会把右侧控件组整组换到第二行：320px 基线与打开预设 / 计划芯片时都会换行（不会横向溢出；320px 长英文权限标签 + 预设 + 计划在无按钮时上游 `.tools` 已会溢出）；390 / 430px 基线保持单行，模型选择器因上游 `observeControlRow` 自动 compact 为仅机器人图标。体量后缀规则依赖上游 `summarySuffix` / `diffStat` 两个 CSS Module 局部类名，改名即整条落空（契约会报失效）。插件引用胶囊规则依赖 `data-message-bubble` 气泡锚点、`PluginReference.module.css` 的 `_chip` / `_content` 局部类名、`title^="@["` 前缀、Tag 的 `data-tone`，以及 content 直接子元素是 14px SVG 图标 + 文字 span 的结构；任一项改名或改结构，规则整条落空（标签文字回到偏上 2.5px），由契约报失效。它只作用于用户消息气泡里的插件引用胶囊：会话 / 文件引用胶囊是 `data-ref-chip` 的原生 inline，输入框的 ReferenceChip 不在气泡里，都不受影响。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-reading.ts` | 五条规则：轨道常显、手机端轨道隐藏与三按钮外观 / 位置（非手机竖屏粗指针档左侧空档竖排，手机竖屏输入栏内横排与 ≤345px 的 22px / 4px 退化）、提问热区、体量后缀隐藏、消息内插件引用胶囊基线对齐 |
| `src/rail.ts` | 媒体条件（`TOUCH_QUERY`、`PHONE_PORTRAIT_QUERY`）与选择器 / 属性常量（含输入栏槽位宿主 `[data-turn-controls-seat]`）：样式表与运行时代码共用同一份字符串 |
| `src/turn-steps.ts` | 「上一轮 / 下一轮」：读轨道的 `aria-current` 当前刻度与相邻刻度，点击即跳转 |
| `src/turn-controls.ts` | 三按钮的 DOM 控制器：手机竖屏挂输入栏槽位宿主、其它粗指针档挂 ChatView 浮动层，竖屏切换 / 宿主重建时迁移，置灰、点击、跟随 React 重排回位、观察器与卸载 |
| `src/turn-controls-seat.ts` | 注册进 InputBar `conversation.input.right` 槽位的 React 宿主组件：只渲染零布局 `display: contents` span，按钮本体仍由 `turn-controls.ts` 管理 |
| `src/collapse.ts` | 折叠服务名与能力面（跨插件只走服务，不 import 另一个插件的 `src`） |
| `src/locales.ts` | 三按钮与工具栏的 zh / en 文案 |
| `src/client.ts` | 浏览器入口：挂样式表；注册 `conversation.input.right` 宿主槽位；粗指针档装轮次按钮，并注入 locale、折叠服务与竖屏媒体变化监听 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-conversation-reading-aids/css-contract.json)（29 条）：轮次导航 frame / slot 局部类名与窄容器隐藏规则、刻度的 `data-index` / `aria-current`、会话里的 `data-chat-flow`（消息列与过程组内容）与 ChatView 浮动层 `_frame` 类名、`--dsh-conversation-viewport-height` / `--dsh-composer-height` 两个布局变量（左侧空档位置另读取 Conversation 主体继承的 `--dsh-chat-content-width`，只读不覆盖，未列契约）、`data-question-key` 与折叠按钮、`data-tool` 注册键与 summarySuffix / diffStat 类名、`data-conversation-scroll`、`data-conversation-content`（竖屏按会话找输入栏宿主）、InputBar 的 `conversation.input.right` 槽位声明（list / session）及其在 `.standardControls` 中位于 `conversation.input.model` 之前的渲染顺序、消息气泡 `data-message-bubble` 与插件引用胶囊的 `_chip` / `_content` 类名、`title^="@["` 前缀、Tag `data-tone`、`PluginReference` 的 chip > Tag > content > 14px 图标 + 文字结构、`formatPluginMention` 的 `@[` 前缀（六条胶囊契约）。折叠服务名与 `dsh-turn-process-display-control` 的一致性由单测对照（`check-css` 只扫 DSH 安装产物，扫不到本仓库的另一个插件）。

## 验证

- 单元：`css-reading.test.mjs` 断言五组锚点都在、原粗指针媒体块只藏轨道并给按钮定形（24×24、图标 16px、6px 圆角方形、左侧空档公式、只读 `--dsh-chat-content-width`、不碰字号与左右栏宽度），手机竖屏块把三按钮限定在 `conversation.input.right` 槽位内、静态横排并取消绝对定位与平移，窄容器缩为 22px / 4px，全表不再出现 100px 圆角；并断言胶囊三层都是 `align-items: baseline`、图标 `align-self: center`、不用 `vertical-align: middle`、不写死 CSS Module 构建哈希。`turn-steps.test.mjs` 覆盖当前轮 / 相邻刻度 / 边界 / 没有当前轮。`turn-controls.test.mjs` 用假 DOM 覆盖两种挂载位置（浮动层与输入栏槽位宿主）、竖屏切换时迁移、宿主缺失 / 延迟出现 / 替换、置灰、点击路径、服务委托与缺席、React 重排回位、多视图、卸载，并对照 `dsh-turn-process-display-control` 的服务名与宿主组件形状。
- 浏览器级：`dsh-lock-layout/test/cascade.test.mjs` 用上游真实 TurnNavigator 与 ToolRow 规则验证轨道 `display`、体量后缀 `display`，以及桌面 / ≥1024 触屏与横屏 / 平板粗指针档的轨道、按钮位置；手机竖屏三按钮已迁移到输入栏槽位并在该级联测试中断言：输入栏宿主 `[data-turn-controls-seat]` 的 `display:contents` / 零尺寸、按钮根 `static` 横排、圆角 6px、行内容宽 ≤345px 的 22px / 4px 退化、320px 换两行（行高 88px）、360px 单行（22px / 4px）、390 / 430px 单行（24px / 10px）、无重叠 / 无横向溢出、模型选择器 compact、DOM 顺序（权限 / 计划之后、模型之前），以及 700 / 767px 单行与模型不折叠；桌面 1200 / 1600px、细指针 700px、768px 触屏边界与横屏 700px 的宿主保持空置（`display:contents`、移除前后输入栏行宽不变、不出现按钮）；横屏 700px（left 4px）/ 767px（left 8px）与平板 800px（left 14px）保留原浮动层 sticky 竖排断言。本次用真实上游 InputBar / PermissionSelect / PlanModeControl / ModelSelect / AgentPreset / VoiceInput CSS 与最终 reading-aids CSS 在无头 Chrome 实测（视口按 `dsh-lock-layout` 手机竖屏全宽 V−7、输入卡 V−16）：320px 输入栏行宽 297 / 可用 281，无按钮 44px 单行；加按钮命中 22px / 4px，根 `static` 横排、按钮组宽 74，输入栏自然换成两行（行高 88），无横向溢出、无重叠。360px 行宽 337 / 可用 321：命中 22px / 4px，按钮组宽 74，保持 44px 单行。390px 行宽 367 / 可用 351：24px / 10px，按钮组宽 92（x 141..233），模型 compact 宽 46（x 245..291），权限 x 56..106、语音 x 299..327、发送 x 335..367，无重叠，DOM 中按钮组在模型之前。430px 行宽 407 / 可用 391：按钮组宽 92（x 181..273），模型 compact x 285..331，无重叠。打开预设 / 计划芯片时输入栏可能换行（与上游行为一致），长英文权限标签 + 预设 + 计划的 320px 极端场景溢出在无按钮基线上同样存在。横屏 700×390 与平板 800×1024（粗指针）仍走浮动层竖排，桌面 1200×800 与窄细指针 700×800 宿主为空且不出现按钮。`chip-baseline.test.mjs` 装入上游真实的 `UserMessageBubble` / `UserText` / `UserTextRun` / `PluginReference` / `Tag` 模块 CSS（插件 `<style>` 在前、模块样式在后），在无头 Chrome 里用 0×0 的 inline-block 基线探针实测：上游单独作用时胶囊标签基线比正文高 2.5px（图标中心在标签基线上方 4.5px、胶囊高 19px、气泡被基线撑高 0.5px）；插件生效后基线差 0px（气泡字号 14 / 16 / 20px 都是 0px），图标中心 −4.5px、标签相对胶囊顶部 1px、胶囊高 19px、标签行高 17px 都不变，气泡回到自然高度 42px。同一测试还量 `vertical-align: middle` 的对照（基线差 0.81px，不是 0），证明不采用它。
- 手工：右栏占轨、容器变窄时桌面轨道仍在；手机竖屏输入栏权限与模型之间出现三枚圆角方形按钮（320px 自动换行、360px 缩为 22px 仍单行、390 / 430px 24px 单行），上一轮 / 下一轮跳转、折叠中间步骤与 `⌘⌥.` 结果一致、到首尾与无折叠插件时置灰；横屏 / 平板粗指针档按钮仍在左侧空档竖排。点提问卡片标题栏任意位置能开合；编辑行摘要后没有 KB；用户消息里的插件引用胶囊「数据库工作台」与旁侧正文齐平，胶囊内图标仍在文字垂直中心、胶囊没有下沉到下一行。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md)
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [dsh-turn-process-display-control](dsh-turn-process-display-control.md) —— 轮次过程锁定、折叠与展开体平铺；手机端轮次按钮的折叠能力来自它的 `turnProcessDisplayControl` 服务。
