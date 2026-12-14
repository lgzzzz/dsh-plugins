---
name: dsh-plugins-install
description: 手动安装本仓库（dsh-* 插件）时使用：给出唯一顺序——先补依赖与构建产物，再装放行插件安装的插件、免授权 ds restart 的插件，然后按 docs/README.md 插件表逐个安装其余插件，最后一次 ds restart 收尾；含授权卡例外、失败停手、不要用的安装路径，以及本机 ds 不可用时把自带 bin/ds 适配到本机的步骤。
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
plugin_manager { action: "install_bundle", target: "<仓库根>/dsh-plugin-manager-auto-approve" }
```

插件生效前这张安装卡省不掉；允许后 `plugin_manager` 不再询问。装完用
`plugin_manager { action: "list_plugins" }` 确认该行 `enabled: true`，并且这次调用没有弹卡。
这一行已存在且启用时跳过本步。

会话策略是「从不询问」时，审批在分发前就被拒绝，这张卡弹不出来；请用户换到会询问的策略再继续。

## 2. 再装「`ds restart` 免授权」插件

```text
plugin_manager { action: "install_bundle", target: "<仓库根>/dsh-restart" }
```

它只豁免单独一条 `ds restart`；`ds start`、`ds stop`、`sudo`、串联、管道、`-f` 仍会询问。
装完确认 `command -v ds` 与 `ds status` 正常（只读，不触发重启）。这一行已存在且启用时跳过。

本机 `ds` 不可用（不在 `PATH`、端口不是 3080、状态文件要挪位置）时，按附录「把 `bin/ds`
适配到本机」处理后再继续。替换 `PATH` 上的 `ds` 属于系统级改动，动手前先向用户确认。

## 3. 按顺序装其余插件

按 `docs/README.md`「插件」表的行序，跳过已装的两行与已 `enabled` 的行，逐个安装：

```text
plugin_manager { action: "install_bundle", target: "<仓库根>/<目录名>" }
```

- 每装一个看返回：成功且 `enabled` 为真再装下一个；失败就停下报告，不要跳过去继续。
- `dsh-git-guard` 会额外弹一张卡，这是设计行为；拒绝则这次调用失败、profile 不变。
- 只装带 `dsh.bundle` 的 `dsh-*` 目录。`dsh-shortcut-utils`、`dsh-dom-anchor-utils`、
  `dsh-turn-process-utils` 是共享工具包；`example/`、`dbx/`、`scripts/`、`.agents/` 不是插件。
- 不要用 `dsh plugin add`（改 profile 的 bash 调用会走沙箱升级授权），也不要用
  `add-plugins.sh`（整仓一次性挂载，不是这里的逐个安装）。

## 4. 收尾：重启一次

全部装完后执行：

```text
bash(command: "ds restart", sandbox_permissions: "danger-full-access", justification: "激活插件")
```

`dsh-session-query-any` 与 `dsh-changes-card-presentation` 在宿主启动时给上游产物打补丁，
不重启不生效。重启会断开并结束本轮调用（预期行为），重启后由用户继续；安装过程中不要提前重启。

## 结果怎么算成功

- `plugin_manager { action: "list_plugins" }` 里每个本仓库插件都 `enabled: true`；
- 重启后页面与插件面板正常，没有加载失败或缺失产物的报错；
- 失败时报告具体插件、返回的错误与停在第几步，不擅自重装或换安装路径。

## 附录：把 `bin/ds` 适配到本机

`dsh-restart/bin/ds` 是 `ds` 脚本的唯一真源，默认按本机原脚本原样收录。只有**同时**满足下面几条才值得改它：

- `dsh` 不在 `PATH` 的第一个位置，或由 nvm / volta / asdf 这类版本管理器提供；
- 服务端口不是 3080，或需要固定启动参数；
- `$HOME` 下的状态文件要挪走（多实例、容器、共享盘）；
- 平台不是 macOS 或常见 Linux（`ps -o`、`kill -PGID` 的差异需要适配）。

只想重启一次、临时换端口，不改脚本：用 `ds restart --port 3099`，或临时覆盖环境变量。

### 探明本机事实

```bash
command -v dsh                 # 真正的 dsh 可执行文件
command -v ds                  # 当前生效的 ds（可能是 /opt/homebrew/bin/ds）
dsh --version                  # 与插件 engines.dsh 对得上
uname -s; uname -m             # 平台
echo "${DSH_WEB_URL:-http://127.0.0.1:3080}"   # 实际监听地址
```

`command -v dsh` 在**非交互 shell** 里可能与终端里不同：服务由启动脚本拉起，PATH 更接近
`launchd` / `systemd` 的环境。凡是可能被版本管理器插队的，就在脚本里写绝对路径，不要赌 `PATH`。

### 可以改什么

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

### 改法与自检

1. 先备份：`cp -p dsh-restart/bin/ds dsh-restart/bin/ds.local`（`bin/ds.local` 不进版本库）；
2. 只改顶部变量块；需要动函数就加注释说明本机为什么不同；
3. 语法与差异：`bash -n dsh-restart/bin/ds`、`diff -u dsh-restart/bin/ds.local dsh-restart/bin/ds`；
4. 干跑，不碰生产实例——用临时状态路径跑只读命令：

   ```bash
   DSH_WEB_PID_FILE=/private/tmp/ds-adapt.pid \
   DSH_WEB_LOG_FILE=/private/tmp/ds-adapt.log \
   DSH_WEB_RESTART_LOG=/private/tmp/ds-adapt-restart.log \
   DSH_WEB_RESTART_LOCK=/private/tmp/ds-adapt.lock \
   dsh-restart/bin/ds status
   ```

   `status` 必须报「未运行」。若它读到了生产 PID 文件，说明临时覆盖没生效，先停下。
5. 真启动一次（会**重启**当前 dsh web，正在跑的会话被切断，这是预期）：

   ```bash
   dsh-restart/bin/ds restart
   dsh-restart/bin/ds status   # 新 PID、新地址
   ```

### 装回 PATH

macOS 上原脚本在 `/opt/homebrew/bin/ds`。**先备份再替换**，symlink 指向唯一真源（在仓库根执行）：

```bash
cp -p /opt/homebrew/bin/ds "/opt/homebrew/bin/ds.bak.$(date +%Y%m%d)"
ln -sfn "$PWD/dsh-restart/bin/ds" /opt/homebrew/bin/ds
command -v ds && ls -l "$(command -v ds)"
ds status
```

> 这一步是系统级改动（写 `/opt/homebrew/bin`），先向用户确认再执行，不要在没有明确要求时替换 `PATH` 上的脚本。

装到别处（`~/bin/ds`）也行，但要同步改插件 `dsh-restart/index.ts` 的 `DS_BINARIES`：免授权只认
`ds`、`/opt/homebrew/bin/ds` 与插件自带的 `bin/ds`，其它绝对路径会走授权卡。

### 回滚

```bash
ln -sfn "/opt/homebrew/bin/ds.bak.YYYYMMDD" /opt/homebrew/bin/ds   # 恢复原脚本
# 或者还原成普通文件
cp -p /opt/homebrew/bin/ds.bak.YYYYMMDD /opt/homebrew/bin/ds
```

插件自带的 `bin/ds` 用 `git checkout -- dsh-restart/bin/ds` 还原；`dsh-restart/bin/ds.local` 删掉即可。

### 收尾核对

- `bash -n dsh-restart/bin/ds` 通过；
- `ds status` 能给出当前实例的 PID 与访问地址；
- `ds restart` 后新 PID 与旧的不同，重启日志里出现「ds restart 完成」；
- `ds stop` 后进程组真的消失（`kill -0 -- -PGID` 失败）；
- 重启锁 `RESTART_LOCK` 在 worker 退出后消失。
