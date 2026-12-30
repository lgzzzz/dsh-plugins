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

把一台 Linux 或 macOS 主机上的 DSH 用户配置收拢成一份可搬运的目录：换主机、换用户名、换 DSH 安装位置之后，另一台 Linux 或 macOS 主机用配套的 `/dsh-config-import` 就能还原出同一套 `~/.dsh` 配置。

本技能只支持 Linux 与 macOS；在其他平台（如 Windows）启动脚本时会输出 `错误: 本技能只支持 Linux 与 macOS，不支持 <platform>。` 并退出 1（`--help` 仍可查看）。导入方同样只支持 Linux 与 macOS：`source.platform` 非空且不是 `linux` / `darwin` 的同步目录会被拒绝；`source.platform` 缺失、为空字符串或纯空白视为源主机平台未知，导入不报错，但必须先向用户提问。

搬运的关键不是复制文件，而是**去掉主机差异**。`AGENTS.md`、用户技能正文与脚本、profile 配置、`.env` 等所有能按 UTF-8 解码的文本都会把本机路径换成占位符（`{{DSH_HOME}}`、`{{HOME}}`、`{{WORKSPACE}}`、`{{DSH_INSTALL}}`）；技能正文里本来就写成模板的未知 `{{TOKEN}}` 原样保留。`manifest.json` 的 `source.platform` 记录源主机平台（`linux` / `darwin`），供导入方比对平台差异。`.credentials.yaml` 含密钥，只有显式加 `--include-credentials` 时才按原字节复制，不做任何替换；`skills/**` 下的 `.env` / `.credentials.yaml` 默认跳过，只有对应开关才导出。

## 路径约定（都不要手写绝对路径）

| 角色 | 位置 | 怎么定 |
| --- | --- | --- |
| 源 DSH 主目录 | `$DSH_HOME`，未设置时 `~/.dsh` | 读环境变量与 `os.homedir()`；`--home` 可覆盖；`DSH_HOME` 为空按未设置处理 |
| 同步目录 | 本仓库根下的 `dsh-config-sync/` | 按脚本位置推断工作区根后拼出；`--sync` 可覆盖；`DSH_CONFIG_SYNC_DIR` 仅作后备，为空按未设置处理 |
| 工作区根 | 包含本技能目录的仓库根 | 按脚本位置向上找 `.agents`、`.dsh` 或最近的 `.git`；`--workspace` 可覆盖；与当前工作目录无关 |
| DSH 安装根 | `@deepseek-ai/dsh` 包根（含其 `package.json`） | 先从 profile 的 `link:` 与文本识别，再从 `PATH`（`:` 分隔，条目按原样使用，不剥引号）查找 `dsh`；支持 npm 全局 shim、nvm、Homebrew；版本优先读包根 `package.json`，识别不到才退回 `dsh --version` |

下面的命令在技能基准目录（`.agents/skills/dsh-config-export/`）执行。不确定参数时先运行 `node scripts/export.mjs --help`（`-h` 等价）；未知参数、缺值、空 `--profiles` 或不存在的 profile 都会报错退出 1。

## 跨端问题：先向用户提问

导出在一台 Linux 或 macOS 主机上执行，同步目录可能被带到另一台 Linux 或 macOS 主机导入。**涉及跨端/跨平台问题时，DSH 必须先向用户提问确认，不得自行猜测、静默处理或按默认值继续**，即使脚本能跑通。脚本和同步目录都不支持 Windows：在 Windows 上启动脚本会报错退出 1，`source.platform` 为 `win32` 等不支持值（非空且不是 `linux` / `darwin`）的同步目录导入时会被拒绝。

下列任一情形都要先问用户：

