# 远程执行主机访问（dsh-exec-host-access）

> **English overview.** Host-only plugin with two separate scopes. **(1) Allow-list grant:** only a new or resumed top-level local-workspace Session (no `parentSession`, not a seeded fork, with `cwd`) whose allowed hosts still contain only the local machine receives `ssh-lgz` (`/home/lgz`); remote-workspace Sessions, subagents, seeded forks and Sessions with other lists are not rewritten, and the current host is unchanged. **(2) Remote-bash gate:** every official `bash` call bound to a remote execution host (`exec.host !== undefined`) in **any** Session (including remote-workspace Sessions, subagents, seeded forks and Sessions that obtained a host another way) first asks for your approval through this plugin; after you allow it once, that call runs with `danger-full-access` without changing the Session's sandbox mode or granting anything persistently. Only the literal tool name `bash` is covered (default `switch` / `parameter` styles; prefixed `prefix` style, Windows `pwsh` and persistent shells are out of scope). With approval policy `never` (including the default `danger-full-access` preset) or a deployment `approval.config.policy: 'never'`, the gate temporarily leases the Session's approval policy to `ask` (reference-counted per Session, restored to `never` when the request finishes) so the approval card still appears instead of being auto-rejected upstream; the Session's effective policy stays `never`. Lease-write or approval failures stay fail-closed; external permission changes during a lease are preserved instead of overwritten, the restored `never` keeps the previous `approval/policy` source when known, and a crash mid-lease may leave the Session at `ask` until manually switched back. Local bash, non-bash tools, `change_host`, and `sudo_bash` are left alone. Turning the plugin off stops new grants and remote-bash approval; Sessions that already recorded the host keep remote access.

纯 Host 插件，做两件事：

1. **执行主机授权（只针对本机工作区顶层会话）**：本机工作区中新建或 resume 的顶层、非 seeded 会话，在允许列表仍恰只含本机时，自动获得“本机 + 远程执行主机”的允许列表（默认官方 SSH 配置发现的 `ssh-lgz`，目录 `/home/lgz`），之后模型可在默认 `switch` 风格下用 `list_host` / `change_host` 切换支持执行主机的工具。远程工作区会话、子智能体 / 派生会话、seeded fork、已有其它允许列表的会话**不会被改写**。
2. **远程 bash 逐次审批与自动提权（适用于任何会话）**：对**任意会话**（包括远程工作区会话、子智能体、seeded fork、通过其它方式获得远程主机的会话）中绑定到远程执行主机的官方 `bash` 调用（`exec.host !== undefined`），每次先由本插件发一张用户必须作答的审批卡；用户允许后，仅该次调用以 `danger-full-access` 执行。当前只识别字面工具名 `bash`，覆盖 `exec-host-policy` 默认的 `switch` / `parameter` 风格；切到 `prefix` 风格（工具名带远程前缀）或 Windows `pwsh` / 持久 shell 不在覆盖范围。会话审批策略为 `never`（包括默认 `danger-full-access` 预设）时，本插件在弹审批前按会话引用计数临时租用 `approval/policy: ask`、请求结束后恢复 `never`，因此仍会弹卡。不改会话沙箱模式、不持久授权；本地 bash、非 bash、主机切换与 `sudo_bash` 都不改。

## 行为

### 执行主机授权

插件在装配时扫描已在运行的 Agent，并监听 `agent/created`。对每个满足以下全部条件的会话，调用 `ctx.execHostPolicy.setAllowedHosts()` 把它当前恰好为 `[{ kind: 'local' }]` 的允许列表补写为 `[{ kind: 'local' }, ...config.hosts]`：

- 顶层会话：会话头没有 `parentSession`；
- 非 seeded fork：会话头 `isSeeded !== true`；
- 有本机工作目录：会话头带 `cwd`；
- 当前允许列表恰好只有本机一项。

写入后，官方策略服务会把列表持久化为会话日志里的 `plugin:exec-host-policy/allowed-hosts` 记录（payload 是 `{"hosts":[...]}`）。在官方 `exec-host-policy` 默认的 `switch` 风格下，且 preset / 工具策略没有排除它们时，该会话因此获得 `list_host` / `change_host` 工具。写入**不改当前执行主机**：会话在模型或用户主动 `change_host` 之前仍在本机执行。

以下情况会被跳过，列表不会被改写：

