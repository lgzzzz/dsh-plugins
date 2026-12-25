# 折叠中间步骤

> 本文件是 [dsh-turn-process-display-control 说明](../dsh-turn-process-display-control.md) 的第 1 册：`⌘⌥.` / `Ctrl+Alt+.` 折叠当前会话已展开的工作步骤、把仍平铺的过程组封口成历史轮次的组头形态（含运行中最后一个流式组的 tail 封口与静态组头标题），以及两层目标、阅读位置补偿、焦点保持与失败边界。

-----

## 概述

会话里的工作步骤（思考、工具调用、命令输出）按上游自己的开合状态渲染：轮次级过程按钮（“已完成，用时 …”）、过程组标题（“执行了命令，已读取文件”），以及过程组内单个可展开的步骤行。本插件挂一条固定行 `dsh-turn-process-collapse.collapse-steps`（沿用旧折叠插件的行 id：用户已有的按键覆盖按这个 id 记录，改名会让旧覆盖静默失效），按键命中后**点击这些上游标题**，由上游自己的开合状态收口；插件不维护折叠状态，也不改消息数据。按键只折叠，不展开。

作用域跟着**按键落点**走：落在哪个会话里（主视图，或右栏里的子智能体会话 / 拖进右栏的会话），就收哪个会话，不隔空折叠背后的主会话；落点认不出会话时回退主会话。

动作分两层：先收所有展开的轮次过程与过程组标题；没有可收的外层时，再收展开着的单步详情。这样一次按键先把整段过程收起，不会在外层还开着时逐个去点被它遮住的详情。

带锁标记（`data-turn-process-locked`，由同一插件的锁定器维护）的轮次过程不参与折叠；同一按会把**仍在平铺的明细封口**成历史轮次的组头形态，使折叠结果与“下一条消息发送过来之后”完全一致（第 5 节）。运行中最后一个仍在流式输出的过程组只在存在更早、非流式且尚未冻结的成员时才按 tail 规则封口：更早、非流式的成员冻结，组头显示静态摘要，活跃成员与新输出继续显示在组头之后；没有这样的成员时保持平铺、不显示组头（第 5.5 节）。

折叠前后还做一次**阅读位置补偿**：以会话视口上边界下 1px 为阅读线，折叠后让阅读线以下第一个仍可见的行保持原来的屏幕位置；视口内没有这样的行时，向前找到第一个不会被折叠的行，把它放到阅读线下 3px。

-----

## 1. 行为

| 键（macOS / Windows·Linux） | 落在会话里 | 没有可折的展开项 |
|---|---|---|
| `⌘⌥.` / `Ctrl+Alt+.` | 折叠所有展开的轮次过程（带锁标记的除外）与过程组标题；把所有可封口的平铺过程组封口成组头形态（多轮同时平铺时一次收完；回合还在跑时已结束的平铺组都收，最后一个流式组只在存在更早、非流式且尚未冻结的成员时才按 tail 规则封口：更早的非流式成员冻结、活跃成员与新输出仍显示在组头之后；没有这样的成员时保持平铺、不显示组头）；没有外层展开项时折叠单步详情，并保持阅读位置 | 不动作、不消费 |

- 作用域是**按键落点所在的会话**：
  - 落点在消息滚动口 `[data-conversation-scroll]` 里：只收这一份滚动口；
  - 落点在右栏会话页 `[data-dockkit-pane]` / `[data-dockkit-float]` 里：只收该页里可见的会话滚动口（子智能体会话、拖进右栏的会话都渲染在这里）；该页没有会话（终端 / 文件 / forge）时回退主会话，不跨到旁边那一页；
  - 落点在右栏其它位置（标题、空白）：收右栏里所有可见的会话滚动口；
  - 落点在会话内容盒 `[data-conversation-content]` 里但不在滚动口内（composer、会话标题等）：收它所属的会话；
  - 其它落点（左栏、页面空白、没有 DOM 目标）：回退**主会话**——`[data-slot="main.conversation"]` 内的 `[data-conversation-scroll]`；槽位标记缺席时，只在全文档恰好有一个消息滚动口时使用它，多个滚动口且没有槽位时不猜。
- 被 `[hidden]` 收起、或量出来没有尺寸的会话页不参与，避免折到看不见的标签页。
- 外层目标：
  - `[data-turn-process][aria-expanded="true"]`：轮次过程按钮；带 `data-turn-process-locked` 的跳过；
  - `[data-step-process]` 内的 `[data-process-activity][aria-expanded="true"]`：过程组标题。
