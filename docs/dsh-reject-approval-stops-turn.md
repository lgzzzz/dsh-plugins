# 拒绝审批即停（宿主半部插件）

> **概述**：授权卡上点「拒绝」后，本插件立即停止当前回合——会话保持打开，你接着输入的提示词
> 作为新回合执行。它只挂 `approval/request` 与 `session/event` 两个已有事件，宿主半部一个文件，
> 没有客户端 UI，也不改上游代码。效果与点「停止」一致：被拒工具的结果留在历史里，已启动的
> 兄弟工具调用被中止，排队消息保留。

-----

## 1. 为什么需要一个插件

上游把「拒绝」实现成一次工具失败：`ApprovalOutcome` 的 `rejected` 被工具管线翻译成
`ApprovalError`（`APPROVAL_REJECTED`，文案 `the user rejected tool "<name>"`），回合照旧继续，
模型在下一步看到这条拒绝，自行决定接下来做什么（`@deepseek-ai/dsh-tools` 的 `src/pipeline.ts`
`serviceAsk`）。想补一句「换成这么做」的用户只能等模型动完再发消息。

授权期间输入框也不可用：审批卡接管了 composer 链（`conversation.composer` 的 `overlay: true`），
后备输入区被 `display:none`。于是「拒绝之后说一句」至少要走「拒绝 → 卡片消失 → 输入框回来 →
发消息」四步，而模型在这段时间里已经在继续跑。

本插件把拒绝升级成中止：拒绝已定局的那一刻停回合，`turn/end` 以 `aborted(user)` 收尾，输入框
立刻可用，你下一条提示词是干净的新回合。

-----

## 2. 拒绝即停 vs 在授权卡里写修改意见

两种做法在「等用户输入」的时间上等价：授权卡挂着时回合卡在工具调用上，等你写字；停下来等你
打字，也是等。差别在阻塞期间的状态与实现成本。

| 维度 | 授权卡内写修改意见 | 拒绝即停（本插件） |
| --- | --- | --- |
| 在哪打字 | 卡片里的小输入框（composer 被卡片占着） | 正常输入框：附件、模型、历史、滚动都在 |
| 回合状态 | 回合活着，卡在工具调用上 | 回合结束（`turn/end: aborted(user)`） |
| 模型看到的 | 拒绝 + 同一回合里补的一句话（steer） | 拒绝（工具结果保留）+ 下一条新回合的提示词 |
| 拒绝后模型还会不会乱动 | 会：拒绝返回后先走一步，你的意见稍后才到 | 不会：回合立即终止 |
| 并行工具批次 | 兄弟调用照常跑完 | 与「停止」一样被中止 |
| `agent/turn-stopping` 钩子（如工作区改动摘要） | 照常跑 | 不跑（「停止」同样） |
| 实现面 | 客户端半部整卡接管：重画审批卡、复刻命令预览、鸭子类型调内部 `PendingApproval.answer()`、键盘桥让位、第二条 steer 消息 | 宿主半部一个文件：两个已有事件的监听 + `Agent.cancel()` |
| 覆盖的客户端 | 只有 Web 授权卡 | 所有应答者（Web、ACP、SDK） |
| 竞态 | 拒绝先落地、意见后到，中间模型可能重试被拒动作 | 无 |

结论：阻塞既然等价，为「写意见」多养一个整卡接管不划算；停止方案代码量约为其十分之一，语义也
更接近「这条我不干，重来」。代价只有两条，且都与用户主动点「停止」时一致：同回合的收尾钩子
不跑、在飞的兄弟工具被中止。若哪天要「拒绝后仍留在本回合让模型改」，才需要授权卡内写修改意见。

-----

## 3. 实现：两个钩子与一条时序约束

### 3.1 `approval/request`（`prepend: true`）只观察

包装监听排在任何应答者（Web 授权卡、ACP、SDK）之前，把应答链结果原样返回，仅在结果为
`rejected` 时给该会话记一次「交互式拒绝」。`prepend` 让插件不依赖装载顺序：后装载的应答者
仍在 `next()` 之内。

### 3.2 在 `approval/decided` 处停回合

`session/event` 收到 `approval/decided { outcome: 'rejected' }` 且该会话有记录时，消费一条记录，
取 `ctx.agents.get(sessionId)`，晚一个微任务调用
`agent.cancel({ kind: 'user' }, { keepInbox: true })`。

晚一个微任务的原因是时序：`session/event` 在 session store 的 append 发布窗口内同步触发
（`entry.appending = true`），此时嵌套 append 会抛错；微任务既离开发布窗口，又远早于下一步
模型请求。

### 3.3 为什么不能在包装里直接取消

`ApprovalService.decide()`（`@deepseek-ai/dsh-user-approval` 的 `src/index.ts`）把应答链结果与
`req.signal` 的 abort 赛跑。`approval/request` 的包装监听在 `next()` 之后才拿到结果，此刻瀑布
尚未 settle；这时 abort 回合信号会让 abort 先赢，结果被改写成 `cancelled`——审计记 `cancelled`，
工具结果变成 `aborted before dispatch`，拒绝信息整个丢掉。`approval/decided` 是唯一
「结果已定局、abort 竞速监听已移除」的时刻。

### 3.4 为什么需要一条「交互式拒绝」记录

