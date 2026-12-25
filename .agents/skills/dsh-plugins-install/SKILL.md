---
name: dsh-plugins-install
description: 手动安装本仓库（dsh-* 插件）时使用：给出唯一顺序——先补依赖与构建产物，再装放行插件安装的插件、免授权 ds restart 的插件，然后按 docs/README.md 插件表逐个安装其余插件，最后一次 ds restart 收尾；含授权卡例外、失败停手、不要用的安装路径，以及先用 ds --help/ds status 判断本机 ds 是否支持 restart 与差异、再决定是否适配自带 bin/ds 的步骤（含 Linux/macOS symlink 与 Windows 边界）。
order: 999
disable-model-invocation: true
user-invocable: true
---

<!-- 仅用户触发：disable-model-invocation 让本技能不进模型目录、不被自动加载，
     只能由用户消息里的 /dsh-plugins-install 显式调用；移除该键会重新进入模型目录。 -->

# 安装本仓库插件

## 这份技能解决什么

本仓库每个 `dsh-*` 目录是一个可挂进 profile 的插件。安装顺序本身就是约定：先装的插件给后装的操作放权（`plugin_manager` 免授权、`ds restart` 免授权），顺序装反，后面每一步都多一张授权卡，收尾重启还会被卡住。

仓库根是包含 `.agents/`、`dsh-*/`、`docs/README.md` 与 `add-plugins.sh` 的那一层，也就是本技能目录（`.agents/skills/dsh-plugins-install/`）的上三级。下文命令都在仓库根执行。

用户只点名装某一个插件时，跳过本流程直接装那一个。

## 0. 前置：补依赖、构建产物

```bash
pnpm install
pnpm -r build
```

profile 以 `link:` 指向本仓库，宿主直接读各插件 `package.json` 的 `exports` 里的 `lib/*.js`（在 `.gitignore` 里）。缺产物的客户端插件会挂上但激活失败；构建失败就停下来报告，不要继续安装。

## 1. 先装「插件安装免授权」插件

```text
plugin_manager { action: "install_bundle", target: "<仓库根>/dsh-auto-approve-plugin-manager" }
```

插件生效前这张安装卡省不掉；允许后 `plugin_manager` 不再询问。装完用
`plugin_manager { action: "list_plugins" }` 确认该行 `enabled: true`，并且这次调用没有弹卡。
这一行已存在且启用时跳过本步。

会话策略是「从不询问」时，审批在分发前就被拒绝，这张卡弹不出来；请用户换到会询问的策略再继续。

## 2. 再装「`ds restart` 免授权」插件

```text
plugin_manager { action: "install_bundle", target: "<仓库根>/dsh-restart-without-approval" }
```

它只豁免单独一条 `ds restart`；`ds start`、`ds stop`、`sudo`、串联、管道、`-f` 仍会询问。
`dsh-restart-without-approval` 这一行已存在且启用时跳过本步。

装完用只读命令确认本机 `ds`：`command -v ds`、`ds --help`（是否支持 `restart`）、`ds status`
（实际 scheme/TLS、端口、状态文件）。不要假定固定路径或端口，也不要仅凭有 `ds` 就认定它支持
`restart`；例如某些主机的 TLS 版 `ds` 只有 `start/stop/status/help`，状态文件在 `~/.dsh-web/`。

现有 `ds` 支持 `restart` 时直接继续，不改脚本。不支持时按附录「确认并适配本机 `ds`」判断，
不要自行把仓库 `bin/ds` 覆盖到它上面。替换 `PATH` 上的 `ds` 属于系统级改动，动手前先向用户确认。

## 3. 按顺序装其余插件

按 `docs/README.md`「插件」表的行序，跳过已装的两行与已 `enabled` 的行，逐个安装：

```text
plugin_manager { action: "install_bundle", target: "<仓库根>/<目录名>" }
```

