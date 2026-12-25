# dsh-turn-process-display-control：轮次过程展开控制

> **概述**：这个插件把已结束轮次的中间过程锁定为展开：向 per-session Chat store 预写「展开」记录，新消息到达或回答结束后，上游的自动折叠不再收这一轮；锁定后标题右侧的展开箭头隐藏，标题保留为「已完成，用时 …」的标签。`⌘⌥.` / `Ctrl+Alt+.` 一次收掉当前会话里已展开的轮次过程（带锁的除外）与过程组标题，外层都收完后收单步详情，把仍在平铺的明细封口成历史轮次的组头形态，并按阅读线补偿滚动位置，折叠后阅读位置不跳。运行中仍在流式输出的最后一个过程组也封口：更早、非流式的成员冻结（组头收起时隐藏），仍在流式输出的活跃成员与新追加的输出继续显示在组头之后，组头在组仍流式期间显示静态摘要。过程组展开体平铺（取消内层限高滚动口）也由本插件挂载；同一份折叠实现以客户端服务 `turnProcessDisplayControl` 暴露给其它插件（手机端轮次按钮的「折叠中间步骤」直接调用它）。宿主半部另把 `ui-chat` 的三项工作步骤设置持续回写为固定值，浏览器半部禁用设置页里这三行的下拉按钮（行保持显示）。

-----

## 作用范围与边界

插件的浏览器半部负责锁定、折叠与封口、平铺和设置页控件，宿主半部负责配置层回写。锁定与折叠共用同一份作用域判定和同一个锁标记（[`src/anchors.ts`](../dsh-turn-process-display-control/src/anchors.ts)）。

| 环节 | 做法 |
|---|---|
| 锁定：写记录 | 从标题的 fiber 读 `turnProcess`（`{ spec, setOpen }`）或祖先的 `actions.setTurnProcessOpen`，写入 `{ turn, answerStep, collapsed: false }`；`setOpen` 在 `alwaysOpen` 时是 no-op，故优先走 store 动作 |
| 锁定：打标记 | 成功后给标题写 `data-turn-process-locked`（值为本实例 id，卸载时只撤自己加的锁） |
| 锁定：锁后表现 | 样式关掉指针交互与 hover、隐藏展开箭头；document 捕获阶段的 `click` 只拦截可信事件 |
| 锁定：作用域 | 主会话 `[data-slot="main.conversation"]` 内的 `[data-conversation-scroll]`；槽位标记缺席且全文档只有一个滚动口时才使用它，不锁右栏会话 |
| 锁定：失败收敛 | fiber 找不到、写入口缺席或抛错、标题折叠后重试耗尽 → 不锁、移除标记、保留可交互；同一代（会话 / 轮次 / `answerStep`）折叠后最多再写 3 次（`MAX_ATTEMPTS`）；连续 30 轮同步（`WATCHDOG_ROUNDS`）「有可折标题却没锁住」时告警一次 |
| 折叠键 | `⌘⌥.` / `Ctrl+Alt+.` 固定行 `dsh-turn-process-collapse.collapse-steps`：一次收掉当前会话已展开的轮次过程（带锁的除外）与过程组标题，外层都收完后收单步详情；落在终端 `.xterm` 内时由 window 捕获阶段接管，同样生效 |
| 折叠：目标会话 | 按键落点所在会话：主视图，或右栏里的子智能体会话页 / 浮窗页；按 `data-conversation-content` / `data-sidebar-right-session` / dockkit pane 判定 |
| 折叠：折叠顺序 | 先收过程组标题，再收单步详情；轮次过程整块在已结束时随组头收起 |
| 折叠：锁定轮次 | 标题带 `data-turn-process-locked` 时跳过，只做封口 |
| 折叠：运行中回合 | 所有已结束的平铺组都封口；最后一个仍在流式输出的组只在存在更早、非流式且尚未冻结的成员（`freezableMembers(content).length > 0`）时才收成 tail 组头：组体保持可见，只冻结这些更早的非流式成员，最后一个成员与仍在流式输出的活跃成员保持可见，新追加的输出接在组头之后；没有这样的成员时不封口、不显示组头，保持平铺（见「流式组封口」） |
| 折叠：封口 | 所有仍平铺的已结束组改成历史轮次的组头形态：多轮同时平铺时一次收完；上游已折起的轮次跳过。普通封口隐藏成员、保留组头；流式组只在存在更早、非流式且尚未冻结的成员时按 tail 规则封口：更早的非流式成员冻结，组头收起时只隐藏这些冻结成员，活跃成员与新输出继续显示；没有可冻结旧成员的流式组跳过、保持平铺 |
| 折叠：阅读线 | 折叠前后按锚点行补偿 `scrollTop`，跟随尾部时不补偿 |
| 折叠：跨插件能力 | 客户端服务 `turnProcessDisplayControl`（`collapse(target?)`）：按目标元素所在会话执行上面整套折叠，返回折了几个；服务随插件 fiber 注册 / 注销，未启用时名字不存在 |
| 平铺 | `[data-step-process] > [data-step-process-body]` 取消内层 `max-height: min(400px, 50vh)`、`overflow-y: auto` 与 `scrollbar-gutter: stable`，展开体整段平铺；对详细 / 标准 / 简洁模式的所有分组生效，已处于 expandedBody 的组幂等 |

