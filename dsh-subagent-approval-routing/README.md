# 子智能体审批转用户（dsh-subagent-approval-routing）

DSH 0.4.0-alpha.1 在委派子智能体时会把子会话的审批策略钉成 `never`（`approval/policy` 事件带 `source: 'delegation'`），所以子智能体触发审批时 `ApprovalService` 在派发 `approval/request` 之前就直接返回 `rejected`，用户看不到审批卡。本插件在**父会话为 `ask`** 时只把这类由委派产生、尚未被用户显式改过的 `never` 恢复为 `ask`。审批本身仍由既有审批卡片逐次作答：允许一次、拒绝、取消都会留下原有的 `approval/asked` / `approval/decided` 审计。

**插件只有宿主半部。** 审批的呈现由 `dsh-global-approval-queue` 的全局等待队列负责：任意会话页面都会弹出队首审批（主会话与子智能体共用同一队列）。若未启用 `dsh-global-approval-queue`，恢复后的审批卡仍会在子智能体自己的会话里显示。

## 行为

- **宿主半部**：监听 `agent/created`（在子会话首回合前被 await），只处理 `origin === 'subagent'` 且有 `parentSession` 的 in-process 子会话。仅当在线的父会话当前 `effectivePolicy === 'ask'`、子会话的 `approval/policy` 是委派写入的 `never` 时，向子会话日志追加 `approval/policy: ask`。如果子会话已经被用户显式设成 `never`（最后一条 `approval/policy` 没有 `source`），或父会话不是 `ask`，或父会话恢复后不在线，就什么都不做。
- **提示词一致**：被恢复为 `ask` 的子会话，其 `subagent:delegation` 运行时上下文（原本写着“需要审批的操作会被自动拒绝”）改为“需要审批的操作会走用户审批卡片；被拒绝或取消不要重试，把限制报回委派者”。其余子会话、根会话和普通会话的提示词不变。
- **不做的**：本插件不提供页面提示或审批 UI；不自动允许；不把父会话的 `never` 放宽成 `ask`；不改 DSH 安装包；不触碰 `sudo_bash` 的密码卡。

## 安装

在 profile 的 `dsh.profile.bundles` 加入 `dsh-subagent-approval-routing`（并让 profile 的依赖指向本目录，或使用设置 → 插件 / `plugin_manager install_bundle` 安装）。本插件没有浏览器半部，不需要构建产物；安装后按插件管理器的提示重载或重启 `dsh web` 即可。

## 验证

- 根会话为 `workspace-write`（审批 `ask`）时让一个子智能体做需要审批的事：在 `dsh-global-approval-queue` 的全局等待队列里会弹出这张审批卡（带请求会话 / 代理，无需切换会话）；点「允许一次」后调用执行成功，会话日志中该子会话的 `approval/decided` 为 `allowed-once`；点拒绝则不执行。没有启用 `dsh-global-approval-queue` 时，打开该子智能体的会话仍能看到原审批卡。
- 父会话是 `danger-full-access` / 审批 `never` 时子会话仍然自动 `rejected`，本插件不改写任何东西。
- 子智能体调 `sudo_bash` 时仍走 `dsh-global-approval-queue` 的全局密码卡（不走本插件）。

## 限制

- 只覆盖本机 in-process、可继续（continuable）的子智能体（`subagent`、`subagent_fork`、Agent Teams 成员）。外部 provider 的子智能体保留自己的权限系统；one-shot / unknown 子会话不处理。
- 审批本身没有超时，未作答时子会话会一直等待。审批由 `dsh-global-approval-queue` 的全局队列呈现（该插件未启用时只在子智能体会话里有卡片，主会话没有提示）。
- DSH 后续若改变 `approval/policy` 的事件形状或子会话创建流程，插件可能需要更新；`engines.dsh` 固定在 `>=0.4.0-alpha.1 <0.4.1-0`。
- 不改 `dsh-background-desktop-alerts`（它明确跳过 `origin === 'subagent'` 的通知）和 one-shot 子会话的只读 composer 的优先级。
