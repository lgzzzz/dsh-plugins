# dsh-host-monitor

在 DeepSeek Harness 中监控并控制 5 台局域网迷你主机：左侧栏入口「主机监控」打开主面板，可查看每台主机的在线状态、CPU、内存、磁盘、温度、运行时间与系统信息；每张卡片还提供「开机」（网络唤醒，Wake-on-LAN）与「关机」（SSH）按钮。Host 半部通过本机 `ssh` 子进程定时采集、发送网络唤醒包与执行关机命令；Client 半部同源调用监控接口并自动刷新，也支持手动立即刷新。

## 功能

 - 左侧栏新增「主机监控」入口（显示器 + 脉冲线图标，槽位 `sidebar.panellist`，`id: host-monitor`，`order: 51`，位于 QQ 邮箱（`email`，order 50）之后），点击后在主栏显示监控面板（`main` 槽位，`key: host-monitor`）。
- 顶部汇总在线 / 离线 / 检测中主机数量与总数（如「在线 5 离线 0 共 5 台」）、最近刷新时间，并提供「立即刷新」按钮（调用 `POST /host-monitor-api/refresh`；刷新中按钮禁用并显示「刷新中…」）。
- 面板头部下方是始终可见、不随卡片滚动的「主机总览」条：每台主机一个紧凑按钮，显示 node 标识 / 名称与在线 / 离线 / 检测中状态；在线时显示 CPU%、内存% 与最高温度（取该主机全部传感器最大 °C）。点击（或键盘激活）平滑滚动到对应主机卡片；窄屏可横向滚动；按钮不使用覆盖可见文字的 `aria-label`，具备 `focus-visible`。
- 每台主机一张卡片：
  - 节点标识（`id` 与 `name`）、主机名与 IP 地址、在线 / 离线 / 检测中状态徽标，以及电源操作按钮。
  - 最后检查时间；离线时额外显示最后在线时间与失败原因；在线时显示 SSH 延迟。
  - CPU 使用率与进度条、核心数、1 / 5 / 15 分钟平均负载；CPU 型号作为悬停提示。
  - 内存使用率与进度条、已用 / 总量；存在交换空间（swap）时一并显示。
  - 每个磁盘挂载点一行：挂载点、已用 / 总量、使用率与进度条；设备与文件系统作为悬停提示。
  - 温度区列出全部传感器（先 CPU、再磁盘、再其他，按名称排序），显示本地化标签与 °C；悬停提示保留原始 `chip · label`。中文界面把常见传感器标签映射为中文名称（见「中文温度名称」）。
  - 底部显示运行时间、操作系统与内核（小字）。
- 电源操作：在线主机显示「关机」并带二次确认弹窗，离线主机显示「开机」，检测中显示禁用的「检测中」；发送中、成功与失败都有明确反馈，成功后自动触发一次状态刷新。详见「电源操作」章节。
- 状态与阈值：
  - `online=true` 显示指标；`online=false` 只显示错误原因与最后在线时间，不显示过期指标；`online=null` 表示首次检测尚未完成，显示「检测中…」。
  - 进度条与状态：使用率 ≥75% 显示「偏高」标签（`level.warn`）、≥90% 显示「严重」标签（`level.error`）；温度 ≥75°C 为「偏高」、≥85°C 为「严重」。指标数值、温度文字与状态徽标文字统一使用 `--dsw-alias-label-primary`，进度条填充使用高对比 `label-primary`、轨道使用 `--dsw-alias-border-l1`；状态色只用于状态点、描边/边框与标签圆点。CPU/内存/磁盘（含 swap）百分比旁与每个温度行都有可见的「偏高 / 严重」标签，进度条 `aria-valuetext` 也包含状态（如「92.0%，严重」/「92.0%, Critical」），颜色不是唯一信息。阈值可在 `client.js` 顶部常量调整。
  - 字节使用 GiB / TiB（较小的值使用 MiB / KiB），百分比保留 1 位小数，温度保留 1 位小数，运行时间换算为天 / 小时 / 分钟。
- 加载、错误与刷新：
  - 初次加载显示加载态；接口超时、网络失败、HTTP 错误、JSON 解析失败或数据格式不符时，显示可读的错误横幅与「重试」按钮，并保留上一次成功数据（若有）。
  - 自动轮询间隔取接口返回的 `intervalMs`，前端限制在 2000–10000 ms；页面隐藏时暂停轮询并终止在途请求，恢复可见时立即刷新。
  - 面板卸载时清理定时器、事件监听与在途请求。
