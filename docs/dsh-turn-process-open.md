# 中间过程锁定展开

> 状态：**已实施**（2026-10-19）。插件目录 [`dsh-turn-process-open/`](../dsh-turn-process-open)。本文是插件说明：
> 上游机制、选定方案、契约、失败模式与验证方式。原计划里的纯 CSS 分析与实测数据保留在第 3 节；
> `⌘⌥.` / `Ctrl+Alt+.` 折叠与阅读位置补偿的完整规则见 [第 1 册](dsh-turn-process-open/01-collapse-steps.md)。

-----

## 1. 作用

「工作步骤展示 = 详细」时：

- 轮次过程（中间过程，`[data-turn-process]`，标题为“已完成，用时 …”）**锁定为展开**：任何新消息 / 自动收起都不再把它折叠；
- 标题右侧的展开箭头在锁定后一并隐藏：标题恒为展开态、又不可操作，那个朝上的箭头只是一个指不动的假控件；
- 过程组（`[data-process-activity]`，“执行了命令，已读取文件”一类）保持上游的默认折叠状态，并且是唯一可开合的一层；
- 插件自己注册固定行 `dsh-turn-process-open.collapse-steps`（`⌘⌥.` / `Ctrl+Alt+.`）：一次收按键所在**会话**里所有展开的轮次过程（带锁的除外）与过程组标题，没有外层展开项时再收单步详情；同一按把最新一轮的**平铺明细即时封口成历史轮次的组头形态**，与“下一条消息发送过来之后”完全一致；作用域跟着按键落点走——主视图里收主会话，右栏的子智能体会话（停靠页 / 浮窗页）里只收那一页，不隔空折叠背后的主会话；
- **回合还在跑时也能用**：运行中的轮次没有轮次过程标题、过程组全是平铺的，按键把**已经输出完毕的过程组**收成组头，组标题带流式标记的那一组（正在输出）保持可见——长回合不用等结束就能把已输出的部分收起来（见第 4.4 节）；
- 折叠后按阅读线补偿滚动：第一个仍可见的行保持原来的屏幕位置；视口内没有这样的行时，向前找到第一个不会被折叠的行，把它放到阅读线下 3px（见 [第 1 册](dsh-turn-process-open/01-collapse-steps.md)）。

验收：新消息到来后上一轮的中间过程保持展开、过程组仍折叠；点中间过程标题（鼠标 / 键盘 / 辅助技术）无反应；标题右侧没有展开箭头；过程组标题可正常开合；`⌘⌥.` 只收过程组与单步详情、完成封口并按阅读线保持位置；运行中的长回合按同一键只收已跑完的组；在右栏打开的子智能体会话里按同一键只收右栏那一页；页面加载、切换会话后同样成立。

## 2. 现状机制（从上游产物确认）

`dsh-client-ui-chat` 的 `ChatNodeSeat` 中：

```js
const storedOpen = useStore((s) => turnProcessOpen(s, processSpec, bottom === true && deferCollapse))
const processOpen = alwaysOpen || storedOpen
const processHidden = controllerInactive || foldable && processMember && !processOpen
```