**已知边界**：上游把某轮标成不可折（穿插输入 / 无过程内容）时属于正常渲染分支，锁定器静默跳过；这一轮由本插件的封口收成组头形态，折叠键仍然可用。锁标记是锁定器与折叠桥之间唯一的约定，定义在 [`src/anchors.ts`](../dsh-turn-process-display-control/src/anchors.ts)，改名会同时改两处。记录是内存态，刷新即清。上游动画进行中不叠加二次滚动；找不到聊天行 / 轮次归属时折叠仍生效、补偿退化为 no-op。固定行 id 是 `dsh-turn-process-collapse.collapse-steps`（沿用旧折叠插件的 id：用户已有的按键覆盖按这个 id 记录），在终端里也生效（window 捕获阶段）。

## 过程组展开体平铺

这条呈现规则由本插件的 [`src/flatten.ts`](../dsh-turn-process-display-control/src/flatten.ts) 承接，不在 [`dsh-conversation-reading-aids`](dsh-conversation-reading-aids.md) 的规则表里。

- 规则：`[data-step-process] > [data-step-process-body] { max-height: none; overflow: visible; scrollbar-gutter: auto; }`，由浏览器入口在 `ctx.effect` 里安装，卸载时移除对应的 `<style>`。
- 特异性 `(0,2,0)` 高于上游 `.…_body` 的 `(0,1,0)`，不需要 `!important`。上游 DOM 没有把「工作步骤展示」模式写成属性（`transcriptView` 只存在于设置数据），所以规则不区分模式；已经处于 `expandedBody` 状态的组本来就没有限高，规则幂等。展开 / 收起动画期间上游 inline `overflow` / `height` 优先，本规则不干扰。
- 限高去掉后 body 不再垂直溢出，上游 `useProcessScroll` 的 `ResizeObserver` 会把 `edges` 归零，`fadeTop` / `fadeBottom` 不再挂上。工具详情卡、命令输出、代码块等其它内层滚动口不在本规则范围内。
- 锚点 `step-process-root` / `step-process-body` 登记在 [`css-contract.json`](../dsh-turn-process-display-control/css-contract.json) 里（同时供折叠与封口使用）；上游改名时规则静默落空，由这两条契约在构建后报失效。

## 流式组封口（tail / frozen）

运行中的轮次还没有 `[data-turn-process]` 标题、过程组全部平铺。按键把该轮所有已结束的平铺组封口；最后一个仍在流式输出的组（组头里有 `data-shimmer` 的那一组）只在存在更早、非流式且尚未冻结的成员（`freezableMembers(content).length > 0`）时才按 tail 规则封口：只把更早、已不在流式输出的成员当作旧内容冻结，活跃成员与新输出继续显示在组头之后；没有这样的成员时整组保持平铺、不显示组头（避免点开后为空的组头）。

