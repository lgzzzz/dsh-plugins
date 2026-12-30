# dsh-unified-font-sizes：统一界面字号 14px（轨迹页 13px）

> **概述**：这个插件把 Web UI 里分散在几十个 CSS Module 的字号统一到 14px：右栏预览 / 文档 / 计划、对话卡片（含重试状态行、失败卡片与输出上限提示）、触发条、后台任务区、子智能体会话树、过程组成员区、改动文件卡片、侧栏时间戳、命令结果行、授权卡小字与会话面板整棵子树，以及 forge 的「本地变更」「变更请求」两页。应用设置里的「字号大小」固定为 14px 且不可修改：宿主半部持续把 `ui-theme.fontSize` 回写为 14px，浏览器半部禁用设置页该行的增大 / 减小箭头（行保持显示）；代码字号、终端字号与字体设置不受影响。轨迹视图（事件账本表格 / 时间轴 / 工具栏）按用户指定固定为 13px，不跟随应用字号，事件列左侧的两个徽标（「第 N 轮」与种类标签「用户 / 工具 / 助手」）也含在内。除字号外，本插件只额外动轨迹页事件列的三处布局（列宽、单元格左内边距、轮次标签行高）来让两个放大的徽标互不重叠，并把失败诊断块的小号代码字体令牌从上游 11px / 16px 提到 14px / 19px 代码字体族（否则 14px 字会挤在 16px 行高里）；其余区域只改 `font-size`，行高、字重、字体族与颜色保持上游。

-----

## 作用范围与边界

| 区域 | 锚点 / 做法 |
|---|---|
| 右栏预览与文档 | `[data-textpreview-body]`、`[data-document-markdown]`、`[data-plan-preview]`、`[data-plan-card]`；代码块令牌与表格字号一并跟随 14px |
| 对话卡片 | `[data-chat-flow-kind]`、`[data-tool]`、`[data-sample]`、`[data-changed-files="true"]`、`[data-step-process-content]`、`[data-slot="conversation.chat.commandview"]` |
| 重试状态行与失败卡片 | `[data-chat-flow-kind="model-retry"]`、`[data-chat-flow-kind="turn-error"]`、`[data-chat-flow-kind="turn-max-tokens"]` 自身与整棵子树：重试标题 / 进度 / 展开后的重试详情 / 详情按钮，以及失败卡片与输出上限提示的标题 / 消息 / 「详情」开关 / 诊断块（TIMEOUT / Request timed out…）；诊断块经流项根上的 `--dsw-font-markdown-code-block-small` 覆盖为 14px / 19px 代码字体族（上游 11px / 16px），grouped 与 ungrouped 两种重试形态都在同一个流项根下 |
| 会话面板 | `[data-session-panel]` 自身与整棵子树、面板行详情 `[data-session-panel-details]` |
| 其它零散区域 | `[data-session-panel-activities="background-jobs"]`、`[role="tree"][aria-label="子智能体会话"]`、`[data-turn-trigger]`、`[data-approval-key]`、`[class*="_time"]` |
| 轨迹视图 | `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` 自身与整棵子树：工具栏、时间轴刻度、轮次 / 分组标题、账本表头与单元格、代码片段、详情标题，以及事件列左侧的「第 N 轮」轮次标签与种类标签，统一 **13px（固定值，不跟随应用字号）**；事件列宽与单元格左内边距同步加宽（见下） |
| forge 两页 | `[data-forge-changes]` / `[data-forge-panel]` 自身与整棵子树（`font-14.ts`） |
| 应用设置的字号 | 设置页「通用设置」→「字号大小」行（`ui-theme` 注册在 `settings.general.item` 槽里的 `font-size` 项）：宿主持续把 `ui-theme.fontSize` 回写为 14px，浏览器半部禁用该行的增大 / 减小箭头（`data-dsh-font-size-settings-locked`、变暗、点击兜底），行保持显示；代码字号、终端字号与字体设置照常可改（见「设置锁定」） |

