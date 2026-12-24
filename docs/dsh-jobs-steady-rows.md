# dsh-jobs-steady-rows：前台任务单独一栏，阅读不再被打断

> **概述**：会话面板的「后台任务」**只管后台任务**；前台命令单开一栏「前台任务」——跑满 1 秒才
> 出现，任务一结束就从这一栏消失（历史行与终态行都不留）。展开着的命令输出在行搬家、上方行
> 增减时**停在屏幕原处**。纯客户端插件：不改上游产物、不改 profile、不加宿主半部，从 profile
> 移除即恢复原样。

-----

## 它做的是什么

| | 行为 |
|---|---|
| 分栏 | 「后台任务」只显示后台任务；「前台任务」只显示前台命令（排在它上面） |
| 前台门槛 | 前台任务从本页第一次见到起跑满 **1 秒**才出现；几十毫秒到几百毫秒的命令完全不出现 |
| 前台收尾 | 结束即消失：`job/settled` 一到（0.4 的前台任务本来就不在 roster 里），这一栏里就没有它；不合成「已结束」行，也不留停留时间 |
| 后台任务 | 立即显示、没有门槛；因为前台行被挡住，它不再被瞬时命令顶动 |
| 前台输出 | 点一行就地展开实时输出（挂载即开观测流、收起即关）；终端的复制、换行、固定高度滚动都由上游终端卡片提供 |
| 输出锚定 | 展开着的输出块发生位移时补面板 `scrollTop`，停在屏幕原处（两个分区都适用）；读者自己滚过面板就交还镜头 |
| 不碰的东西 | 上游产物与类名、样式表、React 状态、行的显示顺序、模型侧 job 语义（超时转后台 / `job_output` / `job_kill`）、profile |

两个阈值都在 `src/constants.ts`：`FOREGROUND_SHOW_AFTER_MS`（1000，出现门槛）、
`CLASSIFY_GIVE_UP_MS`（2000，分类兜底）。

-----

## 为什么能分开

上游的 `JobView`（浏览器看到的那一行）**没有**「前台还是后台」的标记，也没有创建它的调用 id，
所以判不出来。真正的依据在会话事件里（都是持久事件，客户端事件窗口原样投递）：

| 事件 | 本条给出 |
|---|---|
| `tool/call` | `callId` → 工具名与参数（`run_in_background`） |
| `job/registered` | `jobId` → 创建它的 `toolCall.callId`、标签、种类、登记时刻 |
| `job/settled` | `jobId` → 真实终态（`status` / `detail` / `exitCode` / `finishedAt`） |
| `tool/result` | `message.toolCallId` → 调用已返回（用于识别超时转后台） |

判定规则：

- 只有 `bash` / `pwsh` 会在前台调用时登记 job，并在 settle 后把记录 `registry.remove` 掉；
- `workflow` / `terminal` 的 job **只在 `run_in_background: true` 时**才登记；
- 于是：`name ∈ {bash, pwsh}` 且 `run_in_background !== true` → **前台**，其余 → **后台**；
- 调用已经返回而任务还在跑（超时转后台）→ 改判**后台**（看 `tool/result` 与 `job/settled` 的先后）；
- 取不到创建调用（事件窗口之外）→ **待定**，两栏都不显示，最多 2 秒后按后台放行。

0.4.0-alpha.1 的 `job-registry-detach` 把前台 shell 调用登记成 `attached: true`：`job.list`
（`jobs.state.rows`）按 `!job.attached` 把它们过滤掉，超时 `detach()` 之前都不会出现在 roster 里。
分类规则本身不变——`job/registered` / `job/settled` 仍照常写进会话事件——但「前台栏从 roster 里
看得见的那一行」这个旧前提不再成立（见下一节）。

-----

## 前台任务的两栏怎么来的

```text
             ┌─ 会话事件窗口（ctx.sessions.binding(id).eventSource）
             │    tool/call · job/registered · job/settled · tool/result
             ▼
      事实索引（按窗口增量吃事件，纯数据）
             │
  roster ────┼─────────► 共享源（包装 ctx.jobs.state，只放行后台行）
             │                                    └─► 上游「后台任务」活动读它
             │
             │          前台源（roster 行 + 事实合成的 attached 行 · 门槛 1s · 结束即消失）
             └─────────►                                        └─► 本插件「前台任务」活动
```