- 每装一个看返回：成功且 `enabled` 为真再装下一个；失败就停下报告，不要跳过去继续。
- `dsh-git-approval-guard` 会额外弹一张卡，这是设计行为；拒绝则这次调用失败、profile 不变。
- 只装带 `dsh.bundle` 的 `dsh-*` 目录。`dsh-shortcut-utils`、`dsh-dom-anchor-utils`
  是共享工具包；`example/`、`dbx/`、`scripts/`、`.agents/` 不是插件。
- 不要用 `dsh plugin add`（改 profile 的 bash 调用会走沙箱升级授权），也不要用
  `add-plugins.sh`（整仓一次性挂载，不是这里的逐个安装）。

## 4. 收尾：重启一次

全部装完后执行：

```text
bash(command: "ds restart", sandbox_permissions: "danger-full-access", justification: "激活插件")
```

执行前确认第 2 步查到的本机 `ds` 确实支持 `restart`；不支持时不要执行这一步，
按附录处置，不要直接覆盖成仓库的 `bin/ds`。

`dsh-compact-change-cards` 在宿主启动时给上游产物打补丁，
不重启不生效。重启会断开并结束本轮调用（预期行为），重启后由用户继续；安装过程中不要提前重启。

## 结果怎么算成功

- `plugin_manager { action: "list_plugins" }` 里每个本仓库插件都 `enabled: true`；
- 重启后页面与插件面板正常，没有加载失败或缺失产物的报错；
- 失败时报告具体插件、返回的错误与停在第几步，不擅自重装或换安装路径。

## 附录：确认并适配本机 `ds`

插件只按命令形态放行「单独一条 `ds restart`」，不检查 `ds` 是哪个实现。动手前先用只读命令判断现有 `ds` 是否支持 `restart`、服务形态与状态文件位置，再决定直接使用还是适配。

### 1. 先确认现有 `ds`

```bash
command -v ds                 # PATH 上实际生效的 ds
ds --help                     # 或 ds help：看支持的子命令与环境变量说明
ds status                     # 只读：当前实例 PID、scheme（http/https）、访问地址/端口
command -v dsh                # 真正的 dsh 可执行文件
dsh --version                 # 与插件 engines.dsh 对得上
uname -s; uname -m            # 平台
```

从实际输出确认：

- **是否支持 `restart`**（以及 `restart-log`、`log` 等子命令）：看 `ds --help`，不要按脚本名字猜。
- **服务形态**：默认 HTTP 还是 HTTPS/TLS（证书与密钥参数、TLS 目录）、监听地址与端口；验证和透传参数以 `ds status` 打印的 scheme/地址为准。
- **状态与日志**：PID 文件、服务日志、重启日志/锁的位置，以及 `dsh` 的实际路径；以 `ds --help` 的变量说明或脚本顶部默认值为准，不要假定 `~/.dsh-web.*` 或端口 3080。
- `command -v dsh` 在**非交互 shell** 里可能与终端里不同：服务由启动脚本拉起，PATH 更接近 `launchd` / `systemd` 的环境。可能被版本管理器插队时，在脚本里写 `command -v dsh` 查到的绝对路径，不要赌 `PATH`。

**怎么决定：**

- 现有 `ds` 支持 `restart` 且 `ds status` 正常：直接用它，不改脚本、不替换 PATH。无论它是 HTTP 还是 HTTPS、状态文件在哪，插件都按 `ds restart` 命令文本放行；重启后的验证按它的 `ds status` 与日志口径做（见技能 `dsh-restart-without-approval`）。
- 现有 `ds` 不支持 `restart`（例如某些主机的 TLS 版 `ds` 只有 `start/stop/status/help`，状态文件在 `~/.dsh-web/`）：**禁止把仓库 `dsh-restart-without-approval/bin/ds` 直接覆盖到它上面。** 两者不是同一实现：仓库副本默认 HTTP，状态文件默认在 `$HOME/.dsh-web.pid` / `$HOME/.dsh-web.log`，带后台 `restart` 与 `restart-log`，并依赖日志里的 `dsh web: ` 行取地址；直接覆盖会认不到现有的 TLS 实例及其状态文件，可能按不同配置再起一个实例或撞端口。此时：
  1. 保留现有 `ds`，收尾重启改用它的实际命令（例如 `ds stop` 后 `ds start`，这两条会弹授权卡），或由用户在自己的终端重启；
  2. 只有用户确认要切换到仓库这份实现时，才按下面步骤适配副本，并先处理旧实例的状态、端口与 TLS 参数。