`approval: 'never'` 策略在分发前直接返回 `rejected`，根本不进 `approval/request` 瀑布。于是
「包装监听被调用过」= 「这次拒绝来自交互式应答者」，记录就是这条判据。没有记录的
`approval/decided: rejected`（策略自动拒绝、历史重放）绝不触发停止。记录在 `turn/end` 时清空，
避免结果没写成事件时留下残留。

0.3 起共享授权卡多了可选的 `rejectCountdown`（拒绝按钮显示倒计时，由 CUA
`ApplicationApproval` 从阻塞提问的 `autoReject` 传入；普通工具审批的 `ApprovalPanel` 不传，
工具审批卡没有倒计时）。它属于 **question** 域：CUA 的应用授权、首次使用提示与系统输入授权
直接经 `userQuestions.ask()` 提问（带 `timeoutMs`），超时以 `ASK_TIMED_OUT` 结束问题，不经过
`approval/request`，也不会写出 `approval/decided: rejected`。所以倒计时到期 / 自动拒绝不会被
本插件当成「用户亲手拒绝」，不会停回合；只有工具审批应答链返回 `rejected` 并落成
`approval/decided` 时才停。

### 3.5 停回合用的语义

`Agent.cancel({ kind: 'user' }, { keepInbox: true })` 与用户点「停止」、或宿主
`session/cancel` 命令（`@deepseek-ai/dsh-api-session-controller` 的 `src/commands.ts`）走同一条
通路：终止当前回合、保留排队消息。结果：

- 被拒工具的结果先入日志（管线在 `rejected` 下无条件走 denial 分支，且批次在判定 abort 之前
  提交结果），模型下一回合看得到 `Error: the user rejected tool "<name>"`；
- 已启动的兄弟工具调用按停止语义中止，未启动的记 `aborted before dispatch`；
- `agent/turn-stopping` 钩子不跑；
- 取消窗口内发出的新提示词按 next-turn 排队，排队消息随 `keepInbox` 保留。

-----

## 4. 行为与边界

| 场景 | 行为 |
| --- | --- |
| 点「拒绝」 | 回合结束（aborted/user），拒绝结果留在历史，输入框可用 |
| `dsh-global-keyboard-shortcuts` 的 `Esc` 代答拒绝 | 同上（同一条 `rejected` 通路） |
| 点「允许一次」「总是允许」 | 不变，不停回合 |
| `approval: 'never'` 策略自动拒绝 | 不停（没有交互式记录） |
| CUA 应用授权 / 首次使用提示 / 系统输入的倒计时自动拒绝（`timeoutMs` + `autoReject`） | 不停：走 `user-questions` 提问链，以 `ASK_TIMED_OUT` 结束，没有 `approval/request` 与 `approval/decided`；普通工具审批卡不显示倒计时 |
| 无应答者、请求被撤（`unavailable` / `cancelled`） | 不停 |
| 用户先点「停止」再点拒绝（或反之） | `cancel` 幂等；回合已中止时重复取消无副作用 |
| 子智能体的审批被拒 | 停止该子会话的回合；父会话观察到子回合被中止 |
| 同一批次多个并行工具 | 已启动的按停止语义中止，未启动的记 `aborted before dispatch` |
| 队列里有排队消息 | `keepInbox: true` 保留，回合收敛后按队列继续 |
| ACP / SDK 客户端的拒绝 | 同样停回合（profile 级行为，v1 不提供按客户端关闭的开关） |
| 别的插件用 `prepend` 直接认领审批（如 `dsh-auto-approve-plugin-manager` 的 `allowed-once`） | 不进拒绝分支，不受影响 |

-----

## 5. 安装、验收与停用

挂载与其它插件相同（见[插件挂载、卸载与生效](plugin-mounting.md)）：在运行中的 DSH 里用
「设置 → 插件」或 `plugin_manager` 工具（target 指向插件目录）。插件没有配置项，也没有客户端半部。

验收：

1. 让一个需要授权的动作弹卡（例如写工作区外的文件触发沙箱升级），点「拒绝」：卡片消失、回合
   立即结束、输入框可用；发一句新提示词，作为新回合正常执行。
2. 同一张卡点「允许」：回合照旧继续，行为不变。
3. 把权限预设切到「自动拒绝」（`approval: 'never'`）后触发需要授权的调用：工具直接失败，
   **回合继续**。
4. 日志核对：`~/.dsh/sessions/<工作区>/session-<id>/session.v4.jsonl.zstd` 解压后可见
   `approval/decided { outcome: 'rejected' }`、紧随的 `tool/result`（拒绝文案），以及
   `turn/end { reason: { kind: 'aborted', reason: { kind: 'user' } } }`。

停用：卸载本 bundle。停回合是插件唯一行为，卸载后回到上游「拒绝但继续」。

-----

<details>
<summary>上游契约（contract.json 的 5 条）</summary>

| 契约 | 位置 | 失效后果 |
| --- | --- | --- |
| `approval/request` 瀑布事件 | `dsh-user-approval/lib` | 包装监听挂不上，拒绝不再触发停回合 |
| `approval/decided` 审计事件 | `dsh-user-approval/lib` | 等不到结果落定点，停回合永不触发 |
| `rejected` 结果字面量 | `dsh-user-approval/lib` | 停回合条件不再命中 |
| `session/event` 发布 | `dsh-session-store/lib` | 观察者收不到审批结果 |
| `CancelOptions.keepInbox` | `dsh-agent-loop/lib` | 排队消息的保留语义失效 |

`pnpm --filter dsh-reject-approval-stops-turn check:css` 逐条 grep 这些 token，上游改名时显式失败。

</details>
