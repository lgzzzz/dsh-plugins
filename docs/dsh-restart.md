# ds restart 免授权（技能由插件提供）

> **概述**：本插件让 `ds restart` 不再弹授权卡，并顺手把「重启 DSH Web」写成技能
> （`dsh-restart`，source `bundled`）随插件分发。宿主半部一个文件、没有客户端 UI、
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

判定刻意收窄，宁可多弹一次卡，也不放行夹带（`isRestartCommand`，`index.ts` 里有单测）：

| 输入 | 结果 |
| --- | --- |
| `ds restart`、`  ds restart  `、`/opt/homebrew/bin/ds restart`、`<插件>/bin/ds restart` | 认领 |
| `ds restart --port 3099`、`ds restart --port=3099 --host 127.0.0.1` | 认领（透传参数只许 `[\w.:=/,@+-]`） |
| `ds restart && rm -rf ~`、`;`、`\|\|`、管道、重定向、`$(...)`、反引号 | 交还应答链 |
| `sudo ds restart`、`cd /x && ds restart`、`bash -c "ds restart"`、`echo ds restart` | 交还应答链 |
| `ds restart -f` / `--follow` | 交还应答链（跟随会阻塞到重启结束，而重启必然带走跟随者） |
| `ds stop`、`ds start`、`/usr/local/bin/ds restart`、`~/bin/ds restart` | 交还应答链 |
| 换行、反斜杠续行 | 交还应答链 |

判定只看结构与命令文本，不解析模型写的 `justification` 文案：文案由模型自由生成，不可作为
授权依据。

## 4. 两个技能

正文唯一来源是 `assets/*.md`（无 frontmatter，描述写在 `index.ts`），经
`ctx.skills.registerProvider` 注册为 `bundled` 候选、`rank` 取 `BUNDLED_SKILL_RANK`。因此用户目录
`$DSH_HOME/skills/` 若存在同名旧副本，生效的是**那一份**——升级到插件版时要把它删掉。

| 技能 | 调用面 | 正文 | 内容 |
| --- | --- | --- | --- |
| `dsh-restart` | 模型 + 用户 | `assets/dsh-restart.md` | 预授权的调用形态、仍会弹卡的形态、重启必然中断本轮调用、四条成功判据、失败处置表 |
| `ds-local-adapt` | **仅用户**（`modelInvocable: false`） | `assets/ds-local-adapt.md` | 把 `bin/ds` 适配到本机：改哪些变量、怎么干跑、怎么装回 PATH、怎么回滚 |

`ds-local-adapt` 不在模型目录里，`skill` 工具也取不到它；唯一入口是用户消息里的
`/ds-local-adapt`（客户端 `/` 菜单会把它标成仅限用户）。理由：它会改本机启动脚本、替换
`PATH` 上的 `ds`，属于系统级改动，不该由模型自主发起。

## 4.1 自带的 `bin/ds`

插件里的 `bin/ds` 是 `ds` 脚本的唯一真源，取自本机原脚本并按字节原样收录（`sha256`
`eb7b8c0e…d47ff4`，与 `/opt/homebrew/bin/ds` 一致）。它承担两件事：

- 免授权判定把 `<插件>/bin/ds restart` 也算作合法入口（见第 3 节），直接跑插件副本不会弹卡；
- `ds-local-adapt` 以它为蓝本做本机适配，再 symlink 到 `PATH`（`ln -sfn <插件>/bin/ds
  /opt/homebrew/bin/ds`），从此脚本只有一份、改动可回滚。

上游脚本更新后的同步方式：

```bash
diff -u /opt/homebrew/bin/ds.bak.* <(git show HEAD:dsh-restart/bin/ds)   # 看差在哪
cp -p /opt/homebrew/bin/ds dsh-restart/bin/ds                            # 重新收录
```

## 5. 模型体验

插件**不贡献任何系统提示词区段**：免授权的调用约定属于「该怎么重启」的操作知识，写在技能
正文开头的「调用约定」一节里，按需加载，不占每个会话的系统提示词空间。

技能目录照旧由技能注册表发现（`~/.dsh/skills`、`.agents/skills` 的改动同样无需重启即可生效）；
`assets/dsh-restart.md` 每次加载都重读磁盘，改正文不用重装插件。

## 6. 验证

```bash
cd dsh-restart
node test/run-all.mjs            # 命令判定 + 网关记录 + 审批认领 + 淘汰上限
node --check index.ts
../node_modules/.bin/tsc -p tsconfig.json
```

端到端（会真的重启 dsh web，本轮调用必然被中断）：

```text
bash(command: "ds restart", sandbox_permissions: "danger-full-access", justification: "…")
```

预期：**不出现授权卡**；`~/.dsh-web-restart.log` 里旧实例「已优雅停止」、新实例「已启动」、
末行「ds restart 完成」；`ds status` 的 PID 变化、token 变化；重启锁目录消失。
若出现了授权卡，先看 `hardening` 一节里的命令形态，再看 `harness.logs` 是否有
`dsh-restart: 已自动放行 …`——没有这行说明请求根本没被认领。

## 7. 边界

- `approval: 'never'` 会话策略下插件够不到，`ds restart` 会被直接拒绝；此时只能让用户在自己
  的终端里执行。
- 只认 `bash`：`terminal_send` 里的 `ds restart` 仍会询问用户。
- 认领的是一次性授权（`allowed-once`），只对那一次调用生效，不会把会话留在
  `danger-full-access`。
- 插件信任 `/opt/homebrew/bin/ds` 这个脚本本身；它被改坏时插件照样放行，因为它只匹配命令
  形态，不校验脚本内容。

## 8. 挂载与卸载

```bash
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-restart
dsh plugin --profile web remove dsh-restart
```

以 `link:` 挂进 profile，改完代码重启 dsh web 生效（宿主半部由 Node Type Stripping 直载，
无需构建）。