- **标记**：未封口且可封口的平铺组（非流式组，或存在可冻结旧成员的流式组）写 `data-dsh-collapse-sealed`；其中仍流式且处于平铺态的组再写 `data-dsh-collapse-tail`（都在组根）。组头容器的 `hidden` 被移除、组头显示。封口时 `[data-step-process-content]` 的直接子成员中，**除最后一个成员、以及自身或子树带 `STREAMING_MEMBER_SELECTOR`（`[data-streaming]`、`[data-running]`、`[data-state="running"]`、`[data-state="preparing"]`）的流式成员之外**的更早成员写 `data-dsh-collapse-frozen`。
- **无可冻结成员的流式组**：只有当前流式成员、全部成员带流式标记、或只有最后成员时 `freezableMembers` 为空——不进候选，不写 `data-dsh-collapse-sealed` / `data-dsh-collapse-tail`，不移组头 `hidden`，不设静态标题，保持平铺；`sealGroups` 直接调用同样跳过。同会话其它已结束的平铺组照常封口；没有其它工作时快捷键不消费。
- **CSS**：`SEAL_CSS` 共 **7 段**。前 3 段是普通封口（隐藏组体、组头展开时放回组体、组头容器被重新写回 `hidden` 时仍显示）；第 4、5 段只在 `平铺 + sealed + tail + 组头里仍有 [data-shimmer]` 时命中：tail 组体保持可见；组头 `aria-expanded="false"` 时只隐藏冻结的旧成员（`[data-dsh-collapse-frozen]`）。最后一个成员、仍在流式输出的成员与之后新追加的成员（无冻结标记）继续显示在组头之后。组头展开时不命中冻结隐藏规则，可回看旧成员。第 6、7 段同样要求 `sealed + tail + shimmer`，供静态标题使用（见下节）。
- **组结束**：`data-shimmer` 消失后 tail 规则自动不再命中，回到普通封口（组体隐藏，组头展开则显示）；不需要观察器。`sealGroups` 对不再流式的组顺手移除静态标题属性。
- **重复按键**：已封口的 tail 组只有在带 `data-dsh-collapse-tail`、仍流式、平铺，且 `freezableMembers`（排除最后成员与流式成员）里还有尚未冻结的更早成员时才回到候选。再次按键会冻结这些成员——例如之前仍在流式输出、现在已结束的成员变成可冻结；最后一个成员永远不冻结。没有可冻结成员时该按键不消费。
- **降级**：流式组缺 `[data-step-process-content]` 时跳过整组（不写封口 / tail 标记、不冻结），不吞流式输出；已封口的 tail 组也因缺组内容不再成为候选。没有 `data-shimmer` 的组按普通封口（不写 tail、不冻结）。新出现的过程组不自动折叠——没有监听新组的观察器，需要再按一次键。`:has()` 不支持时跳过封口并告警一次。

## 静态组头标题（group-title）

组仍流式期间，tail 组的组头不显示上游动态标题（「正在…」之类），改显示一份静态摘要；摘要由 [`src/group-title.ts`](../dsh-turn-process-display-control/src/group-title.ts) 从 uiConversation 的分组快照取数生成，由 `collapse-seal.ts` 写在组头 `[data-process-activity]` 按钮的 `data-dsh-collapse-static-title` 属性上。动态状态由仍可见的活跃成员自己的行内标题显示。静态标题只在流式组真正按 tail 封口时写入；没有可冻结成员而保持平铺的流式组不设该属性。