**边界**：轨迹视图的锚点是 `conversation.view` 槽的列表项行根——`[data-slot-item]` 与提供方包名 `data-plugin="@deepseek-ai/dsh-client-ui-trajectory"` 由槽位渲染器输出，行根与出口都是 `display: contents`，只在轨迹视图为当前选中项时挂载（轨迹包以 id `trajectory` 注册）。0.4.0 起视图根不再输出 `data-conversation-composer-overlay`（该标记已移除），规则不依赖它。轮次标签与种类标签现在同一条中心线（垂直居中）；水平方向轮次标签在「事件列左缘 ↔ 种类标签左缘」之间左右等距居中（区间宽档 78px、窄档 58px），留白随轮次位数变窄（按「轮次最多 999 轮」算，中文一位 9.25px、两位 5.35px、三位 2px）。14px 规则引用主题的 `--dsh-content-font-size`（默认 14px；应用设置里的「字号大小」已由本插件锁在 14px，见「设置锁定（字号固定 14px）」）；侧栏时间戳与轨迹视图固定 13px、不跟随。上游模块样式与插件 `<style>` 的挂载顺序不归插件掌握，因此规则一律带 `!important`，并在契约里用 `forbid` 钉住「上游也开始用 `!important` 钉字号」这类会翻盘的退化——真发生时校验失败，需要重新核对特异性。portal 到 `document.body` 的浮层（右键菜单、tooltip）不在作用域内。轨迹页的时间轴是密集图表：刻度从上游 10px 提到 13px 后会变宽、按上游的截断规则显示；表格行高、行数与滚动不变，长文本照旧省略号截断。

**轨迹页的两个徽标与事件列**：「第 N 轮」是压在事件列左上角的覆盖层小标签（上游 8px/10px、`max-width: 64px`），种类标签「用户 / 助手 / 工具」是贴右缘的窄徽标（上游 10px、`max-width: 72px`），两者共用同一条事件列。13px 后最宽分别到 74px（64 + 左右 padding 5）与 84px（72 + 左右 padding 5 + 1px 边框），上游按 8px/10px 留的 84px（中文）/ 122px 事件列装不下，必然互相压盖；轮次标签的 13px 字形也会顶出原本 12px 的底色。插件因此同时改这几处：

| 改动 | 值 | 依据 |
|---|---|---|
| 轮次标签行高与垂直位置 | 行高 10px → 16px（底色 12px → 18px）；`top: 0` → `top: 50%` + `translateY(-50%)` | 13px 字形落回自己的底色；上游把轮次标签钉在行顶、种类标签却在行内居中，13px 后两者中心线差 5.5px，居中后共线（行高 30px、标签 18px，上下各 6px） |
| 轮次标签水平位置 | `left: 0` + `right: calc(100% - 78px)`（窄档 58px）+ 左右 `margin: auto`，宽度 `max-content` | 绝对定位的 left / width / right 都非 auto 时，两个 auto margin 取相等值（CSS 2.1 §10.3.7），于是徽标在「事件列左缘 ↔ 种类标签左缘」之间左右等距居中；区间右端取种类标签左缘，是因为它贴左内边距、位置固定 |
| 宽档事件列（容器 >620px） | 中文 135px = 78 + 53 + 4；其它语言 166px = 78 + 84 + 4 | 种类标签从内容盒左缘起排（不再像上游那样右对齐）；78px 区间 = 最宽 chip 74px（「第 999 轮」）+ 两侧各 2px 最小留白，列宽 = 78 + 最宽种类标签 + 4 |
| 窄档事件列（容器 ≤620px） | 82px = 58 + 20 + 4 | 上游此时显示 `#N` + 19px 图标，58px 区间让 `#N` 在左缘与图标之间居中（`#1` 两侧 16.2px、`#999` 8.3px、`#9999` 4.5px） |

实测左右留白（事件列左缘到徽标左缘 = 徽标右缘到种类标签左缘）：中文一位轮次 9.25px、两位 5.35px、三位 2px；其它语言一位 10.5px、三位 2.7px（英文 `Turn 123` 的 chip 72.6px）。标签右缘到内容列左缘的空白：中文典型 14px、最宽三字标签行 0.6px。窄档 `#1` 两侧 16.2px、`#999` 8.3px、`#9999` 4.5px（窄档区间只有 58px，比宽档紧）。**为什么把种类标签改成左对齐**：一是居中区间的右端要固定 —— 上游右对齐时左缘随标签宽度漂移（用户 96.1px、上下文 82.6px），「居中」的目标就不稳；二是右对齐时短标签会把间距拉到 30px 以上、长标签只剩 8px，同一个视图里间距随种类漂移。两档以 620px 为界与上游容器查询互补：容器查询不带名字，读到的是上游 `tablePane` 这个查询容器，与上游自己那条 `(width<=620px)` 同一个，不受容器名构建哈希影响。**代价**是内容列变窄：中文 −51px、其它语言 −44px（事件列 84→135、122→166；1313px 宽的表格实测内容列 1229 → 1178px），表格行高与行数不变。上游改断点、两个宽度上限（`turnLabelFull` 64px / `kindTagLabel` 72px）、徽标尺寸或事件列类名时，由 `trajectory-container-breakpoint`、`turn-label-width-cap`、`kind-tag-width-cap`、`compact-kind-slot`、`compact-turn-label-cap`、`event-column-class`、`kind-slot-class` 与既有的三条徽标契约在构建后报失效。

