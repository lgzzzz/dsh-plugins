# 跳过提问即停回合（宿主半部插件）

> **概述**：提问卡上把整批问题都点「跳过」再提交，或直接关掉提问卡之后，本插件立即停止
> 当前回合——会话保持打开，你接着输入的提示词作为新回合执行。它只挂 `session/event` 一个
> 已有事件，宿主半部一个文件，没有客户端 UI，也不改上游代码。效果与点「停止」一致，也与
> 授权卡点「拒绝」后的 [`dsh-approval-reject-stops-turn`](dsh-approval-reject-stops-turn.md)
> 一致。

-----

## 1. 为什么需要一个插件

上游把「跳过」实现成一次成功的提问工具调用：模型拿回一批空答案（`selected: []`、没有
`custom`），回合照旧继续。用户关掉提问卡则让这次调用以 `ASK_CANCELLED` 失败，同样是回合
照旧继续。两种结果都只是告诉模型「这次没答案」，接下来做什么仍由模型决定，用户想补一句
「换个做法」只能等它动完。

提问期间卡片接管了 composer 链：输入框不可用，模型在等你的答案。停止方案把「等答案」换成
「等下一句提示词」，阻塞时间不变，但停下来之后输入框立刻可用，下一条提示词是干净的新回合。

### 作用范围与边界

本包只处理 `ask_user_question` 这一种提问表面：授权卡由 `approval/request` 与
`approval/decided` 驱动（见 `dsh-approval-reject-stops-turn`），提问卡由工具结果与
`user-question-reply` 消息驱动，两套锚点、两种失败模式互不相干，失败时也只坏掉各自那一条。
两者共享的只有「停回合」这一条 `Agent.cancel` 通路，所以这里不复用代码，只复用语义。

计划确认（`exit_plan_mode` 的 `plan-review`）与带 `approval` 意图的提问不在此列：它们的
「拒绝 / 不同意」是一个真实选项，属于作答而不是跳过，模型需要读到这个答案。

0.3 起阻塞提问可以带 Host 超时（`timeoutMs`）：到期后 Host 结束等待，提问以
`ASK_TIMED_OUT` 失败，这是自动超时而非用户跳过 / 取消，本插件不停回合。CUA 的首次使用提示、
应用授权与系统输入授权虽然也用阻塞提问并带超时（`autoReject` 倒计时），但它们直接经
`userQuestions.ask` 提问，不经过 `ask_user_question` 工具调用，本插件不跟踪这类提问。

-----

## 2. 三种「拒绝回答」的形态

| 形态 | 用户动作 | 上游结果 | 本插件 |
| --- | --- | --- | --- |
| 跳过整批 | 每个问题都点「跳过」，再提交 | 工具成功返回，`answers` 每项 `selected: []` | 停回合 |
| 关掉提问卡 | 点右上角关闭（阻塞式提问卡没有 callId，关闭即 `cancel`） | 工具失败 `ASK_CANCELLED` | 停回合 |
| 迟到的跳过 | 定时提问超时后，从提问行回答并全部跳过 | steer 一条 `user-question-reply` 用户消息 | 停回合 |

定时提问（`mode: 'timed'`）的卡片以 callId 为键，关闭只把面板从 composer 座位收起
（`hide`），请求仍然可答，所以关闭不算拒绝；超时后工具返回 `pending`，也不算拒绝——用户
还能回答。此时若用户最后整批跳过，答案作为一条 steer 消息进来，插件按第三种形态停回合。
阻塞提问的 Host 超时（`ASK_TIMED_OUT`）同样不算拒绝，见下一节。

-----

## 3. 实现：一个监听与两条时序约束

### 3.1 只跟踪提问调用

`tool/result` 只带 `message.source.callId`，不带工具名，所以归属要靠 `tool/call` 记录：
`name` 是 `ask_user_question` 时记下 callId，结果认领一次即删除，`turn/end` 清空该会话的
残留记录。别的工具即使返回同形的 `{ answers: [...] }` 也不会被误判。

### 3.2 两个判据

- 整批跳过：结果是单块文本 JSON，`answers` 非空且每一项 `selected` 为空、`custom` 缺省或
  只有空白。部分问题被跳过、其余有作答时不算拒绝——用户毕竟答了问题。
- 取消：`tool/result` 的 `error.code` 是 `ASK_CANCELLED`。`ASK_ABORTED`（回合已经被停止）
  与 `ASK_TIMED_OUT` 都不算；`ASK_TIMED_OUT` 既来自定时提问的本地超时，也来自 0.3 起阻塞
  提问的 Host 超时（`timeoutMs`）。

### 3.3 停回合的时机

