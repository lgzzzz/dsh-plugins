# 远程执行主机访问（dsh-exec-host-access）

> **English overview.** Host-only plugin. When a new or resumed top-level Session in a local workspace is not a seeded fork, has no `parentSession`, has a `cwd`, and still allows only the local machine, the plugin writes the local machine plus `ssh-lgz` (`/home/lgz`) into the Session's allowed hosts. The model can then use `list_host` / `change_host` (default `switch` style); file, Shell, search and other tools that support execution hosts run remotely, while unsupported tools fail. It does not change the current host or rewrite other lists, and seeded forks are not granted here. Turning the plugin off stops new grants; Sessions that already recorded the host keep remote access.

纯 Host 插件：让本机工作区中新建或 resume 的顶层、非 seeded 会话，在允许列表仍恰只含本机时，自动获得“本机 + 远程执行主机”的允许列表。默认授予官方 SSH 配置发现的 `ssh-lgz`（目录 `/home/lgz`），安装后开箱即用。模型因此可以在默认 `switch` 风格下用 `list_host` / `change_host` 切换支持执行主机的工具；插件只写允许列表，不改会话当前执行主机。

## 行为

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

## 怎么触发、怎么确认

1. 安装并启用本插件（见[安装与启用](#安装与启用)）。
2. 新建一个本机工作区会话，或 resume 一个仍只含本机的旧本机会话。
3. 向模型说：“列出执行主机并切到 `ssh-lgz`，在 `/home/lgz` 下工作。”模型会调用 `list_host` 看到 `local` 与 `ssh-lgz`（显示名 `lgz`），再调用 `change_host` 把支持执行主机的工具切到远端；切回本机时用 `change_host` 选择 `local`。
4. 确认切换：会话面板的「环境」行会显示主机 `lgz` 与目录 `/home/lgz`；也可以让模型用 `read` 读一个只在远端存在的文件来验证。

`change_host` 的 `host` 参数用执行主机 handle（本插件默认写入 `ssh-lgz`），不是显示名 `lgz`。切换后的远程默认目录是允许列表条目里的 `cwd`（默认 `/home/lgz`）；`change_host` 的 `cwd` 可以另选远端目录。文件、Shell、搜索等支持执行主机的工具在远端运行，**不支持执行主机的工具会失败**；具体哪些工具支持由官方 `exec-host-policy` 决定。会话初始的当前主机仍是本机，不调用 `change_host` 时支持执行主机的工具仍在本机运行。

## 首次使用与常见失败

- 先在本机终端运行 `ssh lgz`：确认主机密钥受信任、远端 `/home/lgz` 存在。首次通过 DSH 连接时，官方 SSH provider 可能准备远端 runtime（Node / `rg` / daemon），需要等待。
- SSH 主机密钥必须已在用户或全局 `known_hosts`，或 provider 的 `ssh.hostKeys` 里；本插件不弹主机密钥确认。上面的 `ssh lgz` 预连接可先把密钥记入用户 `known_hosts`。
- 远端默认目录 `/home/lgz` 必须存在（或把 `cwd` 改成别的远端绝对目录）。`change_host` 会在远端检查目录，目录不存在则切换失败。
- 在 `workspace-write` / `read-only` 权限模式下，远端的 `bash` 等命令需要远端有可用的沙箱运行器（Linux 上的 `bwrap`）；没有时命令以 `SANDBOX_UNAVAILABLE` 失败。可以改用完全权限（`danger-full-access`）运行，或先在远端安装 bubblewrap。文件工具仍受远端文件守卫约束。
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

配置不合法时插件不激活并报错，也不注册会话监听。改完配置要让插件重新装配才生效：在「设置 → 插件」里把本插件关掉再打开（或重启 `dsh web`）。重新装配只影响之后仍恰只含本机的会话；已经写入会话日志的允许列表不会被回溯改写。

## 安装与启用

本插件只有宿主半部，没有客户端 bundle，也没有构建产物，安装后不需要构建。

- 在「设置 → 插件」里选「添加插件」，输入本目录的绝对路径，装好后打开开关；或
- 让 `plugin_manager` 用 `install_bundle` 安装本目录（`target` 为绝对目录），再确认该行已启用。

新装或重新启用后，已经在运行的符合条件的会话会在装配时被补写；之后符合条件的会话在 `agent/created` 时被补写。web profile 默认启用 HMR，改 Host 源码后在下一次重组合时生效。

## 停用与卸载

停用或卸载本插件后：

- 不再扫描已有会话，也不再监听 `agent/created`；**新会话不再新增授权**，它们的允许列表保持只含本机。若没有其它来源授予主机，默认 `switch` 风格下这些会话没有 `list_host` / `change_host`。
- **已经写入会话日志的 `plugin:exec-host-policy/allowed-hosts` 记录会保留**。这些旧会话（包括之后 resume 的同类会话）仍会按日志里的列表工作，保留远程能力；卸载插件不会删除或收回这些记录。

本插件不提供 UI，也不提供单独撤销某个会话已写入授权的入口。

## 前提与限制

- 需要官方的执行主机栈在运行：`dsh-exec-host-policy` 提供 `ctx.execHostPolicy`（本插件把它声明为 `inject`，该服务缺席时不激活），以及执行主机注册表与 SSH 发现 provider。profile 选中 `@deepseek-ai/dsh-client-ui-exec-host` 组合包时，这些服务随它提供。
- 默认主机 handle `ssh-lgz` 来自本机 `~/.ssh/config` 里的具体别名 `Host lgz`（发现器默认加 `ssh-` 前缀，显示名 `lgz`）。`hosts[].id` 必须是已注册的 handle，且要与本机实际注册结果一致；主机不存在时 `change_host` 会失败。
- 本插件只在顶层、非 seeded 会话的允许列表恰为 `[{ kind: 'local' }]` 时追加新记录（默认没有记录或有显式单机记录都算）；列表里已有远程主机时不改写、不合并。seeded fork 不补写，只继承父会话已有的记录。
- 切换后只有支持执行主机的工具在远端运行；不支持的工具会失败。具体工具支持范围以官方 `exec-host-policy` 为准。

## 安全提示

符合条件的新建或 resume 本机会话会被**自动**授予远程执行主机，随后模型可以在本地工作区会话里用支持执行主机的工具切到远程，读写、执行远端文件与命令（不支持执行主机的工具会失败）。只应在本机配置了你信任的远程主机与账号时使用；远端工具调用的权限范围随当前会话的权限模式而定，`danger-full-access` 在远端没有沙箱约束。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 宿主入口：导出 `name` / `inject` / `Config` / `apply`；校验配置，监听 `agent/created`，装配时补写已有会话，写入失败只记 warn |
| `src/config.ts` | 配置 schema、默认主机（`ssh-lgz` + `/home/lgz`）与校验（重复 id、本地别名冲突、绝对路径） |
| `src/access.ts` | 纯逻辑：构造完整允许列表，判断会话是否可授予（跳过子代理、seeded fork、无 cwd、非纯本机列表），并把写入异常收敛为结果 |
| `cordis.patch.yml` | 只插入本插件的挂载行 |
| `contract.json` | 官方契约：`execHostPolicy` 服务与 allowed hosts / `localAlias`、allowed-hosts 记录名、`agent/created`、`agents.list()` 与 `parentSession` 的构建后校验 |
| `locale/en.json`、`locale/zh.json` | 插件管理器的标题与说明 |
| `icon.svg` | 插件图标 |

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
3. 向模型说“列出执行主机并切到 `ssh-lgz`，在 `/home/lgz` 下工作”：会话面板「环境」行应显示主机 `lgz` 与目录 `/home/lgz`；让模型 `read` 一个只在远端存在的文件可进一步确认文件工具在远端运行。再用 `change_host` 切回 `local`。注意只有支持执行主机的工具在远端运行，不支持的工具会失败。
4. 再建一个会话或 resume 已授予过的会话，确认其日志没有重复追加 allowed-hosts 记录；seeded fork 不新增记录、只继承父会话已有记录；resume 仍只含本机的旧会话仍会被补写。停用插件后新建本机会话，确认 `list_host` / `change_host` 不出现（没有其它授予来源时），而旧会话仍保留这两个工具。
5. 写入失败时（例如服务抛错）Host 日志出现 `[dsh-exec-host-access] 无法为会话 <id> 写入执行主机访问列表：<原因>`，会话仍能正常创建。
