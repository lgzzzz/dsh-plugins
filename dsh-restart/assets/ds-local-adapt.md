# 把 ds 脚本适配到本机

插件自带一份 `bin/ds`（本机启停 dsh web 的脚本，原本在 `/opt/homebrew/bin/ds`）。本技能指导把它改成适配当前机器的版本，并装回 `PATH`。

只有你能触发本技能（`/ds-local-adapt`）：它会改启动脚本、替换 `PATH` 上的 `ds`，不该由模型自作主张。本技能不进模型目录。

## 先判断要不要动

四项都成立才值得改：

- `dsh` 不在 `PATH` 的第一个位置，或由 nvm / volta / asdf 这类版本管理器提供；
- 服务端口不是 3080，或需要固定启动参数；
- `$HOME` 下的状态文件要挪走（多实例、容器、共享盘）；
- 平台不是 macOS 或常见 Linux（`ps -o`、`kill -PGID` 的差异需要适配）。

只想重启一次、临时换端口，不改脚本：用 `ds restart --port 3099`，或临时覆盖环境变量。

## 探明本机事实

```bash
command -v dsh                 # 真正的 dsh 可执行文件
command -v ds                  # 当前生效的 ds（可能是 /opt/homebrew/bin/ds）
dsh --version                  # 与插件 engines.dsh 对得上
uname -s; uname -m             # 平台
echo "${DSH_WEB_URL:-http://127.0.0.1:3080}"   # 实际监听地址
```

注意 `command -v dsh` 在**非交互 shell** 里可能与终端里不同：服务由启动脚本拉起，PATH 更接近 `launchd` / `systemd` 的环境。凡是可能被版本管理器插队的，就在脚本里写绝对路径，不要赌 `PATH`。

## 可以改什么

脚本顶部是唯一的配置面（`set -euo pipefail` 之后）：

| 变量 | 默认 | 适配场景 |
| --- | --- | --- |
| `PID_FILE` | `$HOME/.dsh-web.pid` | 多实例，或状态目录统一到别处 |
| `LOG_FILE` | `$HOME/.dsh-web.log` | 同上；`ds status` 从这个文件读访问地址 |
| `RESTART_LOG` | `$HOME/.dsh-web-restart.log` | 重启 worker 的进度与报错 |
| `RESTART_LOCK` | `$HOME/.dsh-web-restart.lock` | 同一时间只允许一个后台重启 |
| `DSH_BIN` | `${DSH_WEB_BIN:-dsh}` | 换成绝对路径（`/opt/homebrew/bin/dsh`、nvm 的 `versions/node/*/bin/dsh`） |

下面这些是**平台相关、但不要随便改**的实现细节，只有真的跑不通时才动：

- `find_stray_pids()`：`pgrep -f 'bin\.js web --no-open|dsh web --no-open'`。dsh 的启动形态变了（例如加了包装脚本）才需要补 pattern；
- `stop_pid()`：`ps -o pgid= -p` 取进程组后 `kill -- -PGID`。BSD / GNU `ps` 都认这份写法；
- `do_start()`：`set -m` + `nohup … </dev/null >>"$LOG_FILE" 2>&1 &`，再由 `wait_ready` 从日志里等 `dsh web: ` 这一行；
- `log_url()`：`grep -a '^dsh web: '`。改错了会让 `ds status` 永远报不出地址。

端口不写进脚本：它随 `dsh web` 的参数走（`ds restart --port 3099`），或由 `DSH_WEB_URL` 决定。

## 改法与自检

1. 先备份：`cp -p bin/ds bin/ds.local`（`bin/ds.local` 不进版本库）；
2. 只改顶部变量块；需要动函数就加注释说明本机为什么不同；
3. 语法与差异：`bash -n bin/ds`、`diff -u bin/ds.local bin/ds`；
4. 干跑，不碰生产实例——用临时状态路径跑只读命令：

   ```bash
   DSH_WEB_PID_FILE=/tmp/ds-adapt.pid \
   DSH_WEB_LOG_FILE=/tmp/ds-adapt.log \
   DSH_WEB_RESTART_LOG=/tmp/ds-adapt-restart.log \
   DSH_WEB_RESTART_LOCK=/tmp/ds-adapt.lock \
   bin/ds status
   ```

   `status` 必须报「未运行」。若它读到了生产 PID 文件，说明临时覆盖没生效，先停下。

5. 真启动一次（会**重启**当前 dsh web，正在跑的会话被切断，这是预期）：

   ```bash
   bin/ds restart
   bin/ds status        # 新 PID、新地址
   ```

## 装回 PATH

macOS 上原脚本在 `/opt/homebrew/bin/ds`。**先备份再替换**，symlink 指向唯一真源：

```bash
cp -p /opt/homebrew/bin/ds "/opt/homebrew/bin/ds.bak.$(date +%Y%m%d)"
ln -sfn "$PWD/bin/ds" /opt/homebrew/bin/ds   # 在插件目录里执行
command -v ds && ls -l "$(command -v ds)"
ds status
```

> 这一步是系统级改动（写 `/opt/homebrew/bin`）。先向用户确认再执行，不要在没有明确要求时替换 `PATH` 上的脚本。

装到别处（`~/bin/ds`）也行，但要同步改插件 `index.ts` 的 `DS_BINARIES`：免授权只认 `ds`、`/opt/homebrew/bin/ds` 与插件自带的 `bin/ds`，其它绝对路径会走授权卡。

## 回滚

```bash
ln -sfn "/opt/homebrew/bin/ds.bak.YYYYMMDD" /opt/homebrew/bin/ds   # 恢复原脚本
# 或者还原成普通文件
cp -p /opt/homebrew/bin/ds.bak.YYYYMMDD /opt/homebrew/bin/ds
```

插件自带的 `bin/ds` 用 `git checkout -- dsh-restart/bin/ds` 还原；`bin/ds.local` 删掉即可。

## 收尾核对

- `bash -n bin/ds` 通过；
- `bin/ds status` 能给出当前实例的 PID 与访问地址；
- `ds restart` 后新 PID 与旧的不同，重启日志里出现「ds restart 完成」；
- `ds stop` 后进程组真的消失（`kill -0 -- -PGID` 失败）；
- 重启锁 `RESTART_LOCK` 在 worker 退出后消失。