- 穿插输入的轮次（回合进行中又收到用户消息）：上游把标题渲染成 `disabled` 且**完全不写 `aria-expanded`**（`hasContent = !interleavedInput && …`），它既不是外层目标、也不会被锁定；这一轮只能靠**封口**收成组头形态——封口不要求锁标记，也不要求它是最新一轮，只要求它仍是平铺形态（第 5 节）。
- **运行中的回合**：上游只在本轮结束后才渲染 `[data-turn-process]` 标题，运行中该轮的过程组全是平铺的。按键把该轮已结束的平铺组收成组头；最后一个仍在流式输出的组（组标题带 `data-shimmer`）只在存在更早、非流式且尚未冻结的成员时才按 tail 规则封口：组体保持可见，只冻结这些更早的非流式成员，最后一个成员与仍在流式输出的活跃成员保持可见，之后新追加的输出继续显示在组头之后，组头显示静态摘要（第 5.5 节）。没有这样的成员（只有当前流式成员、全部成员带流式标记、或只有最后成员）时不封口、不显示组头，保持平铺。
- 单步详情：`[data-disclosure-row]` 与 `[data-expandable]` 中 `aria-expanded="true"` 的元素，并且必须落在 `[data-step-process]` 或 `[data-chat-flow-kind="tool-call" | "assistant-step" | "turn-process"]` 容器里。系统提示词、上下文注入、提问卡片等非工作步骤的折叠行不收。
- 被上游标记为不可操作的外层（运行中 / 没有内容时的 `disabled`，或 `aria-disabled="true"`）跳过，不占外层名额。
- 只处理已经渲染到 DOM 的项：不在 DOM 里的轮次保持原来的开合状态；滚动回来时不会自动收起。
- 模态层打开、长按重复、输入法组合中、已被前面的处理器消费时不动作，也不消费。
- 焦点在终端 `.xterm` 内时由 window 捕获阶段接管：命中且有目标可折时 `preventDefault()` + `stopPropagation()`，这一按不进 shell；没有目标时不吞，终端照常收到。作用域同样按落点判定：终端在右栏终端页里时该页没有会话，回退主会话。
- 不抢焦点：上游标题的点击处理器会先 `focus()` 自己。插件在合成点击期间临时把目标元素的 `focus` 覆盖成空函数，点击结束后恢复原属性，因此焦点留在 composer、终端或原来的位置。

-----

## 2. 阅读位置补偿

阅读线是**会话显示区视口的上边界下 1px**（滚动口的 `getBoundingClientRect().top + clientTop + 1`）。视口下边界取 composer 座位 `[data-composer-seat]` 的顶；没有 composer 时取滚动口底。夹在 composer 后面的行不算在视口内。

折叠前按文档顺序记下阅读线以下、折叠前可见的每一行（`top` 为视口坐标）：

- 聊天流行：`[data-chat-flow-key]`，含过程组行与嵌套在过程组里的成员行；
- 单步详情行：`[data-disclosure-row]` / `[data-expandable]`，且落在与折叠目标相同的 `[data-step-process]` / `tool-call` / `assistant-step` / `turn-process` 范围里。

折叠后按同一顺序取**第一个仍然可见的行**作为锚点——也就是从阅读线向前遇到的第一个不会被折叠掉的行。被 `[hidden]` 祖先藏起来、或被虚拟化到高度 0 的行跳过。

- **锚点折叠前在视口内**：写回滚动位置，让锚点的屏幕 `top` 与折叠前一致。滚动位置夹在 `[0, scrollHeight - clientHeight]`。
- **视口内没有锚点**：继续向前找第一个仍然可见的行（它原本在视口下方），把它的顶部放到阅读线下 3px。整屏都被折叠内容占满时，读者从折叠段结束的地方继续，而不是把视图拉回折叠段内部。
- **没有仍可见的锚点**：不补偿。没有“下一行”时不做猜测。
- **点击没有改变布局**：锚点仍在原位；即使它原本在视口下方也不拉上来，避免目标没有真正收起时把视图拽走。
- 上游正在跑折叠动画（`[data-chat-motion="collapse"]` / `"reveal"`）时不补偿：上游自己的帧补偿已经在保持阅读位置，再补一次会叠加成二次滚动。
- 会话处于跟随尾部（`[data-chat-following-tail]`）时不补偿：此时应留在底部，而不是把视图拉回阅读线。
- 补偿只写滚动口的 `scrollTop`；不插入占位元素、不改上游 store、不抢焦点。读不到几何（假 DOM、已卸载的滚动口）时直接跳过，折叠照常完成。

实现分两步，顺序不能反：