- `turnProcessOpen()` 的规则：`turnProcesses` 里有本轮记录且 `answerStep` 匹配时，`collapsed !== true` 即展开；否则回落到 `defaultOpen`。`detailed` 的 `collapseTiming` 为「回答结束后」时 `defaultOpen=false`；「下次有新消息时」时最新一轮 `defaultOpen=true`、更早的轮次回落折叠。
- 折叠的行通过 `useSearchableHidden()` 设成 `hidden="until-found"`（不是 `display:none`，UA 样式为 `content-visibility:hidden`）；过程组根另有 `outerHidden`，组标题在「下次有新消息时 + 外层折叠」时用普通 `hidden` 隐藏；组展开体 `[data-step-process-body]` 是内层折叠。
- 展开体限高已由 `dsh-ui-css-patches` 去掉；本轮不重复处理。
- 上游没有「不折叠整轮、但保留过程组」的展示模式：`detailed` 是 `foldCompletedTurns:true + stepGrouping:"history"`，`verbose/完全展开` 是 `foldCompletedTurns:false + stepGrouping:"none"`（过程组也平铺）。**这是必须先改状态、而不是只改外观的根本原因。**
- store 只有 `actions.setTurnProcessOpen` 一个写入点（`init` 之外没有其它写入），所以插件写入的记录不会被上游在会话中途清掉。
- 分组形态由 `deferCollapse` 派生：只有最新一个 exchange 平铺（组根带 `data-group-expanded-mode`，组头普通 `hidden`，组体可见），更早的轮次分组（组头可见、组体 `hidden="until-found"`）。锁定轮次的 `outerHidden=false`，所以“新消息到达后”看到的是组头 + 折叠的组体。

### 2.1 上游稳定性（实测）

对比 `dsh-client-ui-chat` 的 **0.1.7-rc.2（9/24）、0.2.0-rc.2（9/29）、0.2.1-rc.2（10/17）**：

- `data-turn-process`、`data-turn-process-messages/tool-calls/subagents` 三周内未改；
- `turnProcess` prop 对象（`spec / foldable / hasContent / open / setOpen`）三版一致；
- `setTurnProcessOpen` 的签名与 `turnProcessOpen` 的“记录优先”语义一致；
- 头部按钮的 `aria-expanded`（仅 `hasContent` 时出现）与 `disabled` 语义一致。

0.2.1 重构了 `ChatNodeSeat` 的 props（新增 `useChatNodeBottom` / `deferCollapse` / `useGroupAction`），但没有动本插件依赖的四处。契约校验（第 5 节）覆盖其中可静态检查的部分。

## 3. 为什么不是纯 CSS（原计划保留）

### 3.1 CSS 能做到的部分

- `[hidden="until-found"]` 的隐藏可以通过作者样式覆盖：

  ```css
  [data-turn-process-hidden][hidden],
  [data-step-process][hidden] { content-visibility: visible !important; }
  ```

  在真实页面上验证过：被折叠的成员行会重新得到高度（24px），组根也能恢复内容；只覆盖这两个选择器不会放出组展开体，因此过程组仍然折叠。
- 组标题的 `hidden` 是普通属性，需要额外的 `:has()` + 模式限定才能放出来：

  ```css
  [data-step-process]:not([data-group-expanded-mode]) > div[hidden]:has([data-process-activity]) {
    display: block !important;
  }
  ```

### 3.2 CSS 解决不了的部分（实测）

1. **上游布局规则以 `[hidden]` 为条件，补可见性不等于补布局。** 行虽然被 CSS 重新画出来，但 `hidden` 属性还在，`ChatGroupSeat` 的 `:not([hidden])` gap 全部消失。实测一个已展开的过程组折叠前后 594px → 456px；`scrollHeight` 从 2478 变 2328、`scrollTop` 从 1754 变 1604，产生 **150px 的滚动位移**。
2. **开合状态不是 CSS 能改的。** 折叠时标题上的 `aria-expanded`、`data-open`、chevron 方向都按 `processOpen=false` 渲染；CSS 把内容画出来后，标题仍然宣称“已折叠”。`pointer-events:none` 挡不住键盘 / 辅助技术的 click，也不能把按钮移出 tab 序。
3. **折叠会触发 JS 副作用，CSS 拦不住。** 外层折叠会重置成员子树的 disclosure（`disclosureReset`），并让视口按被假定收起的高度做滚动保持；这些写入发生在 React 提交 / 布局阶段。
4. **标题的隐藏路径不止一条。** 过程组根是 `useGroupAction(outerHidden)`，组标题是 `useGroupHeaderAction(..., deferCompletedTurns && outerHidden)`（普通 `hidden`），成员行是 `useSearchableHidden`（`hidden="until-found"`）。