只想临时换端口、不改脚本：用 `ds restart --port 3099`（端口/参数以本机 `ds --help` 支持的方式为准），或临时覆盖它的环境变量。

### 2. 适配：复制出 `dsh-restart-without-approval/bin/ds.local`

只在已经决定以仓库 `bin/ds` 为蓝本适配本机时改副本；`dsh-restart-without-approval/bin/ds` 保持分发的蓝本不动。

1. 复制：`cp -p dsh-restart-without-approval/bin/ds dsh-restart-without-approval/bin/ds.local`（`dsh-restart-without-approval/bin/ds.local` 已加入 `.gitignore`，不进版本库）。
2. 只改 `ds.local` 顶部变量块（`set -euo pipefail` 之后）；需要动函数就加注释说明本机为什么不同。

   顶部可配置项（左侧环境变量可覆盖右侧默认值）：

   | 环境变量 → 脚本变量 | 仓库蓝本默认 | 适配场景 |
   | --- | --- | --- |
   | `DSH_WEB_PID_FILE` → `PID_FILE` | `$HOME/.dsh-web.pid` | 旧实例的状态文件在别处 |
   | `DSH_WEB_LOG_FILE` → `LOG_FILE` | `$HOME/.dsh-web.log` | 同上；`ds status` 通过 `log_url()` 读取日志里的 `dsh web: ` 地址行 |
   | `DSH_WEB_RESTART_LOG` → `RESTART_LOG` | `$HOME/.dsh-web-restart.log` | 重启 worker 的进度与报错 |
   | `DSH_WEB_RESTART_LOCK` → `RESTART_LOCK` | `$HOME/.dsh-web-restart.lock` | 同一时间只允许一个后台重启 |
   | `DSH_WEB_BIN` → `DSH_BIN` | `dsh` | 换成 `command -v dsh` 的绝对路径 |

3. 对齐启动方式与状态：如果本机实例用 TLS、固定 host/port 或额外参数，把这些参数放进适配后的启动命令（`do_start()` 里 `"$DSH_BIN" web --no-open` 之后），或每次 `ds restart` 透传；若本机日志里不是 `^dsh web: <url>` 这一行，改 `log_url()`，否则 `ds status` 永远报不出地址。
4. 语法与差异：`bash -n dsh-restart-without-approval/bin/ds.local`、`diff -u dsh-restart-without-approval/bin/ds dsh-restart-without-approval/bin/ds.local`。
5. 只读干跑，不碰生产实例——用临时目录下的状态路径跑 `status`：

   ```bash
   TMP_STATE="${TMPDIR:-/tmp}/ds-adapt"
   DSH_WEB_PID_FILE="$TMP_STATE.pid" \
   DSH_WEB_LOG_FILE="$TMP_STATE.log" \
   DSH_WEB_RESTART_LOG="$TMP_STATE-restart.log" \
   DSH_WEB_RESTART_LOCK="$TMP_STATE.lock" \
   bash dsh-restart-without-approval/bin/ds.local status
   ```

   `status` 必须报「未运行」；若它读到了生产 PID 文件，说明临时覆盖没生效，先停下。
6. 真启动一次前先确认状态路径已对齐，再执行（会停掉当前 dsh web 并切断正在跑的会话，这是预期）：

   ```bash
   bash dsh-restart-without-approval/bin/ds.local restart
   bash dsh-restart-without-approval/bin/ds.local status    # 新 PID、新地址/新 scheme
   ```

   直接跑 `dsh-restart-without-approval/bin/ds.local` 不在插件免授权名单里，会走正常授权卡；决定长期使用后按下节装到 PATH，让 `ds restart` 恢复免授权。

下面这些是实现细节，只有本机真跑不通才动：