- **共享源**：包的还是 `ctx.jobs.state` 的那两个方法（同版本快照身份稳定、订阅扇出、卸载复原），
  只是过滤规则换成「只放行后台行」；面板标题的「运行中」圆点读的也是它，于是只反映后台任务。
- **前台源**：候选行有两份来源，合并后按 `jobId` 去重：
  - roster 里这一会话已有的行（读**包装之前**抓下来的原方法，否则自己被挡掉）；状态更鲜，
    还可能带 `stopping`；
  - 事实里判为**前台**、roster 里又没有的行，用 `job/registered` 的 `jobId` / `kind` / `label` /
    `startedAt` 合成一条 `JobRowView`，`job/settled` 一到就带上终态（随后被投影当非活动行去掉）。

  0.4 的 attached 前台任务只走第二条路：`job.list` 不把它们放进 roster。因此前台源也不会只从
  `raw.rows` 的键推会话——每个 `observe` 过的会话都是事实同步对象，否则连事件窗口都接不上。
  定时器只有**一个**，盯最早的门槛到期。
- **展开输出**：面板从**前台活动快照**（`useForeground(sessionId)`，按会话的 keyed hook）里找那一行，
  不再在 roster 里找（attached 行不在那里）；`observed` 仍读未过滤的 `jobs.state`，观测流走公开的
  `jobs.observe` → `job.follow`——它按 `registry.get` 读任务，不按 attached 过滤。
- **前台活动**：0.3 起会话面板只认 `sessionPanelActivities`，运行中的工作统一由面板用同一套
  「活动行」渲染（`li[data-activity-item]` → `div[data-activity-row]`，展开时多一个
  `div[data-activity-content]`），上游也不再导出可复用的行组件。所以本插件自己注册一个活动
  `foreground-jobs`（order 290，排在 `background-jobs` 的 300 之前），把每行任务映射成活动项
  （`status` / `text` / `time` / `onStop`）交给面板；状态点、悬停卡片、时长、停止按钮、折叠
  都由面板负责，插件不画行。
- **不进口「会话岛」**：活动声明 `showOnIsland: false`，否则每跑一条超过 1 秒的命令，标题栏的
  会话岛都会闪一下计数（自建分区本来就不参与）。

-----

## 时序（前台任务的一条命令）

| 时刻 | 发生什么 |
|---|---|
| t=0 | `tool/call` / `job/registered` 还没到 → 判不出，不显示（0.4 的 attached 行不进 roster） |
| t≈10ms | 两条事件到齐 → 判为前台，开始计时（attached 行照样从事件来） |
| t=1000ms | 满门槛 → 出现在「前台任务」，同时记下「首次出现时刻」 |
| t=3s | 命令结束：`job/settled` 到达 → 这一栏里那行同步消失，不显示「已结束」 |
| 全程 | 若读者展开着它的输出，输出块在行搬家时停在屏幕原处 |

不到 1 秒就结束的命令从不出现；结束之后也不再回来——终态只留在对话里的工具行，不在这一栏里
追加一行。0.4 的前台任务只在超时被 `detach()` 后才进入 roster（转后台）；普通结束由
`job/settled` 会话事件判定。

-----

## 输出锚定（两个分区通用）

`MutationObserver` 盯整页结构变化 → 合并到一帧 → 找「当前展开的那一行（`[data-activity-row]` 且
`data-expanded="true"`）→ 它所在 `<li>` 里的 `[data-activity-content]`」（**面板里任何一个活动的行都算**）
→ 和上一次量到的顶边比较，差多少就把面板 `scrollTop` 补多少。判展开看行身的 `data-expanded`，
不看按钮的 `aria-expanded`——分区折叠、分组折叠也带它，只看按钮会撞车。规则：

- 只在输出块真的落在面板可视范围里时补；读者已经滚开就跳过并丢掉基线；
- 面板的 `scroll` 事件把基线重置成新位置——读者自己滚（或别的插件滚）就交还镜头；
- 1px 以内不动；写入被浏览器夹到边界时重新量一次再记基线，避免下一帧再补出现来回抖。

-----

