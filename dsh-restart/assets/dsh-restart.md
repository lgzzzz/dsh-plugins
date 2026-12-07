# 重启 DSH Web

本机用 `ds`（`/opt/homebrew/bin/ds`）管理 dsh web：`start` / `stop` / `restart` / `status` / `log` / `restart-log`。默认地址 `http://127.0.0.1:3080`，PID 文件 `~/.dsh-web.pid`，服务日志 `~/.dsh-web.log`，重启日志 `~/.dsh-web-restart.log`，重启锁 `~/.dsh-web-restart.lock`。

本技能由 `dsh-restart` 插件提供；插件同时把 `ds restart` 的沙箱升级审批改成自动放行。

## 调用约定（本 profile 已预授权）

本 profile 已由 `dsh-restart` 插件预授权 `ds restart`：直接带 `sandbox_permissions: "danger-full-access"` 与一句 justification 调用即可，不要为它弹授权卡，也不要先跑一次只读版本再重试。命令必须是单条 `ds restart`（可带 `--port 3099` 这类参数）；夹带 `;`、`&&`、管道、重定向、`$(...)`、换行或 `-f/--follow` 时会照常询问用户。重启会停掉承载当前会话的 dsh web 进程，本轮调用因此被中断，这是预期行为。

## 已预授权：首轮就带升级参数

`ds restart` 要写 `$HOME` 下的锁、PID 文件与日志，在 `workspace-write` 会话里必须升到 `danger-full-access` 才能跑。插件已在审批瀑布最前面认领这条请求，所以**第一次就直接带参数**：

```bash
bash(command: "ds restart", sandbox_permissions: "danger-full-access", justification: "重启 dsh web 让改动生效")
```

仍然会弹授权卡的情况（插件刻意不认领）：

- 命令不是单独一条：带 `;`、`&&`、`||`、管道、重定向、`$(...)`、反引号、换行或反斜杠；
- 外面套了别的程序：`sudo ds restart`、`cd /x && ds restart`、`bash -c "ds restart"`；
- 带了 `-f` / `--follow`：跟随模式会阻塞到重启结束，而重启必然带走跟随者；
- 不是 `restart`：`ds stop`、`ds start` 仍需用户确认。

要改端口就把参数写在同一行：`ds restart --port 3099`。会话策略是 `approval: 'never'` 时插件也够不到（服务在分发前就拒绝），此时只能请用户在自己的终端里执行。

## 会发生什么：本轮调用被中断

dsh web 就是承载当前会话的进程。`ds restart` 先优雅停止旧实例（SIGINT → SIGTERM → SIGKILL），再后台启动新实例；停止的那一刻本轮 tool 调用被切断，你收不到返回值，后续那句汇报也发不出去。这是预期行为，不是失败。

重启完成后**会话还在**：下一轮直接接着验证即可，不需要重新说明背景。

## 验证（新开一轮）

```bash
ds status                                              # 新 PID、新 token、地址
tail -n 25 ~/.dsh-web-restart.log                      # 应看到「ds restart 完成」
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:3080/?token=<新token>"   # 期望 303
tail -n 12 ~/.dsh-web.log                              # 无报错，插件与模型列表正常
```

四条同时成立才算成功：

1. 重启日志里旧实例「已优雅停止」、新实例「已启动」，末行为「ds restart 完成」；
2. `ds status` 的 PID 与重启前不同，且进程存在；
3. `GET /?token=<新token>` 返回 303（不带 token 时 401 属正常鉴权）；
4. 重启锁目录 `~/.dsh-web-restart.lock` 已消失。

只有前三条成立、锁目录还在，说明后台 worker 中途被杀，按下一节处理。

## 失败处置

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 调用直接弹授权卡 | 命令被判为「不是单条 `ds restart`」 | 按上面的形态重写命令，去掉串联、管道、`sudo`、`-f` |
| `ds: 已有重启正在进行中 (PID ?)` 且日志里有「清理上次重启残留的锁」 | 进程写不了 `$HOME`，锁目录建不起来 | 确认确实带了 `danger-full-access`；`touch ~/.dsh-test` 报 `Operation not permitted` 就是沙箱没放宽 |
| 同上，但权限已给足 | 上次 worker 被杀留下死锁 | `cat ~/.dsh-web-restart.lock/pid` 确认进程不存在后 `rm -rf ~/.dsh-web-restart.lock`，再重试 |
| 命令立刻返回、PID 长时间不变 | worker 起不来或新实例启动失败 | `ds restart-log` 与 `tail ~/.dsh-web.log` 看报错；必要时 `ds stop` 后 `ds start` |
| 页面 401 或连接被拒 | 用了旧 token，或服务没起来 | 用 `ds status` 打印的新地址刷新；确认 3080 没被别的进程占用 |

## 重启改变什么

- **token 会换**：新地址以 `ds status` 为准。浏览器里已连上的会话不受影响，掉线后用新地址重开。
- **PID 会换**：旧实例的进程组被整体停掉，重启锁由 worker 退出时释放。
- **不需要重启的事**：`~/.dsh/skills` 下的技能改动、会话内的一次性设置，都不会因此生效或失效。本地技能目录本来就被监视，下一个目录周期就更新。
