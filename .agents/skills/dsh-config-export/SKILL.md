---
name: dsh-config-export
description: 手动把本机 DSH 用户配置（AGENTS.md、用户技能、各 profile 的 package.json / cordis.patch.yml 等）导出到本仓库根的 dsh-config-sync 目录，路径换成跨主机占位符，供另一台主机用 /dsh-config-import 导入。
order: 997
disable-model-invocation: true
user-invocable: true
---

<!-- 仅用户触发：disable-model-invocation 让本技能不进模型目录、不被自动加载，
     只能在用户消息里用 /dsh-config-export 显式调用；移除该键会让每个会话的模型目录都带上它。 -->

# 导出 DSH 用户配置

## 这份技能解决什么

把一台主机上的 DSH 用户配置收拢成一份可搬运的目录：换主机、换用户名、换 DSH 安装位置之后，另一台机器用配套的 `/dsh-config-import` 就能还原出同一套 `~/.dsh` 配置。

搬运的关键不是复制文件，而是**去掉主机差异**。profile 的 `package.json` 里写死了 `link:/Users/…`、`link:/opt/homebrew/…` 这类绝对路径，原样搬过去目标主机一个都连不上。所以导出时把它们换成占位符（`{{HOME}}`、`{{DSH_HOME}}`、`{{WORKSPACE}}`、`{{DSH_INSTALL}}`），导入时再按目标主机的真实路径展开。

## 路径约定（都不要手写绝对路径）

| 角色 | 位置 | 怎么定 |
| --- | --- | --- |
| 源 DSH 主目录 | `$DSH_HOME`，未设置时 `~/.dsh` | 脚本自己读环境变量与 `os.homedir()` |
| 同步目录 | 本仓库根下的 `dsh-config-sync/` | 脚本按**自身位置**推断仓库根（本技能目录的上三级），与 cwd 无关 |
| 技能基准目录 | `.agents/skills/dsh-config-export/` | 技能加载时给出；下面的命令都在这里执行 |

需要指定别的目录时用 `--home` / `--sync` / `--workspace`，不要改脚本。

## 操作步骤

1. **先预演**（只读，不写任何文件）：

   ```bash
   node scripts/export.mjs --dry-run
   ```

   看四件事：文件数与体积、`未导出` 列表、`路径占位符` 是否包含四个 token、`仍指向源主机的绝对路径` 有几条。

2. **处理敏感项**。默认**不导出** `.env` 与 `.credentials.yaml`：前者常含 API key，后者是凭据存储。只有用户明确要求搬密钥时才加 `--include-env` / `--include-credentials`，并提醒：同步目录如果进 Git，等于把密钥提交上去。不带这两个开关时，导入方会拿到 `.env` 的**键名清单**（值不含），据此提示缺哪些环境变量。

3. **正式导出**：

   ```bash
   node scripts/export.mjs
   ```

   常用变体：`--profiles web`（只导某个 profile）、`--sync <目录>`（换同步目录）。重复导出会清理上一次 manifest 记录、但这次已不存在的文件（例如删掉的技能），不会碰同步目录以外的任何东西。

4. **验收**：重跑一次 `--dry-run`，确认「文件」数与 `manifest.json` 的 `files` 长度一致、输出里没有「将清理上一次遗留 N 个」；打开 `dsh-config-sync/home/profiles/<名称>/package.json`，确认 `link:` 值只剩 `{{WORKSPACE}}/…`、`{{DSH_INSTALL}}/…` 这类占位符，没有 `{{` 之外的绝对路径。

5. **汇报**：同步目录的绝对路径、文件数、配置档案列表、排除项、`foreignPaths`（导出时认不出、导入时不会改写的源主机路径）、本地插件记录数。然后提醒用户把整个 `dsh-config-sync/` 带到目标主机（Git 推送或复制），导入在目标主机上做。

## 同步范围

| 内容 | 处理 |
| --- | --- |
| `AGENTS.md` | 原样复制（用户级指令） |
| `skills/**` | 原样复制，跳过 `.system`、`node_modules` |
| `profiles/<名称>/package.json`、`cordis.patch.yml`、`cordis.yml`、`pnpm-workspace.yaml` | 路径占位符替换后复制 |
| `.env` | 默认不导；`--include-env` 时占位符替换后复制 |
| `.credentials.yaml` | 默认不导；`--include-credentials` 时原样复制（含密钥） |
| `sessions/`、`storages/`、`state/`、`cache/`、`attachments/`、`proxy/`、`llm-deepseek/`、`dsh-runtimes/` | 不导：运行期数据，与主机/会话绑定 |
| `profiles/*/node_modules`、`pnpm-lock.yaml`、`.plugin-manager` | 不导：安装产物，导入后由 pnpm 重建 |

## 占位符

| 占位符 | 导出时替换掉的路径 | 导入时展开为 |
| --- | --- | --- |
| `{{DSH_HOME}}` | `$DSH_HOME`（或 `~/.dsh`） | 目标主机的 DSH 主目录 |
| `{{HOME}}` | 用户主目录 | 目标主机的用户主目录 |
| `{{WORKSPACE}}` | 本仓库根 | 目标主机上仓库根的实际位置 |
| `{{DSH_INSTALL}}` | DSH 安装根（从 profile 里的 `link:…/node_modules/@deepseek-ai/dsh/…` 识别） | 目标主机探测到的 DSH 安装根 |

替换按路径长度从长到短做，避免 `{{HOME}}` 抢先吃掉 `{{DSH_HOME}}` 这样的子路径。`manifest.json` 记录源主机的真实路径、主机名、平台与 DSH 版本，供导入方比对。

## 退出码与失败处置

| 退出码 | 含义 |
| --- | --- |
| `0` | 导出成功（或预演完成） |
| `1` | 出错，未写或未完整写入 |

| 现象 | 处置 |
| --- | --- |
| `DSH 主目录不存在` | 用 `--home` 指定；或先运行一次 dsh 让它初始化 |
| `同步目录不能放在 DSH 主目录里` | 用 `--sync` 换一个同步目录 |
| `推断不出工作区根` | 用 `--workspace` 或 `--sync` 指定 |
| `已有别的工具的 manifest.json` | 换同步目录，或先移走旧文件 |
| `读不了 <文件>` | 按报错改权限；不要跳过，跳过会导出残缺配置 |
| `仍指向源主机的绝对路径` 非空 | 这些是脚本认不出的外部路径，默认原样保留；需要就告诉用户手工处理，不要改脚本硬编码 |

## 边界

- **不提交 Git**：本技能只导出文件；`git add` / `commit` / `push` 需要用户另行明确要求。
- **不手改** `dsh-config-sync/manifest.json` 和里面的占位符：导入技能按这两者工作，手改会让目标主机配错路径。
- **不动源配置**：导出是只读 + 写同步目录，不删、不改 `~/.dsh` 里的任何文件。
- **不迁移运行期数据**：会话、插件存储、凭据都不在同步范围；需要时请用户单独说明。
- 同步目录里的 `.env` / `.credentials.yaml` 一旦被提交就是密钥泄露；带 `--include-*` 前先征得用户明确同意。