## 文件职责

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-jobs-steady-rows/src/client.ts) | 浏览器入口：字典、事实中心、前台源、后台过滤、前台分区、输出锚定 |
| [`src/constants.ts`](../dsh-jobs-steady-rows/src/constants.ts) | 两个阈值 + 锚定阈值 |
| [`src/facts.ts`](../dsh-jobs-steady-rows/src/facts.ts) | 纯数据：三条事件 join 出「前台 / 后台 / 待定」与真实终态 |
| [`src/facts-index.ts`](../dsh-jobs-steady-rows/src/facts-index.ts) | 按会话接事件窗口、按增量吃事件、变化通知 |
| [`src/foreground.ts`](../dsh-jobs-steady-rows/src/foreground.ts) | 纯时间线：1 秒门槛、露面后保持、结束即消失 |
| [`src/foreground-activity.ts`](../dsh-jobs-steady-rows/src/foreground-activity.ts) | 注册 `sessionPanelActivities` 活动 `foreground-jobs`（order 290、不进会话岛） |
| [`src/activity-items.ts`](../dsh-jobs-steady-rows/src/activity-items.ts) | 纯映射：一行任务 → 活动项（status / text / time / onStop） |
| [`src/foreground-source.ts`](../dsh-jobs-steady-rows/src/foreground-source.ts) | 前台活动的每会话快照源：roster 行 + 事件事实合成的 attached 行 + 单个定时器 + 身份稳定的活动项数组 |
| [`src/foreground-output-slot.ts`](../dsh-jobs-steady-rows/src/foreground-output-slot.ts) | 把输出面板注册到活动内容槽 `conversation.session.panel.activity.item.content`（key = 活动 id）；注入未过滤 roster（`observed`）与按会话的前台活动快照（keyed hook） |
| [`src/foreground-output.tsx`](../dsh-jobs-steady-rows/src/foreground-output.tsx) | 展开后的输出面板：从前台活动快照找行、开观测流、交给 `TerminalBlock` 渲染 |
| [`src/terminal-labels.ts`](../dsh-jobs-steady-rows/src/terminal-labels.ts) | 纯映射：本插件字典 → `TerminalBlock` 要的那组标签 |
| [`src/roster.ts`](../dsh-jobs-steady-rows/src/roster.ts) | 共享 roster 的「只放行后台」过滤（含待定兜底） |
| [`src/anchors.ts`](../dsh-jobs-steady-rows/src/anchors.ts) | 锚点与查询：面板、活动行、展开内容块 |
| [`src/plan.ts`](../dsh-jobs-steady-rows/src/plan.ts) | 纯几何：要写入的目标 `scrollTop` |
| [`src/pin.ts`](../dsh-jobs-steady-rows/src/pin.ts) | 输出锚定的时序与副作用 |
| [`index.ts`](../dsh-jobs-steady-rows/index.ts) | 宿主半部空实现 |
| [`contract.json`](../dsh-jobs-steady-rows/contract.json) | 上游契约（29 条） |

-----

## 上游契约与校验

`contract.json` 逐条 grep 安装产物，分五类：

| 类别 | 钉住的事实 |
|---|---|
| 数据层（`dsh-api-job-controller/lib`、`dsh-api-job-controller/src`、`dsh-client-ui-jobs/lib`） | `state` 上的 roster 模型与 `getSnapshot` / `subscribe`、整组替换帧、分区与圆点读 `ctx.jobs.state`、`running` 状态字面量；0.4 的 attached 语义：`job.list` 的 `!job.attached` 过滤、`job.follow` 按 `registry.get` 读任务（不排除 attached） |
| 事件层（`dsh-jobs-local/lib`、`dsh-jobs/src`、`dsh-session/src`、`dsh-tool-bash/src`、`dsh-tool-bash/lib`） | `job/registered` / `job/settled` 的写入、事件里的 `toolCall`、`tool/call` 与 `tool/result` 事件、`tool/result` 的 `message.toolCallId`、`run_in_background` 参数、bash 前台调用以 `attached: true` 登记、前台调用 settle 后的 `registry.remove` |
| 活动层（`dsh-client-ui-jobs/lib`、`dsh-client-ui-session-panel/lib`） | 上游活动 `background-jobs` 的注册与 `observe` 读 `ctx.jobs.state`、活动分栏的「进行中 / 已结束」分档 `groupActivityItems` |
| DOM 层（`dsh-client-ui-session-panel/lib`） | `data-session-panel-activities`（分栏根）/ `data-activity-row`（行身）/ `data-expanded`（展开态）/ `data-activity-content`（展开内容块）、可开合的 `action.kind === 'expand'` 判据、活动内容槽名、面板根与 `overflow-y: auto` |
| 终端层（`dsh-client-ui-primitives/lib`） | `TerminalBlock` 导出的终端卡片（前台输出面板用它渲染） |