- 子智能体、side / rewind 等带 `parentSession` 的派生会话，以及带 `parentSession` 的历史普通 fork；
- seeded fork（`header.isSeeded === true`），即使继承的前缀里没有 allowed-hosts 记录；
- 非工作区会话（会话头没有 `cwd`）；
- 允许列表不是恰好只含本机的会话：远程工作区（官方在创建时写入的远程主机）、已授予过的会话、用户或其它插件写入的列表；
- `config.hosts` 为空。

**覆盖边界**：是否补写只看“当前允许列表是否恰只含本机”。没有 allowed-hosts 记录时默认就是纯本机，会补写；已有记录若也恰好只含本机（显式单机记录），同样会补写。除此之外的已有列表一律不改写。

**fork 与 seeded 会话**：fork 靠继承父会话日志里的 allowed-hosts 记录工作。父会话已有两项记录的 seeded fork 直接按继承记录使用远程主机，本插件不重写。若继承前缀里没有记录（例如父会话是未增强的旧本机会话），本插件不补写 seeded fork；resume 原会话或新建会话仍可补写（只要原会话/新会话自己仍只含本机）。`change_host` 只改当前主机、不改允许列表，所以用户切换过当前主机后，本插件也不会再改写该会话的列表。

### 远程 bash 逐次审批与自动提权

**适用范围**：本门禁适用于**任何会话**（不只是本插件授予过允许列表的会话）中绑定到远程执行主机的**官方 `bash` 工具**调用（`exec.host !== undefined`）；远程工作区会话、子智能体、seeded fork、以及通过其它方式获得远程主机的会话同样受约束。当前只识别字面工具名 `bash`，覆盖 `exec-host-policy` 默认的 `switch` 与 `parameter` 风格；切到 `prefix` 风格（工具名带远程前缀）时不识别；Windows `pwsh` / 持久 shell、`bash_persistent` 与 `terminal_send` 等也不在覆盖范围（它们通常不绑定执行主机，或声明为本地）。`run_in_background: true` 的调用同样先审批。每次调用：

1. **本插件自己的审批门（`tools/pre-execute`，`{ prepend: true }`）**：先 `await next()` 让其它网关表态；上游 `deny` / `cancel` 原样返回（不执行、不弹本插件的卡）；上游 `allow` 或 `ask` 都转成本插件的一张 `ask`。上游是 `ask` 时，它的理由会合并进本插件的 `reason` 与 en/zh `displayReason`。会话审批策略为 `never`（或同会话已有临时 `ask` 租约）时，本插件在 `pre-execute` 内临时租用 `approval/policy: ask` 并直接调用 `ctx.approval.request`：`allowed-once` 记 gate 并返回 `allow`，`rejected` / `unavailable` 返回明确 `deny`，`cancelled` 返回 `cancel`（详见下方失败关闭）。
   - `reason` 以 `dsh-exec-host-access:` 开头，**绝不以官方 `escalate sandbox to ` 开头**。因此 `dsh-restart-without-approval`、`dsh-auto-approve-plugin-manager` 等审批应答者不会认领这张卡：远程 `ds restart` 也必须先得到用户对本插件审批卡的允许；本地 `ds restart` 不经过本插件，不受影响。
   - `displayReason`（en / zh）以模型调用 `bash` 时的 `description` 为主描述，**原样保留**模型文案（含中英文、标点与特殊字符，不改写）；`description` 缺失、空白或非字符串时用简洁兜底（`远程 bash 命令需要你审批` / `Remote bash command requires your approval`）。主描述之后只附非重复的安全信息：**实际工作目录**（`workdir` 未给时用 `exec.host.cwd`，`host.cwd` 也缺省时显示“该主机默认目录”；绝对 `workdir` 直接用；相对 `workdir` 用 `posix.join(host.cwd, workdir)`，`host.cwd` 缺省时保留原 `workdir` 并注明“相对目标主机目录”）、**后台标记**（`后台执行：是/否` / `Runs in background: yes/no`）、**仅本次调用以 `danger-full-access` 运行**与**会话沙箱模式不变**。主机名由 `dsh-global-approval-queue` 全局审批队列的「远程主机」行展示（本 profile 启用该队列；若未启用，官方独立审批卡不另显示主机名，只有说明行、命令块与参数），命令由命令块展示（来自原 `tool/call.arguments.command`），因此 `displayReason` 中**不再重复主机名、`命令：` 前缀或原始命令文本**。例如 `description` 为 `List files on remote host`、默认工作目录、非后台时，中文为 `List files on remote host（工作目录：/home/lgz；后台执行：否；仅本次调用以 danger-full-access 运行，会话沙箱模式不变。）`，英文为 `List files on remote host (Working directory: /home/lgz; Runs in background: no; This call only runs with danger-full-access; the session's sandbox mode stays unchanged.)`。上游是 `ask` 时，其它 gate 的 `reason` / `displayReason` 理由去重后追加在末尾（`其它审批理由：` / `Other gate reason: `），不会丢失，也不会重复拼接同一段文本。
   - `reason`（审计 / 不支持 `displayReason` 时的兜底）以本插件前缀开头，依次包含同一 description 主描述（或兜底）、远程主机 id、实际工作目录、后台标记、`danger-full-access` 说明与命令；命令超过 8000 字符时在 `reason` 中截断并注明原长。`justification`（内部自动提权写入的官方审计说明）同样包含主机、实际工作目录与后台标记。
   - 根调用的授权卡会按原 `callId` 关联原 `bash` 工具调用并显示其 `command`；完整参数仍记录在原 `tool/call` 中。
