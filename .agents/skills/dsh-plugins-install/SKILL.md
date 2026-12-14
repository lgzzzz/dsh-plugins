---
name: dsh-plugins-install
description: 手动安装本仓库（dsh-* 插件）时使用：给出唯一顺序——先补依赖与构建产物，再装放行插件安装的插件、免授权 ds restart 的插件，然后按 docs/README.md 插件表逐个安装其余插件，最后一次 ds restart 收尾；含授权卡例外、失败停手与不要用的安装路径。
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

本机 `ds` 不可用（不在 `PATH`、端口不是 3080、状态文件要挪位置）时，请用户运行
`/ds-local-adapt` 适配后再继续；不要自己替换 `PATH` 上的 `ds`。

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