### 3.3 结论

**没有可靠的纯 CSS 方案。** 强行 CSS 化的结果是“看起来展开、状态仍折叠、折叠瞬间仍跳 150px、组头可能点不开”。

封口是**另一类** CSS：它不改变任何开合状态，只隐藏已经渲染的组体、放出上游自己的组头；组头的 `aria-expanded` 与点击语义保持正确。它用 `:has(> div > [data-process-activity])` 做结构守卫，结构变化时只会“不封口”，不会把内容藏没。见第 4.4 节。

## 4. 实现

### 4.1 写入口：fiber

`src/fiber.ts` 从标题元素取 `__reactFiber$…`，沿 `return` 链（深度上限 64）读：

- `turnProcess`：`TurnProcessNodeView` 的 props，含 `spec.turn` / `spec.answerStep` 与 `setOpen(open)`；
- `actions`：`ChatNodeSeat` / `ChatFlow` 的 props，即 `conversation.chat.flow` 槽位 store handle 暴露的绑定动作 `setTurnProcessOpen(turn, answerStep, open)`。它**绕过 `alwaysOpen`**，运行中也能预写记录。

两者都做了形状守卫；找不到返回 null。这是本插件唯一的“非公开依赖”。React 的属性名不会被压缩器改写，`__reactFiber$` 在开发 / 生产构建里都有；风险主要在组件边界或 prop 改名，契约校验能覆盖其中一部分。

### 4.2 seed 与锁标记

`src/pin.ts`：

- 作用域（锁定器）：`[data-slot="main.conversation"]` 内的 `[data-conversation-scroll]`；槽位缺席且全文档只有一个滚动口时用它（不猜右栏）。折叠键按另一半规则选作用域（按键落点所在的会话），见 [第 1 册](dsh-turn-process-open/01-collapse-steps.md) 第 1 节。
- 每个标题的 key：`${sessionId}|${turn}|${answerStep}`。key 变了才写；展开且带本实例锁标记时直接早退，不再走 fiber。状态表是 `WeakMap`，标题元素卸载后不会拖住旧 DOM。
- 写入顺序：优先 `actions.setTurnProcessOpen(turn, answerStep, true)`，否则 `turnProcess.setOpen(true)`（`alwaysOpen` 时是 no-op）。两个入口逐个 `try`，一个抛错就换下一个；都不可用就**不加锁**，告警一次（“写不进去”），标题保持可点，自动折叠照常。
- **只有观察到 `aria-expanded === 'true'` 才加锁**；标题折叠时移除锁并按上限重试（3 次），耗尽后告警一次、保持不锁（不拦截点击）。
- 锁标记：`data-turn-process-locked`，值是本实例 id（`pin-<n>`）。卸载时只撤自己加过的锁；开发期重复挂载时，另一个实例接管过的标题不会被误撤。
- 箭头：锁定后标题恒为展开态、又不可点，右侧朝上的箭头只是假控件，样式里隐掉。两条锚点互相兜底：图标今天是标题按钮的直接子 `<svg>`（上游 `children: [label, canCollapse && chevron]`）；同时也按 CSS Module 的 `chevron` 局部类名通配（生成名形如 `l_V-RG_chevron`，构建只换前缀，与侧栏时间戳的 `_time` 同一套写法）。两条都要求锁标记，锁定失败的标题保留箭头（那是它唯一的操作提示）；上游不再渲染图标时规则只是空转。
- 自检：连续 30 次同步都“本轮看到可折标题、却始终没锁住任何标题”时告警一次，把“上游结构变了、功能静默失效”变成可发现的问题；一旦锁住过就永久关闭自检。
- 另一条一次性自检：某轮标题不可折（没有 `aria-expanded`）而它的明细正平铺在屏上时告警一次，说明该轮锁不住、`⌘⌥.` 只能封口——穿插输入是最常见的来源。
- 观察：`document.documentElement` 上 `childList + subtree + attributes`（过滤 `aria-expanded` / `disabled` / 计数属性），回调合并到 16ms 后执行一次同步；观察整棵文档是为了覆盖会话切换后的新滚动口。
- 卸载：断开观察、移除定时器、移除点击监听、移除样式、只移除本实例加的锁标记。

