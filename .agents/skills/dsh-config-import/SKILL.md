---
name: dsh-config-import
description: 手动把 dsh-config-sync 里的 DSH 用户配置写回本机 ~/.dsh：展开跨主机路径占位符、重写本地插件 link、备份原文件与新建文件，并列出需要补装的插件与缺失的环境变量。
order: 998
disable-model-invocation: true
user-invocable: true
---

<!-- 仅用户触发：disable-model-invocation 让本技能不进模型目录、不被自动加载，
     只能在用户消息里用 /dsh-config-import 显式调用；移除该键会让每个会话的模型目录都带上它。 -->

# 导入 DSH 用户配置

## 这份技能解决什么

把另一台主机用 `/dsh-config-export` 导出的 `dsh-config-sync/` 写回本机 `~/.dsh`，并做三件本地化适配：

1. **路径适配**：只展开 `manifest.json` 的 `tokens` 里声明过且本机可用的占位符（`{{DSH_HOME}}` / `{{HOME}}` / `{{WORKSPACE}}` / `{{DSH_INSTALL}}`）；未声明的 `{{TOKEN}}`（例如技能或脚本里的模板，或源主机未声明的 `{{HOME}}`）原样保留。声明了但本机无法提供的占位符会使导入报错退出 1（可用 `--dsh-install` / `--workspace` 指定）。`format` 1 与 2 都支持，是否展开由文件条目的 `tokenized` 决定（格式 1 的 `AGENTS.md` 与技能通常不展开）。
2. **插件接线**：`link:` 指向的目录不存在时，优先按 `manifest.json` 的 `localPlugins[].workspaceRelative` 在本地工作区定位，再试工作区下的同名目录；仍找不到就按 `localPlugins` 记录的版本给出补装计划。
3. **缺失项报告**：未安装的依赖、`.env` 缺的键、凭据是否同步、DSH 版本差异。

写入前自动备份；导入会重写 profile 的四个配置文件（其中 `dependencies` 与 `dsh.profile.bundles` 与本机独有条目取并集），并按 `manifest.json` 清单写入其它文件，不删除本机独有的文件。

## 权限：写 `~/.dsh` 需要放宽沙箱

`workspace-write` 会话写不了 `~/.dsh`。调用 bash 时**第一次就直接带**参数，不要再跑一次必然失败的只读版本：

```text
bash(command: "node scripts/import.mjs", sandbox_permissions: "danger-full-access",
     justification: "把同步目录里的 DSH 用户配置写回 ~/.dsh")
```

弹出的那张授权卡就是用户确认点；被拒绝就停下，不要换路径重试。`--dry-run` 与 `--check` 只读，不需要放宽权限，可先在同一会话里运行。

## 路径约定

| 角色 | 位置 | 怎么定 |
| --- | --- | --- |
| 目标 DSH 主目录 | `$DSH_HOME`，未设置时 `~/.dsh` | 读环境变量与 `os.homedir()`，可用 `--home` 覆盖；`DSH_HOME` 为空按未设置处理 |
| 同步目录 | 本仓库根下的 `dsh-config-sync/` | 按脚本位置推断工作区根后拼出；`--sync` 可覆盖；`DSH_CONFIG_SYNC_DIR` 仅作后备，为空按未设置处理 |
| 本机工作区 | 包含本技能目录的仓库根 | 用于展开 `{{WORKSPACE}}` 与重写 `link:`；按脚本位置向上找 `.agents`、`.dsh` 或最近的 `.git`，可用 `--workspace` 覆盖 |
| 本机 DSH 安装根 | 自动探测：先看 profile 的 link/文本，再从 `PATH` 找 `dsh` | 支持 npm 全局 shim、nvm、Homebrew，Windows 按 `PATHEXT` 扫描而不执行 `.cmd`；版本优先读包根 `package.json`，识别不到才调用 `dsh --version`；探测失败时用 `--dsh-install <包含 @deepseek-ai/dsh/package.json 的包根>` 指定 |

## 操作步骤

1. **先预演**：

   ```bash
   node scripts/import.mjs --dry-run
   ```

   报告的「新建 / 覆盖 / 相同 / 跳过」是这次会动的文件；同时看：DSH 版本差异、平台差异、需要补装的插件、`.env` 缺的键、凭据是否随配置带来、`link:` 重写与缺失本地插件。预演不写文件、不备份。参数可用 `node scripts/import.mjs --help`（`-h`）查看；未知参数、缺值、空 `--profiles` 或同步目录里不存在的 profile 都会报错退出 1。

2. **确认目标 profile**。同步目录里可能带多个 profile（如 `web`、`desktop`）。当前会话运行在哪个 profile 上就导入哪个；只导一个用 `--profiles web`（逗号分隔）。`--profiles` 只接受同步目录里存在的 profile；未选中的 profile 文件会跳过并在输出里计数。导入当前正在运行的 profile 会触发宿主重组合（HMR），缺依赖时可能短暂报错，补装后恢复。