- 语言与主题：
  - 中文优先，跟随 DSH 当前语言即时切换；界面词条位于 `client.js` 的 `ZH` / `EN` 表（运行时注册到 `host-monitor.page` 命名空间）；`locale/zh.json`、`locale/en.json` 仅提供 Plugin Manager 显示元数据。温度传感器中文名称由 `client.js` 的映射表生成（见「中文温度名称」），英文界面保持原始 label。
  - 颜色仅使用 `--dsw-alias-*` 主题 token（弹窗为 `bg-layer-2` 底色、基于 `label-primary` 的 `color-mix` 边框与阴影，遮罩为 `color-mix(label-primary 38%, transparent)` 并保留纯 token 回退），不写死颜色，自动适配明暗主题；窄屏单列，宽屏 2 列，更宽时 3 列，长内容自动换行、不横向溢出。
- 插件元数据：提供 `meta.title` 与 `meta.description`（中英文），未声明 `meta.detail`；`icon.svg` 为自绘 36×36 声明式矢量图标，不含文字、脚本、外链或背景磁贴。

## 入口位置

1. 打开 DSH Web 界面，在左侧栏图标列表中找到「主机监控」（显示器 + 脉冲线图标）。
2. 点击后，主栏显示「主机监控」面板。
3. 首次打开若后端尚未完成第一轮采集，卡片显示「检测中…」；等待一轮采集完成后自动更新，也可点击「立即刷新」。

## 中文温度名称

中文界面下（`snapshot.active` 为 `zh` 或 `zh-*`），温度区会把常见传感器标签映射为纯中文名称；英文界面保持原始 label。原始 `chip · label` 始终保留在温度行的 `title` 悬停提示中（例如 `k10temp · Tctl`）供排查。温度区标题、排序（CPU → 磁盘 → 其他，再按原始标签）与颜色阈值不变。

| chip / 来源 | 原始 label | 中文显示 |
| --- | --- | --- |
| `k10temp` / `zenpower` | `Tctl` | CPU 控制温度 |
| `k10temp` / `zenpower` | `Tdie` | CPU 核心温度 |
| `k10temp` / `zenpower` | `TccdN`（如 `Tccd1`） | CPU 核心 N 温度 |
| `coretemp` | `Package id N` | CPU 封装温度 |
| `coretemp` | `Core N` | CPU 核心 N 温度 |
| `nvme` | `Composite` | NVMe 综合温度 |
| `nvme` | `Sensor N` | NVMe 传感器 N |
| `amdgpu` / `radeon` | `edge` | 显卡核心温度 |
| `amdgpu` / `radeon` | `junction` / `hotspot` | 显卡热点温度 |
| `amdgpu` / `radeon` | `mem` | 显卡显存温度 |
| `acpitz` | 任意（如 `temp1`） | 主板温度 |
| `drivetemp` | 任意 | 硬盘温度 |
| `iwlwifi*` | 任意 | 无线网卡温度 |
| `pch*` | 任意 | 主板芯片组温度 |
| 任意（通用兜底） | `Composite` | 综合温度 |
| 任意（通用兜底） | `Sensor N` | 传感器 N |
| 任意（通用兜底） | `edge` | 核心温度 |
| 任意（通用兜底） | `junction` / `hotspot` | 热点温度 |
| 任意（通用兜底） | `mem` | 显存温度 |
| 任意（通用兜底） | `tempN` | 温度 N |
| 任意（未知） | 其他标签 | 保留原始 label |

当前 5 台主机的温度区实际显示为：CPU 控制温度、NVMe 综合温度、NVMe 传感器 1、NVMe 传感器 2、显卡核心温度、主板温度。映射逻辑位于 `client.js` 的 `sensorDisplayName` / `localizedSensorLabel`（中文界面返回中文名，英文界面原样返回原始 label；未知标签保留原文）。

## 错误文案与本地化

- 离线卡片错误原因、电源失败详情（含 `SHUTDOWN_FAILED` 的服务端具体原因与未映射 `code` 的 `message`）与顶部错误横幅详情都会经 `serverReasonText` 映射：已知中文服务端原因映射为当前语言的词条，未知文本按原文显示。
- 已覆盖的常见服务端原因包括：连接超时、连接被拒绝、网络不可达、无法解析主机名、SSH 认证失败、主机密钥校验失败、连接中断、远端采集命令不可用、`SSH 连接失败（退出码 N）`、采集输出解析失败、采集输出过大、采集已取消、采集失败、采集连接中断、本机未找到 SSH 客户端、无法启动 SSH 客户端、免密 sudo 不可用、没有 sudo 权限、SSH 关机失败、关机操作已取消、关机连接中断、远端关机命令不可用、`关机命令失败（退出码 N）`、需要主机所有者权限、拒绝跨站请求、未知主机、没有这个端点、主机监控内部错误、请求体过大，以及发送网络唤醒包失败 / 超时、读取请求体超时、请求体不是合法 JSON 等。
- 英文界面下这些已知原因显示英文词条（如 `Passwordless sudo is unavailable`、`Shutdown command failed (exit code 7)`）；中文界面显示对应中文词条；未识别文本回退原文。
- HTTP 401 提示登录缺失 / 过期或非 owner，HTTP 403 提示需要主机所有者身份且请求须同源；状态刷新与电源操作均适用。