### 4.3 点击与降级

- `<style>`：`[data-turn-process][data-turn-process-locked] { cursor: default; pointer-events: none; }`；同一张样式表再隐藏标题右侧的展开箭头：`… > svg, … [class*="_chevron"] { display: none; }`（两条锚点互相兜底，见 4.2 节最后一条）。
- `document` 捕获阶段的 `click`：只拦 `isTrusted === true` 且落在带标记标题上的事件。键盘 Space / Enter 派发可信 click，会被拦截；辅助技术可能派发不可信 click，放行给降级 / 可访问性场景。
- 找不到 fiber：不加锁，改为在标题折叠时合成一次点击（临时置空 `focus()`）重新打开；只告警一次，达到上限后放弃。
- 写入口都不可用或都抛错：不加锁、不拦点击，告警一次；标题保持原样，新消息到达时仍会被自动折叠。
- 任何一步失败都只影响该标题，不影响其他轮次或过程组。

### 4.4 封口：折叠后的形态对齐

本插件的 `src/collapse-seal.ts`：

- 目标：最新一轮里仍平铺（`data-group-expanded-mode`）、尚未封口、且组头容器里有 `[data-process-activity]` 的组根。轮次取自这些组自己的 `data-chat-turn`，**既不要求轮次过程标题，也不要求锁标记**：
  - 回合已结束 → 有 `[data-turn-process]` 标题，该轮全部平铺组封口（`aria-expanded="false"` 时跳过：上游已把整轮折起，正文不在屏上）；
  - 回合还在跑 → 没有标题，只封**已经输出完毕**的组；组标题带流式标记（`data-shimmer`，来自 `TextShimmer active={!closed}`）的那一组就是正在输出的，保留可见。
- 为什么不再要求锁：穿插输入（回合进行中又收到用户消息）的轮次被上游标成 `hasContent=false`，标题渲染成 `disabled` 且完全不写 `aria-expanded`，锁定器与「点击标题」路径都不接管它；封口是这类轮次唯一能用的折叠手段（见第 6 节）。
- 动作：组根写 `data-dsh-collapse-sealed`；移除组头容器的 `hidden`（避免下一条消息到达时触发 reveal 动画）；一条受限 CSS 隐藏组体、组头展开时放回组体。
- 顺序：采集阅读位置 → 封口 → 点击折叠目标 → 微任务补偿滚动。封口本身会改变高度，必须参与补偿。
- 下一条消息到达：轮次进入分组态，`data-group-expanded-mode` 消失，CSS 选择器不再命中；组头早已可见，`hidden` 属性也已被移除，因此不跑 reveal 动画。封口标记留在组根上，不再有视觉效果。
- 卸载：仍平铺的组写回组头 `hidden`、移除标记、移除样式。
- 已知非视觉差异：封口期间组体用 `display:none`，浏览器“在页面中查找”暂时找不到组内文本（真正分组态用 `hidden="until-found"` 可被 beforematch 找到）；组根不会补 `data-chat-paging-anchor`（锁定轮次不会跑上游折叠落点）。两者不影响折叠后的视觉形态。

## 5. 上游契约

`css-contract.json` 由 `scripts/check-css.mjs` 在构建后对 DSH 安装产物逐条 grep（`pnpm check:css`）：