3. **应用**（带 `danger-full-access`）：

   ```bash
   node scripts/import.mjs
   ```

   只要本次有新建或覆盖，写入前会备份到 `<DSH_HOME>/config-sync-backups/<时间戳>/`（同秒重名自动加 `-N` 后缀）；即使只有新建也会创建备份目录。被覆盖的原文件按相对路径保存，同目录 `backup.json` 记录来源、`files`（被覆盖的原文件清单）和 `created`（本次新建文件清单）。**先告诉用户备份位置**；写入失败会退出 1 并打印已备份位置，回滚方法见「回滚一次导入」。

4. **核对**：

   ```bash
   node scripts/import.mjs --check
   ```

   退出码 `0` 表示文件一致且依赖齐全；`2` 表示文件已就绪但还需补装/修接线，或目标与同步目录不一致；`1` 是出错。`--check` 只读。

5. **补装缺失插件**（`--check` 退出码为 2 时）：

   - **少量** `not-installed` / `broken-link`：逐个 `plugin_manager { action: "install_bundle", target: "<绝对目录>" }`；目录不存在时用 `target: "<包名>@<版本>"`（版本来自 `manifest.json` 的 `localPlugins`）。
   - **大量 `not-linked`**（目录都在、只是 profile 还没接线）：一次 `dsh plugin --profile <名称> install` 即可，没必要逐个装。
   - **`dsh-install-mismatch`**：`link:` 指向的 DSH 安装根下找不到包，通常是 DSH 版本不同（Windows 反斜杠路径也会按正斜杠判断）。用 `--dsh-install <本机 @deepseek-ai/dsh 包根>` 明确指定；仍不对就按 `dsh-upgrade-plugin` 技能处理插件兼容性。
   - **当前 profile 需要重建 `node_modules`**：先停 `dsh web`，跑 `dsh plugin --profile <名称> install`，再启动。停止会切断本轮会话（预期），先征得用户同意。
   - 不要手改 profile 的 `cordis.patch.yml` 或 profile `package.json`；`plugin_manager` 与 `dsh plugin` 才是写入口。

6. **本地化适配收尾**：

   - **`.env` 缺键**：报告缺的变量名，让用户补值（默认不同步值；只有导出方显式加 `--include-env` 才随配置带来）。`.env` 缺失但源主机有值时，导入方只拿到键名清单。
   - **凭据**：`.credentials.yaml` 默认不同步；若同步目录带了它（导出方加 `--include-credentials`），导入会按原字节覆盖本机凭据，执行前先向用户确认；否则保留本机已有凭据，本机没有时提示重新登录 / 重新配置。
   - **DSH 版本不同**：插件可能不兼容，按 `dsh-upgrade-plugin` 处理，不要直接重启赌一把。
   - **平台不同**：路径已统一成正斜杠（Windows 同样适用）；外部依赖（如 `xray`）需要单独安装，插件自己的运行期数据不在同步范围。
   - **未导出的运行期数据**（`storages/`、`sessions/`、代理节点等）不会随配置迁移，需要时请用户单独处理。

7. **验收**：`--check` 退出 `0`；新开一个会话确认 `/` 技能列表、插件页行、`AGENTS.md` 与 profile 配置都在。必要时按本机 `ds` 实际支持的方式重启（如 `ds restart`；先看 `command -v ds` 与 `ds --help`，不支持 `restart` 时按 `dsh-plugins-install` 附录处理或请用户重启）让启动期补丁生效——重启会中断当前会话，先征求同意。

## 会改什么、不会改什么

| 对象 | 行为 |
| --- | --- |
| `AGENTS.md`、`skills/**`、`$DSH_HOME/cordis.patch.yml` | 按 `manifest.json` 文件清单写入：同名覆盖、缺失新建；`tokenized: true` 的条目只展开已声明且本机可用的占位符，未声明占位符原样保留；不删除本机独有的文件 |
| `profiles/<名称>/{package.json,cordis.patch.yml,cordis.yml,pnpm-workspace.yaml}` | 按 manifest 写入；`package.json` 的 `dependencies` 与 `dsh.profile.bundles` 与本机独有条目取并集，同名以同步目录为准；`link:` 目录不存在时按 `localPlugins[].workspaceRelative`、再按工作区同名目录重写；其余配置文件整体覆盖 |
| `.env` | 仅当同步目录带有 `.env` 时写入（展开占位符）；否则不写，只报告缺的键名 |
| `.credentials.yaml` | 仅当同步目录带有时按原字节写入（含密钥，会覆盖本机凭据，先确认）；否则不写，保留本机现有凭据 |
| `profiles/<名称>/node_modules`、`pnpm-lock.yaml`、`.plugin-manager` | 不写；由 pnpm / `dsh plugin install` 重建 |
| `sessions/`、`storages/`、`state/`、缓存/附件/代理等 | 不读不写；运行期数据需要时另行处理 |
| 同步目录本身 | 只读，不改 |