```ts
const plan = planReadingAnchor(root)  // 点击前：记下阅读线以下的行
collapseSteps(targets)                // 点击上游标题
queueMicrotask(() => applyReadingAnchor(plan)) // 上游提交布局后：按锚点补 scrollTop
```

点击后行会被隐藏或重排；如果等点击后再找锚点，就只能看到新几何，无法知道它折叠前在哪。上游对合成点击的 React 提交发生在当前事件处理器返回之后，所以补偿排进微任务，等布局落定再量。补偿抛错或单行点击抛错都只告警，不影响已经完成的那部分折叠。

-----

## 3. 实现

固定行由 `src/collapse-steps.ts` 注册（group `application`，键帽 `⌘⌥.` / `Ctrl+Alt+.`），阅读位置规则在 `src/reading-anchor.ts`，封口在 `src/collapse-seal.ts`。固定输入观察者先判准入与 `fixedRowOwns`，再按滚动口收集目标批次；确认至少有一个目标可折或可封口时才 `consume()`，然后逐批封口、点击并补偿。终端捕获复用同一份准入、目标收集与折叠逻辑。

```ts
const batches = currentCollapseBatches(input.context.target)
if (!batches.some(batchHasWork)) return
input.consume()
collapseBatches(batches)
```

`collapseRoots(target)` 先在按键落点上认会话（滚动口 → 会话页 → 右栏 → 会话内容盒），认不出再回退主会话；同一份判定供固定通道与终端捕获使用。每批的顺序是 `planReadingAnchor` → `sealGroups(batch.seals)` → `collapseSteps(batch.targets)` → 微任务补偿；封口与点击都可能改变高度，共用同一份阅读位置。

点击使用 `element.click()`，让上游的 React `onClick` 正常执行：

```ts
const hadOwnFocus = Object.prototype.hasOwnProperty.call(element, 'focus')
const originalFocus = element.focus
element.focus = () => {}
try {
  element.click()
} finally {
  if (hadOwnFocus) element.focus = originalFocus
  else delete element.focus
}
```

- `element.click()` 派发的是普通点击，上游无需额外分支；DOM 顺序与真实点击一致。
- `focus` 覆盖只发生在点击期间，且只覆盖目标元素自己的属性，不改原型，不影响其它元素。
- 单个目标点击抛错时捕获并告警，继续处理后面的目标。
- 每个滚动口独立采集与补偿；一份批次的折叠不影响另一份的阅读位置。

-----

## 4. 失败模式与 DOM 契约