| id | 校验的上游事实 | 失效后的退化 |
| --- | --- | --- |
| `turn-process-control` | `"data-turn-process":` | 锁定器与折叠键都认不出标题：锁定空转、自动折叠恢复，折叠键收不到整段过程 |
| `turn-process-aria-expanded` | `"data-turn-process"` 与 `"aria-expanded"` 在同一标题元素上 | 认不出可折标题，插件空转且不拦点击 |
| `turn-process-chevron-icon` | 标题按钮内仍渲染 `IconChevronDownOutlineRegular` | `> svg` 锚点落空，箭头重新出现（`_chevron` 通配符仍兜底） |
| `turn-process-chevron-class` | `TurnProcessNodeView` 的 `chevron` 局部类名仍是 `*_chevron` | `[class*="_chevron"]` 锚点落空，箭头重新出现（`> svg` 仍兜底） |
| `turn-process-message-count` | `"data-turn-process-messages":` | 内容更新不再重新 seed；锁本身仍生效 |
| `turn-process-tool-calls` | `"data-turn-process-tool-calls":` | 同上 |
| `turn-process-subagents` | `"data-turn-process-subagents":` | 同上 |
| `turn-process-prop` | `spec: processSpec, … setOpen` | fiber 读不到 handle，退化为合成点击 |
| `turn-process-turn-value` | 标题属性值 `data-turn-process={node.data.turn}` | 封口按轮次值定位最新一轮失败，退回最近的 `[data-chat-turn]` 兜底；两处都落空时封口静默失效 |
| `turn-process-has-content` | `hasContent: !interleavedInput` | 穿插输入轮次的「不可折」语义变了，锁定器 / 折叠键 / 封口的适用条件与文档要一起复核 |
| `turn-process-aria-expanded-gated` | 标题的 `aria-expanded` 由 `hasContent` 门控 | 穿插输入轮次可能重新带上 `aria-expanded`，回到「可点开合」路径，封口不再是唯一手段 |
| `turn-process-answer-step` | `answerStep: number` | 记录的代次可能不匹配，锁不生效 |
| `turn-process-set-open` | `setOpen(open: boolean)` | `setOpen` 降级路径不可用 |
| `turn-process-store-action` | `setTurnProcessOpen` | 无法绕过 `alwaysOpen`，退化为 `setOpen` / 合成点击 |
| `main-conversation-slot` | `"main.conversation"` | 找不到主会话作用域；只有唯一滚动口时回退 |
| `slot-anchor-wraps-content` | 槽位锚点仍把内容渲染在自己内部 | 主会话 DOM 不再被槽位锚点包住，找不到滚动口（回退条件同上） |
| `conversation-scroll` | `data-conversation-scroll` | 锁定器与折叠键都找不到会话滚动口，插件空转（不误锁右栏） |
| `conversation-session` | `data-conversation-session` | key 的 sessionId 退化为空串，仍锁定 |
| `conversation-content` | `data-conversation-content` | 焦点在 composer 等滚动口之外的会话控件上时，折叠键认不出所属会话，退回只收主会话 |
| `sidebar-right-session` | `data-sidebar-right-session` | 折叠键认不出右栏作用域，右栏子智能体会话里失效（退回主会话） |
| `dockkit-pane` | `data-dockkit-pane` | 右栏停靠页里的子智能体会话不再被当成独立会话，折叠键在右栏失效 |
| `dockkit-float` | `data-dockkit-float` | 浮窗页里的子智能体会话收不到折叠键（停靠页不受影响） |
| `process-group-header` | `"data-process-activity":` | 折叠键收不到过程组标题；详细模式下单独展开的组不会随快捷键收起 |
| `step-process-root` | `"data-step-process": true` | 折叠键认不出过程组容器，也不再限定单步详情的归属 |
| `chat-flow-kind` | `"data-chat-flow-kind":` | 完全展开模式下分不清工具 / 助手步骤与系统提示词，单步详情折叠失效或误折 |
| `step-disclosure-row` | `"data-disclosure-row":` | 外层收起后再按一次不会收起共享折叠行 |
| `step-expandable` | `"data-expandable":` | 工具行 / 命令输出在完全展开模式下不会被收起 |
| `composer-seat` | `data-composer-seat` | 阅读补偿算不出可见带下边界，composer 后面的行可能被误判在视口内 |
| `chat-flow-row` | `"data-chat-flow-key":` | 阅读线找不到行锚点，补偿退化为 no-op（折叠本身仍生效） |
| `chat-flow-turn` | `"data-chat-turn":` | 封口认不出最新轮次（标题自身轮次值缺失时靠它兜底）；折叠本身仍生效 |
| `chat-following-tail` | `data-chat-following-tail` | 在会话底部折叠时也做阅读线补偿，把视图从底部拉开 |
| `chat-motion` | `data-chat-motion` | 认不出上游帧补偿，可能与其叠加成二次滚动 |
| `group-expanded-mode` | `"data-group-expanded-mode":` | 封口认不出平铺组，折叠后保持平铺（不丢内容） |
| `step-process-body` | `"data-step-process-body": true` | 封口的隐藏成员规则落空，组头显示、成员仍平铺（不丢内容） |
| `group-live-shimmer` | `"data-shimmer":`（`dsh-web-frontend` 的 TextShimmer） | 分不清“已输出完毕”与“正在输出”，运行中按一次连正在输出的组也会收起来（点组头可展开，不丢内容） |