2. **用户允许后（`tools/execute` 包装）**：
   - **根调用（`exec.parent === undefined`）**：调用 `ctx.tools.execute` 合成重派发一次，同 `callId`、同 `name`（`bash`）、同 `agent` / `toolStep` / `signal`，**不传 `log`**（不重复写会话的 `tool/call`、`tool/result`）。合成参数在原参数基础上覆盖为 `sandbox_permissions: 'danger-full-access'`，并写入中文 `justification`（`dsh-exec-host-access: 经用户逐次批准的远程 bash 调用（主机 …，工作目录 …，后台执行：是/否），以 danger-full-access 执行。`）。合成调用内部的官方沙箱升级审批只对当前活动合成 `callId` 的 `bash` + `escalate sandbox to danger-full-access` 自动返回 `allowed-once`（用户已经批准外层），**不会再弹第二张卡**；本插件的 `approval/request` 监听器使用 `{ prepend: true }` 排在官方 Web 审批转发之前。其它审批请求（本插件自己的 gate ask、本地升级、`plugin_manager` 等）一律 `next()`。在 `never` 会话里且当前沙箱模式不是 `danger-full-access` 时，合成批次开始前同样按会话租用 `approval/policy: ask`，让官方内部升级请求能进入本插件的自动放行分支；本插件自动放行该活动合成 `callId` 的升级请求后立即归还 `ask` 租约（恢复 `never`），因此命令真正执行期间会话策略已回到 `never`；若未发生内部升级请求，由 `finally` 幂等兜底释放。`danger-full-access` 模式下不需要额外切换。
   - **PTC 嵌套调用（`exec.parent !== undefined`）**：不合成重派发；在 `ctx.get('sandboxPolicy')` 存在时，记录父执行令牌的当前模式与已有覆盖，调用 `registerExecutionMode(exec.parent.token, 'danger-full-access')`，`next()`，`finally` 中清理并恢复先前的父级覆盖（若此前父模式与会话模式不同则重新注册旧模式）。`sandboxPolicy` 缺失时，审批后直接 `next()`。
   - 不改会话的沙箱模式（`sandbox/mode`），不写任何持久授权；影响仅限这一次调用。