## 电源操作（开机 / 关机）

### 按钮显示规则

| 主机状态 | 卡片操作区 | 说明 |
| --- | --- | --- |
| 在线（`online=true`） | 「关机」按钮（危险操作样式：`label-primary` 文字 + 错误色描边，悬停为 `color-mix` 的 error 淡背景并保留回退；`aria-label` = 「关机 {name}（关闭主机）」） | 点击先打开二次确认弹窗，确认后才发送关机请求。 |
| 离线（`online=false`） | 「开机」按钮（`label-primary` 文字 + 品牌色描边；`aria-label` = 「开机 {name}（网络唤醒）」） | 点击直接发送网络唤醒请求（WoL 魔术包）。 |
| 检测中（`online=null`） | 禁用的「检测中」按钮（`aria-label` 含「检测中」） | 首次检测完成前不可执行电源操作。 |
| 该主机电源请求进行中 | 「处理中…」并禁用（`aria-label` 含「处理中…」） | 防止连续点击或重复提交。 |

英文界面的 `aria-label` 同样包含可见文字：`Wake {name} over the network`、`Shut down {name}`、`Working…: {name} power operation`、`Checking host status; power actions are unavailable`（满足 Label in Name）。所有电源按钮与刷新/重试按钮均有 `focus-visible` 样式。

### 关机二次确认