- 源主机平台与目标主机不同：`linux` ↔ `darwin`。`manifest.json` 的 `source.platform` 记录源主机平台（`linux` / `darwin`）；用户没说明目标主机是什么系统，或目标平台与源主机不同。
- 源主机平台未知：`manifest.json` 的 `source.platform` 缺失、为空字符串或纯空白（导入侧 `--json` 的 `platform.source` 为 `null`、`differs` 为 `false`，文本输出「源主机平台未知」）。本技能新导出的 manifest 总会写入 `source.platform`。
- 来源或目标是 Windows（或其他不支持平台）：本技能只支持 Linux 与 macOS；先说明不支持，不要按 Windows 适配路径或文件名，再询问用户如何处理（改在 Linux/macOS 上导出和导入，或另行手工迁移）。
- macOS 大小写不敏感可能冲突：仅大小写不同的路径（如 `skills/A` 与 `skills/a`）在 macOS 默认卷上会互相覆盖，Linux 默认大小写敏感。导出时脚本在 `warnings` 里写入 `大小写冲突: <路径A> 与 <路径B> 仅大小写不同，在 macOS 上会互相覆盖` 并在输出「提示」里列出，但不自动改名、两个都导出。
- 敏感文件：`.env` 与 `.credentials.yaml` 默认不导出，`skills/**` 下 basename 为这两个名字的文件（不区分大小写）同样默认跳过并记入 `warnings` 与 `manifest.excluded`；`--include-env` 会带出环境变量值，`--include-credentials` 会按原字节带出含密钥的凭据。敏感文件在 POSIX 上按 `0600` 写入，`manifest.json` 的 `mode` 固定为 `0600`（不沿用源主机可能更宽的权限）；同步目录一旦进 Git 就是密钥泄露。
- 外部依赖与插件：`xray` 等外部依赖不在同步范围，目标主机需要另装；本地插件只有目录在目标主机工作区对应位置存在时才能直接接线，否则按 `localPlugins` 补装。
- 文本行尾（CRLF/LF）与编码按原样保留、不转换；某个行为无法在本机验证（例如只在 macOS 默认卷复现的路径大小写行为）。
- 需要重启宿主：导出只读源配置、不改 `~/.dsh`，本身不需要重启；若后续导入或让配置生效需要重启宿主（会中断当前会话），先征得用户同意。

什么时候问：

1. **预演或导出前**：确认目标主机平台（Linux / macOS）；若用户目标主机与源主机不同，或处理已有同步目录发现 `source.platform` 缺失、为空或纯空白（源主机平台未知），先问用户是否继续；用户说目标或来源是 Windows 时，先说明不支持并询问如何处理。
2. **发现冲突或警告时**：`warnings` 出现大小写冲突、跳过敏感文件、跳过符号链接目录、跳过文件名不符合清单路径规则（含反斜杠、C0 控制字符或盘符段）、跳过非普通文件、循环引用目录或 `foreignPaths` 超过 50 条被截断，先问用户改名、排除还是保持原样，不要自动改名或删文件。
3. **带敏感开关前**：使用 `--include-env` / `--include-credentials` 前必须获得用户明确同意；用户没主动提密钥就不要带。
4. **提示后续动作与重启前**：提醒目标主机另装外部依赖（如 `xray`）；导出本身不需要重启，若后续导入或让配置生效需要重启宿主，先征得用户同意。

提问示例：

- 「这次导出给哪台主机、什么系统（Linux / macOS）？`manifest.json` 会记录源主机平台（linux）；如果目标是 macOS，需要额外核对仅大小写不同的路径。」
- 「同步目录里 `skills/A` 与 `skills/a` 仅大小写不同，macOS 默认卷上会互相覆盖（已列在 `warnings`）。要改名、只保留一个，还是保持原样？」
- 「已有同步目录的 `source.platform` 缺失、为空或纯空白，导入方会显示「源主机平台未知」，无法判断平台差异。要重新导出覆盖，还是先查清来源？」
- 「`.credentials.yaml` 会按原字节带出密钥，`.env` 会带出环境变量值，且同步目录进 Git 就是泄露。确认加 `--include-credentials` / `--include-env` 吗？」
- 「源主机是 Linux，目标主机是 macOS：占位符展开与写入路径统一使用正斜杠，未识别的文本路径保持原样；路径大小写与权限行为可能不同。继续导出吗？」
- 「目标主机需要另装 `xray` 等外部依赖，缺失的本地插件也要补装。继续导出吗？」