## 设置锁定（字号固定 14px）

应用设置里的「字号大小」固定为 14px 且不可修改：宿主半部（`settings-lock.ts`）持续把 `ui-theme.fontSize` 写回 14px，浏览器半部（`src/settings-lock-ui.ts`）禁用设置页里这一行的增大 / 减小箭头。行保持显示；只锁正文 / 内容字号（`--dsh-content-font-size`），`codeFontSize`、`terminalFontSize`、字体与外观等其它设置照常可改。两处互为兜底：控件禁用落空时宿主仍会把值改回去；宿主回写暂时没生效时控件仍不可操作，直到插件停用。

### 宿主回写（`settings-lock.ts`）

在 `ctx.inject(['settings'], ...)` 的 scope 上安装，随插件 fiber 卸载；没有 `settings` 服务时 `ctx.inject` 不回调，插件照常运行（只剩浏览器半部）。

- **触发**：初始检查延迟到当前任务之后（`setTimeout(..., 0)`，等 Loader 稳定）；之后监听 `settings/document-updated`，只处理命名空间 `ui-theme` 的事件。事件到达时重置本次触发的重试预算与告警状态，再以 **25ms**（`EVENT_DEBOUNCE_MS`）去抖合并；写入与写后验证期间到达的事件是本次写入的自触发，忽略。
- **HMR 上下文与调度**：`settings/document-updated` 在 config-editor 的 HMR 事务（`dsh-hmr` 的 `AsyncLocalStorage`）里同步触发，`setTimeout` 回调会继承该事务上下文；直接在里面写设置会被 `hmr.runExclusive` 以 `HMR transactions cannot be nested` 拒绝。因此模块首次求值（正常启动、事务上下文外）时用 `AsyncLocalStorage.snapshot()` 捕获干净 async context，挂到 `globalThis` 的 `__dshUnifiedFontSizesRootContext`（`ROOT_CONTEXT_KEY`），HMR 热加载重新求值时复用这份 snapshot、不把事务上下文带进来。所有会触发 `settings.update` 的定时器回调（初始 `schedule(0)`、事件触发的 25ms 去抖、冲突重试的 50ms 退避与写入期间并发改写的 25ms 重试）都在该干净上下文里执行，`run` / `pass` 的 await 链随之保持干净。
- **检查与写入**：`settings.describe()` 找 `ui-theme` 描述符；描述符暂时不存在时静默等待后续事件。`fontSize` 缺失或不等于 14 才写：`settings.update('ui-theme', { fontSize: 14 }, descriptor.revision)` 是字段级 merge，只提交 `fontSize`，保留 `codeFontSize` / `terminalFontSize` / `preference` / 字体等其它字段。同一时间只有一个在途检查 / 写，期间到达的请求合并成一次补跑。
- **冲突重试**：`settings.update` 抛 `SETTINGS_CONFLICT`（或消息含 revision / stale / conflict / 过期）时，重新 `describe()` 取最新 revision 再试；每次触发最多重试 **3 次**（`MAX_RETRIES`，不含首次写入），按 **50ms**（`RETRY_BACKOFF_MS`）退避；预算用尽后告警一次并停止，等待下一次事件。
- **写后验证**：写完再 `describe()`。`fontSize` 已是 14 则清除 `stalledRevision`、重置重试预算；仍是写入前那份（写入没生效：上游拒收 / 归一化 / 读延迟）时，把当前 revision 记为 `stalledRevision` 并告警一次，同一个 revision 上的后续事件不再重复写；写入期间 `fontSize` 被其它入口（另一标签页、配置重载）改成别的值时，在本次触发的预算内按 25ms 退避重试，预算用尽同样记 `stalledRevision` 并告警一次。
- **其它失败**：读取描述符失败或写入失败（非冲突）都告警一次并停止回写，等待下一次事件；写后验证的读取失败静默结束；异常全部收敛，不向外抛。
- **卸载**：取消定时器、解绑事件、置 `disposed` 后不再写；**不恢复旧值**。

### 设置页禁用（`src/settings-lock-ui.ts`）

只禁用字号行的增大 / 减小箭头，**不隐藏行**。定位只依赖结构，不依赖本地化文案或 CSS Module 的哈希类名：