锁标记 `data-turn-process-locked` 由本插件写入、同一插件的折叠桥读取：带锁标题不参与折叠，并由封口模块切换成历史轮次的组头形态。锁定失败时不写标记，轮次过程重新参与折叠，封口不启用（不误藏内容）。

## 6. 边界与失败模式

- **详细 + 下次有新消息时（推荐设置）**：完全无折叠；上一轮在新消息到来时保持展开，过程组转为折叠并显示组标题。
- **详细 + 回答结束后**：运行中通过 `actions` 预写展开记录，正常也不会折；若最终 `answerStep` 恰在“关闭”那次提交里才变化，可能出现一帧折叠后再展开。
- **最新一轮在“下次有新消息时”下**：按 `⌘⌥.` 后立即封口成历史轮次的组头形态；发下一条消息后形态不变。
- **折叠后的阅读位置**：仍可见的锚点保持屏幕位置；视口内没有锚点时，向前第一个不会被折叠的行落在阅读线下 3px；跟随尾部或上游折叠动画期间不补偿。
- **完全展开模式（verbose）**：过程组对所有轮次都是平铺的，轮次过程标题 `disabled`；按键按同一规则把**最新一轮**的平铺组收成组头（更早的轮次不动），点击折叠不发生在轮次标题上。
- **已停止 / 出错 / 中断的轮次**：上游 `alwaysOpen`，标题 `disabled` 也点不动，但不一定没有 `aria-expanded`；封口照常生效，`⌘⌥.` 仍能把这一轮收成组头形态。
- **穿插输入的轮次**（回合进行中又收到用户消息）：上游 `hasContent=false`，标题 `disabled` 且没有 `aria-expanded`，锁定器与点击路径都不接管；`⌘⌥.` 只封口（组体隐藏、组标题出现，可正常开合），控制台有一条一次性告警说明该轮不可折。
- **运行中的长回合**：没有轮次过程标题；`⌘⌥.` 只收已经跑完的过程组，正在输出的那一组保持平铺，再按一次不会重复动作；最后一组跑完后再按，整轮收干净。回合结束后行为与已结束轮次一致。
- **右栏会话**：锁定器仍只作用于主会话（右栏会话不锁、不拦点击）；折叠键在右栏会话页里可用——按键落在停靠页 / 浮窗页里时只收那一页，落在右栏标题 / 空白上时收该栏里可见的会话，认不出时回退主会话。
- **没有过程组的轮次**：无可封口组根；只折单步详情。
- **`:has()` 不支持**：跳过封口并只告警一次；平铺形态不变。
- **封口后用户展开某个组**：CSS 按 `aria-expanded` 恢复组体，可正常收合。
- **卸载**：移除标记 / 监听 / 样式 / observer / 定时器；已写入 store 的展开记录保留到页面刷新或会话 store 重建（无法通过公开接口清除）。
- **React 内部结构变化**：fiber 找不到 → 合成点击降级；不加标记、不拦点击。
- **写入口失效（改名 / 抛错）**：该标题不加锁、告警一次，自动折叠照常；不影响其他标题。
- **箭头锚点失效**：`> svg` 与 `[class*="_chevron"]` 两条同时落空时，锁定标题右侧的向上箭头重新出现（锁定本身不受影响）；`pnpm check:css` 会点名是哪一条失效。锁定失败的标题本来就保留箭头。
- **自检告警**：连续 30 次同步都看到可折标题、却没锁住任何标题 → 告警一次；看到这条说明上游锚点或写入口已经变了，先跑 `pnpm check:css`。
- **键盘可达性**：标题仍是可聚焦按钮，但激活被拦截；不改上游 tab 序，属于已知取舍。