| 情况 | 行为 |
|---|---|
| `[data-turn-process]` 改名 / 消失 | 收不到轮次过程；若过程组标题仍存在，按键退到过程组标题，否则退到单步详情 |
| `[data-process-activity]` 改名 / 消失 | 收不到过程组标题；轮次过程与单步详情仍按各自锚点工作 |
| `[data-step-process]` 改名 / 消失 | 过程组标题不再被认领，单步详情的容器判定也少一层 |
| `[data-disclosure-row]` / `[data-expandable]` 改名 | 外层都收起后，单步详情不再被折叠；外层那一按不受影响 |
| `[data-chat-flow-kind]` 改名 | “完全展开”模式下分不清工作步骤与系统提示词，单步详情折叠不接管 |
| 主会话槽位 / 滚动口标记消失 | 找不到主会话作用域；只有全文档恰好一个滚动口时才回退 |
| 会话内容盒 `[data-conversation-content]` 改名 | 焦点在 composer 等滚动口之外时认不出所属会话，回退主会话（右栏会话里不生效） |
| 右栏根 `[data-sidebar-right-session]` 改名 | 认不出右栏作用域，右栏会话里回退主会话（子智能体会话里不生效） |
| 会话页 `[data-dockkit-pane]` / `[data-dockkit-float]` 改名 | 认不出右栏里的独立会话，右栏会话里回退主会话 |
| `[data-chat-flow-key]` 改名 | 阅读位置补偿找不到行锚点，退化为 no-op；折叠本身仍生效 |
| `[data-chat-turn]` 改名 | 封口认不出最新轮次（标题自身轮次值缺失时靠它兜底）；折叠本身仍生效 |
| 轮次标题的 `data-turn-process` 不再是轮次号 | 封口退回最近的 `[data-chat-turn]`；两处都落空时不封口 |
| 轮次带穿插输入（上游 `hasContent=false`） | 标题 `disabled` 且没有 `aria-expanded`：不参与点击折叠、锁定器不接管，只走封口 |
| 流式标记 `data-shimmer` 改名 / 消失 | 分不清哪个是仍在流式输出的组，会按普通封口吞掉后续输出（tail 的组体可见 / 只隐藏冻结旧成员规则都不再命中，新输出被藏进组体）；组结束后行为一致 |
| 组内容容器 `data-step-process-content` 改名 / 消失 | 流式组认不出成员包装，跳过整组不封（不写封口 / tail 标记、不冻结），不吞流式输出；已封口 tail 组也无法冻结旧成员 |
| 组根的 `data-chat-group-key` 改名 / 消失 | 静态标题 provider 取不到 groupKey，流式组头不写静态摘要（保留上游动态标题，可能继续显示「正在…」）；封口与冻结照常 |
| chat 命名空间静态标题词条（`message.stepProcess.*`）改名 / 消失 | 流式组头静态标题降级为翻译 key 或不可读，需要同步新的键名 |
| ui-conversation 的 `groupSource(` API 改名 / 消失 | 静态标题 provider 取不到分组 `counts`，流式组头不写静态标题（保留上游动态标题），不阻断封口 |
| 轮次过程标题滚出阅读线、展开步骤仍在读 | 阅读行按文档顺序继续向前找，不要求标题行仍在视口里 |
| `[data-composer-seat]` 消失 | 视口下边界退回滚动口底；被 composer 盖住的行可能被误判在视口内 |
| `[data-chat-following-tail]` 消失 | 在会话底部折叠时也会做阅读线补偿，可能把视图从底部拉开 |
| `[data-chat-motion]` 消失 | 认不出上游正在做帧补偿，可能和它的阅读位置保持叠加成二次滚动 |
| 滚动口没有几何 | 跳过补偿，折叠照常完成 |
| 没有仍可见的锚点 | 不补偿；按键仍然消费 |
| 补偿目标越过滚动范围 | 夹到 `0` 或最大滚动位置，只能尽量接近锚点原位 |
| 上游标题的 click 不再切换开合 | 按键会点击，但没有视觉变化；插件的目标收集仍会消费这一按 |
| 模态层打开 | 让给弹窗，不动作、不消费 |
| 运行中的轮次过程 | 上游 `disabled`，跳过；过程组与单步详情仍可按各自规则收起 |
| 锁定器未起作用（锁标记缺失） | 轮次过程重新参与折叠；封口不启用（不误藏内容） |
| `data-group-expanded-mode` 改名 / 消失 | 封口认不出平铺轮次；折叠后保持平铺，不丢内容 |
| `data-step-process-body` 改名 / 消失 | 封口的隐藏成员规则落空；组头显示、成员仍平铺（退化，不丢内容） |
| `:has()` 不支持 | 跳过封口，只告警一次；平铺形态不变 |
| 上游折叠动画在跑 | 由上游帧补偿接管；本插件不补 |
| 插件卸载 | 固定行、观察者与捕获监听随 scope 释放，按键恢复原状 |

`css-contract.json`（共 51 条）的 `turn-process-control`、`process-group-header`、`step-process-root`、`chat-flow-kind`、`step-disclosure-row`、`step-expandable`、`main-conversation-slot`、`chat-flow-row`、`chat-flow-turn`、`chat-following-tail`、`chat-motion`、`group-expanded-mode`、`step-process-body`、`step-process-content`、`group-live-shimmer`、`group-key-attr`、`static-title-locale-keys`、`group-source-api` 与已有的 `composer-seat` / `conversation-scroll` 契约一起在构建后校验这些锚点；缺一条时 `../scripts/check-css.mjs` 显式失败并写明退化后果。

-----

## 5. 封口：折叠后的形态对齐

“详细”模式下，最新一轮的中间过程是**平铺**的（组根带 `data-group-expanded-mode`，组头普通 `hidden`，组体可见），更早的轮次是**分组**的（组头可见、组体 `hidden="until-found"`）。加锁之后，上一轮在新消息到达时保持展开，于是“折叠样式”就是分组形态。

上游的“下一条输入才折起”策略（`collapseTiming: next-input`）会把上一轮也留在平铺态，直到下一条输入真正落进来；新一轮由通知 / 重启续写之类的方式触发时，页面上会**同时存在多个平铺轮次**。所以封口按作用域里所有仍平铺的组逐个判定（流式组再看是否存在可冻结旧成员），而不是只看最新一轮。

### 5.1 目标