停回合不在事件处理里同步做：`session/event` 在 session store 的 append 发布窗口内同步触发，
此时嵌套 append 会抛错。故晚一个微任务调用
`Agent.cancel({ kind: 'user' }, { keepInbox: true })`，与用户点「停止」走同一条通路。

迟到答案的路径上，回合可能已经自然结束；`Agent.cancel` 在没有活动回合时是空操作，也不会
影响之后的回合。

-----

## 4. 行为与边界

| 场景 | 行为 |
| --- | --- |
| 单问题点「跳过」并提交 | 回合结束（aborted/user），跳过结果留在历史，输入框可用 |
| 多个问题全部跳过 | 同上 |
| 跳过部分问题、回答其余 | 不停，模型照常继续 |
| 关掉阻塞式提问卡（X / `Esc`） | 回合结束，历史里留下 `ASK_CANCELLED` 的工具错误 |
| 正常选择选项或填写自定义答案 | 不变 |
| 带 `approval` / `plan-review` 意图的提问里选「拒绝 / 不同意」 | 不停：那是作答 |
| 定时提问超时 | 不停：工具返回 `pending`，问题仍可回答 |
| 阻塞提问的 Host 超时（`timeoutMs`） | 不停：工具以 `ASK_TIMED_OUT` 失败，属自动超时；CUA 直接经 `ask()` 的提问不在本插件跟踪范围 |
| 定时提问的超时答案整批跳过 | 停回合（消息 steer 进来时若回合已结束则无事发生） |
| 用户先点「停止」再提交跳过（或反之） | `cancel` 幂等，回合已中止时重复取消无副作用 |
| 同一批次还有别的并行工具 | 与「停止」一样中止已启动的兄弟调用 |
| 队列里有排队消息 | `keepInbox: true` 保留，回合并发结束后按队列继续 |
| 别的工具返回同形 JSON | 不停：归属只认记下的提问调用 |
| PTC 派发的提问 | 不覆盖：判据只读 `tool/call` / `tool/result`；当前 profile 用原生工具注册表 |

-----

## 5. 安装、验收与停用

挂载与其它插件相同（见[插件挂载、卸载与生效](plugin-mounting.md)）：`./add-plugins.sh`，或
`dsh plugin --profile web add <目录>`。插件没有配置项，也没有客户端半部。

验收：

1. 让模型用 `ask_user_question` 提问，点「跳过」再提交：卡片消失、回合立即结束、输入框
   可用；发一句新提示词，作为新回合正常执行。
2. 再问一次，点右上角关闭：同样结束回合。
3. 正常选一个选项：回合继续，行为不变。
4. 问两个问题，只跳过其中一个、回答另一个：回合继续。
5. 日志核对：`~/.dsh/sessions/<工作区>/session-<id>/session.v4.jsonl.zstd` 解压后可见
   `tool/result`（空答案，或 `error.code: ASK_CANCELLED`），以及紧随的
   `turn/end { reason: { kind: 'aborted', reason: { kind: 'user' } } }`。

停用：卸载本 bundle。停回合是插件唯一行为，卸载后回到上游「跳过但继续」。

-----

<details>
<summary>上游契约（contract.json 的 10 条）</summary>

| 契约 | 位置 | 失效后果 |
| --- | --- | --- |
| `ask_user_question` 工具名 | `dsh-tool-ask-user/lib` | `tool/call` 里认不出提问，跳过不再停回合 |
| `answers` / `selected` 字段 | `dsh-tool-ask-user/lib` | 跳过判定读不到空选择，停回合永不触发 |
| `ASK_CANCELLED` 取消码 | `dsh-client-ui-user-questions/lib` | 关闭提问卡被当成普通失败，取消不再停回合 |
| `ASK_TIMED_OUT` 超时码 | `dsh-user-questions/lib` | 阻塞提问超时改形：可能与用户取消混淆，或被当成空答案误停回合 |
| 阻塞提问 `timeoutMs` | `dsh-user-questions/lib` | 超时入口改名或移除：需复核跳过 / 取消 / 超时三者的判定 |
| `user-question-reply` 消息来源 | `dsh-user-questions/lib` | 迟到的跳过答案不再停回合 |
| `answer_to_pending_question` payload kind | `dsh-user-questions/lib` | 认不出迟到答案 |
| `session/event` 发布 | `dsh-session-store/lib` | 收不到工具事件，停回合永不触发 |
| `tool/call` 事件 | `dsh-tools/lib` | 记不下提问调用，结果无法归属 |
| `CancelOptions.keepInbox` | `dsh-agent-loop/lib` | 排队消息的保留语义失效 |

`pnpm --filter dsh-question-skip-stops-turn check:css` 逐条 grep 这些 token，上游改名时显式失败。

</details>