## 操作步骤

1. **先预演**（只读，不写任何文件）：

   ```bash
   node scripts/export.mjs --dry-run
   ```

   看文件数与体积、`未导出` 列表、路径占位符、`仍指向源主机的绝对路径`，以及 `提示`（例如跳过的符号链接目录（含顶层 `skills`）、`跳过循环引用的目录`、`跳过非普通文件`、`跳过文件名不符合清单路径规则: ...`、`跳过敏感文件`、`大小写冲突: ...`、`foreignPaths 超过 50 条（共 N 条），只保留前 50 条`、读不到插件 `package.json`）和「将清理上一次遗留 N 个」是否符合预期；出现跨端警告时按「跨端问题」先问用户。

2. **处理敏感项**。默认**不导出** `.env` 与 `.credentials.yaml`，包括 `skills/**` 下 basename 为这两个名字的文件（不区分大小写）。嵌套敏感文件会跳过并记入 `warnings`（`跳过敏感文件: <相对路径>（默认不导出；需要时用 --include-env / --include-credentials）`）与 `manifest.excluded`。只有用户明确要求搬密钥时才加 `--include-env` / `--include-credentials`，并提醒：同步目录如果进 Git，等于把密钥提交上去。`--include-env` 导出的 `.env` 会做占位符替换；`--include-credentials` 导出的 `.credentials.yaml` 按原字节复制，不替换路径、也不扫描 `foreignPaths`。敏感文件在 POSIX 上按 `0600` 写入，`manifest.json` 的 `mode` 固定为 `0600`（不沿用源主机更宽的权限）。不带这两个开关时，`manifest.json` 只记录顶层 `.env` 的**键名**（`envKeys`，不含值）供导入方核对。

3. **正式导出**：

   ```bash
   node scripts/export.mjs
   ```

   常用变体：`--home <目录>`、`--sync <目录>`、`--workspace <目录>`、`--profiles web`（只导指定 profile，逗号分隔；上一次 manifest 里其它 profile 的文件会被按清理逻辑删除，需要保留全部 profile 时不要带它）、`--json`（机器可读摘要，含 `dryRun`、`syncDir`、`dshHome`、`files`、`bytes`、`profiles`、`tokens`、`excluded`（数量；完整数组见 `manifest.json` 的 `excluded`）、`localPlugins`、`foreignPaths`、`removed`、`warnings`）。同步目录不能放在 DSH 主目录里，DSH 主目录也不能位于 `<同步目录>/home` 里：前一种报 `错误: 同步目录不能放在 DSH 主目录里: <syncDir>`，后一种报 `错误: DSH 主目录不能位于同步目录的 home 子目录里: <dshHome>`，都在写入和清理前退出 1、不写任何文件。已有 `manifest.json` 不是合法 JSON 时报 `错误: <syncDir>/manifest.json 不是合法 JSON` 并退出 1，不写任何文件、不覆盖损坏的 manifest。写入前还会校验每个目标路径最近存在祖先的真实路径都在同步目录内，符号链接逃出同步目录时输出 `错误: 同步目录里的路径逃出同步目录: home/...` 并退出 1，不写入任何文件。正式导出先写文件，再写新的 `manifest.json`，最后清理上一次遗留的旧文件。重复导出会按上一次 manifest 清理本次已不存在的文件（如删掉的技能或 profile），不会碰同步目录以外的任何东西；只清理 `home/` 下通过结构校验的路径：旧 manifest 里结构非法的条目（空段、`.`/`..`、反斜杠、C0 控制字符、精确盘符段（如 `C:`）、缺 `home/` 前缀或穿越等）以及父目录经符号链接指向同步目录外的路径会被忽略、不删除，`a:b`、`CON`、尾随点/空格等其它 POSIX 合法名允许清理。清理先做精确路径保护：本次计划里仍有的路径（包括两个仅大小写不同的路径都在计划内时）一律不删；仅大小写不同的旧路径与保留路径，按当前文件系统的路径键比较（macOS 默认卷折叠大小写，Linux 敏感），只有在父目录同时列出旧名与保留名（大小写敏感卷上的两个文件）时才删除旧文件，只列出一个名字说明是同一文件，不删。

