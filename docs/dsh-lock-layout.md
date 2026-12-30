# dsh-lock-layout：布局锁定

> **概述**：这个插件把 Web UI 的布局锁定在作者设定的形态：左右栏、右栏文件列表与主对话正文（视口 ≥768px）都不能拖动改宽，手机竖屏（<768px、竖屏、粗指针）的消息列与输入卡放宽到左右各 8px、最终回复下方操作栏（复制 / 赞 / 踩 / 朗读 / 分支 + 用量 / 时间）整行居中（窄屏换行时每行也居中），其余 <768px（横屏手机、细指针桌面窄窗）的正文、输入宽度与操作栏对齐交回上游默认、宽度把手交回上游；右栏标签固定 100px；会话面板默认常开、固定 300px 宽、高度只随滚动口；宽窗口左栏常开，窄窗口（<1024）左栏自动收起后仍可手动开关；停靠不了的窗口（<1024，含手机）改由标题栏开关打开面板浮层，手机宽度（≤767）的开始页不再显示工作树芯片。装上后这些行为一起生效，从 profile 卸下即全部回到上游默认。

-----

## 作用范围与边界

| 范围 | 行为 |
|---|---|
| 左右栏宽度 | 隐藏 `AppFrame` 的两条列宽拖动柄（`[data-side="sidebar"]` / `[data-side="rightbar"]`），两栏停在上游默认宽度（左栏 280px，右栏首次打开时视口的 45%），指针不能改宽 |
| 右栏文件列表 | 隐藏 `[data-files-navigator-resize]` 分隔条；「预览旁」的 push / overlay 布局绘制 280px，窄行按上游 `navigatorGeometry` 收窄 |
| 右栏标签 | `[data-dockkit-tab][role="tab"]` 固定 100px 宽 |
| 主对话正文 | 视口 ≥768px 时：最大宽度 = 左栏开启、右栏关闭、会话面板打开时的宽度（`100vw − 280 − 348 − 52 − 5 − 2`），实际宽度取 `min(最大宽度, 滚动口宽 − 104px)`；其中 768–1023px 时左栏自动收起、面板预留与左栏参考值一起归零，实际宽恒取 `滚动口宽 − 104px`，即正文铺满滚动口、左右各 52px；输入卡宽 = 正文 + 32px（768–1023px 即 `滚动口宽 − 72px`）；隐藏正文两侧 10px 宽度把手。手机竖屏（<768px、竖屏、粗指针）只放宽留白：仅作用于主对话 `[data-slot="main.conversation"] [data-conversation-content][data-conversation-variant="main"]`，把 `--dsh-composer-side-clearance` 设为 8px，并把 ChatView 滚动区 `.scroll` 的 `padding-inline` 覆盖为 8px（上下仍 16px），消息列与输入卡同为 `V − 16px`、左右各 8px：320 / 360 / 390 / 430 / 700px 视口下为 297 / 337 / 367 / 407 / 677px，767px 仍受 680 / 712px 上限约束为 680 / 712px；不覆盖 `--dsh-chat-content-width-*`，embedded 侧边对话保持 `embeddedBody` 规则（滚动区左右 24px）。其余 <768px（横屏粗指针、细指针桌面窄窗）交回上游默认：宽度轴 `clamp(680px, 列宽×0.64, 880px)`，消息列宽 `min(V − 64px, 680px)`、输入卡 `min(V − 32px, 712px)`（V 为滚动口宽，已扣滚动条与 2px 偏移），滚动区左右内边距 32px、输入区 16px；390px 视口 + 5px 滚动条下消息列 319px（左 32 / 右 39）、输入卡 351px（左 16 / 右 23），overlay 滚动条（0px）时为 324 / 356px；767px 视口消息列 680px、输入卡 712px |
| 最终回复操作栏 | 手机竖屏（<768px、竖屏、粗指针）下，主对话最终回复下方的操作栏（复制 / 赞 / 踩 / 朗读 / 分支 + 用量药丸 / 时间标签）整行水平居中：上游结构是 TurnTailNodeView 根 `[data-turn-tail]` 直接包着 MessageIconActions 行 `[data-clock="end"]`（行内还有 `display:contents` 的插槽包装）；行本身 `display:flex; gap:8px; height:calc(28px + --dsh-content-font-delta)`，TurnTailNodeView 的 `.actions` 带 `margin-left:-6px` 做 28px 命中区与正文左缘的光学对齐，末尾 `.endInfo` 自带 `margin-left:8px`。规则在主对话作用域内把该行设为 `justify-content:center`、`margin-left:0`、`flex-wrap:wrap`、`height:auto` 与 `min-height:calc(28px + --dsh-content-font-delta)`，并把 `.endInfo` 的 `margin-left` 归零（否则它独自换到下一行时整行偏右 4px）；不改字号、图标尺寸、点击区域与事件，也不碰用户消息操作栏（`data-clock="start"`）。实测 320 / 360 / 390 / 430 / 700 / 767px 视口下操作组 + 时间相对正文列中心偏移 0、无横向溢出，整行宽与正文列同宽（297 / 337 / 367 / 407 / 677 / 680px），操作组宽在 320–430px 为 243px、700 / 767px 因用量文字显示为 309px；换行压力下 320 / 360 / 390 / 430px 分别折成 3 / 2 / 2 / 2 行且每行中心偏移 0、无溢出，700 / 767px 保持单行 28px。桌面 1200 / 1600px、横屏手机、768px 触屏边界与细指针 390px 窄窗保持上游左对齐（`justify-content:normal`、`flex-wrap:nowrap`、`margin-left:-6px`、`.endInfo` 左距 8px、行高 28px） |
| 会话面板 | 停靠档（≥1024）隐藏标题栏的面板开关；停靠探针由正文宽度派生，面板常开、300px 宽、高度 = 滚动口 − 24px（不随输入框变矮）；窄窗口（<1024）里随左栏收起一起让位：探针 0px、面板默认 `hidden`，窗口放回 ≥1024 后按 `pinned` 偏好自动恢复停靠；承载面板的侧边层抬到 `z-index: 10`；启动期补写 `pinned` 偏好并对历史上关掉的面板补点一次开关 |
| 窄窗口 / 手机（<1024） | 会话面板开关保留：这一档面板停靠不了（探针恒为 0px），开关是唯一入口，点击按上游 `overlay` 分支开 / 关浮层，不会写掉 `pinned` 偏好；判据与停靠探针同源，所以窄桌面窗口、平板与手机都能打开面板。开始页 hero 选项行里的 forge「新建工作树」芯片在手机宽度（≤767）`display: none`（「团队协作」芯片由 `dsh-new-session-team-mode` 在同一档自己隐藏） |
| 面板入口 | **只在已开始的会话标题栏**（预期行为）：开关注册在上游 `conversation.session.header.utilities` 槽，空白新会话的标题栏 chrome 由上游 `hideChrome` 整块隐藏，所以启动页不提供面板入口；首轮开始后标题栏出现——≥1024 面板已停靠常开，<1024 开关出现在标题栏、点击开浮层 |
| 左栏收起 | 包住布局的 `toggleSidebar`：宽窗口展开态的手动收起（按钮 / 快捷键 / 抽屉遮罩 / Esc）一律不生效，收起态仍可展开；窄窗口（<1024）两个方向都放行，图标轨道与抽屉都能手动开关；宽窗口展开态隐藏收起按钮（窄窗口展开态保留）；同时清空上游 `sidebar.left.toggle` 的官方绑定 |
| 变更文件列表 | 「本地变更」「变更请求」左侧文件树隐藏分隔条、绘制 280px（与工具栏透镜列同步） |

