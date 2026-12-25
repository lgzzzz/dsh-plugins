# ds restart 免授权（技能由插件提供）

> **概述**：本插件让 `ds restart` 不再弹授权卡，并顺手把「重启 DSH Web」写成技能
> （`dsh-restart-without-approval`，source `bundled`）随插件分发。宿主半部一个文件、没有客户端 UI、
> 不改任何上游代码：只挂 `tools/pre-execute`、`approval/request` 与一个技能 provider。

-----

## 1. 为什么「免授权」不是一句配置

`ds restart` 要写 `$HOME` 下的重启锁、PID 文件与服务日志。会话的 `workspace-write` 沙箱
只允许写工作区，因此 bash 工具在真正执行前必须把沙箱升到 `danger-full-access`；这条升级
走通用的用户审批链路 `ctx.approval.request(...)`（`@deepseek-ai/dsh-sandbox` 的
`approveEscalation`）：

- 会话策略是 `approval: 'never'` 时，服务在分发前就拒绝，谁也放不进来；
- 策略是 `'ask'` 时，才按 `approval/request` 瀑布依次问应答者，第一个返回
  `allowed-once` 的应答者生效，后面的浏览器授权卡就被短路。

所以「免授权」= **在这条瀑布最前面替用户答一次**，而不是关掉审批。

## 2. 难点：审批请求里没有命令

`approval/request` 只带 `agent`、`toolName`、`callId`、`reason`、`signal`。判断「这次升级
是不是 `ds restart`」需要命令文本，而它只在 `tools/pre-execute` 的 `ToolExecution.arguments`
里可见——那一步早于审批发生。于是插件把两条通路接起来：

1. **`tools/pre-execute`**：`name === 'bash'` 时把 `callId → command` 记进一张上限 256 条的表
   （Map 的插入顺序即淘汰顺序），随后原样 `next()`，不改变任何决策；
2. **`approval/request`**（`prepend: true`）：按 `callId` 取回命令，恰好是一条 `ds restart`
   就回 `allowed-once` 并删掉这条记录（一条记录只认领一次），其余一律 `next()`。

## 3. 什么算「一条 ds restart」

判定刻意收窄，宁可多弹一次卡，也不放行夹带（`isRestartCommand`，`index.ts` 里有单测）。
可执行文件只认三类：裸 `ds`、插件自带的 `bin/ds`，以及判定时 `PATH` 上解析到的第一个可执行
`ds` 的绝对路径（`command -v ds` 的结果，每次判定按当时的 `process.env.PATH` 计算）；不展开
`~`、不做 realpath，其它绝对路径一律交还应答链。

| 输入 | 结果 |
| --- | --- |
| `ds restart`、`  ds restart  `、`<插件>/bin/ds restart`、`/path/to/ds restart`（该绝对路径等于当前 `PATH` 解析出的 `ds`） | 认领 |
| `ds restart --port 3099`、`ds restart --port=3099 --host 127.0.0.1` | 认领（透传参数只许 `[\w.:=/,@+-]`） |
| `ds restart && rm -rf ~`、`;`、`\|\|`、管道、重定向、`$(...)`、反引号 | 交还应答链 |
| `sudo ds restart`、`cd /x && ds restart`、`bash -c "ds restart"`、`echo ds restart` | 交还应答链 |
| `ds restart -f` / `--follow` | 交还应答链（跟随会阻塞到重启结束，而重启必然带走跟随者） |
| `ds stop`、`ds start`、不在 PATH 解析结果里也不是插件自带 `bin/ds` 的绝对路径（例如 `/usr/local/bin/ds restart`、`~/bin/ds restart`） | 交还应答链 |
| 换行、反斜杠续行 | 交还应答链 |

判定只看结构与命令文本，不解析模型写的 `justification` 文案：文案由模型自由生成，不可作为
授权依据。

## 4. 自带技能

正文唯一来源是 `assets/*.md`（无 frontmatter，描述写在 `index.ts`），经
`ctx.skills.registerProvider` 注册为 `bundled` 候选、`rank` 取 `BUNDLED_SKILL_RANK`。因此用户目录
`$DSH_HOME/skills/` 若存在同名旧副本，生效的是**那一份**——升级到插件版时要把它删掉。

