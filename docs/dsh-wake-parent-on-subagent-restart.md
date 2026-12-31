# dsh-wake-parent-on-subagent-restart：重启后唤醒等待子智能体的主智能体

> **概述**：主智能体派发后台子智能体后可能正常结束回合；若 Host 在子智能体运行期间重启，子智能体被停掉且不会自行回复，官方会话续跑又只处理主会话自身未结束的回合，任务就会停住。本插件记录尚未被主会话处理的子智能体，重启后给空闲的主会话补一条恢复通知，由主智能体用 `send_message` 冷恢复子智能体或重新委派。插件只有宿主半部，不自动启动子智能体、不改官方包、不写 profile。

-----

## 作用范围与边界

- 只处理树根为普通会话（非 `subagent`）的后台子智能体；按树根聚合，一次重启对每个主会话至多追加一条通知。
- 主会话自身有未结束或被中断的回合时，交给官方「会话续跑」（`session-auto-resume`）；本插件不重复唤醒，并清掉对应冻结条目。
- 不冷恢复子智能体：冷恢复只通过主智能体的 `send_message` 发起，保留父智能体对是否继续、是否重新委派的决定权。
- 不处理外部一次性后端（ACP 等）的续跑；通知里会标明它不能接收后续消息，由主智能体重新委派。
- 没有配置项与客户端界面；停用插件即停止记录与唤醒，已有账本保留。

## 工作方式

### 待处理账本

宿主半部在 `subagent_restart_wake` 存储域的 `pending` 表里按子会话 id 记录条目：树根会话、直属父会话、是否本地、状态、停止原因、有界最终文本、根会话 `seq` 边界与更新时间。

| 发生的事 | 账本动作 |
|---|---|
| `subagent/start` | 按直属父会话沿 `parentSession` 链找到树根普通会话，写入 `active` 条目；父智能体仍在内存时直接用 `subagents.rootOf`。 |
| `subagent/end` | 把 `active` 改成 `settled`，记录 stopReason 与截断到 1200 字符的最终文本；不删除条目。 |
| 直属父会话 `turn/end` | 删除该父会话下非冻结的 `settled` 条目；保留 `active` 条目（主智能体可以结束回合后继续等子智能体）。 |
| 树根会话 `turn/end` | 删除树根下的冻结条目（一次重启恢复只唤醒一次）。 |
| 插件反复加载时 | 若子智能体 Agent 仍在本进程存活，保留其条目但不冻结，不触发启动唤醒。 |

子智能体结束不立即删账：Host 优雅重启会取消并释放子智能体、触发 `subagent/end`，但主会话没有 `turn/end`；只有主会话真正结束过回合，才表示它已处理这条委派。

### 启动恢复

1. 载入已有条目并标为 `frozen`；插件重载时仍存活的子智能体除外。
2. 对每个树根会话：已归档则删账；否则用 `sessionController.resolveAgent()` 加载会话（不启动回合），读取宿主投影 `subagentWakeTurn` 的最新回合边界。
3. 根会话最新回合是 `open` 或 `interrupted`：交给官方续跑，删掉冻结条目。
4. 根会话最新回合已结束：把冻结条目合并成一条 `subagent-restart-wake` 通知，通过 `followup` 发给主会话并 `sessions.flush`；条目不立即删除，等主会话下一次 `turn/end` 清理。
5. 根会话在到达 `turn/end` 前崩溃时，下次启动发现最新回合被中断，按第 3 步交给官方续跑并清账，不会重复唤醒。
6. 冻结的 `settled` 条目若记录的根会话 `seq` 早于根会话最新 `turn/end` 的 `seq`，说明主会话之后已结束过回合，直接视为已处理并删除。

### 失败处理

- `session/not-found`、归档会话、其他解析/写入失败：记日志并删除冻结批次，避免不可恢复会话每次启动失败循环。
- `session/writer-held`：保留账本，由持有写入权的 Host 进程负责。
- `followup` 后 `sessions.flush` 未确认或抛错：消息已排队，记 warn，不重发；主会话后续回合事件负责清账。
- 插件停止后不再写入或唤醒；写队列串行执行。
- 通知已排队但主回合尚未开始的一小段窗口内重启，可能再次发出一条通知（至少一次交付）；任务不丢优先于绝对去重。

## 唤醒消息

恢复通知是 `user` 角色消息，来源为新增的 `subagent-restart-wake`（`form: 'notice'`），与用户输入、子智能体发言区分。内容为英文，与官方续跑消息一致；正文先给 `list_agents` 与 `send_message` 的操作指引，再列待处理子智能体：

- 仍 `active` 的本地子智能体：说明重启时仍在运行、已停止，可用 `send_message` 继续；
- 已 `settled` 的本地子智能体：给出停止原因与截断后的最终文本，并说明工作未完成时可继续；
- 外部执行：说明不能接收后续消息，需要时重新委派；
- 多层分支：提醒先续跑顶层委派者，让其下属结果能回到它的父会话。

名称从 `subagents.listDescendants()` 的路径尽力取得，取不到时使用会话 id。最多逐个列出 12 个子智能体，其余写数量；整条消息上限 16000 字符，超长只截列表尾部，不丢操作指引。

## 启用

插件必须挂载到 web profile 才会运行。在「设置 → 插件」通过「添加插件」输入目录绝对路径，或给 profile 执行：

```sh
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-wake-parent-on-subagent-restart
```

修改 profile 由用户或授权流程确认，插件本身不改 profile。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主入口：声明注入服务，创建服务并在卸载时停止。 |
| `src/service.ts` | 事件订阅、持久域读写、启动恢复与唤醒投递。 |
| `src/ledger.ts` | 纯账本状态机：启动、结算、冻结、确认清理、已处理判定与文本截断。 |
| `src/turn.ts` | 宿主投影 `subagentWakeTurn`：最近回合类别与最新 `turn/end` 的 `seq`。 |
| `src/recovery.ts` | 启动跳过规则与唤醒通知文本生成。 |
| `contract.json` | 14 条上游契约：生命周期事件、冷恢复、会话解析/续写、归档、存储、投影与消息来源扩展点。 |
| `cordis.patch.yml` | 挂载行。 |

## 验证

```sh
pnpm --filter dsh-wake-parent-on-subagent-restart typecheck
pnpm --filter dsh-wake-parent-on-subagent-restart test
pnpm --filter dsh-wake-parent-on-subagent-restart check:css
pnpm --filter dsh-wake-parent-on-subagent-restart check
pnpm check:shape
```

`test` 覆盖账本状态机、回合投影、唤醒文本和真实 Cordis Context 下的假服务集成：优雅重启、硬崩溃、正常完成不唤醒、主会话被中断时让位官方续跑、归档、`writer-held`、多子智能体合并、存活子智能体跳过，以及插件卸载关闭持久域。

真实 Host 验收：派发一个运行较久的后台子智能体并让主智能体结束回合，重启 dsh web；主会话应出现一条恢复通知，主模型可调用 `list_agents` 与 `send_message` 续跑子智能体，子智能体完成后主会话收到结果。子智能体正常完成且未重启时不应出现恢复通知。

## 进一步探索

- [插件挂载、卸载与生效](plugin-mounting.md) —— 安装、启用与重载插件的入口。
- [dsh-auto-handle-resume-notices](dsh-auto-handle-resume-notices.md) —— 官方会话续跑通知的自动处理与恢复卡片遮蔽。
- [dsh-restart-without-approval](dsh-restart-without-approval.md) —— 本机重启与重启后验证口径。