1. 通用设置槽容器 `[data-slot="settings.general.item"]` 的直接子元素 `[data-slot-item]`；
2. 其中 `data-plugin` 为 `@deepseek-ai/dsh-client-ui-theme`（兼容短名 `dsh-client-ui-theme`）的项；
3. 带 `button[aria-expanded]` 的项必须恰好 1 个（字号行；外观行没有，代码 / 终端字号行也没有展开按钮）；
4. 展开按钮恰好 1 个，且其父元素（control）内恰好 **3 个** `button`：2 个箭头 + 展开按钮；其余 2 个就是字号行的箭头。

命中后的行为：

- 禁用 2 个箭头（`disabled` property + attribute）并写 `data-dsh-font-size-settings-locked` 标记；注入样式把锁定按钮的 `cursor` 设为 `default`、不透明度降到 0.55。
- 持续同步：`MutationObserver` 观察整棵文档（子节点、子树、属性；属性过滤 `disabled` / `aria-expanded` / `data-slot` / `data-plugin` / `data-slot-item` 与锁标记），约 **16ms**（`SYNC_DELAY_MS`）合并后重跑同步；初始同步立即锁定已打开的设置页。
- `document` 捕获阶段的 `click` 命中箭头时 `preventDefault` + `stopPropagation`，作为 React 重渲染间隙的兜底。
- 每次同步都确保命中箭头的 `disabled` 与标记仍在（React 重渲染会重置属性）；不再命中的箭头恢复可编辑并停止跟踪。
- 停用插件：断开观察、清定时器、移除监听与样式，对仍连接的已标记箭头移除 `disabled` 与标记 → 恢复可编辑。

### 失效边界

| 上游变化 | 后果 |
|---|---|
| 通用设置槽键 / 不再声明为 list / 槽项不再带 `data-slot-item` 或 `data-plugin` | 结构定位落空，字号箭头不再被禁用；宿主回写仍生效，设置页调完立刻弹回 14px |
| `ui-theme` 的 `font-size` 行注册 id、模块 id 或 `button[aria-expanded]` 展开按钮变化、展开按钮移到别的行 | 找不到字号行或带展开按钮的项不唯一，箭头不再被禁用（宿主回写仍生效）；展开按钮移到代码 / 终端字号行时可能锁错行 |
| 展开按钮父元素里的 `button` 数不再是 3（箭头数量 / 位置变化） | 该项被跳过，箭头不再被禁用；宿主回写仍生效 |
| `ui-theme` 命名空间、`fontSize` 字段、schema、默认值 / 范围变化 | 宿主写回落到不存在的字段或被 schema 拒绝 / 归一化，锁定失效并告警一次；默认值 / 范围变化时还要核对是否仍锁 14 |
| `settings/document-updated` 改名 | 宿主只在启动时回写一次，设置页 / 其它标签页 / 配置重载改成别的值后不再被改回 14px |
| `settings.update` 的签名或 merge 语义变化、`SETTINGS_CONFLICT` 改名 | 只提交 `fontSize` 的合并写 / 冲突重试需重写；merge 语义变了可能清空同命名空间的其它设置 |

对应 18 条 `settings-lock-*` 契约见下一节。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主入口：调用 `installSettingsLock(ctx)`，把 `ui-theme.fontSize` 锁在 14px |
| `settings-lock.ts` | 宿主设置锁：`settings.describe` / `settings/document-updated` / `settings.update` 合并回写 14px（去抖、单在途、冲突重试、写后验证与清理，不恢复旧值） |
| `src/css-typography.ts` | 全部字号规则（根 + 全部后代、`!important`），含重试状态行 / 失败卡片 / 输出上限提示的 14px 与诊断块令牌，轨迹页公共锚点 `TRAJECTORY_VIEW_ANCHOR`，以及轨迹页事件列宽 / 左内边距 / 轮次标签行高三处轨道改动 |
| `src/font-14.ts` | forge「本地变更」「变更请求」两页的 14px 覆盖与生效标记 |
| `src/settings-lock-ui.ts` | 设置页禁用：按结构找到「字号大小」行，禁用增大 / 减小箭头并注入变暗样式；卸载恢复 |
| `src/client.ts` | 浏览器入口：两条样式表与设置页箭头禁用都挂上，卸载时各自移除 / 清理 |
| `test/css-typography.test.mjs` | 字号规则单元测试（见「验证」） |
| `test/settings-lock.test.mjs` | 宿主设置锁单元测试（见「验证」） |
| `test/settings-lock-ui.test.mjs`（配 `test/dom-helpers.mjs`） | 设置页箭头禁用单元测试与最小假 DOM（见「验证」） |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-unified-font-sizes/css-contract.json)（86 条）：锚点属性、`role` / `aria-label` 的中英文文案、CSS 令牌、槽位键、重试 / 失败 / 上限提示三个流项 kind 与 ChatNodeSeat 绑定、重试标题 / 进度 / 详情与失败卡片行的次要字号令牌、失败诊断的小号代码字体令牌、轨迹视图列表项行根与视图注册、反向 `!important` 契约，轨迹页轨道算式依赖的容器断点、两个宽度上限与三个类名片段，以及设置锁定的 18 条 `settings-lock-*` 契约（`ui-theme` 命名空间与 `fontSize` 字段 / 默认值 / schema、`settings/document-updated`、`settings.update` 的签名 / merge / 冲突码、`settings.general.item` 槽与 `font-size` 行注册、`data-slot-item` / `data-plugin` 槽项锚点、`button[aria-expanded]` 展开按钮与两枚箭头结构）。构建后由 `pnpm check:css` 逐条校验。