| 技能 | 调用面 | 正文 | 内容 |
| --- | --- | --- | --- |
| `dsh-restart-without-approval` | 模型 + 用户 | `assets/dsh-restart-without-approval.md` | 预授权的调用形态、仍会弹卡的形态、重启必然中断本轮调用、重启后的核对口径、失败处置表 |

## 4.1 自带的 `bin/ds`

插件里的 `bin/ds` 是随插件分发的一份 `ds` 实现（bash，默认 HTTP，状态文件默认在
`$HOME/.dsh-web.pid`、`$HOME/.dsh-web.log`、`$HOME/.dsh-web-restart.log`、`$HOME/.dsh-web-restart.lock`，
支持 `start` / `stop` / `restart` / `restart-log` / `status` / `log` / `help`）。它不等同于每台主机
`PATH` 上的 `ds`：后者可能是另一份实现（例如默认 HTTPS/TLS、状态文件在 `$HOME/.dsh-web/`、没有
`restart` 子命令）。使用前先用 `ds --help` 与 `ds status` 确认当前 `ds` 支持的命令、scheme、端口与
状态文件；**禁止把仓库 `bin/ds` 直接覆盖到不同实现的 `ds` 上**。本机适配以它为蓝本，复制成
`bin/ds.local`（已加入 `.gitignore`，不进版本库）再改，步骤见
`.agents/skills/dsh-plugins-install/SKILL.md` 的附录。

它承担两件事：

- 免授权判定把 `<插件>/bin/ds restart` 也算作合法入口（见第 3 节），直接跑插件副本不会弹卡；
- 作为本机适配的蓝本，再按 Linux / macOS 的 PATH symlink 指引装回 `PATH`，脚本只有一份、改动可回滚。

## 5. 模型体验

插件**不贡献任何系统提示词区段**：免授权的调用约定属于「该怎么重启」的操作知识，写在技能
正文开头的「调用约定」一节里，按需加载，不占每个会话的系统提示词空间。

技能目录照旧由技能注册表发现（`~/.dsh/skills`、`.agents/skills` 的改动同样无需重启即可生效）；
`assets/dsh-restart-without-approval.md` 每次加载都重读磁盘，改正文不用重装插件。

## 6. 验证

```bash
cd dsh-restart-without-approval
node test/run-all.mjs            # 命令判定 + PATH 解析 + 网关记录 + 审批认领 + 淘汰上限
node --check index.ts
../node_modules/.bin/tsc -p tsconfig.json
```

端到端（会真的重启 dsh web，本轮调用必然被中断）：

```text
bash(command: "ds restart", sandbox_permissions: "danger-full-access", justification: "…")
```

预期：**不出现授权卡**；`ds status` 输出新 PID、地址与 token（scheme/地址以实际输出为准）；
若当前 `ds` 是插件自带的 `bin/ds`，重启日志里旧实例「已优雅停止」、新实例「已启动」、末行为
「ds restart 完成」，重启锁目录消失；用其它实现的 `ds` 时，按它的 `ds --help` / `ds status`
给出的日志与状态文件核对。若出现了授权卡，先看第 3 节里的命令形态，再看 `harness.logs` 是否有
`dsh-restart-without-approval: 已自动放行 …`——没有这行说明请求根本没被认领。

## 7. 边界

- `approval: 'never'` 会话策略下插件够不到，`ds restart` 会被直接拒绝；此时只能让用户在自己
  的终端里执行。
- 只认 `bash`：`terminal_send` 里的 `ds restart` 仍会询问用户。
- 认领的是一次性授权（`allowed-once`），只对那一次调用生效，不会把会话留在
  `danger-full-access`。
- 插件信任 `PATH` 上解析到的 `ds`（以及插件自带的 `bin/ds`）这个脚本本身；它只匹配命令形态，
  不校验脚本内容。`ds` 被改坏或换成不支持 `restart` 的实现（例如只有 `start`/`stop`/`status` 的 TLS 版）时插件
  照样放行 `ds restart` 文本，命令是否有效由实际 `ds` 决定。

## 8. 挂载与卸载

```bash
dsh plugin --profile web add <仓库根>/dsh-restart-without-approval
dsh plugin --profile web remove dsh-restart-without-approval
```

以 `link:` 挂进 profile，改完代码重启 dsh web 生效（宿主半部由 Node Type Stripping 直载，
无需构建）。