**已知边界**：窄窗口（<768px）右栏走全屏、没有文件列表分隔条与拖动柄；折叠屏居中侧栏由上游渲染条件决定，除左栏按钮与开关守卫外，其余宽度规则在该状态下无事可做。面板只在 ≥1024 的窗口里停靠：1024 以下正文与输入卡按上表留白（手机竖屏为 `V − 16px`，其余 <768px 与 768–1023px 沿用各自上游 / 锁定宽度），都没有 348px 的尾部空档，探针恒为 0px，面板默认 `hidden`、由标题栏开关按浮层打开；在 1024 断点两侧，正文宽度会随「左栏展开 + 面板停靠」与「左栏收起 + 面板让位」整体切换。判档按视口宽度：<768px 同时收起开始页的工作树 / 团队芯片；其中手机竖屏（宽度 <768 + 竖屏 + 粗指针）用文件末尾的手机竖屏块只改主对话的 clearance 与 ChatView 滚动区左右内边距（保留 680 / 712px 上限、不隐藏宽度把手，窄空档下按上游算式为 0 宽），其余 <768px 交回上游宽度轴；≥768px 锁定正文宽度并隐藏把手，1024 起回到停靠、隐藏开关。手机竖屏下 `--dsh-composer-side-clearance` 也被 composer 栈卡片（QueueDock / TodoPanel / GoalBar / WorktreeProgress 的宽度）与接管卡片（ApprovalPanel / QuestionComposer / PlanReviewPanel 的左右 padding = clearance + 16px）读取：它们随 clearance 变为左右 24px、宽 335px，仍与输入卡保持上游的内缩关系；轮次按钮（dsh-conversation-reading-aids）在手机竖屏已改挂输入栏 `conversation.input.right` 槽位（横排在权限 / 计划与模型之间，320px 及打开预设 / 计划芯片时按上游 `.row` 的 flex-wrap 换行），不再落在左侧空档、也不会与加宽后的正文列重叠；横屏手机与 768–1023px 粗指针平板的正文列保持上游 / 锁定留白，按钮仍在左侧空档竖排；标题栏 padding（20/28）、开始页 HeroShell 24px 内边距、`toBottom` 按钮右内边距（clearance + 16 = 24px）以及滚动条 5px 槽 + 2px `margin-right` 造成的右侧 7px 不对称留白保持现状。正文限宽依赖「左栏 280 / 停靠预留 348 / 左缘 52 / 滚动条 5 / 2px 偏移」这一组上游常量，任何一项改名或改值都会让正文与面板的 40px 净空漂移（由契约在构建后报失效）。手机竖屏操作栏居中只重置了 `.endInfo` 的 `margin-left`（分支到时间簇的间距由上游 16px 变为行内 gap 8px），换行时操作栏行高会超过 28px；这些都是有意为之，桌面与其余档不受影响。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-layout.ts` | 全部布局规则：拖动柄、文件列表、右栏标签、正文限宽与把手（视口 ≥768px）、手机竖屏全宽正文 / 输入卡与最终回复操作栏居中（<768px 竖屏粗指针）、面板开关 / 探针 / 宽度 / 高度 / 层级、左栏收起按钮 |
| `src/pin.ts` | 会话面板常开的启动期兜底：补写 `pinned`、巡查探针并补点一次开关 |
| `src/sidebar.ts` | 左栏「宽窗口只展开、窄窗口可开关」的 `toggleSidebar` 守卫（只包公开控制器方法，不碰私有动作表） |
| `src/remove-sidebar-toggle.ts` | 把上游 `sidebar.left.toggle` 的官方绑定写成显式未绑定 |
| `src/tree-fixed.ts` | 「本地变更」「变更请求」文件列表 280px 与隐藏分隔条 |
| `src/client.ts` | 浏览器入口：样式先装，再挂四条运行时行为 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-lock-layout/css-contract.json)（60 条）：`data-*` 属性、`role` / `aria-label` 文案、CSS 变量、槽位键、拖动柄取值、正文宽度 / 面板停靠算式、公开的 `toggleSidebar`、`pinned` 存储键、`forge-tree-*`、`forge-worktree-*` 与 `tree-separator-*`，手机竖屏依赖的 `data-conversation-variant` / 主对话 `variant: 'main'`、ChatView `_scroll` / `_column` 局部类名与 `.scroll > .column[data-chat-flow]` 结构契约，以及最终回复操作栏依赖的 `data-turn-tail` / `data-clock` 锚点、`[data-turn-tail] > [data-clock="end"]` 直接子级结构（含 `clock="end"` 与 `css.actions`）与 MessageIconActions `_endInfo` 局部类名。构建后跑 `pnpm check:css`（`../scripts/check-css.mjs` 按本包清单逐条 grep 上游产物）。

## 验证

- 单元：`pin` / `sidebar` / `tree-fixed` / `remove-sidebar-toggle` 覆盖偏好补写、守卫两个类、样式安装与解绑。
- 浏览器级联：`test/cascade.test.mjs` 在无头 Chrome 里按线上顺序（插件在前、上游在后）用真实 ConversationRoot / ChatView / InputBar / PermissionSelect / PlanModeControl / ModelSelect / AgentPresetComposerSeat / VoiceInput / TurnTailNodeView / MessageIconActions / TurnUsagePanel / MessageFeedbackActions / ReadAloud 模块 CSS 与 DOM 验证正文限宽的分档：≥1024px 参考态 913px 与左栏收起 / 右栏占轨取值（桌面参考态 / 右栏占轨 / 左栏收起下输入卡 945 / 521 / 945px）、768–1023px 锁定为 `V − 104px`（1023 / 800 / 768px 下正文 856 / 633 / 601px、输入卡 888 / 665 / 633px）、细指针桌面窄窗 <768px 交回上游宽度轴（767 / 700 / 430 / 390 / 360px 下消息列 680 / 629 / 359 / 319 / 289px、输入卡 712 / 661 / 391 / 351 / 321px）；手机竖屏（触屏 + 竖屏 + 宽<768）下 320 / 360 / 390 / 430 / 700 / 767px 消息列与输入卡为 297 / 337 / 367 / 407 / 677 / 680px（767px 输入卡 712px，保留 680px 上限），滚动区 padding 8/8/16/16、clearance 8px，过程组 body 与 InputBar `.scroll` padding 仍 0px，embedded 侧边对话滚动区仍为 24px；手机竖屏最终回复操作栏（320 / 360 / 390 / 430 / 700 / 767px）整行居中、行宽与正文列同宽、行高 28px、操作组中心偏移 0、无横向溢出，320–430px 的 16 项换行压力夹具分别折成 3 / 2 / 2 / 2 行且每行中心偏移 0、行高增长，700 / 767px 单行；细指针 390px 窄窗、768px 触屏边界、横屏手机 430 / 700 / 767px 与桌面 1200 / 1600px 的操作栏保持上游左对齐（`margin-left:-6px`、`.endInfo` 左距 8px、行高 28px），用户消息操作栏保持 `normal / nowrap / 0px`；触屏竖屏 768px 仍为锁定档 601 / 633px 且 padding 32、clearance 16px，横屏手机 430 / 700 / 767px 交回上游（359 / 629 / 680px，输入卡 391 / 661 / 712px）；以及参考态探针 1px、右栏占轨与窄视口探针 0px、面板限高与 `z-index`，1023 / 800 / 768 / 767 / 700 面板开关显示、1024 起隐藏、767 与 700 的 forge 芯片隐藏、1600 下两者保持桌面态；手机竖屏轮次按钮通过 InputBar `conversation.input.right` 槽位宿主（`display:contents`）横排在权限 / 计划与模型之间：320 / 360px 命中行内容宽 ≤345px 容器查询为 22px / 间距 4px（320px 行高 88px 换两行、360px 行高 44px 单行），390 / 430px 为 24px / 间距 10px 单行，按钮圆角 6px、图标 16px、三按钮总宽 74 / 92px，按钮根 `static`、stack `row` / `transform:none`，轨道整条隐藏；四档模型选择器均 compact 宽 46px，无重叠、无横向溢出，DOM 顺序在权限 / 计划之后、模型之前；700 / 767px 仍为 24px / 10px 单行且模型不折叠；空宿主在桌面 1200 / 1600px、细指针 700px、触屏 768px 边界与横屏 700px 下 `display:contents`、移除前后输入栏行宽不变且不出现按钮；横屏 700 / 767px 与平板 800px 粗指针档仍走 ChatView 浮动层：轨道隐藏、按钮根 `sticky`、stack 绝对定位竖排（gap 10px），700px 横屏 left 4px、767px 横屏 left 8px、800px 平板 left 14px，top 386px、按钮 24×24 / 图标 16px / 圆角 6px；找不到 DSH / Chrome 时跳过，`DSH_CSS_STRICT=1` 时跳过即失败。
- 手工：两栏与文件列表拖不动；宽窗口左栏常开且没有「收起侧边栏」按钮、`⌘⌥B` 无反应；窄窗口（<1024）左栏自动收起后能再展开，768–1024 的图标轨道与 <768 的抽屉展开后都能再用按钮 / 遮罩 / Esc 收起；≥1024 时会话面板常开、高度不随输入框变化，缩到 768–1023 时随左栏一起让位、正文铺满，缩到 <768 时：手机竖屏（<768、竖屏、粗指针）消息列与输入卡放宽到左右各 8px（390px 视口 + 5px 滚动条下均为 367px），横屏手机与细指针窄窗仍按上游留白（390px 视口下消息列 319px、输入卡 351px），宽度把手不被插件隐藏、按上游窄空档算式为 0 宽，放回 ≥1024 又自动停靠、宽度把手隐藏；窄窗口与手机（<1024）下已开始的会话标题栏出现面板开关，点开是浮层、再点关闭，`pinned` 偏好不被改写（窗口放回 ≥1024 后仍常驻停靠）；手机宽度（≤767）下开始页不出现「新建工作树」与「团队协作」芯片；手机竖屏下三枚轮次按钮位于输入栏权限 / 计划与模型之间横排（320px 换行、360px 缩为 22px 仍单行、390 / 430px 24px 单行），不再贴左；横屏手机与平板粗指针档仍竖排在左侧空档。手机竖屏下最终回复操作栏的复制 / 赞 / 踩 / 朗读 / 分支与时间标签整行居中、换行也居中；横屏手机、细指针窄窗与桌面仍左对齐。

## 进一步探索

- [DSH 插件需求族与作用边界](plugin-scope.md) —— 一个插件一个需求族的判定规则。
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 插件 `<style>` 与上游模块样式的注入顺序、特异性与令牌。
- [dsh-unified-font-sizes](dsh-unified-font-sizes.md) —— 同一批 UI 补丁里的字号部分。
- [dsh-global-keyboard-shortcuts](dsh-global-keyboard-shortcuts.md) —— 快捷键接管；左栏开关的官方绑定已由本包清空。