4. **验收**：重跑一次 `--dry-run`，确认文件数与 `manifest.json` 的 `files` 长度一致、没有意外的「将清理上一次遗留 N 个」、`warnings` 没有未处理的大小写冲突、符号链接跳过或文件名不符合清单路径规则的跳过、`manifest.json` 的 `format` 为 `2`、`source.platform` 是源主机平台（`linux` 或 `darwin`）；打开 `home/AGENTS.md` 与技能正文，确认源主机路径已变成 `{{...}}`（`manifest.json` 的 `source` 仍记录源主机真实路径用于比对，这是预期）；打开 `home/profiles/<名称>/package.json`，确认 `link:` 值只剩 `{{WORKSPACE}}/…`、`{{DSH_INSTALL}}/…` 这类占位符。

5. **汇报**：同步目录的绝对路径、源主机平台（`manifest.json` 的 `source.platform`）、文件数、配置档案列表、排除项、`warnings`（含仅大小写不同的路径冲突、跳过的符号链接目录、跳过的文件名不符合清单路径规则与跳过的敏感文件）、`foreignPaths`（导出时认不出、导入时不会改写的源主机绝对路径）、本地插件记录数。符号链接技能目录（包括顶层 `$DSH_HOME/skills` 本身）会被跳过并在 `warnings` 里列出；需要迁移这种技能时，让用户把真实目录放进 `~/.dsh/skills` 后重新导出。然后提醒用户把整个 `dsh-config-sync/` 带到目标主机（Git 推送或复制），导入在目标主机上做；跨平台差异按「跨端问题」先确认；本技能不提交 Git。

## 同步范围

| 内容 | 处理 |
| --- | --- |
| `AGENTS.md` | 文本，占位符替换后复制 |
| `$DSH_HOME/cordis.patch.yml`（存在时） | 文本，占位符替换后复制 |
| `skills/**` | 技能正文、引用与脚本逐文件做占位符替换；二进制或非 UTF-8 文件按原字节复制；basename 为 `.env` 或 `.credentials.yaml` 的文件（不区分大小写）默认跳过并记入 `warnings` 与 `manifest.excluded`，只有对应 `--include-env` / `--include-credentials` 才导出，POSIX 上 `0600`，manifest `mode` 固定 `0600`。静默跳过（名称不区分大小写）：任意层级的 `.DS_Store`、`node_modules`、`.git`，以及 `skills` 顶层的 `.system`；`$DSH_HOME/skills` 本身是符号链接时跳过整个目录并记入 `warnings`（`跳过符号链接目录: skills`），目录内符号链接文件复制目标内容，符号链接目录跳过并记入 `warnings`（失效链接、循环引用的目录、非普通文件同样记入 `warnings`）；路径段（目录名或文件名）含反斜杠、C0 控制字符或精确盘符段（如 `C:`）时跳过并记入 `warnings`（`跳过文件名不符合清单路径规则: <相对路径>`）；仅大小写不同的相对路径记入 `warnings`（不自动改名，两个都导出） |
| `profiles/<名称>/package.json`、`cordis.patch.yml`、`cordis.yml`、`pnpm-workspace.yaml` | 文本，占位符替换后复制 |
| `.env` | 默认不导；`--include-env` 时占位符替换后复制（含 `skills/**` 下的 `.env`）；POSIX 上按 `0600` 写入，`manifest.json` 的 `mode` 固定 `0600` |
| `.credentials.yaml` | 默认不导；`--include-credentials` 时按原字节复制（含密钥，含 `skills/**` 下的同名文件），不做占位符替换；POSIX 上按 `0600` 写入，`manifest.json` 的 `mode` 固定 `0600` |
| `sessions/`、`storages/`、`state/`、`cache/`、`attachments/`、`proxy/`、`llm-deepseek/`、`dsh-runtimes/` | 不导：运行期数据，与主机/会话绑定 |
| `profiles/*/node_modules`、`pnpm-lock.yaml`、`.plugin-manager` | 不导：安装产物，导入后由 pnpm 重建 |