`pnpm --filter dsh-jobs-steady-rows check:css` 在上游改名时显式失败，而不是让行为在页面上静默失效。

-----

## 已知残留

- **面板重开后**：事件窗口之外的老任务判不出前后台；roster 里的旧任务最多 2 秒后按后台放行。
  0.4 的 attached 前台任务不在 roster 里，缺创建调用时判不成前台，也就不会出现。
- **attached 行只有 registered / settled 两档事件**：结束前看不到 `stopping`；点停止后由面板自己
  的 stopping 状态接住，活动项仍是 `running`，直到 `job/settled` 让它消失。
- **结束时看不到收尾输出**：行一结束就消失，展开着的输出面板随之收起；命令的完整输出与退出状态
  留在对话里的工具卡片（以及 `job_output` 的语义）中。
- **只有 bash / pwsh** 的调用被认作前台任务来源；以后出现同类工具需要扩白名单（`src/facts.ts`）。
- **「运行中」圆点**只反映后台任务，不再为前台任务亮。
- **超时转后台**的前台命令会改判到「后台任务」（调用返回、任务还在跑）；它此后按后台任务处理。
- 输出锚定在面板内容本来就不能滚动时无从补偿。
- **输出只保留尾部**：展开面板显示的是客户端缓存的最后一段输出，开头被丢时面板上方会写明；命令的完整
  输出与退出状态仍在对话里的工具卡片中，任务一结束行就消失、面板随之卸载。
- **1 秒门槛的起算点**：活动被面板 hold 就订阅（标题栏开关也会 hold），所以门槛从「会话被观察」起算，
  而不是「面板打开」；面板中途打开时，已在跑超过 1 秒的任务会立刻出现。

-----

## 挂载与验证

```powershell
pnpm --filter dsh-jobs-steady-rows build
pnpm --filter dsh-jobs-steady-rows typecheck
pnpm --filter dsh-jobs-steady-rows test        # 事实 / 时间线 / 数据源 / 几何 / 锚定 / 产物装载
pnpm --filter dsh-jobs-steady-rows check:css   # 上游契约（29 条）
```

```powershell
./add-plugins.ps1                     # 仓库里所有带 dsh.bundle 的 dsh-* 目录一起挂
```

挂载后不需要重启 `dsh web`：profile 开着 HMR，已打开的页面会收到客户端插件图更新。要确认行为：

1. 连跑几条瞬时命令（`ls`、`git status`）：「前台任务」与「后台任务」都不出现行；
2. 跑 `sleep 3`：约 1 秒时出现在**前台任务**，结束后立刻消失；后台任务分区全程无它；
3. `run_in_background: true` 起一条：立刻出现在**后台任务**（没有 1 秒门槛），结束留在「已结束」组；
4. 展开前台任务的输出，等它结束：行立刻消失、输出面板一起收起，输出块位置不跳；
5. 展开后台任务里某条的输出，再跑一条 >1 秒的前台命令：新行出现在另一栏，展开的输出不移动；
6. 关掉插件：恢复「后台任务里前后台混排 + 瞬时命令闪现」。

-----

## 与 `dsh-jobs-detail-reveal` 同开

两个插件都写 `[data-session-panel]` 的 `scrollTop`，但职责不同：detail-reveal 只在点开后的校正窗口里把详情滚进可视区，本插件只在结构变化时把展开的输出钉在屏幕原处。用假 DOM 实测（面板 757px、详情 340px，行搬家分别发生在校正窗口内与 reveal 收手后）：

- reveal 收手后再行搬家：本插件按「输出块屏幕位置不动」补偿，屏幕上的详情停在 reveal 当时的位置；只装 reveal 时详情会随行搬家整体下移、下沿被面板切掉；
- reveal 仍在校正时行搬家：两份写入同帧叠加，最多让到位时间延后一帧，最终位置与只装 reveal 时相同；
- 三种时序均收敛、0 次来回振荡——后写者会按最新的几何重算，不会互相拉扯。

-----

## 进一步探索

- [dsh-jobs-detail-reveal](dsh-jobs-detail-reveal.md) —— 点开命令详情时把输出整块滚进可视区（同一个滚动口的另一种用法）。
- [DSH 插件需求族与作用边界](plugin-scope.md) —— 为什么「分栏 + 门槛 + 输出锚定」算一个需求族。
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— `data-*` 锚点为什么比哈希类名可靠。