按 `⌘⌥.` 后，所有可封口的平铺组立即呈现成分组形态：轮次过程标题仍展开，其下出现过程组标题；普通封口的成员行不可见，与“下一条消息发送过来之后”的 DOM 状态和几何一致。回合还在跑时没有轮次标题：已结束的平铺组都收成组头；最后一个仍在流式输出的组只在存在更早、非流式且尚未冻结的成员时才按 tail 规则封口（组体保持可见，组头收起时只隐藏冻结的更早、非流式成员；活跃成员与新输出继续显示在组头之后，组头显示静态摘要）；没有这样的成员时保持平铺、不显示组头。

目标组从 DOM 上取：**所有带 `data-group-expanded-mode`、组头可用、未封口或已封口 tail 仍有可冻结成员的组根**，所属轮次取它们各自的 `data-chat-turn`。这里**既不要求轮次过程标题，也不要求锁标记**，逐轮判断：

- 回合已结束（有 `[data-turn-process]` 标题）——该轮全部平铺组封口；锁定器接管得了的（带锁、`aria-expanded="true"`）与穿插输入的（`disabled` 且没有 `aria-expanded`）都一样；多个已结束轮次同时平铺时一起收；残留 `data-shimmer` 的最后一个流式组仍按 tail 规则写 tail 并冻结可冻结成员。
- 回合还在跑（**没有标题**）——所有已结束的平铺组都封口；组标题带流式标记 `data-shimmer`（上游 `TextShimmer active={!closed}`）的最后一个流式组，只有在 `freezableMembers(content).length > 0`（存在更早、非流式、尚未冻结的成员）时才按 tail 规则封口，只冻结更早、当前不在流式输出的成员，最后一个成员与仍在流式输出的活跃成员不冻结；没有这样的成员（只有当前流式成员、全部成员带流式标记、或只有最后成员）时不进候选、保持平铺、不显示组头；缺 `[data-step-process-content]` 的流式组也跳过不封。
- 已封口的组——只有带 `seal + tail`、仍流式、平铺且 `freezableMembers`（排除最后成员与流式成员）里还有未冻结的更早成员时才再次成为候选（重复按键冻结新变成“更早且非流式”的成员）；最后一个成员永远被排除；无 `tail` 的已封口流式组跳过。
- 上游已经把整轮折起（`aria-expanded="false"`）——跳过：正文不在屏上，封口没有意义。

### 5.2 动作与顺序

`src/collapse-seal.ts` 的 `sealableGroups` / `sealGroups`：

1. 收集所有仍平铺（`data-group-expanded-mode`）、组头容器里确有 `[data-process-activity]`、带 `data-chat-turn` 的 `[data-step-process]` 组根；按组根自己的 `data-chat-turn` 归属轮次。
2. 该轮有 `[data-turn-process]` 标题且 `aria-expanded="false"` → 跳过该轮（上游已折起）。
3. 流式组（组头里有 `data-shimmer`）必须能找到组内容 `[data-step-process-content]`，且 `freezableMembers(content).length > 0`（存在更早、非流式、尚未冻结的旧成员），否则跳过该组；满足条件时，未封口的进候选，已封口的只在带 `data-dsh-collapse-tail`、仍流式、平铺时进候选（最后一个成员被排除，不会因此无限成为候选）。非流式组未封口的进候选，已封口的跳过。
4. 未封口的组根写 `data-dsh-collapse-sealed`；仍流式且平铺的组写 `data-dsh-collapse-tail`，并把 `freezableMembers`（排除最后一个成员、以及自身或子树带 `STREAMING_MEMBER_SELECTOR` 的流式成员）中尚未冻结的更早成员逐个写 `data-dsh-collapse-frozen`；有 provider 时给组头按钮写 / 刷新静态标题属性。`sealGroups` 直接调用时也先检查：仍流式且平铺的组找不到组内容或 `freezableMembers` 为空则直接跳过（不写 SEAL / TAIL、不移 `hidden`、不设静态标题）。
5. 移除组头容器的 `hidden`。
6. CSS 接管：普通封口隐藏组体、组头展开时放回组体；tail 组体保持可见，组头收起时只隐藏冻结的旧成员（见 5.4、5.5）。

顺序固定为：采集阅读位置 → 封口 → 点击折叠目标 → 微任务补偿滚动。封口本身会明显改变高度，必须参与补偿；只折点击会让阅读位置漂移。`sealGroups` 返回发生变化的组数（新封口或新冻结了成员的组）；只有新冻结、没有点击时也会触发补偿。

### 5.3 为什么移除组头 `hidden`

上游 `useMotionHidden` 在 `hidden` 翻成 false 时，只有元素**还带** `hidden` 属性才会跑一次高度 reveal 动画。封口时把它移除，下一条消息到达、真正进入分组态时就不会再“从 0 高度长出来”，折叠前后无位移、无闪烁。