3. **用户拒绝 / 取消 / 无审批通道**：调用失败、命令不执行。启用 `dsh-reject-approval-stops-turn` 时，交互式拒绝还会停止当前回合（既有行为）；`never` 会话下本插件审批卡现在也会真的弹出，拒绝同样算交互式拒绝（旧实现是插件直接 deny、不会触发该停回合），因此启用该插件时拒绝会停止当前回合。
4. **失败关闭**：
   - 会话审批策略为 `never`（会话 override 优先，否则部署 `approval.config.policy`，再缺省 `ask`；包括默认 `danger-full-access` 预设）时，上游 `ApprovalService.request` 会在派发前自动拒绝；本插件改为按会话引用计数临时租用 `approval/policy: ask`（首个租约写 `ask`，最后一个释放写回 `never`；请求期间 `overrideOf(session)` 为 `ask`），再调用 `ctx.approval.request` 弹正常审批卡：`allowed-once` 记 gate 并返回 `allow`（由 wrapper 继续合成 / 嵌套执行），`rejected` / `unavailable` 返回明确 `deny`，`cancelled` 返回 `cancel`。租约写入失败会记告警并失败关闭（不弹卡、不执行）；`approval.request` 抛错也失败关闭。会话日志会留下本次临时 `approval/policy`（`ask` / `never`）记录，结束后有效策略仍为 `never`；引用计数让并发远程 bash 调用不会提前恢复策略。租约期间用根级 `session/event` 跟踪外部 `approval/policy` / `permission/preset` / `sandbox/mode` 事件（排除本插件自己的写入）：若权限被外部切换，租约标为 tainted，最后释放时只删除租约并记日志、不写回 `never`（保留外部策略）。归还 `never` 时保留租约前最近一次 `approval/policy` 的 `source`（例如子会话委派的 `delegation`）；无法获知时不带 `source`。`approval` 服务缺席时无法读策略，保持返回 ask，由官方 pipeline 失败关闭。
   - `sandboxPolicy` 存在但当前 `bash` 定义没有声明提权参数 `sandbox_permissions` / `justification`：返回明确失败，不执行；不会为它额外手动补审批。
   - 合成调用若发现目标与原审批不一致（字面工具名须为 `bash`、host id 相同、`host.cwd` 精确相同，含 `undefined` 只匹配 `undefined`；例如审批期间会话切到了本机 / 别的主机 / 别的工作目录）：拒绝 / 失败，不在错误主机或目录上以 `danger-full-access` 执行。
   - wrapper 发现外层 gate 没有记录（被其它 `prepend` 监听器短路）：通过 `ctx.approval.request` 手动补一次本插件审批（`never` 会话同样先临时租用 `ask`、结束后恢复 `never`）；不是 `allowed-once` 就失败关闭，不执行。
   - 本插件 gate 的审批未获批准（拒绝 / 取消 / 无应答者）时，会清掉对应的预记录。

**不处理**：本地 bash（`exec.host === undefined`）、任何非 `bash` 工具（`read` / `write` / `edit` / `grep` / `glob` / `run_code` 等仍按会话策略执行）、主机切换（`change_host`）、`sudo_bash`（它的 root 确认 / 密码卡仍由 `dsh-global-approval-queue` 负责）。`job_output` / `job_list` / `job_kill` 不绑定执行主机，也不经本插件；后台 bash 在它自己的 `bash` 调用上先审批。

**已知限制**：

- 根调用无 `log` 合成重派发只保证会话日志里只有一对 `tool/call` / `tool/result`（同 `callId`）；但 `tools/result` 与 `tools/post-execute` 观察者会收到两次（原调用一次、合成调用一次，同 `callId`），`tools/execute` 包装也会再次经过其它已注册包装。依赖重复计数或观察者的插件可能受影响。
- 只识别字面工具名 `bash`（见上方适用范围）；`prefix` 风格、Windows `pwsh`、持久 shell 等不在覆盖范围，且除 `bash` 外的工具不会自动提权。
- `never` 会话每次远程 bash 会在会话日志写入临时 `approval/policy`（`ask` / `never`）事件；审批期间会话策略投影为 `ask`，结束后恢复 `never`（若期间被外部切换权限预设 / 策略，则不写回 `never`，保留外部结果并记日志）。若进程在租约写入、审批等待或合成执行中途崩溃，日志可能停在临时 `ask`，该会话会保持允许审批的状态；需要手动把权限预设 / 审批策略切回 `never`（或原预设）。另外，若 `never` 来自部署 `approval.config.policy` 且会话原本没有 `approval/policy` override，首次租约归还时会写入显式 `approval/policy: never`，此后修改部署配置不再自动回退该会话（会话 override 优先）。

## 怎么触发、怎么确认