## 参数与退出码

| 参数 | 含义 |
| --- | --- |
| `--dry-run` | 只打印计划，不写、不备份 |
| `--check` | 只核对一致性与依赖，不写 |
| `--home <目录>` | 目标 DSH 主目录 |
| `--sync <目录>` | 同步目录 |
| `--workspace <目录>` | 本机工作区根（展开 `{{WORKSPACE}}`、重写 `link:` 用） |
| `--dsh-install <目录>` | 本机 DSH 安装根（`@deepseek-ai/dsh` 包根，展开 `{{DSH_INSTALL}}` 用） |
| `--profiles <名称…>` | 只导入/核对这些 profile，逗号分隔；名称必须在同步目录里存在 |
| `--json` | 输出机器可读摘要；含 `createdFiles`、`credentialsPresent`、`dshInstall`、`backupDir` 等，`missingLocalPlugins` 带 `workspaceRelative` |
| `-h, --help` | 打印帮助并退出 `0` |

退出码：`0` 成功且无需后续动作；`2` 文件已就绪但需补装插件、仍需核对，或目标与同步目录不一致（`--dry-run` / `--check` 也按此规则）；`1` 出错。

## 回滚一次导入

`backup.json` 里的路径都相对 `$DSH_HOME`，备份目录是导入输出里的位置（或 `--json` 的 `backupDir`）：

1. 先向用户确认；回滚会覆盖当前文件并删除本次新建的文件。
2. 按 `created` 清单逐个删除 `$DSH_HOME/<路径>`（只删清单里且当前存在的文件，不要清空整个目录）。
3. 按 `files` 清单把 `<备份目录>/<路径>` 复制回 `$DSH_HOME/<路径>`，覆盖当前文件。
4. 只有新建（`files` 为空）时做第 2 步；只有覆盖（`created` 为空）时做第 3 步。`same` 的文件不在清单里，也无需处理；本次没有任何新建或覆盖时不会创建备份目录。

## 失败处置

| 现象 | 处置 |
| --- | --- |
| 写 `~/.dsh` 被沙箱拒绝 | 确认这次 bash 调用带了 `danger-full-access`；被拒绝后不要换别的写法绕过 |
| `manifest.json 不存在或不是合法 JSON` | 同步目录不完整或路径指错；让用户重新导出 / 用 `--sync` 指对 |
| `不是本组技能的同步目录` | `tool` / `format` 不匹配；只接受 `dsh-config-sync` 且格式 1 或 2 |
| `manifest 里的路径不合法` | 路径含 `..`、反斜杠、盘符段或空段；不要手改 manifest，重新导出或让用户提供完整同步目录 |
| `读不了同步目录里的文件` | 文件缺失或权限不足；补齐或重新导出，不要跳过 |
| `无法展开的占位符`（如 `{{DSH_INSTALL}}`、`{{WORKSPACE}}`） | 用 `--dsh-install <包根>` 或 `--workspace <目录>` 指定；`{{DSH_INSTALL}}` 也可靠 PATH 上的 `dsh` 自动探测 |
| `不认识的选项` / `缺少取值` / `--profiles 不能为空` / `没有 profile` | 运行 `--help` 核对参数；`--profiles` 只写同步目录里存在的 profile |
| JSON 解析失败 | 同步目录里的 profile 文件被改坏了；让用户重新导出，不要自己猜着修 |
| 导入后页面报插件缺失 | 按第 5 步补装，再 `--check`；不要回退成手改 profile |
| `写入配置失败` | 退出 1；看输出里的备份位置与 `backup.json.created`，修复权限或磁盘后重试，或按「回滚一次导入」恢复 |
| 想撤销 | 按「回滚一次导入」处理；先让用户确认 |

## 边界

- **不提交 Git、不 push**：导入只写本机配置；需要提交时另行征求用户。
- **不手改 manifest 与占位符**：`manifest.json` 的路径、`tokens`、`localPlugins` 只由导出生成，手改会让路径展开或 link 重写出错；profile 配置的日常修改走 `plugin_manager` / `dsh plugin`。
- **不整目录复制、不删除本机独有文件**：不碰 `node_modules`、会话与运行期数据；凭据仅当同步目录明确带有 `.credentials.yaml` 时按原字节写入；迁移范围以同步目录的 `manifest.json` 为准。
- **不猜密钥**：缺的 `.env` 键与凭据一律报告，不生成、不编造。
- **不做兼容性改写**：插件与 DSH 版本对不上时报告并按 `dsh-upgrade-plugin` 处理，不在配置文件里手工改 `engines`。
