---
name: dsh-config-import
description: 手动把 dsh-config-sync 里的 DSH 用户配置写回本机 ~/.dsh：展开跨主机路径占位符、重写本地插件 link、备份原文件，并列出需要补装的插件与缺失的环境变量。
order: 998
disable-model-invocation: true
user-invocable: true
---

<!-- 仅用户触发：disable-model-invocation 让本技能不进模型目录、不被自动加载，
     只能在用户消息里用 /dsh-config-import 显式调用；移除该键会让每个会话的模型目录都带上它。 -->

# 导入 DSH 用户配置

## 这份技能解决什么

把另一台主机用 `/dsh-config-export` 导出的 `dsh-config-sync/` 写回本机 `~/.dsh`，并做三件本地化适配：

1. **路径适配**：展开 `{{DSH_HOME}}` / `{{HOME}}` / `{{WORKSPACE}}` / `{{DSH_INSTALL}}`，源主机与目标主机的用户名、仓库位置、DSH 安装位置都可以不同；
2. **插件接线**：`link:` 指向的目录不存在时，先找同仓库同名目录，再按 `manifest.json` 记录的版本给出补装计划；
3. **缺失项报告**：未安装的依赖、`.env` 缺的键、未同步的凭据、DSH 版本差异。

写入前自动备份；导入是**整体替换** profile 的四个配置文件（`dependencies` 与 `dsh.profile.bundles` 与本机独有条目取并集），不是逐字段合并。

## 权限：写 `~/.dsh` 需要放宽沙箱

`workspace-write` 会话写不了 `~/.dsh`。调用 bash 时**第一次就直接带**参数，不要再跑一次必然失败的只读版本：

```text
bash(command: "node scripts/import.mjs", sandbox_permissions: "danger-full-access",
     justification: "把同步目录里的 DSH 用户配置写回 ~/.dsh")
```

弹出的那张授权卡就是用户确认点；被拒绝就停下，不要换路径重试。

## 路径约定

| 角色 | 位置 | 怎么定 |
| --- | --- | --- |
| 目标 DSH 主目录 | `$DSH_HOME`，未设置时 `~/.dsh` | 脚本读环境变量与 `os.homedir()`，可用 `--home` 覆盖 |
| 同步目录 | 本仓库根下的 `dsh-config-sync/` | 脚本按自身位置推断仓库根；可用 `--sync` 覆盖 |
| 本机工作区 | 本仓库根 | 用于把 `link:` 重写到同名插件目录；可用 `--workspace` 覆盖 |
| 本机 DSH 安装根 | 自动探测（profile 里的 link 路径，其次 `which dsh`） | 探测失败时用 `--dsh-install` 指定 |

## 操作步骤

1. **先预演**：

   ```bash
   node scripts/import.mjs --dry-run
   ```

   报告的「新建 / 覆盖 / 相同」是这次会动的文件；同时看：DSH 版本差异、平台差异、需要补装的插件、`.env` 缺的键、凭据是否随配置带来。预演不写文件、不备份。

2. **确认目标 profile**。同步目录里可能带多个 profile（如 `web`、`desktop`）。当前会话运行在哪个 profile 上就导入哪个；只导一个用 `--profiles web`。导入当前正在运行的 profile 会触发宿主重组合（HMR），缺依赖时可能短暂报错，补装后恢复。

3. **应用**（带 `danger-full-access`）：

   ```bash
   node scripts/import.mjs
   ```

   覆盖前的原文件备份到 `<DSH_HOME>/config-sync-backups/<时间戳>/`，同目录 `backup.json` 记录来源与文件清单。**先告诉用户备份位置**，失败时用它还原。

4. **核对**：

   ```bash
   node scripts/import.mjs --check
   ```

   退出码 `0` 表示文件一致且依赖齐全；`2` 表示文件已就绪但还需补装/修接线，或目标与同步目录不一致；`1` 是出错。`--check` 只读。

5. **补装缺失插件**（`--check` 退出码为 2 时）：

   - **少量** `not-installed` / `broken-link`：逐个 `plugin_manager { action: "install_bundle", target: "<绝对目录>" }`；目录不存在时用 `target: "<包名>@<版本>"`（版本来自 `manifest.json` 的 `localPlugins`）。
   - **大量 `not-linked`**（目录都在、只是 profile 还没接线）：一次 `dsh plugin --profile <名称> install` 即可，没必要逐个装。
   - **`dsh-install-mismatch`**：`link:` 指向的 DSH 安装根下找不到包，通常是 DSH 版本不同。用 `--dsh-install <本机安装根>` 明确指定；仍不对就按 `dsh-upgrade-plugin` 技能处理插件兼容性。
   - **当前 profile 需要重建 `node_modules`**：先停 `dsh web`，跑 `dsh plugin --profile <名称> install`，再启动。停止会切断本轮会话（预期），先征得用户同意。
   - 不要手改 profile 的 `cordis.patch.yml` 或 profile `package.json`；`plugin_manager` 与 `dsh plugin` 才是写入口。