1. 安装并启用本插件（见[安装与启用](#安装与启用)）。
2. 新建一个本机工作区会话，或 resume 一个仍只含本机的旧本机会话。
3. 向模型说：“列出执行主机并切到 `ssh-lgz`，在 `/home/lgz` 下工作。”模型会调用 `list_host` 看到 `local` 与 `ssh-lgz`（显示名 `lgz`），再调用 `change_host` 把支持执行主机的工具切到远端；切回本机时用 `change_host` 选择 `local`。
4. 确认切换：会话面板的「环境」行会显示主机 `lgz` 与目录 `/home/lgz`；也可以让模型用 `read` 读一个只在远端存在的文件来验证。
5. 在远程执行主机上运行 `bash`：每次调用都会出现本插件的审批卡（在官方授权卡或 `dsh-global-approval-queue` 的全局队列里）。卡片的说明行以模型调用 `bash` 时写的 `description` 为主描述（原样显示；缺失/空白时用简短兜底），并附实际工作目录、后台执行标记、仅本次以 `danger-full-access` 运行与会话沙箱模式不变；启用 `dsh-global-approval-queue` 时主机由该队列的「远程主机」行显示（官方独立审批卡不另显示主机名），命令由命令块显示（根调用按 `callId` 关联原 `bash` 工具调用显示 `command`，说明行不再重复主机名与命令）。点「允许一次 / Allow once」后命令在该远端以 `danger-full-access` 运行；拒绝则命令不执行。本地 bash 不弹本插件的卡；会话审批策略为 `never` 时也照常弹本插件的卡（临时租用 `ask`，请求结束恢复 `never`）。

`change_host` 的 `host` 参数用执行主机 handle（本插件默认写入 `ssh-lgz`），不是显示名 `lgz`。切换后的远程默认目录是允许列表条目里的 `cwd`（默认 `/home/lgz`）；`change_host` 的 `cwd` 可以另选远端目录。文件、Shell、搜索等支持执行主机的工具在远端运行，**不支持执行主机的工具会失败**；具体哪些工具支持由官方 `exec-host-policy` 决定。会话初始的当前主机仍是本机，不调用 `change_host` 时支持执行主机的工具仍在本机运行。

## 首次使用与常见失败

- 先在本机终端运行 `ssh lgz`：确认主机密钥受信任、远端 `/home/lgz` 存在。首次通过 DSH 连接时，官方 SSH provider 可能准备远端 runtime（Node / `rg` / daemon），需要等待。
- SSH 主机密钥必须已在用户或全局 `known_hosts`，或 provider 的 `ssh.hostKeys` 里；本插件不弹主机密钥确认。上面的 `ssh lgz` 预连接可先把密钥记入用户 `known_hosts`。
- 远端默认目录 `/home/lgz` 必须存在（或把 `cwd` 改成别的远端绝对目录）。`change_host` 会在远端检查目录，目录不存在则切换失败。
- 远程 bash 在用户批准后由本插件自动以 `danger-full-access` 执行，因此不再要求远端有 `bwrap` 等沙箱运行器；文件 / 搜索 / 其它非 bash 工具仍按会话的沙箱模式执行：在 `workspace-write` / `read-only` 下，远端的 `bash` 若不走本插件（例如本插件已停用）才需要远端 `bwrap`，否则报 `SANDBOX_UNAVAILABLE`。
- 会话审批策略为 `never`（包括默认 `danger-full-access` 预设）时，远程 bash 仍会弹本插件的审批卡：本插件临时租用 `approval/policy: ask`，审批结束即恢复 `never`；会话日志会多出这次临时 `approval/policy` 记录。其它工具仍按 `never` 策略运行。
- 在已记录 Git worktree 的会话里，`change_host` 会因 `WORKTREE_HOST_UNSUPPORTED` 失败（允许列表本身仍已写入）。
- 若让模型切换主机失败且错误难以理解，可以先用官方的「添加其他机器上的文件夹」连接一次目标主机，查看本地化诊断。

## 配置

默认配置等价于：

```json
{
  "hosts": [
    { "id": "ssh-lgz", "cwd": "/home/lgz" }
  ]
}
```

`hosts` 里的每项是一台要追加到允许列表的远程执行主机：`id` 是官方执行主机注册表里的 handle（不是显示名），`cwd` 是相对路径在远端解析的目录。本机条目始终由插件自动放在列表第一位，不需要也不能写进 `hosts`。

要改成其它主机或目录，在 profile 的 `cordis.patch.yml` 里按 id 覆盖本插件的行（不写 `insert`；`config` 整块替换，所以 `hosts` 要写全）：

```yaml
- id: dsh-exec-host-access
  name: dsh-exec-host-access
  config:
    hosts:
      - id: ssh-lgz
        cwd: /home/lgz
      - id: ssh-other
        cwd: /srv/work
```

配置在插件激活时校验：

- 主机 `id` 非空且不能重复；
- `id` 不能等于官方 `exec-host-policy` 的本地主机别名（默认 `local`；激活时从 `ctx.execHostPolicy.localAlias` 读取）；
- `cwd` 必须是非空绝对路径（POSIX 以 `/` 开头，或 Windows 盘符 / UNC 路径），`~` 不展开。

配置不合法时插件不激活并报错，也不注册会话监听与 tools 钩子。改完配置要让插件重新装配才生效：在「设置 → 插件」里把本插件关掉再打开（或重启 `dsh web`）。重新装配只影响之后仍恰只含本机的会话；已经写入会话日志的允许列表不会被回溯改写。

## 安装与启用

本插件只有宿主半部，没有客户端 bundle，也没有构建产物，安装后不需要构建。

- 在「设置 → 插件」里选「添加插件」，输入本目录的绝对路径，装好后打开开关；或
- 让 `plugin_manager` 用 `install_bundle` 安装本目录（`target` 为绝对目录），再确认该行已启用。

新装或重新启用后，已经在运行的符合条件的会话会在装配时被补写；之后符合条件的会话在 `agent/created` 时被补写。远程 bash 审批钩子通过 `ctx.inject(['tools'], …)` 在 `tools` 服务就绪后注册（随插件卸载清理）；`tools` 服务缺席时只保留执行主机授权，不注册审批钩子。web profile 默认启用 HMR，改 Host 源码后在下一次重组合时生效。

## 停用与卸载

停用或卸载本插件后：

- 不再扫描已有会话，也不再监听 `agent/created`；**新会话不再新增授权**，它们的允许列表保持只含本机。若没有其它来源授予主机，默认 `switch` 风格下这些会话没有 `list_host` / `change_host`。
- **已经写入会话日志的 `plugin:exec-host-policy/allowed-hosts` 记录会保留**。这些旧会话（包括之后 resume 的同类会话）仍会按日志里的列表工作，保留远程能力；卸载插件不会删除或收回这些记录。
- **远程 bash 不再经本插件审批或自动提权**：`tools/pre-execute`、`tools/execute`、`approval/request` 监听器随插件卸载移除，远程 bash 恢复按会话的沙箱模式与官方审批流程运行（例如 `workspace-write` / `read-only` 下需要远端沙箱运行器）。

本插件不提供 UI，也不提供单独撤销某个会话已写入授权的入口。

## 前提与限制

- 需要官方的执行主机栈在运行：`dsh-exec-host-policy` 提供 `ctx.execHostPolicy`（本插件把它声明为 `inject`，该服务缺席时不激活），以及执行主机注册表与 SSH 发现 provider。profile 选中 `@deepseek-ai/dsh-client-ui-exec-host` 组合包时，这些服务随它提供。
- 自动提权还需要 `ctx.tools`、`ctx.sandboxPolicy` 与声明了 `sandbox_permissions` / `justification` 的官方 `bash` 工具（当前 web profile 的组合满足）。`sandboxPolicy` 缺失时仍会在审批后直接执行（按原策略，不提权）；`bash` 不支持提权参数时明确失败、不执行。
- 默认主机 handle `ssh-lgz` 来自本机 `~/.ssh/config` 里的具体别名 `Host lgz`（发现器默认加 `ssh-` 前缀，显示名 `lgz`）。`hosts[].id` 必须是已注册的 handle，且要与本机实际注册结果一致；主机不存在时 `change_host` 会失败。
- 默认目录 `/home/lgz` 必须在远端存在（或把 `cwd` 改成别的远端绝对目录）。`change_host` 会在远端检查目录，目录不存在则切换失败。
- **授权补写**只处理允许列表恰为 `[{ kind: 'local' }]` 的顶层、非 seeded 本机会话；不更新已有记录，也不合并其它插件设置的列表。seeded fork 不补写，只继承父会话已有的记录。**远程 bash 门禁**则适用于任何会话（远程工作区、子代理、seeded fork、通过其它方式获得远程主机的会话都包括），两者范围不同。
- 切换后只有支持执行主机的工具在远端运行；不支持的工具会失败。具体工具支持范围以官方 `exec-host-policy` 为准。远程 bash 的自动提权只影响 `bash` 调用本身，不改变 `read` / `write` / `edit` / `grep` / `glob` / `run_code` 等其它工具在远端的沙箱模式。
- 当前只识别字面工具名 `bash`，覆盖 `exec-host-policy` 默认的 `switch` / `parameter` 风格；切到 `prefix` 风格（工具名带远程前缀）、Windows `pwsh`、持久 shell 等不在覆盖范围。`sudo_bash` 仍是 `dsh-global-approval-queue` 的 root 卡（两者互不改写），`terminal_send` / 持久 shell 不绑定执行主机，在远程主机被选中时会按官方行为失败。
- `displayReason` 只包含 `description` 主描述与工作目录、后台标记、`danger-full-access`、会话模式说明，不再内嵌主机名或命令；`description` 过长时不截断（原样展示）。`reason`（审计/兜底）中内嵌的命令超过 8000 字符会截断并注明原长；根调用的原 `tool/call` 仍记录完整参数。
- 会话审批策略为 `never`（包括默认 `danger-full-access` 预设）时，本插件会临时租用 `approval/policy: ask` 以弹卡并在结束后恢复 `never`；租约按会话引用计数，写入失败或 `approval.request` 抛错都失败关闭。租约期间外部权限切换会标记 tainted 而不写回 `never`；归还时保留最近一次 `approval/policy` 的 `source`（如 `delegation`）；崩溃可能让会话停在 `ask`，需手动切回；部署 `approval.config.policy: never` 且会话无 override 时，首次归还会钉显式 `approval/policy: never` override。`approval` 服务缺席时由官方 pipeline 按 `APPROVAL_UNAVAILABLE` 失败关闭。
- 根调用的无 `log` 合成重派发会让 `tools/result` 与 `tools/post-execute` 观察者收到两次（同 `callId`，会话日志仍只一对）；依赖重复计数 / 观察者的插件可能受影响，详见上文「已知限制」。

## 安全提示

- 符合条件的新建或 resume 本机会话会被**自动**授予远程执行主机，随后模型可以在本地工作区会话里用支持执行主机的工具切到远程，读写、执行远端文件与命令（不支持执行主机的工具会失败）。只应在本机配置了你信任的远程主机与账号时使用；远端工具调用的权限范围随当前会话的权限模式而定，`danger-full-access` 在远端没有沙箱约束。
- **每一次远程 bash 调用都会单独弹本插件的审批卡**；点允许即代表这一次命令在远端以 `danger-full-access` 执行。只在核对主机、目录与完整命令后允许；拒绝则本次命令不执行，但不会撤销会话的远程执行主机授权，也不会把会话沙箱模式改回较严格模式。
- 审批期间若会话的目标发生变化（工具名、主机 id、`host.cwd` 任一与原审批不一致），合成调用会按失败关闭处理，不在新的主机或目录（尤其不会是本机）上以 `danger-full-access` 执行。
- 会话审批策略为 `never` 时本插件仍会为远程 bash 弹卡：请求期间临时把会话策略租成 `ask`（会话日志写入 `approval/policy: ask` / `never`），结束后有效策略仍是 `never`，其它工具仍按 `never` 策略运行。并发远程 bash 调用由引用计数共同维持 `ask`，最后一个请求结束才恢复。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 宿主入口：导出 `name` / `inject` / `Config` / `apply`；校验配置，补写执行主机授权；通过 `ctx.inject(['tools'], …)` 注册 `tools/pre-execute`（本插件审批门；`never` 策略按会话引用计数临时租用 `ask` 弹卡；合成目标校验）、`approval/request`（仅自动放行活动合成 callId 的官方升级）、`tools/execute`（根调用合成重派发 / PTC 嵌套父令牌覆盖 / 目标校验；`never` 且非 `danger-full-access` 沙箱时批次期间临时租用 `ask`） |
| `src/config.ts` | 配置 schema、默认主机（`ssh-lgz` + `/home/lgz`）与校验（重复 id、本地别名冲突、绝对路径） |
| `src/access.ts` | 授权纯逻辑：构造完整允许列表，判断会话是否可授予（跳过子代理、seeded fork、无 cwd、非纯本机列表），并把写入异常收敛为结果 |
| `src/remote-command.ts` | 远程 bash 纯逻辑：识别远程 bash 并取 `description` / 命令 / 工作目录 / 后台标记、解析实际工作目录、构造 `danger-full-access` 合成参数与中文 `justification`、生成以 `description` 为主描述（缺失时简短兜底）并附工作目录 / 后台标记 / 提权说明的 en/zh `displayReason`、带主机 / 工作目录 / 后台标记 / 命令的审计 `reason`（去重合并上游 `ask` 理由）、合成目标匹配（工具名 / host id / host.cwd）、识别官方内部升级请求、检查 bash 提权字段与失败结果 |
| `cordis.patch.yml` | 只插入本插件的挂载行 |
| `contract.json` | 官方契约：`execHostPolicy` 与 allowed hosts / `localAlias`、allowed-hosts 记录名、`agent/created`、`agents.list()`、`parentSession`；`tools/pre-execute` / `tools/execute` / `ask` / `displayReason`；`sandboxPolicy` / `registerExecutionMode`；`escalate sandbox to ` / `danger-full-access`；`sandbox_permissions` / `justification`；`approval/request` / `approval/policy` / `overrideOf` / `allowed-once` 的构建后校验 |
| `locale/en.json`、`locale/zh.json` | 插件管理器的标题与说明 |
| `icon.svg` | 插件图标（不变） |

## 验证

自动化检查：

```sh
pnpm --filter dsh-exec-host-access typecheck
pnpm --filter dsh-exec-host-access test
pnpm --filter dsh-exec-host-access check
pnpm --filter dsh-exec-host-access check:css
pnpm check:shape
```

手工验证（安装并启用插件后）：

1. 在 Host 日志确认出现 `[dsh-exec-host-access] 远程执行主机：ssh-lgz（/home/lgz）`，没有配置错误。
2. 新建一个本机工作区会话，让模型调 `list_host`：应同时列出 `local` 与 `ssh-lgz`（显示名 `lgz`）；或直接查该会话日志，应有一条 `plugin:exec-host-policy/allowed-hosts` 记录，payload 为 `{"hosts":[{"kind":"local"},{"kind":"exec-host","id":"ssh-lgz","cwd":"/home/lgz"}]}`。
3. 向模型说“列出执行主机并切到 `ssh-lgz`，在 `/home/lgz` 下工作”：会话面板「环境」行应显示主机 `lgz` 与目录 `/home/lgz`；让模型 `read` 一个只在远端存在的文件可进一步确认文件工具在远端运行。
4. 在远程主机上让模型调用 `bash`（例如 `pwd && hostname`）：应出现**一张**本插件的审批卡；说明行以该次 `bash` 调用的 `description` 为主描述（缺失时显示兜底 `远程 bash 命令需要你审批` / `Remote bash command requires your approval`），后附实际工作目录（默认 `/home/lgz`；相对 `workdir` 会显示拼接后的路径）、后台执行标记、`danger-full-access` 与会话沙箱模式不变，不再重复主机名和命令；启用 `dsh-global-approval-queue` 时主机由该队列的「远程主机」行显示（官方独立审批卡不另显示主机名），命令由命令块显示（根调用经原 `callId` 关联原 `bash` 调用显示 `command`）。点「允许一次」后命令在远端执行，且之后不再出现第二张官方升级卡；查看会话日志，`sandbox/mode` 未新增记录、合成调用不写 `tool/call` / `tool/result`（内部官方升级仍按官方写入 `approval/asked` / `approval/decided` 审计）。点拒绝时命令不执行，`dsh-reject-approval-stops-turn` 启用时当前回合停止。
5. 本地 bash（未切到远程主机）不出现本插件的审批卡；`sudo_bash` 仍只出现 `dsh-global-approval-queue` 的 root 卡；远程 `ds restart` 也先出现本插件的卡（而不是被 `dsh-restart-without-approval` 自动批准）；本地的 `ds restart` 保持原来的免授权行为。
6. 带 `run_in_background: true` 的远程 bash 在启动前同样先审批（卡片显示「后台执行：是」）；之后的 `job_output` / `job_kill` 不再弹本插件的卡。
7. 拒绝审批后，Host 日志无合成调用记录、远端无命令执行；停用插件后新建本机会话不再获得远程主机，旧会话仍保留远程能力，远程 bash 也不再经本插件审批或自动提权。
8. 把会话切到审批策略 `never`（例如 `danger-full-access` 预设）后调用远程 bash：仍弹出本插件的审批卡；会话日志可见本次临时 `approval/policy`（`ask` → `never`）记录，结束后有效策略保持 `never`；允许后命令在该远端执行，拒绝则不执行。