- **provider 接线**：`src/client.ts` 在 `ctx.inject(['locale', 'uiConversation'], ...)` 的 scope 里用 `createGroupTitleProvider(uiConversation, locale.bind('chat'))` 创建 provider 并设置；卸载时置 `null`。provider 按组根读 `data-chat-group-key` 与会话 id（最近的 `[data-conversation-session]` 祖先），经 `uiConversation.binding(sessionId).snapshot.getSnapshot().views.grouped('chat').groupSource(groupKey).getSnapshot().data.summary.counts` 取数。
- **文案**：复刻上游 `processTitle(summary, t)`——取 counts 前 3 项，映射到 `message.stepProcess.done.<kind>`；空则 `message.stepProcess.done.thinking`；两项时第二项首字母小写、两项都以 `message.stepProcess.sharedPrefix` 开头时第二项去掉该前缀再小写，用 `message.stepProcess.joinTwo` 拼接；三项用 `message.stepProcess.comma` 拼接（第二项起首字母小写）；counts 多于 3 项时套 `message.stepProcess.more`。
- **CSS 与生效条件**：第 6 段隐藏组头按钮里除第一个子元素外的上游动态标题文本（保留第一个 leading 节点：图标 / 箭头），第 7 段用 `::after { content: attr(data-dsh-collapse-static-title); … ellipsis; nowrap }` 显示静态标题。两段都要求 `平铺 + sealed + tail + 组头里仍有 [data-shimmer]`，且按钮带 `data-dsh-collapse-static-title`。`data-shimmer` 消失后两段不再命中，上游自己渲染静态标题。
- **counts 口径**：`summary.counts` 保留上游整组统计口径（可能包含仍在输出的活跃工具类别），不裁剪、不重算；provider 只把同一份摘要映射成静态文案。
- **降级**：provider 未注入或返回 `null`、抛错，或 `data-chat-group-key` / 会话根缺失、`groupSource` / `counts` 不可用时，不设静态标题属性（已有的移除），保留上游动态标题，不阻断封口与冻结。每次流式封口 / 重复按键刷新属性；`clearSeals` 清理作用域内所有该属性。

## 工作步骤设置强制锁定

浏览器半部的锁定、折叠与平铺依赖 `ui-chat` 的三项设置：`transcriptView = 'detailed'`（详细模式，过程组按历史轮次展开）、`collapseTiming = 'next-input'`（下一条输入到达时才自动折叠）、`foldedReplies = 'all'`（折叠全部回复）。宿主半部在配置层把三项持续回写为固定值，浏览器半部禁用设置页里对应三行的下拉按钮。两处互为兜底：控件禁用落空时宿主仍会把值改回固定值；宿主回写暂时没生效时控件仍不可操作，直到插件停用。

### 宿主回写（`settings-lock.ts`）

宿主半部在 `ctx.inject(['settings'], ...)` 的 scope 上安装，随插件 fiber 卸载；没有 `settings` 服务时 `ctx.inject` 不回调，插件照常运行（只剩浏览器半部）。

- **触发**：初始检查延迟到当前任务之后（`setTimeout(..., 0)`，等 Loader 稳定）；之后监听 `settings/document-updated`，只处理命名空间 `ui-chat` 的事件。事件到达时重置本次触发的重试预算与告警状态，再以 **25ms**（`EVENT_DEBOUNCE_MS`）去抖合并多次变更；写入与写后验证期间（含验证）到达的事件是本次写入的自触发，忽略。
- **检查**：`settings.describe()` 找 `ui-chat` 描述符。描述符暂时不存在时静默等待后续事件；三项中任意一项缺失或不等于固定值（`needsForcedWrite`）才写，三项都已是固定值则清除 `stalledRevision` 结束。
- **写入**：`settings.update('ui-chat', FORCED, descriptor.revision)` 合并写，只提交三项固定值，保留 `linkOpening` / `performanceUsage` 等其它字段。同一时间只有一个在途检查 / 写（单在途），期间到达的请求合并成一次补跑；已有定时器就沿用。
- **冲突重试**：`settings.update` 抛 `SETTINGS_CONFLICT`（或消息含 revision / stale / conflict / 过期）时，重新 `describe()` 取最新 revision 再试；每次触发最多重试 **3 次**（`MAX_RETRIES`，不含首次写入），按 **50ms**（`RETRY_BACKOFF_MS`）退避；预算用尽后告警一次并停止，等待下一次事件。
- **写后验证**：写完再 `describe()`。三项已生效则清除 `stalledRevision`、重置重试预算。三项仍是写入前那份（写入没生效：上游拒收 / 归一化 / 读延迟）时，把当前 revision 记为 `stalledRevision` 并告警一次；同一个 revision 上的后续事件不再重复写，直到外部变更推进 revision。写入期间三项被其它入口（另一标签页、配置重载）改成别的值时，不按自激处理，在本次触发的重试预算内按 25ms 退避重试；预算用尽同样记 `stalledRevision` 并告警一次。
- **其它失败**：初始读取描述符失败或写入失败（非冲突）都告警一次并停止回写，等待下一次事件；写后验证的读取失败静默结束；检查 / 写入的异常全部收敛，不向外抛。
- **卸载**：取消定时器、解绑事件、置 `disposed` 后不再写；不恢复旧值。