### 5.4 CSS

`SEAL_CSS` 共 7 段：

```css
/* 1. 普通封口：隐藏组体 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed]:has(> div > [data-process-activity]) > [data-step-process-body] { display: none !important; }
/* 2. 组头展开：放回组体 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed]:has(> div > [data-process-activity][aria-expanded="true"]) > [data-step-process-body] { display: block !important; }
/* 3. 组头容器被重新写回 hidden 时仍显示组头 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed] > div[hidden]:has([data-process-activity]) { display: block !important; }
/* 4. 流式 tail 组：组体保持可见 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > [data-step-process-body] { display: block !important; }
/* 5. 流式 tail 组、组头收起：只隐藏冻结的旧成员 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]):has(> div > [data-process-activity][aria-expanded="false"]) [data-step-process-content] > [data-dsh-collapse-frozen] { display: none !important; }
/* 6. 流式 tail 组静态标题：隐藏上游动态标题，只留第一个 leading 节点 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > div > [data-process-activity][data-dsh-collapse-static-title] > :not(:first-child) { display: none !important; }
/* 7. 流式 tail 组静态标题：用属性值显示静态摘要 */
[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > div > [data-process-activity][data-dsh-collapse-static-title]::after { content: attr(data-dsh-collapse-static-title); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
```

七段都要求「平铺 + 已封口」：下一条消息到达、`data-group-expanded-mode` 消失后全部自动失效，交回上游。前 3 段是普通封口 / 组头显示；第 4、5 段只在 `sealed + tail + 组头里仍有 [data-shimmer]` 时命中；第 6、7 段同样要求 `sealed + tail + shimmer`，且组头按钮带 `data-dsh-collapse-static-title`。前两段要求组头容器里存在 `[data-process-activity]`——上游结构变化时只会退化成“不封口”，不会出现“组头看不见、内容又被藏起来”。

### 5.5 流式 tail 组（tail / frozen / 静态标题）

- **触发与标记**：运行中轮次的最后一个流式组（组头 `data-shimmer`）只有在 `freezableMembers(content).length > 0`（存在更早、非流式且尚未冻结的成员）时才与其它已结束的平铺组一起封口；组根写 `data-dsh-collapse-sealed` 与 `data-dsh-collapse-tail`，组头容器 `hidden` 移除、组头显示。否则不进候选、不写这些标记、不移组头 `hidden`、不设静态标题，保持平铺（避免展开为空的组头）；同会话其它已结束的平铺组照常封口，没有其它工作时快捷键不消费。`data-shimmer` 消失后 tail 规则自动不再命中，回到普通封口（组体隐藏，组头展开则显示）；不需要观察器。
- **冻结范围**：只冻结 `[data-step-process-content]` 直接子成员里“更早且不在流式输出”的成员——`freezableMembers` 排除最后一个成员，以及自身或子树带 `STREAMING_MEMBER_SELECTOR`（`[data-streaming]`、`[data-running]`、`[data-state="running"]`、`[data-state="preparing"]`）的流式成员。最后一个成员、仍在流式输出的活跃成员、之后新追加的成员保持可见并继续输出在组头之后。组头 `aria-expanded="false"` 时 CSS 才隐藏冻结成员；组头展开时不命中冻结隐藏规则，可回看旧成员。
- **无已结束旧成员的流式组**：只有当前流式成员、全部成员带流式标记、或只有最后成员时 `freezableMembers` 为空——不进候选、不写 SEAL / TAIL、不移组头 `hidden`、不设静态标题，保持平铺（不会出现点开后为空的组头）。同会话其它已结束的平铺组照常封口；没有其它工作时快捷键不消费。
- **重复按键**：tail 组追加成员后，再次按键只冻结上次封口之后新变成“更早且非流式”的成员（例如某成员输出结束后）；已封口但当前没有新可冻结成员的 tail 组不重复候选；最后一个成员永远不冻结；没有可冻结成员时不消费。
- **缺组内容**：流式组找不到 `[data-step-process-content]` 时跳过整组（即使存在可冻结旧成员），不写封口 / tail 标记、不冻结，也不吞流式输出；已封口但没有 `data-dsh-collapse-tail` 的流式组跳过。
- **没有 shimmer**：按普通封口，不写 tail、不冻结。**新出现的过程组**不自动折叠，需要再按键。
- **静态标题**：组仍流式期间，组头 `[data-process-activity]` 按钮可带 `data-dsh-collapse-static-title` 属性（见 5.6）；CSS 第 6、7 段隐藏上游动态标题文本并用 `::after` 显示静态摘要。

