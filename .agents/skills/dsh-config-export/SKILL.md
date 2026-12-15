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

搬运的关键不是复制文件，而是**去掉主机差异**。`AGENTS.md`、用户技能正文与脚本、profile 配置、`.env` 等所有能按 UTF-8 解码的文本都会把本机路径换成占位符（`{{DSH_HOME}}`、`{{HOME}}`、`{{WORKSPACE}}`、`{{DSH_INSTALL}}`）；技能正文里本来就写成模板的未知 `{{TOKEN}}` 原样保留。`.credentials.yaml` 含密钥，只有显式加 `--include-credentials` 时才按原字节复制，不做任何替换。

## 路径约定（都不要手写绝对路径）

| 角色 | 位置 | 怎么定 |
| --- | --- | --- |
| 源 DSH 主目录 | `$DSH_HOME`，未设置时 `~/.dsh` | 读环境变量与 `os.homedir()`；`--home` 可覆盖；`DSH_HOME` 为空按未设置处理 |
| 同步目录 | 本仓库根下的 `dsh-config-sync/` | 按脚本位置推断工作区根后拼出；`--sync` 可覆盖；`DSH_CONFIG_SYNC_DIR` 仅作后备，为空按未设置处理 |
| 工作区根 | 包含本技能目录的仓库根 | 按脚本位置向上找 `.agents`、`.dsh` 或最近的 `.git`；`--workspace` 可覆盖；与当前工作目录无关 |
| DSH 安装根 | `@deepseek-ai/dsh` 包根（含其 `package.json`） | 先从 profile 的 `link:` 与文本识别，再从 `PATH` 查找 `dsh`；支持 npm 全局 shim、nvm、Homebrew，Windows 按 `PATHEXT` 扫描而不执行 `.cmd`；版本优先读包根 `package.json`，识别不到才退回 `dsh --version` |

下面的命令在技能基准目录（`.agents/skills/dsh-config-export/`）执行。不确定参数时先运行 `node scripts/export.mjs --help`（`-h` 等价）；未知参数、缺值、空 `--profiles` 或不存在的 profile 都会报错退出 1。

## 操作步骤

1. **先预演**（只读，不写任何文件）：

   ```bash
   node scripts/export.mjs --dry-run
   ```

   看文件数与体积、`未导出` 列表、路径占位符、`仍指向源主机的绝对路径`，以及 `提示`（例如跳过的符号链接目录）和「将清理上一次遗留 N 个」是否符合预期。

2. **处理敏感项**。默认**不导出** `.env` 与 `.credentials.yaml`。只有用户明确要求搬密钥时才加 `--include-env` / `--include-credentials`，并提醒：同步目录如果进 Git，等于把密钥提交上去。`--include-env` 导出的 `.env` 会做占位符替换；`--include-credentials` 导出的 `.credentials.yaml` 按原字节复制，不替换路径、也不扫描 `foreignPaths`。不带这两个开关时，`manifest.json` 只记录 `.env` 的**键名**（`envKeys`，不含值）供导入方核对。

3. **正式导出**：

   ```bash
   node scripts/export.mjs
   ```

   常用变体：`--home <目录>`、`--sync <目录>`、`--workspace <目录>`、`--profiles web`（只导指定 profile，逗号分隔；上一次 manifest 里其它 profile 的文件会被按清理逻辑删除，需要保留全部 profile 时不要带它）、`--json`（机器可读摘要）。重复导出会按上一次 manifest 清理本次已不存在的文件（如删掉的技能或 profile），不会碰同步目录以外的任何东西。

4. **验收**：重跑一次 `--dry-run`，确认文件数与 `manifest.json` 的 `files` 长度一致、没有意外的「将清理上一次遗留 N 个」、`manifest.json` 的 `format` 为 `2`；打开 `home/AGENTS.md` 与技能正文，确认源主机路径已变成 `{{...}}`（`manifest.json` 的 `source` 仍记录源主机真实路径用于比对，这是预期）；打开 `home/profiles/<名称>/package.json`，确认 `link:` 值只剩 `{{WORKSPACE}}/…`、`{{DSH_INSTALL}}/…` 这类占位符。

5. **汇报**：同步目录的绝对路径、文件数、配置档案列表、排除项、`warnings`、`foreignPaths`（导出时认不出、导入时不会改写的源主机绝对路径）、本地插件记录数。符号链接技能目录会被跳过并在 `warnings` 里列出；需要迁移这种技能时，让用户把真实目录放进 `~/.dsh/skills` 后重新导出。然后提醒用户把整个 `dsh-config-sync/` 带到目标主机（Git 推送或复制），导入在目标主机上做；本技能不提交 Git。

## 同步范围