### 设置页禁用（`src/settings-lock-ui.ts`）

只禁用三行的下拉按钮，**不隐藏行**。定位只依赖结构，不依赖本地化文案或 CSS Module 的哈希类名：

1. 设置显示分组槽容器 `[data-slot="settings.general.group.display.item"]`；
2. 其直接子元素里带 `[data-slot-item]` 的项；
3. 项内恰好有 **3 个** `button[aria-haspopup="menu"]` 的就是上游 `transcript-view` 渲染的 `TranscriptViewRow`（三行 `PreferenceRow`；`performance-usage` / `link-opening` 等其它显示项只有 1 个按钮）。

命中后的行为：

- 若菜单已经打开（`aria-expanded="true"`）且按钮尚未标记，先合成点击一次收起，再设置 `disabled`（property + attribute）与 `data-turn-process-settings-locked` 标记；注入样式把锁定按钮的 `cursor` 设为 `default`、不透明度降到 0.55。已标记的按钮不再重复点，避免重同步时反复开关菜单。
- 持续同步：`MutationObserver` 观察整棵文档（子节点、子树、属性；属性过滤 `disabled` / `aria-expanded` / `data-slot` / `data-slot-item` 与锁标记），约 **16ms**（`SYNC_DELAY_MS`）合并后重跑同步；初始同步立即锁定已打开的设置页。
- `document` 捕获阶段的 `click` 命中三按钮项时 `preventDefault` + `stopPropagation`，作为 React 重渲染间隙的兜底；程序化收起菜单时放行那一次点击。
- 每次同步都确保命中按钮的 `disabled` 与标记仍在（React 重渲染会重置属性）；不再命中的按钮（结构变化或已被 React 替换）恢复可编辑并停止跟踪。
- 停用插件：断开观察、清定时器、移除监听与样式，对仍连接的已标记按钮移除 `disabled` 与标记 → 三行恢复可编辑；宿主已经写入的固定值保留（卸载不恢复旧值）。

### 失效边界

| 上游变化 | 后果 |
|---|---|
| 设置页显示槽键、`transcript-view` 条目 id、`data-slot-item` 或 `aria-haspopup="menu"` 改名 | 结构识别落空，三行下拉不再被禁用；宿主回写仍生效，设置页会立刻弹回固定值 |
| `settings/document-updated` 改名 | 宿主只在启动时回写一次，之后设置页 / 其它标签页 / 配置重载改掉三项不再被改回固定值 |
| `ui-chat` 命名空间改名 | 宿主仍向 `ui-chat` 合并写固定值，但聊天实际读取新命名空间，锁定不再生效 |
| `transcriptView` / `collapseTiming` / `foldedReplies` 任一字段改名 | 宿主回写到不存在的字段，原字段保持固定值，用户可自由改新字段，插件前提失效 |
| 三组可选值列表变化（`detailed` / `next-input` / `all` 被移除或改名） | 宿主写入的固定值被 schema 拒绝或归一化，锁定失效并告警一次 |