### 5.6 静态组头标题（group-title）

- `src/group-title.ts` 的 provider 从 `uiConversation.binding(sessionId).snapshot.getSnapshot().views.grouped('chat').groupSource(groupKey).getSnapshot().data.summary.counts` 取数（组 key 来自组根的 `data-chat-group-key`，session 来自最近的 `[data-conversation-session]`）；`client.ts` 在 `locale` 与 `uiConversation` 就绪后注入 provider（`locale.bind('chat')`），卸载置 `null`。
- 文案复刻上游 `processTitle(summary, t)`：前 3 类映射 `message.stepProcess.done.<kind>`，空则 `done.thinking`；两项时第二项首字母小写、两项都带 `message.stepProcess.sharedPrefix` 时第二项去前缀后小写，用 `joinTwo` 拼接；三项用 `comma` 拼接；多于 3 项套 `more`。
- **口径**：`summary.counts` 保留上游整组统计口径（可能含仍在输出的活跃工具类别），不裁剪、不重算；动态状态由仍可见的活跃成员自己的行内标题显示。
- **CSS**：仅 `平铺 + sealed + tail + shimmer` 且按钮带 `data-dsh-collapse-static-title` 时，第 6 段隐藏按钮里除第一个子元素外的动态标题（保留 leading 图标 / 箭头），第 7 段 `::after` 用 `attr(data-dsh-collapse-static-title)` 显示静态标题（单行省略）。只有 tail 组真正封口时才会写入 `data-dsh-collapse-static-title`；没有可冻结成员而保持平铺的流式组不设该属性。`data-shimmer` 消失后两段不再命中，上游自己渲染静态标题；`sealGroups` 对不再流式的组顺手移除该属性。
- **降级**：provider 未注入 / 返回 `null` / 抛错，或 `data-chat-group-key`、会话根缺失，`groupSource` / `counts` 不可用时，不设属性（已有则移除），保留上游动态标题，不阻断封口与冻结；`clearSeals` 清理作用域内所有静态标题属性。

### 5.7 边界

- 锁定器未起作用（没有锁标记）：仍然封口——封口只按平铺组上的轮次值判定，不读锁标记。
- 穿插输入的轮次：`disabled` 且没有 `aria-expanded` 时照常封口（这是它唯一能收起的路径）；`aria-expanded="false"`（上游已把整轮折起）时不封口。
- 运行中的回合：没有轮次过程标题（上游 `TurnProcessNodeView` 只在 `turn.status === 'closed'` 时渲染），按平铺组上的 `data-chat-turn` 定位；所有已结束的平铺组都封口；最后一个流式组（组头带 `data-shimmer`）只在存在更早、非流式且尚未冻结的成员时按 tail 规则处理——只冻结这些更早成员，最后一个成员与活跃成员保持可见，新输出接在组头之后；没有可冻结旧成员时不封口、不显示组头，保持平铺（同会话其它已结束组照常封口）。回合结束后（标题出现）整轮封口，即使残留 `data-shimmer` 也写 tail 并冻结可冻结成员。
- 多个轮次同时平铺（“下一条输入才折起”策略下，新一轮由通知 / 重启续写触发）：一次按键把所有可封口的平铺组（含存在可冻结旧成员的流式组）收成组头，不需要按两次；没有可冻结旧成员的流式组保持平铺。
- 完全展开模式（verbose）：所有轮次的过程组都平铺；按键把它们全部收成组头，轮次标题 `disabled` 不参与点击折叠。
- 没有过程组 / 组头不可用：没有可封口组根。
- 右栏会话：与主会话同一规则——按键落在右栏会话页里时封口那一页所有可封口的平铺组；落点认不出时只封主会话。
- 封口后再按一次：没有可折项、没有可封口组（也没有 tail 组可冻结的新成员）时不动作、不消费；tail 组追加了新成员且其中已有可冻结的更早非流式成员时，再按会冻结它们并消费。
- 无可冻结旧成员的流式组：不进候选、不封口、不显示组头（不写 SEAL / TAIL、不移 hidden、不设静态标题），保持平铺；同会话其它已结束的平铺组照常封口；只有它一类候选时快捷键不消费。等其中更早成员不再流式（或追加新成员使其变为可冻结）后再按才封口。
- 流式组的降级：缺 `data-step-process-content` 的流式组跳过不封；没有 `data-shimmer` 的组按普通封口；新出现的过程组不自动折叠，需要再按键（5.5）。
- 静态标题的降级：provider 未注入 / 返回 `null` / 抛错，或组 key、会话根、`groupSource` / `counts` 不可用时保留上游动态标题，不阻断封口与冻结（5.6）。
- `:has()` 不支持：跳过封口并告警一次；平铺形态不变。
- 卸载：仍平铺的组写回组头 `hidden`，移除封口 / tail 标记、作用域内所有冻结成员与静态标题标记，并移除 `<style>`。
- 普通封口期间组体用 `display:none`，浏览器“在页面中查找”暂时找不到组内文本；tail 组体保持可见，只有冻结的旧成员在组头收起时是 `display:none`。真正分组态用 `hidden="until-found"` 可被 beforematch 找到。组根也不会补 `data-chat-paging-anchor`（锁定轮次不会跑上游折叠落点）。这些不影响视觉形态。