- 使用组件内自绘弹窗（不依赖浏览器原生 `confirm`），带 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`、`aria-describedby`。
- 弹窗面板使用 `--dsw-alias-bg-layer-2` 底色、基于 `--dsw-alias-label-primary` 的 `color-mix` 边框与阴影；遮罩为 `position: fixed; inset: 0; z-index: 1000` 的全视口覆盖层（覆盖侧栏与整页），背景为 `color-mix(in srgb, var(--dsw-alias-label-primary) 38%, transparent)`（保留纯 token 回退），浅色与暗色主题都有清晰层次；保留 `max-width: 420px`、`max-height: 100%`、内部滚动与窄屏不溢出。弹窗打开时，背景的 header、总览条与滚动区加 `inert` 与 `aria-hidden="true"`，关闭后移除。
- 标题明确显示主机名称与 IP 地址。正文说明真实后果：「将通过 SSH 立即关闭该主机（`sudo -n shutdown -h now`）。正在运行的服务与任务会中断，未保存的数据可能丢失；主机断电后需在本面板点击「开机」（网络唤醒）或手动重新开机。」
- 初始焦点位于「取消」按钮；支持 `Escape` 关闭（忽略 IME 组合与 Ctrl/Alt/Meta 组合键）；点击遮罩空白处取消；`Tab` 焦点限制在弹窗按钮之间；关闭后焦点回到触发按钮（若仍存在，使用 `preventScroll: true`）。
- 若弹窗打开期间该主机状态变为离线（或已不在主机列表中），确认按钮禁用并显示本地化提示「该主机当前不在线，无法发送关机指令。」，确认逻辑也会再次检查最新状态。
- 点击「确认关机」后，确认按钮变为「处理中…」并禁用，取消按钮同时禁用、`Escape` 与遮罩点击在请求期间不生效，避免重复提交；请求完成后自动关闭弹窗并显示结果反馈。

### 反馈与刷新

- 发送中：按钮显示「处理中…」并禁用，带有 `aria-busy`。
- 成功：卡片显示「已发送唤醒包，等待主机上线…」（开机）或「关机指令已发送，等待主机离线…」（关机）；约 1.5 秒后调用现有刷新逻辑（`POST /host-monitor-api/refresh`）获取最新状态。
- 失败：卡片显示可读错误（`role="alert"`）。错误优先按服务端错误 `code` 映射本地化词条；未映射 `code` 的 `message`、`SHUTDOWN_FAILED` 的具体原因、离线卡片错误原因与顶部错误横幅详情均经 `serverReasonText` 映射已知中文服务端原因为当前语言词条（如「免密 sudo 不可用」在英文界面显示 `Passwordless sudo is unavailable`），未知文本回退原文（见「错误文案与本地化」）。HTTP 401/403 提供登录/权限针对性提示；关机失败在本地化提示下方同时展示映射后的服务端具体原因。
- 反馈会在对应主机状态发生切换后自动清除（开机：离线 → 在线；关机：在线 → 离线），或在约 60 秒后清除，避免永久残留误导。再次发起电源操作也会替换旧反馈。
- 请求超时：开机约 10 秒，关机约 20 秒；超时、网络错误、非 JSON 响应与 HTTP 错误均有对应提示。

### 开机：网络唤醒（Wake-on-LAN）

- Host 半部按标准 WoL 魔术包（6 个 `0xFF` 字节 + 目标 MAC 重复 16 次）通过 UDP 广播发送到 `broadcastAddress:wolPort`；每次发送创建并关闭独立 UDP socket，带超时与错误处理。
- 默认广播地址 `192.168.2.255`（可用 `broadcastAddress` 覆盖，必须为合法 IPv4 字面量）；默认 UDP 端口 `9`（可用 `wolPort` 覆盖，范围 1–65535）。广播地址应设为这些主机所在网段的广播地址，且 DSH 主机需与该网段处于同一广播域 / VLAN。
- 5 台默认主机已内置 MAC（来自 `mini-pc-inventory`）：
  - `node1`：`0C:47:A9:61:03:04`
  - `node2`：`0C:47:A9:61:02:E4`
  - `node3`：`0C:47:A9:61:00:B6`
  - `node4`：`0C:47:A9:61:03:3B`
  - `node5`：`0C:47:A9:61:00:8D`
- 自定义主机通过 `hosts[].mac` 提供 MAC（接受冒号 / 连字符 / 点分或 12 位裸十六进制，统一规范化为大写冒号格式；非法 MAC 会导致配置校验失败）。自定义主机未配置 `mac` 时仍可监控与关机，但开机返回 `WAKE_UNAVAILABLE`。
- 需要目标主机在 BIOS / UEFI 与网卡驱动中启用 Wake-on-LAN（例如 `ethtool` 的 `Wake-on: g`），并确保关机后网卡仍供电；目标主机可能在唤醒包发送后数秒才重新上线。
- 开机成功只代表唤醒包已发送；主机是否上线由后续轮询确认，界面反馈会等待主机变为在线。

### 关机：SSH 发送关机指令

- Host 半部通过本机 `ssh`（与采集相同的 SSH 参数与超时 / 取消机制）向目标主机执行 `sudo -n shutdown -h now`；不等待主机真正离线，成功响应仅代表 SSH 已接受关机命令，主机稍后变为离线。
- 前提条件：本机已配置到目标主机的免密 SSH 公钥登录（`BatchMode=yes`）；目标主机的 `sshUser`（默认 `lgzzz`，可由 `sshUser` 或 `hosts[].user` 覆盖）允许**免密执行** `/usr/sbin/shutdown -h now`（`NOPASSWD`）。插件不会修改远端任何 sudoers 文件。
- 当前状态（2026-12-31 更新）：5 台主机已获用户授权并写入 `/etc/sudoers.d/dsh-host-monitor-power`（规则 `lgzzz ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now`），`visudo -c` 校验通过，且从本机通过 SSH 执行 `sudo -n -l -- /usr/sbin/shutdown -h now` 五台均返回允许。因此现在面板的「关机」按钮可以真正向主机下发关机指令。验证过程中**未实际执行关机**（避免真实断电），真实关机需由用户点击按钮触发。更早的只读探测记录（当时 5 台均未配置免密 sudo，`sudo -n true` 与 `sudo -n -l /usr/sbin/shutdown` 均为 `exit 1`，root SSH 被拒，logind `CanPowerOff` 为 `challenge`）保存在 `test/sudo-probe-result.json` 作为历史记录。
- 如需要在其他部署 / 重建环境中启用免密关机，由用户（管理员）自行在运行 DSH 的本机执行一次配置脚本（当前 5 台已完成配置，无需重复运行；脚本保留供其他部署或重建使用）。该脚本是**用户手动的一次性操作**：插件本身永不调用脚本，也不会修改远端任何 sudoers 文件。

  ```bash
  # 在插件目录（dsh-host-monitor/）下运行；默认逐台处理 ubuntu1–ubuntu5
  bash scripts/setup-shutdown-sudo.sh
  # 也可只处理指定主机，或使用环境变量 SSH_USER / SSH_OPTS（如 -p 2222）
  bash scripts/setup-shutdown-sudo.sh ubuntu1 ubuntu2
  ```

  脚本会在运行 DSH 的本机逐台执行 `ssh -t` 到目标主机，交互提示输入该主机的 sudo 密码（不保存密码）；随后把仅允许 `lgzzz` 免密执行 `/usr/sbin/shutdown -h now` 的规则写入 `/etc/sudoers.d/dsh-host-monitor-power`（`sudo install -o root -g root -m 440`），用 `sudo visudo -c` 校验，并尝试 `sudo -n -l /usr/sbin/shutdown` 打印是否生效或警告。
  脚本支持的 `SSH_USER` 默认 `lgzzz`（规则中的用户名随之变化），`SSH_OPTS` 追加给 `ssh` 的选项。对应 sudoers 规则行为：

  ```sudoers
  lgzzz ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now
  ```

  也可以由管理员手动在每台目标主机上执行等价命令：

  ```bash
  echo 'lgzzz ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now' | sudo tee /etc/sudoers.d/dsh-host-monitor-power
  sudo chmod 440 /etc/sudoers.d/dsh-host-monitor-power
  sudo visudo -c
  sudo -n -l /usr/sbin/shutdown
  ```

  最后一条用于验证免密白名单已生效（只读检查，不会执行关机；上述脚本与手动命令均只配置权限，不会触发关机）。若 `sudo -n -l /usr/sbin/shutdown` 未通过，请按脚本警告核对 `shutdown` 的实际路径（例如 `/usr/sbin/shutdown` 是否为真实路径）与 sudoers 中的命令路径是否一致。
- 若目标主机未配置免密 sudo（例如新部署的主机），点击「关机」会收到 `502 SHUTDOWN_FAILED`，服务端 `message` 为「免密 sudo 不可用」；界面会显示本地化提示（说明需要 NOPASSWD 方式执行 `/usr/sbin/shutdown` 的权限）并在下方展示该服务端具体原因，不会假设关机成功。当前 5 台主机已于 2026-12-31 完成配置，因此现在可以真正下发送关机指令；历史只读探测结果见 `test/sudo-probe-result.json`。
- 关机不要求该主机按上一轮采集结果一定在线：Host 半部会直接尝试 SSH；连接失败、认证失败、超时或免密 sudo 不可用都会返回 `SHUTDOWN_FAILED` 及映射后的可读原因。

### 电源接口

`POST /host-monitor-api/power`，同源 + owner 鉴权，请求体为 JSON（上限 16 KiB）：

```json
{ "hostId": "node1", "action": "wake" }
```

- `action` 仅接受小写 `wake` 或 `shutdown`；`hostId` 首尾空白会被忽略后与配置中的主机匹配。
- 成功：HTTP 200，`{ ok:true, hostId, action, message, requestedAt }`（`requestedAt` 为毫秒时间戳）。
- 失败：`{ ok:false, error:{ code, message } }`，常见状态码：

| HTTP | code | 含义 |
| --- | --- | --- |
| 403 | `FORBIDDEN` | 非 owner、缺少 peer 或跨站浏览器请求（handler 级；未认证请求由 WebServer auth 层返回 401） |
| 404 | `HOST_NOT_FOUND` | `hostId` 不在配置中 |
| 400 | `INVALID_REQUEST` | 请求体为空 / 非 JSON / 非对象、缺少或非法 `hostId`、`action` 不是 `wake` 或 `shutdown` |
| 400 | `WAKE_UNAVAILABLE` | 该主机未配置 MAC（默认 5 台均已配置） |
| 502 | `WAKE_FAILED` | 发送 WoL 唤醒包失败或超时 |
| 502 | `SHUTDOWN_FAILED` | SSH 关机命令失败（免密 sudo 不可用、没有 sudo 权限、SSH 认证失败、连接超时、连接被拒绝、网络不可达、连接中断、远端关机命令不可用等映射后的可读原因） |
| 405 | `METHOD_NOT_ALLOWED` | 非 POST 访问 `/power` |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超过 16 KiB |
| 408 | `REQUEST_TIMEOUT` | 读取请求体超时 |
| 500 | `INTERNAL` | 未知内部错误（通用消息，不泄露内部细节） |

鉴权说明：未认证请求由 WebServer auth 层直接返回 401（不进入 handler）；已认证但非 owner、缺少 peer 或跨站浏览器请求由 handler 返回 403 `FORBIDDEN`。另外，未知路由返回 `404 NOT_FOUND`（与 `/power` 的 `HOST_NOT_FOUND` 区分）；`/power` 请求体上限 16 KiB，请求体读取超时为 10 秒。

## 配置

在插件配置（例如 profile 的 `cordis.patch.yml` 中 `dsh-host-monitor` 行的 `config`）里可以调整以下字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `intervalMs` | `5000` | Host 采集周期（毫秒），允许范围 2000–60000。前端轮询间隔取接口返回的该值，并限制在 2000–10000 ms。 |
| `timeoutMs` | `6000` | 单台主机 SSH 采集超时（毫秒），允许范围 1000–30000。超时后该台标记为离线，错误原因为「连接超时」。 |
| `sshUser` | `lgzzz` | 默认 SSH 用户；主机条目中的 `user` 可单独覆盖。 |
| `hosts` | 5 台默认主机 | 可选的监控主机数组；每项包含 `id`、`name`、`host`、`address`，可选 `user`、`port`、`mac`。不传时使用默认 5 台主机。 |
| `broadcastAddress` | `192.168.2.255` | 网络唤醒（WoL）广播地址，必须为合法 IPv4 字面量；应设置为目标主机所在网段的广播地址。 |
| `wolPort` | `9` | 网络唤醒（WoL）UDP 端口，整数 1–65535。 |

`hosts[].mac` 为可选 MAC 地址，用于网络唤醒；接受冒号 / 连字符 / 点分或 12 位裸十六进制，统一规范化为大写冒号格式；默认 5 台主机已内置 MAC。

默认 5 台主机（与 `mini-pc-inventory` 一致，含 WoL MAC）：

- `node1` / 乌班图一 / `ubuntu1` / `192.168.2.101` / `0C:47:A9:61:03:04`
- `node2` / 乌班图二 / `ubuntu2` / `192.168.2.102` / `0C:47:A9:61:02:E4`
- `node3` / 乌班图三 / `ubuntu3` / `192.168.2.103` / `0C:47:A9:61:00:B6`
- `node4` / 乌班图四 / `ubuntu4` / `192.168.2.104` / `0C:47:A9:61:03:3B`
- `node5` / 乌班图五 / `ubuntu5` / `192.168.2.105` / `0C:47:A9:61:00:8D`

## 依赖与安全边界

- 本机需有 `ssh` 客户端，并且运行 DSH 的用户对目标主机已配置免密公钥登录（插件以 `BatchMode=yes` 等非交互方式调用 `ssh`，不会提示输入密码）。请提前准备好 `~/.ssh` 下的密钥与 `known_hosts` 策略（首次连接使用 `accept-new`）。
- 关机额外要求目标主机对 `sshUser` 允许免密执行 `/usr/sbin/shutdown -h now`；当前 5 台已于 2026-12-31 由用户手动配置完成（见上文）。其他部署未配置时返回 `SHUTDOWN_FAILED`（「免密 sudo 不可用」）；插件不会修改远端 sudoers。
- 网络唤醒需要 DSH 主机能够向 `broadcastAddress:wolPort` 发送 UDP 广播，目标主机在 BIOS / UEFI 与网卡中启用 WoL 且处于同一广播域。
- SSH 用户默认 `lgzzz`（可通过 `sshUser` 或主机条目的 `user` 覆盖）。
- Host 半部采集阶段只读远端信息，不修改远端任何文件；关机操作只发送 `shutdown -h now` 指令；开机操作只发送 WoL 魔术包。
- 监控接口为同源前缀 `/host-monitor-api`：
  - `GET /host-monitor-api/state`：返回当前快照，不触发采集。
  - `POST /host-monitor-api/refresh`：立即触发一轮采集并等待完成后返回快照。
  - `POST /host-monitor-api/power`：触发开机（WoL）或关机（SSH），见上文「电源接口」。
  - 路由均要求 owner 身份：未认证请求由 WebServer 鉴权层返回 401；已认证但非 owner、缺少 peer 或跨站浏览器请求由 handler 返回 403 `FORBIDDEN`；响应带 `Cache-Control: no-store`。浏览器端使用 `credentials: 'same-origin'` 与 `cache: 'no-store'` 调用。
- Host 半部每轮按 `intervalMs` 并发采集各主机，同一时刻不重叠轮询；卸载时清理定时器并终止在途 SSH 子进程（包括在途关机请求）。

## 离线与检测中的含义

- `online=null`：该主机从未完成过一轮检测（例如插件刚启动），界面显示「检测中…」，不展示指标，电源按钮为禁用的「检测中」。
- `online=false`：最近一轮 SSH 采集失败（连接拒绝、认证失败、超时、命令执行出错等）。`error` 提供简短原因，`checkedAt` 更新为本次检查时间，指标字段置为 `null` 或空数组。
- 离线时最后在线时间取 `sampledAt`，即最近一次成功采样的完成时间；该字段在失败后保留，不会被清空。单台主机失败不影响其他主机。
- 界面在离线卡片上只显示错误原因与最后在线时间，不渲染过期的 CPU / 内存 / 磁盘 / 温度数据；离线卡片会额外显示「开机」按钮。
- 关机成功响应只表示 SSH 已接受指令；在主机真正离线（下一轮采集失败）之前，卡片仍按在线状态展示，并显示「关机指令已发送，等待主机离线…」反馈。

## 目录结构

- `client.js`：浏览器半部（纯 JS、单文件、无构建步骤、无第三方依赖；仅 `require('react')`；`window.__ModuleLoader__.load` 注册懒工厂）；内含界面词条 `ZH` / `EN` 表、温度传感器中文名称映射表、已知服务端错误原因映射表与顶部主机总览条。
- `locale/zh.json`、`locale/en.json`：仅用于 Plugin Manager 与侧栏入口的显示元数据（`meta.title`、`meta.description`）；界面运行时词条位于 `client.js` 的 `ZH` / `EN` 表。
- `icon.svg`：插件图标。
- `README.md`：本说明。
- `docs/`：集成验证与 UX 评审等报告（如 `verification.md`、`ux-review.md`）；不参与插件运行时，也不会被客户端加载（`package.json` 的 `files` 已包含 `docs`）。
- 其余文件由 Host 半部提供：`index.js`、`src/host/**`（含 `power.js`、`wol.js`、`mac.js` 等）、`cordis.patch.yml`、`contract.json`、`scripts/setup-shutdown-sudo.sh`（可选的用户手动一次性免密 sudo 配置脚本）、`test/**`。

## 接口契约摘要

`GET /host-monitor-api/state` 与 `POST /host-monitor-api/refresh` 返回：

```json
{ "ok": true, "generatedAt": 0, "refreshedAt": null, "intervalMs": 5000, "hosts": [] }
```

`HostState` 字段：`id`、`name`、`host`、`address`、`online`（`true | false | null`）、`checkedAt`、`sampledAt`、`latencyMs`、`error`、`hostname`、`os`、`kernel`、`uptimeSec`、`cpu`、`memory`、`disks`、`temperatures`。

`POST /host-monitor-api/power` 成功返回 `{ "ok": true, "hostId": "node1", "action": "wake", "message": "...", "requestedAt": 0 }`；错误响应形如 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。完整定义见 `contract.json`。

## 验证与限制

本仓库当前可完成的静态检查：

- `node --check client.js` 语法通过。
- `locale/zh.json`、`locale/en.json` 可被 JSON 解析，均含 `meta.title` 与 `meta.description`，未声明 `meta.detail`。
- `icon.svg` 可被 XML 解析，尺寸 36×36。
- `client.js` 中除 `require('react')` 外没有其他模块导入；CSS 仅引用 `--dsw-alias-*` 变量（遮罩使用主题 token 与 `color-mix(... transparent)`），未写死十六进制 / rgb / hsl 颜色；组件仅使用 `React.createElement`，无 JSX、无构建步骤。
- 词条表 `ZH` 与 `EN` 键集合一致（142 个键），插值占位符一一对应；按钮、弹窗、反馈、总览条、状态标签与错误映射文案全部通过词条输出。
- 弹窗具备 `role="dialog"`、`aria-modal="true"`、初始焦点在取消按钮、`Escape`/遮罩取消、`Tab` 焦点限制、请求期间禁用按钮与防重复提交；弹窗打开时背景 header/总览条/滚动区带 `inert` 与 `aria-hidden="true"`；电源按钮的 `aria-label` 包含其可见文字（Label in Name，如中文「关机 {name}（关闭主机）」「开机 {name}（网络唤醒）」「处理中…：{name} 电源操作」「检测中：暂不可执行电源操作」）并均有 `focus-visible` 样式。
- M1 对比度/非颜色状态静态核对通过：徽标、指标数值、温度文字、错误反馈文字均为 `--dsw-alias-label-primary`；进度条填充为 `label-primary`、轨道为 `border-l1`；状态色仅用于状态点、边框与标签圆点；CPU/内存/磁盘使用率 ≥75% 与温度 ≥75°C 显示「偏高」、使用率 ≥90% 与温度 ≥85°C 显示「严重」标签，进度条 `aria-valuetext` 含状态（如「92.0%，严重」/「92.0%, Critical」）；无低对比状态色被用作普通文字。
- M2/M3/M5 静态核对通过：弹窗 `position: fixed` 全视口遮罩（`z-index: 1000`）、`color-mix(label-primary 38%, transparent)` 遮罩（含纯 token 回退）、`bg-layer-2` 弹窗底色与基于 token 的边框/阴影、背景 `inert`/`aria-hidden`、离线时确认禁用与提示、`Escape`/焦点细节与 `{ preventScroll: true }`；Label in Name 断言与关机后果文案（立即关闭、服务/任务中断、未保存数据丢失、重新开机方式）逐字核对通过。
- M4 服务端错误映射专项脚本通过：26 个必需中文原因与 `SSH 连接失败（退出码 N）`、`关机命令失败（退出码 N）` 正则均映射到中英词条，英文输出无中文字符；未知文本原样回退；`host.error`、电源失败详情/未映射 code 的 message 与错误横幅详情均已接入；HTTP 401/403 有针对性提示。
 - S1/S6 静态核对通过：顶部总览条始终可见（位于滚动区之外），显示 node 标识/名称、状态与在线时 CPU%/内存%/最高温；点击调用 `scrollIntoView({ behavior: 'smooth' })` 定位卡片（尊重 `prefers-reduced-motion`）；按钮不使用覆盖可见文字的 `aria-label`，具有 `focus-visible`；窄屏横向滚动；侧栏 `PANEL_ORDER = 51`（位于 `email` 的 order 50 之后）。
- 中文温度名称映射已用 Node 小脚本（不模拟 DOM）直接验证：当前 5 台主机实测的 6 个传感器标签（`k10temp/Tctl`、`nvme/Composite`、`nvme/Sensor 1`、`nvme/Sensor 2`、`acpitz/temp1`、`amdgpu/edge`）在中文界面分别输出 `CPU 控制温度`、`NVMe 综合温度`、`NVMe 传感器 1`、`NVMe 传感器 2`、`主板温度`、`显卡核心温度`；英文界面原样返回 label；`title` 保留 `chip · label`。另覆盖 Tdie/TccdN、Package id N、Core N、junction/hotspot/mem、drivetemp/iwlwifi/pch 与通用兜底（45 断言通过）。
- `package.json` 的 `exports` 路径（`./client` → `./client.js`、`./locale/*.json` → `./locale/*.json`、`./icon` → `./icon.svg`）均指向本插件内实际存在的文件。

验证限制：

- 客户端界面（含顶部总览条、电源按钮、确认弹窗的 fixed 全屏遮罩 / `inert`、状态标签与中文温度名称、键盘焦点与响应式布局）未在浏览器中目视验证，也未做截图或 DOM 模拟；明暗主题对比度与视觉效果需在安装后的 DSH Web 界面中目视确认。
- 5 台主机已于 2026-12-31 配置免密 shutdown（见上文）；本次验证过程未实际执行关机，真实关机需由用户点击面板按钮触发。其他部署若未配置免密 sudo，会得到 `SHUTDOWN_FAILED` + 「免密 sudo 不可用」。
- 网络唤醒已做一次真实广播发送冒烟：经 `192.168.2.255:9` 向 node1（MAC `0C:47:A9:61:03:04`）发送 102 字节 magic packet 成功（当时 5 台主机均在线，无副作用），结果见 `test/wol-smoke-result.json`；但尚未逐台验证对休眠 / 关机主机的实际唤醒效果，需目标主机启用 WoL 后在目标网段观察主机是否重新上线。
- 5 台主机的在线/离线状态取决于当前网络与 SSH 可达性；离线主机只能验证离线路径，不能代表在线采集数据完整。
- API 需 owner 登录并通过同源浏览器访问；未认证请求由 WebServer 鉴权层返回 401，已认证但非 owner 或跨站请求由 handler 返回 403，均属预期保护行为。
- Slots 已确认注册（侧栏 `host-monitor` 与 `main` `key=host-monitor`，`active: true`）；视觉/交互仍需目视确认（顶部总览条点击滚动、弹窗全屏遮罩与背景 `inert`、明暗主题对比度与状态标签、中文温度名称、电源按钮与弹窗键盘操作）。

## 开发自检命令

```bash
node --check client.js
node -e "for (const f of ['zh','en']) JSON.parse(require('fs').readFileSync('locale/'+f+'.json','utf8'))"
python3 -c "import xml.etree.ElementTree as ET; ET.parse('icon.svg')"
grep -nE '#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(' client.js || true
```