## 验证

- 单元：`css-typography.test.mjs` 断言覆盖锚点齐全、重试状态行 / 失败卡片 / 输出上限提示三种 flow kind 的根 + 子树统一 `var(--dsh-content-font-size, 14px) !important` 且失败诊断令牌为 14px / 19px 代码字体族（不沿用上游 16px 行高、不碰图标 / 颜色 / 布局与大代码块令牌）、轨迹页锚点为槽位行根 `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` 且不再依赖已移除的 `data-conversation-composer-overlay`、轨迹页两个徽标不再被排除在 13px 之外、两档轨道数值（82 / 58、166 / 135、`width: auto`、78）与轮次标签行高 / 区间居中（left 0 + right calc + 左右 auto margin）都在，且不越界改其它布局；`font-14` 的安装 / 卸载标记由旧包测试沿用（随本包迁移）。
- 设置锁定单元：`settings-lock.test.mjs` 用假 settings 覆盖 `needsForcedWrite`、初始回写、`settings/document-updated` 触发、只合并 `fontSize`（保留 `preference` / 字体 / 其它字段）、冲突重试、自触发不循环、卸载停止，以及与同命名空间另一把锁（代码字号）并存收敛；H12 / H12b / H12c 用假 `AsyncLocalStorage` 事务模拟 HMR（事务里触发事件、事务里安装锁、`import()` 重新求值模拟热加载），断言 `settings.update` 时 `als.getStore()` 为 `undefined` 且回写成功、其它字段保留。`settings-lock-ui.test.mjs` 用假 DOM 覆盖结构定位、只锁字号行（外观、代码与终端字号行不动）、`disabled` + `data-dsh-font-size-settings-locked` 标记、点击兜底、重渲染重贴与卸载恢复。在包目录里用 `node test/run-all.mjs` 跑。
- 浏览器级联：`dsh-lock-layout/test/cascade.test.mjs` 会把四包样式合成一份，用上游真实 Markdown / 工具行 / 轨道 / 右栏 / 面板规则验证 14px、KB 后缀隐藏等计算值。
- 手工：右栏预览、计划卡片、后台任务、会话面板、授权卡、命令结果行、变更两页均为 14px；对话里的重试状态行（含展开详情）、失败卡片（含诊断块）与输出上限提示均为 14px；轨迹页（工具栏 / 时间轴刻度 / 轮次与分组标题 / 账本表头与单元格 / 代码片段 / 详情标题 / 「第 N 轮」与种类标签）统一 13px，轮次标签底色高 18px、字形不溢出、与种类标签同一条中心线，两个徽标在宽档与窄档都不重叠，表格不出现横向滚动；改动文件卡片的 KB 后缀消失而 +/− 统计保留。
- 手工（设置锁定）：打开设置页「通用设置」，「字号大小」行仍显示，增大 / 减小箭头变暗不可点、点击无效；在配置文件或另一标签页把 `ui-theme.fontSize` 改成别的值会被写回 14，`codeFontSize` / `terminalFontSize` / 字体等其它字段不变；代码字号、终端字号行照常可改；停用插件后箭头恢复可编辑。

## 进一步探索

- [DSH 插件需求族与作用边界](plugin-scope.md)
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 为什么平局要靠特异性或 `!important`。
- [dsh-lock-layout](dsh-lock-layout.md) —— 同一批补丁里与字号同时调整的布局。