## 7. 手工验证

1. 载入多轮会话（详细 + 下次有新消息时）：所有可折标题 `aria-expanded="true"` 且带 `data-turn-process-locked`；标题右侧没有展开箭头；历史轮次的过程组标题有高度、组展开体仍隐藏；成员行不再 `hidden`。
2. 鼠标点击中间过程标题：`aria-expanded` 不变、`defaultPrevented` 命中；点击过程组标题：组展开体展开。
3. `⌘⌥.`：最新一轮立即出现组头、成员行不可见；焦点在 composer / 终端里时不移动；再按一次不动作；发下一条消息后该轮无位移、无 reveal 动画。
4. 把视图滚到一段展开过程内部再按 `⌘⌥.`：阅读线下方仍有可见行时，该行停在原屏幕位置；整屏都被折叠内容占满时，向前第一个不会被折叠的行落在阅读线下 3px。
5. 切换会话再切回：标题重新 seed，过程组保持折叠，滚动位置无漂移。
6. 卸载插件（在「设置 → 插件」里关闭或移除）：自动折叠恢复，平铺形态恢复，固定行与折叠键一起消失；页面无需刷新。
7. 控制台没有 `[dsh-turn-process-open]` 告警（尤其 `没能锁定` / `写不进去`）；有告警就先跑 `pnpm check:css`。
8. 回合进行中补一条消息（穿插输入），等回合结束后按 `⌘⌥.`：最新一轮的平铺明细应收成组头形态、组标题出现且可开合；控制台有且只有一条“第 N 轮…不可折…只能封口”的告警；再按一次不动作。
9. 长回合跑到一半（还在流式输出）按 `⌘⌥.`：已跑完的过程组立即变成组头、明细收起；正在输出的那一组仍平铺、仍在长高；等它跑完再按一次，这一轮收干净。
10. 在父会话的「子智能体」一栏点「在侧边栏打开」，焦点落在右栏子会话的 composer 里，按 `⌘⌥.`：只收右栏这一页的轮次过程 / 过程组，主视图里的会话不动；再点主视图 composer 后按同一键：只收主会话。浮窗里打开的子会话同样生效。

## 8. 假设

- 锁定器只作用于主会话；右栏会话不锁、不封口。折叠键作用于按键落点所在的会话（主视图或右栏会话页），认不出落点时回退主会话。
- 接受用 React fiber 读取渲染器 props 作为唯一能改上游开合状态的手段（有降级与构建期契约）。
- 折叠读本插件自己写入的锁标记；封口只按标题上的轮次值定位最新一轮，不依赖锁标记。不修改上游设置值，也不改写会话数据。
- 不新增配置项；插件在 profile 里即开启，移除即关闭。

-----

## 分册目录

| 分册 | 内容 |
|---|---|
| [1. 折叠中间步骤](dsh-turn-process-open/01-collapse-steps.md) | `⌘⌥.` / `Ctrl+Alt+.` 的两层目标、封口（折叠形态对齐）、阅读位置补偿、焦点保持、终端捕获、失败模式与验证 |
