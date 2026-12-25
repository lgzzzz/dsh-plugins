# 重启 DSH Web

本技能只做重启与验证，不改 dsh 的配置内容。它由 `dsh-restart-without-approval` 插件提供；插件同时把「单独一条 `ds restart`」的沙箱升级审批改为自动放行。`ds` 是管理 dsh web 的脚本，但不同主机的实现并不相同：可执行路径、支持的子命令、HTTP/HTTPS、监听端口与状态文件位置都可能不同。

## 先确认本机 `ds`（只读）

```bash
command -v ds     # PATH 上生效的 ds 及其绝对路径
ds --help         # 或 ds help：实际支持的子命令与环境变量说明
ds status         # 当前实例的 PID、scheme（http/https）与访问地址
```

不要假定固定路径、监听端口或状态文件位置，以这些命令的实际输出为准。`ds --help` 没有列出 `restart` 时（例如某些主机的 TLS 版 `ds` 只有 `start/stop/status/help`），不要调用 `ds restart`，也不要自行把仓库 `dsh-restart-without-approval/bin/ds` 覆盖到它上面：两者是不同实现，覆盖后可能认不到旧实例，或按不同配置再起一个实例。把差异报告给用户，由用户决定保留现有 `ds`（按其实际命令或在自己的终端重启），还是按安装技能附录适配。

## 调用约定（本 profile 已预授权）

确认支持 `restart` 后，本 profile 已由 `dsh-restart-without-approval` 插件预授权 `ds restart`：直接带 `sandbox_permissions: "danger-full-access"` 与一句 justification 调用即可，不要为它弹授权卡，也不要先跑一次只读版本再重试。免授权只认结构上单独一条 `ds restart`：可执行文件是 `ds`、当前 PATH 解析到的 `ds` 绝对路径（`command -v ds` 的结果），或插件自带的 `<插件>/bin/ds`；可带 `--port 3099` 这类透传参数。夹带 `;`、`&&`、管道、重定向、`$(...)`、换行或 `-f/--follow` 时会照常询问用户。重启会停掉承载当前会话的 dsh web 进程，本轮调用因此被中断，这是预期行为。

## 已预授权：首轮就带升级参数

`ds restart` 要写 `$HOME` 下的锁、PID 文件与日志（确切位置以 `ds --help` 的说明或脚本顶部默认值为准），在 `workspace-write` 会话里必须升到 `danger-full-access` 才能跑。插件已在审批瀑布最前面认领这条请求，所以**第一次就直接带参数**：

```bash
bash(command: "ds restart", sandbox_permissions: "danger-full-access", justification: "重启 dsh web 让改动生效")
```

仍然会弹授权卡的情况（插件刻意不认领）：

- 命令不是单独一条：带 `;`、`&&`、`||`、管道、重定向、`$(...)`、反引号、换行或反斜杠；
- 外面套了别的程序：`sudo ds restart`、`cd /x && ds restart`、`bash -c "ds restart"`；
- 带了 `-f` / `--follow`：跟随模式会阻塞到重启结束，而重启必然带走跟随者；
- 不是 `restart`：`ds stop`、`ds start` 仍需用户确认；
- 可执行文件既不是 `ds`、不是当前 PATH 解析到的 `ds` 绝对路径，也不是插件自带的 `bin/ds`（任意其它绝对路径或 `~/bin/ds` 这类写法）。

要改端口或启动参数就写在同一行透传，例如 `ds restart --port 3099`；本机 `ds` 若需要 TLS 参数，按 `ds --help` 的说明放在同一行。会话策略是 `approval: 'never'` 时插件也够不到（服务在分发前就拒绝），此时只能请用户在自己的终端里执行。

## 会发生什么：本轮调用被中断

dsh web 就是承载当前会话的进程。`ds restart` 会停止旧实例再启动新实例；停止的那一刻本轮 tool 调用被切断，你收不到返回值，后续那句汇报也发不出去。这是预期行为，不是失败。

重启完成后**会话还在**：下一轮直接接着验证即可，不需要重新说明背景。

## 验证（新开一轮）

重启前先只读执行 `ds status` 记下当前 PID 与访问地址（若已运行）。重启后新开一轮，用本机 `ds` 的实际输出核对：

```bash
ds status    # 新 PID、scheme、访问地址/新 token；日志位置以 ds --help 为准
```

1. `ds status` 正常输出且进程存在；重启前实例在运行时，PID 与重启前不同。打印了访问地址时，地址随新实例更新（token 通常每次启动都会换，以 `ds status` 为准）。
2. 按 `ds status` 打印的 scheme 与地址（含 token）访问页面；不带 token 返回 401 属正常鉴权，连接被拒或启动报错才算失败。
3. 若本机 `ds` 有重启日志、重启锁或 `restart-log`/`log` 子命令（以 `ds --help` 为准），确认日志里旧实例已停止、新实例已启动、锁已释放。仓库自带的 `bin/ds` 会在重启日志末行写「ds restart 完成」；这份实现之外不要套用它的日志文案与路径。
4. 服务日志无新的启动报错，插件与模型列表正常。

只有进程没有恢复、`ds status` 报未运行或新实例启动失败时，才按下一节处置。

## 失败处置

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 调用直接弹授权卡 | 命令被判为「不是单条 `ds restart`」，或可执行文件不在信任名单 | 按上面的形态重写：裸 `ds` 或 PATH 解析到的绝对路径，去掉串联、管道、`sudo`、`-f` |
| `ds restart` 报未知命令或直接打印帮助 | 本机 `ds` 不支持 `restart`（例如 TLS 版只有 `start`/`stop`/`status`） | 不要覆盖或替换 `ds`；报告用户，按安装技能附录决定保留现有实现还是适配 |
| 报写不了 `$HOME`、建不起锁或 PID 文件 | 沙箱没放宽到 `danger-full-access`，或状态目录不可写 | 确认调用带 `danger-full-access`；`ds --help` 查状态文件位置并确认目录可写 |
| 报已有重启正在进行，或重启后状态卡住 | 上次重启 worker 仍在运行，或异常退出留下锁文件 | 用 `ds --help`/`ds status` 找到实际锁路径与 worker PID；确认进程不存在后才清理锁并重试 |
| 命令立刻返回、PID 长时间不变 | 后台 worker 起不来或新实例启动失败 | 查看该 `ds` 实际的重启日志/服务日志（`ds --help`/`ds status` 给出的位置）；必要时 `ds stop` 后 `ds start`（会弹授权卡） |
| 页面 401 或连接被拒 | 用了旧 token，或服务没起来 | 用 `ds status` 打印的新地址与 scheme 刷新；确认其端口未被别的进程占用 |

## 重启改变什么

- **token 会换**：新地址以 `ds status` 为准。浏览器里已连上的会话不受影响，掉线后用新地址重开。
- **PID 会换**：旧实例的进程组被停掉；若本机 `ds` 有重启锁，由 worker 退出时释放。
- **不需要重启的事**：`$DSH_HOME/skills` 下的技能改动、会话内的一次性设置，都不会因此生效或失效。本地技能目录本来就被监视，下一个目录周期就更新。