对应 12 条 `settings-lock-*` 契约见下一节。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主入口：在可选注入的 `settings` scope 上安装强制锁定 |
| `settings-lock.ts` | 宿主半部：三项 `ui-chat` 设置的回写控制器（去抖、单在途、冲突重试、告警边界） |
| `src/client.ts` | 浏览器入口：挂服务，装封口、折叠桥、锁定器、平铺样式与设置页禁用；等 `locale` 与 `uiConversation` 就绪后注入静态标题 provider，卸载时清空 |
| `src/pin.ts` | 锁定器：写入展开记录、打锁标记、样式、点击拦截、巡查与告警 |
| `src/fiber.ts` | 从标题 fiber 读 `turnProcess` 与 `setTurnProcessOpen` |
| `src/anchors.ts` | 上游锚点与作用域解析：标题 / 锁标记 / 主会话槽位 / 滚动口 / 会话根，`conversationRoots`、`sessionIdOf` |
| `src/collapse-steps.ts` | 固定行注册、按键归属、目标收集与折叠执行 |
| `src/collapse-seal.ts` | 封口：平铺组 → 组头形态；流式 tail 组冻结更早的非流式成员、写静态标题属性、样式与标记；无可冻结成员的流式组跳过不封 |
| `src/group-title.ts` | 流式封口组头的静态标题：从 uiConversation 分组快照的 `summary.counts` 取数，复刻 `processTitle` 生成摘要 |
| `src/reading-anchor.ts` | 折叠前后的阅读位置补偿 |
| `src/capture.ts` / `src/binding.ts` | `dsh-shortcut-utils` 的本地入口（终端捕获、固定行匹配与键帽） |
| `src/service.ts` | 客户端服务 `turnProcessDisplayControl`：把折叠动作交给其它插件调用，与按键共用同一份实现 |
| `src/flatten.ts` | 平铺规则：取消过程组展开体的内层限高滚动口 |
| `src/settings-lock-ui.ts` | 设置页禁用：按结构识别三项设置所在行并禁用下拉按钮 |
| `src/runtime.ts` | 插件名、告警前缀与固定输入查询复用 |
| `locale/*.json` | 插件标题「轮次过程展开控制」/ “Turn process display control” |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-turn-process-display-control/css-contract.json)（51 条）：

- **锁定与 fiber 写入口**：轮次过程标题、`aria-expanded`、箭头图标与 `chevron` 局部类名、三个计数属性、`turnProcess` / `setOpen` / `setTurnProcessOpen`、`answerStep`，以及主会话槽位与会话作用域。
- **折叠与封口**：轮次值、`hasContent` / `aria-expanded` 门控、`answerStep`、会话内容盒、右栏会话 / dockkit pane / 浮窗、过程组标题、单步详情标记（`data-disclosure-row` / `data-expandable`）、聊天流种类与节点、聊天行 / 轮次归属 / 跟随尾部 / 上游动画标记、平铺模式与滚动体（`step-process-body`）、组内容容器（`step-process-content`）、流式标记 `data-shimmer`（`group-live-shimmer`）。
- **静态标题**：组根上的组 key `data-chat-group-key`（`group-key-attr`）、上游 chat 命名空间的静态标题词条（`static-title-locale-keys`，检查 `message.stepProcess.joinTwo`）、ui-conversation 的 `groupSource(` API（`group-source-api`）。
- **平铺**：`step-process-root` / `step-process-body`（与封口共用）。
- **设置强制锁定**：12 条 `settings-lock-*`——显示分组槽键、`transcript-view` 条目 id、`data-slot-item`、`aria-haspopup="menu"`、`settings/document-updated`、`ui-chat` 命名空间、`transcriptView` / `collapseTiming` / `foldedReplies` 三个字段，以及 `TRANSCRIPT_VIEW_MODES` / `COLLAPSE_TIMINGS` / `FOLDED_REPLIES` 三组可选值列表。

清单由全仓库共用的 [`scripts/check-css.mjs`](../scripts/check-css.mjs) 在构建后逐条校验；缺失时打印该条的 hint（退化后果）。

## 验证