| 内容 | 处理 |
| --- | --- |
| `AGENTS.md` | 文本，占位符替换后复制 |
| `$DSH_HOME/cordis.patch.yml`（存在时） | 文本，占位符替换后复制 |
| `skills/**` | 技能正文、引用与脚本逐文件做占位符替换；二进制或非 UTF-8 文件按原字节复制。跳过 `skills/.system`、`node_modules`、`.git`、`.DS_Store`；符号链接文件复制目标内容，符号链接目录跳过并记入 `warnings`（失效链接同样记入 `warnings`） |
| `profiles/<名称>/package.json`、`cordis.patch.yml`、`cordis.yml`、`pnpm-workspace.yaml` | 文本，占位符替换后复制 |
| `.env` | 默认不导；`--include-env` 时占位符替换后复制 |
| `.credentials.yaml` | 默认不导；`--include-credentials` 时按原字节复制（含密钥），不做占位符替换 |
| `sessions/`、`storages/`、`state/`、`cache/`、`attachments/`、`proxy/`、`llm-deepseek/`、`dsh-runtimes/` | 不导：运行期数据，与主机/会话绑定 |
| `profiles/*/node_modules`、`pnpm-lock.yaml`、`.plugin-manager` | 不导：安装产物，导入后由 pnpm 重建 |

文本指能无损按 UTF-8 解码且不含 NUL 字节的文件；其余文件按字节复制，并在 `manifest.json` 里标 `tokenized: false`。未列出的目录（如 `logs/`、`config-sync-backups/`）不在同步范围。

## 占位符

| 占位符 | 导出时替换掉的路径 | 导入时展开为 |
| --- | --- | --- |
| `{{DSH_HOME}}` | `$DSH_HOME`（或 `~/.dsh`） | 目标主机的 DSH 主目录 |
| `{{HOME}}` | 用户主目录 | 目标主机的用户主目录 |
| `{{WORKSPACE}}` | 工作区根 | 目标主机上工作区根的实际位置 |
| `{{DSH_INSTALL}}` | DSH 安装根（`@deepseek-ai/dsh` 包根） | 目标主机探测到的 DSH 安装根 |

替换按路径长度从长到短进行，只匹配完整路径段：前一个字符不能是路径字符、后一个字符不能是名称字符，所以 `/backup/home/user`、`/Users/lz2` 不会被误改。Windows 上同时识别正斜杠、反斜杠和 JSON 字符串里的双反斜杠；macOS 与 Windows 的路径按大小写不敏感匹配。

`manifest.json` 的 `source` 记录源主机的真实路径、主机名、平台与 DSH 版本，供导入方比对；`tokens` 只列出导出时实际可用且去重后的占位符（例如 `HOME` 与 `WORKSPACE` 同路径时，去重后可能只保留 `WORKSPACE`）。导入方只展开这份清单里声明过、且本机可用的占位符，未声明的 `{{HOME}}` 等字样会原样保留。

文本里剩余、token 化后仍像绝对路径的值记入 `manifest.json` 的 `foreignPaths`：常见系统路径（如 `/tmp`、`/usr/...`、`C:\Windows`）以及 `GET /api/...`、`/v1/...` 这类接口路径不会报告；`/data/...` 或 `/path/...` 这样无法确认用途的绝对路径仍可能被列出。这些值默认原样保留，需要时请用户手工处理。

## 退出码与失败处置

| 退出码 | 含义 |
| --- | --- |
| `0` | 导出成功、预演完成，或打印了 `--help` |
| `1` | 出错，未写或未完整写入 |

| 现象 | 处置 |
| --- | --- |
| `DSH 主目录不存在` / `--home 不是目录` | 用 `--home` 指定；或先运行一次 dsh 让它初始化 |
| `同步目录不能放在 DSH 主目录里` | 用 `--sync` 换一个同步目录 |
| `推断不出工作区根` | 用 `--workspace` 或 `--sync` 指定 |
| `已有别的工具的 manifest.json` / `格式不受支持` | 换同步目录，或先移走旧文件 |
| `不认识的选项` / `缺少取值` / `找不到 profile` / `--profiles 不能为空` | 运行 `--help` 核对参数；`--profiles` 只接受 DSH 主目录里存在的 profile 名称 |
| `读不了 <文件>` | 按报错改权限；不要跳过，跳过会导出残缺配置 |
| `仍指向源主机的绝对路径` 非空 | 这些是脚本认不出的外部路径（见 `foreignPaths`），默认原样保留；需要时告诉用户手工处理，不要改脚本硬编码 |
| `跳过符号链接目录` | 该技能未导出；需要迁移时请用户改用真实目录后重新导出 |

## 边界

- **不提交 Git**：本技能只导出文件；`git add` / `commit` / `push` 需要用户另行明确要求。
- **不手改** `dsh-config-sync/manifest.json` 和里面的占位符：导入技能按这两者工作，手改会让目标主机配错路径。
- **不动源配置**：导出只读源配置、写同步目录，不删、不改 `~/.dsh` 里的任何文件。
- **不迁移运行期数据**：会话、插件存储等运行期数据不在同步范围；凭据默认不导，只有显式加 `--include-credentials` 才按原字节复制。
- 同步目录里的 `.env` / `.credentials.yaml` 一旦被提交就是密钥泄露；带 `--include-*` 前先征得用户明确同意。