文本指能无损按 UTF-8 解码且不含 NUL 字节的文件；其余文件按字节复制，并在 `manifest.json` 里标 `tokenized: false`。换行符与编码按原样保留、不转换。未列出的目录（如 `logs/`、`config-sync-backups/`）不在同步范围。

文件权限：普通文件保留源文件的 POSIX 权限位（`mode & 0o777`）；`.env` 与 `.credentials.yaml` 一律 `0600`，`manifest.json` 的 `mode` 也固定为 `0600`。

## 占位符

| 占位符 | 导出时替换掉的路径 | 导入时展开为 |
| --- | --- | --- |
| `{{DSH_HOME}}` | `$DSH_HOME`（或 `~/.dsh`） | 目标主机的 DSH 主目录 |
| `{{HOME}}` | 用户主目录 | 目标主机的用户主目录 |
| `{{WORKSPACE}}` | 工作区根 | 目标主机上工作区根的实际位置 |
| `{{DSH_INSTALL}}` | DSH 安装根（`@deepseek-ai/dsh` 包根） | 目标主机探测到的 DSH 安装根 |

替换按路径长度从长到短进行，只匹配完整路径段：前一个字符不能是路径字符、后一个字符不能是名称字符，所以 `/backup/home/user`、`/Users/lz2` 不会被误改。路径只识别正斜杠形式；macOS（darwin）按大小写不敏感匹配，Linux 按大小写敏感匹配。

`manifest.json` 的 `source` 记录源主机的真实路径、主机名、平台（`source.platform` 为 `linux` / `darwin`）与 DSH 版本，供导入方比对；`tokens` 只列出导出时实际可用且去重后的占位符（例如 `HOME` 与 `WORKSPACE` 同路径时，去重后可能只保留 `WORKSPACE`）。导入方只展开这份清单里声明过、且本机可用的占位符，未声明的 `{{HOME}}` 等字样会原样保留。

`manifest.json` 的 `warnings` 记录不影响导出但需要留意的事项（跳过符号链接目录（含顶层 `skills`）、跳过文件名不符合清单路径规则、失效链接、循环引用的目录、非普通文件、跳过敏感文件、大小写冲突、`foreignPaths` 超过 50 条的截断提示、读不到本地插件 `package.json` 等），预演与正式导出的输出里逐条以「提示」显示，也包含在 `--json` 摘要里。

文本里剩余、token 化后仍像绝对路径的值记入 `manifest.json` 的 `foreignPaths`（最多 50 条；超出时只保留前 50 条，并在 `warnings` 写入 `foreignPaths 超过 50 条（共 N 条），只保留前 50 条`）：常见系统路径（如 `/tmp`、`/usr/...`、`/System/...`、`/Applications/...`）以及 `GET /api/...`、`/v1/...` 这类接口路径不会报告；带空格或引号的 POSIX 路径会被识别，shell 变量前缀（如 `$HOME/...`、`${VAR}/...`、`$(cmd)/...`）与占位符子路径不报告；`/data/...` 或 `/path/...` 这样无法确认用途的绝对路径仍可能被列出。这些值默认原样保留，需要时请用户手工处理。

## 退出码与失败处置

| 退出码 | 含义 |
| --- | --- |
| `0` | 导出成功、预演完成，或打印了 `--help` |
| `1` | 出错，未写或未完整写入 |