-----

## 6. 验证

```bash
node test/collapse-targets.test.mjs   # 准入、两层目标、作用域（主会话 / 右栏停靠页 / 浮窗 / 回退）、去重
node test/collapse-reading.test.mjs   # 阅读线、锚点、向前对齐、夹紧与跳过边界
node test/collapse-bridge.test.mjs    # 固定行、消费边界、焦点保持、终端捕获、右栏会话作用域、阅读补偿、卸载
node test/collapse-seal.test.mjs      # 封口目标（含无锁 / 穿插输入 / 上游已折 / 多轮同时平铺）、普通封口与流式 tail 封口（S⑧–S⑧h：最后 / 流式成员不冻结、重复按键、缺组内容、单流式 / 全流式无已结束旧成员不封口不显示组头、同会话只封已结束组、旧成员可冻结后再封口）、样式单例与清理（S⑨–S⑩）、静态标题属性（S⑪）
node test/collapse-interleaved.test.mjs  # 穿插输入轮次的端到端回归：封口、消费、组头可开合
node test/collapse-running.test.mjs      # 运行中长回合（R①–R⑥）：所有已结束组与可封口的流式组 tail 封口、追加新成员后再按只冻结可冻结旧成员、移除 shimmer 后不再候选、回合结束与跟尾不抛错、无已结束旧成员的流式组不消费、同滚动口只封已结束组
node test/group-title.test.mjs        # 组头静态标题：processTitle 复刻（中英文 / counts 0/1/2/3/>3）、provider 取数与缺失异常降级
node ../scripts/check-css.mjs         # DOM 锚点契约
```

手测：打开一个有多轮历史的会话，把视图滚到一段展开的过程中间，确认阅读线落在过程内部后按 `⌘⌥.` / `Ctrl+Alt+.`。长回合跑到一半、流式组里已有更早且已结束的成员时按同一键：所有已结束的平铺组与最后一个可封口的流式组立即变组头；最后一个流式组的组体保持可见，组头收起（`aria-expanded="false"`）时更早、非流式的旧成员被隐藏，最后一个成员与仍在流式输出的活跃成员仍可见并继续输出，新输出的行显示在组头之后。组头按钮此时显示静态摘要（由已结束步骤的 `summary.counts` 生成，不显示「正在…」动态标题）；点组头展开可回看冻结的旧成员。再追加新成员后按一次，会把已经结束、不再是最后的更早成员冻结，最后成员仍保持可见；等它跑完（`data-shimmer` 消失）、上游自己渲染静态标题后，自动回到普通封口（组体隐藏，展开组头可看全部成员）；之后新出现的过程组不会自动折叠。若最后一个流式组只有当前流式成员（或全部成员带流式标记、或只有最后成员），按 `⌘⌥.` 不封口、不显示组头，组保持平铺；同会话没有其它可折 / 可封口项时这一按不动作、不消费；同会话还有其它已结束的平铺组时只封那些组。等其中更早的成员输出结束（不再带流式标记）并追加了新成员后，再按一次才会封口，只冻结那个更早成员、新成员保持可见。若页面上同时有多轮平铺（例如通知 / 重启续写触发的新一轮，中间隔着一行用户消息），按一次就应把所有已结束的平铺组收成组头，不需要按第二次；再按一次不动作。若折叠后阅读线下方仍有可见行，该行应停在原来的屏幕位置；若整屏都被折叠内容占满，向前第一个不会被折叠的行应落在阅读线下 3px。再验证边界：在会话底部跟随尾部时折叠，视图留在底部；焦点放在 composer 或终端里，焦点不移动；模态弹窗打开或长按组合时不折叠、不消费。最后在父会话面板里把子智能体会话「在侧边栏打开」：焦点落在右栏 composer 时按同一键只收右栏那一页，主视图不动；回到主视图 composer 再按只收主会话。