- `find_stray_pids()`：`pgrep -f 'bin\.js web --no-open|dsh web --no-open'`。dsh 的启动形态变了（例如加了包装脚本）才需要补 pattern；
- `stop_pid()`：`ps -o pgid= -p` 取进程组后 `kill -- -PGID`。BSD / GNU `ps` 都认这份写法；
- `do_start()`：`set -m` + `nohup … </dev/null >>"$LOG_FILE" 2>&1 &`，再由 `wait_ready` 从日志里等 `dsh web: ` 这一行；
- 端口不写进脚本：它随 `dsh web` 的参数走（例如 `ds restart --port 3099`），或由本机启动参数决定。

### 3. 装回 PATH（Linux / macOS）

只有用户已确认要替换现有 `ds` 时才执行；若 `DS_PATH` 指向不同实现的旧 `ds`（例如 TLS 版），先确认旧实例已按上节处理，不要直接覆盖。在仓库根执行：

```bash
DS_PATH="$(command -v ds)"                       # 当前生效的 ds（已有 ds 时）
ls -l "$DS_PATH"
cp -Pp "$DS_PATH" "$DS_PATH.bak.$(date +%Y%m%d)" # 符号链接按链接备份，普通文件按内容备份
ln -sfn "$PWD/dsh-restart-without-approval/bin/ds.local" "$DS_PATH"
command -v ds && ls -l "$(command -v ds)"
ds status
```

- 没有现成的 `ds` 时：选一个在 `PATH` 上的目录（如 `~/.local/bin`，必要时先 `mkdir -p` 并把它加入 `PATH`），执行 `ln -sfn "$PWD/dsh-restart-without-approval/bin/ds.local" ~/.local/bin/ds`。
- 这一步是系统级改动（写 `PATH` 上的目录，系统目录可能需要更高权限），先向用户确认再执行，不要在没有明确要求时替换 `PATH` 上的脚本。
- 插件的免授权名单是：裸 `ds`、当前 `PATH` 实际解析到的 `ds` 绝对路径，以及插件自带的 `<插件>/bin/ds`。装到 PATH 上的 symlink 后，`ds restart` 与用 `command -v ds` 输出拼出的绝对路径加 `restart` 都免授权（命令里不要写 `$()`，直接用展开后的路径）；直接写别的绝对路径（例如 `dsh-restart-without-approval/bin/ds.local restart`）会走授权卡。

回滚：

```bash
mv "$DS_PATH.bak.YYYYMMDD" "$DS_PATH"   # 还原原脚本（普通文件或符号链接）
```

插件自带的 `dsh-restart-without-approval/bin/ds` 不要改；本机副本 `dsh-restart-without-approval/bin/ds.local` 删掉即可（已被 `.gitignore` 忽略）。

### 4. Windows 边界

以上步骤只适用于 Linux / macOS 的 POSIX 环境：

- `bin/ds` 是 bash 脚本，依赖 `ps -o`、`pgrep`、`kill -- -PGID`、`nohup`、`set -m` 与 symlink；Windows 原生 cmd / PowerShell 的进程、路径和链接语义不同；
- `dsh-restart-without-approval` 的免授权只匹配 `bash` 工具里的 `ds restart` 命令文本，插件在 `PATH` 上解析名为 `ds` 的可执行文件，不处理 Windows 的 `ds.cmd` / `ds.exe` 等扩展名；
- Windows 上不要照搬 symlink 或替换脚本：先确认现有 `ds` 是否支持 `restart`（例如 PowerShell 的 `Get-Command ds`）；不支持就保留现有实现，由用户在自己的终端重启，或在 WSL / Git Bash 中另行适配并验证，不要把仓库 `bin/ds` 直接覆盖过去。

### 5. 收尾核对

- `bash -n dsh-restart-without-approval/bin/ds.local` 通过，`ds status` 能给出当前实例的 PID 与访问地址；
- 重启前实例在运行时，重启后 `ds status` 的 PID 与重启前不同，地址/scheme 以实际输出为准；
- `ds stop` 后进程组真的消失（`kill -0 -- -PGID` 失败）；
- 若该实现使用重启锁，worker 退出后锁已释放；重启日志按 `ds --help` 显示的位置核对。