- 单元：`pin.test.mjs` 覆盖写入路径降级、标记归属、巡查与停止条件；`fiber.test.mjs` 覆盖 fiber 读取与能力探测；`collapse-targets` / `collapse-bridge` / `collapse-interleaved` / `collapse-reading` 覆盖目标收集、穿插输入、阅读线补偿；`collapse-seal.test.mjs` 覆盖封口形态（S⑧–S⑧h：流式 tail 组、最后 / 流式成员不冻结、追加新成员后再冻结、缺组内容跳过、结束后的重复候选条件、单流式成员 / 全流式成员无可冻结旧成员时不封口不显示组头、同会话只封已结束组、旧成员变为可冻结后再封口）、样式单例与清理（S⑨–S⑩）、静态标题属性（S⑪）；`collapse-running.test.mjs` 覆盖运行中长回合（R①–R⑥：首次收全部组含流式组、追加新成员后再按、移除 shimmer 后不再候选、回合结束与跟随尾部、无已结束旧成员的流式组不消费、同滚动口只封已结束组）；`group-title.test.mjs` 覆盖 `processTitle` 复刻（中英文、counts 0 / 1 / 2 / 3 / >3）、provider 取数（按组 key 与 sessionId 从分组快照读 `summary.counts`）与缺失 / 异常降级；`altgr` 覆盖非组合键判定；`service` 覆盖服务名、注册与折叠委托（两次按层级收外层与单步详情、无目标返回 0）；`flatten.test.mjs` 覆盖平铺规则文本、安装（`data-plugin` 为新插件名）与卸载移除；`settings-lock.test.mjs` 覆盖纯函数判定、初始回写、事件回写、冲突重试、失败收敛与清理；`settings-lock-ui.test.mjs` 覆盖按结构定位三按钮项、禁用 + 标记、点击捕获兜底、菜单收起、重渲染重标记、卸载清理与缺少 DOM API 时的降级。全部在包目录里用 `node test/run-all.mjs` 跑（14 个测试文件）。
- 手工（锁定）：让一个回合正常结束，再发送新消息——该轮过程保持展开、标题右侧箭头消失；若该轮本就不可折，按 `⌘⌥.` 后应收成组头形态。
- 手工（折叠）：在长会话里按 `⌘⌥.`，已展开的组与明细逐层收起、平铺的组收成组头；锁定过的轮次不参与；阅读位置不跳。分册 [折叠步骤与封口](dsh-turn-process-display-control/01-collapse-steps.md) 有更细的阅读线、运行中回合与右栏手测项。
- 手工（流式封口）：长回合跑到一半、流式组里已有更早且已结束的成员时按 `⌘⌥.`——所有已结束的平铺组与最后一个可封口的流式组变成组头；最后一个流式组的组体保持可见，组头收起时更早、非流式的成员被隐藏，最后一个成员与仍在流式输出的活跃成员仍可见并继续输出，新输出的行显示在组头之后；组头按钮显示静态摘要（不显示「正在…」动态标题）。再追加新成员后按一次，会把已经结束、不再是最后的更早成员冻结，最后成员仍保持可见；点组头展开可回看冻结的旧成员。等组跑完（`data-shimmer` 消失）后自动回到普通封口（组体隐藏，展开组头可看全部成员）；之后新出现的过程组不会自动折叠。若最后一个流式组只有当前流式成员（或全部成员带流式标记、或只有最后成员），按 `⌘⌥.` 不封口、不显示组头，组保持平铺；同会话没有其它可折 / 可封口项时这一按不动作、不消费。等同会话里某个更早成员输出结束（不再带流式标记）并追加了新成员后，再按一次才封口，只冻结那个更早成员、新成员保持可见。
- 手工（平铺）：在详细 / 标准 / 简洁模式下展开一个内容超过 400px 的过程组——整段平铺在消息流里，没有内层滚动条。
- 手工（设置锁定）：打开设置页，工作步骤展示 / 工作步骤收起时机 / 收起后显示的回复三行仍显示，下拉按钮禁用（无手型、点不开）；在配置文件或另一标签页改这三项，会被改回 `detailed` / `next-input` / `all`，`ui-chat` 的其它字段不变；停用插件后三行恢复可编辑，值与已写入的固定值一致。

## 分册目录

| 分册 | 内容 |
|---|---|
| [1. 折叠步骤与封口](dsh-turn-process-display-control/01-collapse-steps.md) | 目标层级、封口形态、阅读线补偿、运行中 / 穿插输入边界与 CDP 验证 |

## 进一步探索

- [折叠步骤与封口](dsh-turn-process-display-control/01-collapse-steps.md) —— 目标层级、封口形态、阅读线与边界。
- [dsh-conversation-reading-aids](dsh-conversation-reading-aids.md) —— 对话区阅读增强；手机端轮次按钮经 `turnProcessDisplayControl` 服务调用本插件。
- [dsh-shortcut-utils](dsh-shortcut-utils.md) —— 固定行匹配与捕获层手势 / 归属读取（折叠键的输入侧）。
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 平铺规则所依赖的 `data-step-process` 锚点与运行时 `<style>` 注入。