6. **本地化适配收尾**：

   - **`.env` 缺键**：报告缺的变量名，让用户补值（值从不随配置同步）。`.env` 缺失但源主机有值时，导入方只拿到键名清单。
   - **凭据**：`.credentials.yaml` 默认不同步，让用户在新主机重新登录 / 重新配置。
   - **DSH 版本不同**：插件可能不兼容，按 `dsh-upgrade-plugin` 处理，不要直接重启赌一把。
   - **平台不同**：路径已统一成正斜杠；外部依赖（如 `xray`）需要单独安装，插件自己的运行期数据不在同步范围。
   - **未导出的运行期数据**（`storages/`、`sessions/`、代理节点等）不会随配置迁移，需要时请用户单独处理。

7. **验收**：`--check` 退出 `0`；新开一个会话确认 `/` 技能列表、插件页行、`AGENTS.md` 与 profile 配置都在。必要时 `ds restart` 让启动期补丁生效——重启会中断当前会话，先征求同意。

## 会改什么、不会改什么

| 对象 | 行为 |
| --- | --- |
| `AGENTS.md`、`skills/**` | 按同步目录整体替换（先备份） |
| `profiles/<名称>/{package.json,cordis.patch.yml,cordis.yml,pnpm-workspace.yaml}` | 整体替换；`dependencies` 与 `dsh.profile.bundles` 与本机独有条目取并集，同名以同步目录为准 |
| `profiles/<名称>/node_modules`、`pnpm-lock.yaml` | 不写；由 pnpm / `dsh plugin install` 重建 |
| `sessions/`、`storages/`、`state/`、`credentials` | 不读不写；凭据需要重新登录 |
| 同步目录本身 | 只读，不改 |

## 参数与退出码

| 参数 | 含义 |
| --- | --- |
| `--dry-run` | 只打印计划，不写、不备份 |
| `--check` | 只核对一致性与依赖，不写 |
| `--home <目录>` | 目标 DSH 主目录 |
| `--sync <目录>` | 同步目录 |
| `--workspace <目录>` | 本机仓库根（重写 `link:` 用） |
| `--dsh-install <目录>` | 本机 DSH 安装根（展开 `{{DSH_INSTALL}}` 用） |
| `--profiles <名称…>` | 只导入这些 profile，逗号分隔 |
| `--json` | 输出机器可读摘要 |

退出码：`0` 成功且无需后续动作；`2` 文件已就绪但需补装插件或仍需核对；`1` 出错。

## 失败处置

| 现象 | 处置 |
| --- | --- |
| 写 `~/.dsh` 被沙箱拒绝 | 确认这次 bash 调用带了 `danger-full-access`；被拒绝后不要换别的写法绕过 |
| `manifest.json 不存在或不是合法 JSON` | 同步目录不完整或路径指错；让用户重新导出 / 用 `--sync` 指对 |
| `不是本组技能的同步目录` | `tool` / `format` 不匹配，可能是别的备份目录 |
| `无法展开的占位符 {{DSH_INSTALL}}` | 用 `--dsh-install` 指定本机安装根 |
| JSON 解析失败 | 同步目录里的 profile 文件被手改坏了；让用户重新导出，不要自己猜着修 |
| 导入后页面报插件缺失 | 按第 5 步补装，再 `--check`；不要回退成手改 profile |
| 想撤销 | 用 `<DSH_HOME>/config-sync-backups/<时间戳>/` 里的文件按 `backup.json` 清单复制回去（这会覆盖当前文件，先让用户确认） |

## 边界

- **不提交 Git、不 push**：导入只写本机配置；需要提交时另行征求用户。
- **不整目录复制**：不碰 `node_modules`、会话与凭据；迁移范围以同步目录的 `manifest.json` 为准。
- **不猜密钥**：缺的 `.env` 键与凭据一律报告，不生成、不编造。
- **不做兼容性改写**：插件与 DSH 版本对不上时报告并按 `dsh-upgrade-plugin` 处理，不在配置文件里手工改 `engines`。