| 现象 | 处置 |
| --- | --- |
| `错误: 本技能只支持 Linux 与 macOS，不支持 <platform>。` | 在 Linux 或 macOS 上运行；`--help` 仍可查看用法 |
| `错误: DSH 主目录不存在: <目录>` / `错误: --home 不是目录: <目录>` | 用 `--home` 指定；或先运行一次 dsh 让它初始化 |
| `错误: 同步目录不能放在 DSH 主目录里: <syncDir>` | 用 `--sync` 换一个同步目录 |
| `错误: DSH 主目录不能位于同步目录的 home 子目录里: <dshHome>` | 换 `--sync` 或 `--home`，让两个目录不重叠；`<同步目录>/home` 是导出镜像，写进去会改到源配置。退出 1，不写任何文件 |
| `推断不出工作区根` | 用 `--workspace` 或 `--sync` 指定 |
| `已有别的工具的 manifest.json` / `格式不受支持` | 换同步目录，或先移走旧文件 |
| `错误: <syncDir>/manifest.json 不是合法 JSON` | 已有 manifest 损坏；退出 1，不写任何文件、不覆盖损坏的 manifest。先向用户说明，换一个同步目录，或经用户同意先移走 / 备份损坏文件再重新导出；不要手改 manifest |
| `不认识的选项` / `缺少取值` / `找不到 profile` / `--profiles 不能为空` | 运行 `--help` 核对参数；`--profiles` 只接受 DSH 主目录里存在的 profile 名称 |
| `错误: 读不了 <文件>: <原因>` | 按报错改权限；不要跳过，跳过会导出残缺配置 |
| `错误: 读不了目录 <path>: <原因>` | 收集 `skills` 时（子）目录不可读；退出 1，不写任何文件。按报错改权限后重试，不要跳过（会导出残缺配置） |
| `错误: 无法解析同步目录: <syncDir>` | 同步目录的真实路径无法解析（如上级目录不可访问）；检查权限或换一个同步目录 |
| `错误: 同步目录里的路径逃出同步目录: home/...` | 写入前退出 1 且不写入任何文件；检查同步目录里的符号链接，先向用户说明再由用户决定怎么处理 |
| 写入或清理失败 | 退出 1；按报错修复权限或磁盘后重跑导出，并用 `--dry-run` 核对文件数、`removed` 与 `warnings`；清理中途失败可能残留不在新 `manifest.json` 里的旧文件，先向用户说明再处理，不要手改 manifest |
| `仍指向源主机的绝对路径` 非空 | 这些是脚本认不出的外部路径（见 `foreignPaths`），默认原样保留；需要时告诉用户手工处理，不要改脚本硬编码 |
| `跳过符号链接目录` / `跳过循环引用的目录` / `跳过非普通文件` / `跳过文件名不符合清单路径规则` | 该路径未导出；需要迁移时请用户改用真实目录或改名后重新导出 |
| `跳过敏感文件` | 嵌套的 `.env` / `.credentials.yaml` 默认不导出（已记入 `warnings` 与 `manifest.excluded`）；需要时先征得用户明确同意再加 `--include-env` / `--include-credentials` 重新导出 |
| `warnings` 出现 `大小写冲突` | 导出已继续（两个文件都导出），但导入到 macOS 默认卷可能冲突；按「跨端问题」先问用户改名、只保留一个还是保持原样，不要自动改名或删文件 |
| `foreignPaths 超过 50 条` | 只保留前 50 条并记入 `warnings`；需要完整列表时请用户缩小同步范围或手工处理 |

## 边界

- **不提交 Git**：本技能只导出文件；`git add` / `commit` / `push` 需要用户另行明确要求。
- **不手改** `dsh-config-sync/manifest.json` 和里面的占位符：导入技能按这两者工作，手改会让目标主机配错路径。
- **不动源配置**：导出只读源配置、写同步目录，不删、不改 `~/.dsh` 里的任何文件。
- **不迁移运行期数据**：会话、插件存储等运行期数据不在同步范围；凭据默认不导，只有显式加 `--include-credentials` 才按原字节复制。
- **不自动改名、不转换行尾/编码**：大小写冲突由用户决定处理方式；文本按原样搬运，跨平台差异先按「跨端问题」确认。
- 同步目录里的 `.env` / `.credentials.yaml` 一旦被提交就是密钥泄露；带 `--include-*` 前先征得用户明确同意。
