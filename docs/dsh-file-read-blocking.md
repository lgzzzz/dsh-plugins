# 文件访问拦截

> **概述**：本插件在工具进入执行前检查参数，并在模型工具执行期间守卫 `ctx.fs` 服务，
> 让 DSH 访问不到、列不出受保护路径。判定一律走 realpath，所以相对路径、`../`、
> 符号链接、file URL 与百分号编码形式都落到同一个位置。门禁覆盖所有工具：文件、搜索、
> shell 与 `run_code` 有专门的解析，`db_*` 单独检查连接与 SQL，未知或以后新增的工具按
> 常规路径与命令参数自动检查；`ctx.fs` 守卫只拦模型工具执行链上的调用，UI 与宿主自身
> 不受影响。
>
> 除了按路径保护（`paths`），还支持**目录名规则**（`folders`）：某个仓库下任意层级的
> `tmp` 目录自动受保护，并且可以只拦内容访问、放开目录结构 —— 你可以 `ls` 看有哪些文件，
> 但访问不到文件内容。

-----

## 1. 为什么需要一个插件

DSH 的文件沙箱只约束**修改类操作**：`read-only` 只拒绝修改，`workspace-write` 只把修改限制在工作区，
内容访问在两种模式下都不受限；审批（`approval`）按工具调用问，没有路径粒度；`ToolRestriction`
的 allow / deny 也只到工具名。所以「不让模型碰某个文件」需要自己在工具调用进入执行之前拦。

拦截分两处。`tools/pre-execute` 是共享流水线里所有工具调用的必经前置门禁：返回 `deny`
后工具主体根本不执行，模型拿到的失败结果里，原因以「访问被拒绝」开头。`ctx.fs` 是宿主提供给工具的文件
服务，模型工具执行期间插件会包住它的访问与列目录方法，命中直接抛错。前者不需要工具配合，
但只能看到参数里出现的路径和命令；后者兜住经过 `ctx.fs` 的访问。工具执行之外（UI、宿主
与其它插件的直接调用）不经过守卫。

## 2. 配置

```yaml
- id: dsh-file-read-blocking
  name: dsh-file-read-blocking
  config:
    # 精确路径：文件或目录（目录匹配整棵子树）。
    paths:
      - /Applications/DBX.app
      - '/Users/lz/Library/Application Support/com.dbx.app'
      - /Users/lz/Library/Caches/com.dbx.app
      - /Users/lz/Library/WebKit/com.dbx.app
      - /Users/lz/Library/Logs/com.dbx.app
      - /Users/lz/Library/Preferences/com.dbx.app.plist
    # 目录名规则：root 下任意层级叫这些名字的目录都受保护（不要求现在存在）。
    folders:
      - root: /Users/lz/IdeaProjects/lz-code
        names: [tmp, .tmp]
        listing: allow        # allow = 目录结构可列，只拦内容访问；deny（默认）= 整棵不可访问
      - root: /Users/lz/dsh-plugins
        names: [dbx]
        listing: deny
    protectMutations: true    # 默认 true：连变更访问（新建 / 修改 / 删除）也拒绝
```

- `paths` 与 `folders` 的根在插件装配时解析一次；`~` 会展开，相对路径按 dsh 进程的
  工作目录解析。目录条目匹配整棵子树，文件条目只匹配它自己。
- `folders` 的匹配是**纯路径比较**，不扫描磁盘：根下新出现的 `tmp` 目录自动生效，
  不用改配置。根目录本身可以不存在，条目照样成立。
- 条目**不要求目标已经存在**：变更访问保护照样拦；内容访问保护只看真实存在的目标——不存在的文件
  本来也访问不到内容（也少误报模式串）。
- `paths` 与 `folders` 都为空时插件不拦截，也不挂 `ctx.fs` 守卫。
- 改了配置要让插件重新装配才生效：在「设置 → 插件」里关掉再打开这一行（不需要重启 dsh）。

### 只拒绝直接命中的受保护路径

匹配只看目标本身是否落在受保护路径上：`paths` 的文件条目只匹配该文件，目录条目与
`folders` 规则命中的同名目录匹配其自身和整棵子树。祖先目录、搜索范围与其它无关路径
不参与判定。

- 显式 `paths` 条目：候选路径 realpath 后等于受保护文件，或位于受保护目录之下，即拒绝。
- `folders` 条目：候选路径位于规则根下，且从规则根到候选路径的相对路径中任意一段等于
  `names` 里的目录名（例如 `tmp` / `.tmp`），该目录自身与子树即受保护。规则根自身以及
  规则根内的其它目录 / 普通文件不命中。
- 同一候选直接命中多个条目时，任意一条要求拒绝就拒绝（例如 `listing: deny` 的条目覆盖了
  `listing: allow` 的条目）。
- 内容访问（`read` / `read_image`、shell 内容访问、`grep`）要求目标真实存在；变更访问
  （`protectMutations: true`）不要求目标存在，新建 / 修改 / 删除命中受保护路径也拒绝。
- 不检查祖先或范围：列目录、读取、搜索、删改受保护路径的父目录，读取 / 修改规则根里的
  普通文件，或在包含受保护目录的仓库里 `grep`，都按目标本身是否受保护决定。删除或改写祖先
  目录会间接波及受保护内容，插件不拦这类操作；需要这层保护时依赖系统权限。
- `grep` 省略 `path` 时以会话 cwd 作为搜索范围；cwd 本身命中受保护路径（例如位于受保护
  目录内）才按直接命中拒绝。范围是祖先目录时放行，ripgrep 仍可能遍历到受保护目录。

## 3. 两种保护强度

`paths` 里的目录条目与默认的 `folders` 条目整棵不可访问；`folders[].listing: allow` 的条目
只拦内容访问，可以看目录结构。

| 强度 | 配置 | 效果 |
| --- | --- | --- |
| 整棵不可访问 | 默认（`listing: deny`，或 `paths` 里的目录） | 列目录、看文件名、内容访问与变更访问全部拒绝 |
| 只拦内容访问 | `folders[].listing: allow` | `ls` / `find` / `tree` / `stat` / `glob` 能看到有哪些文件；`read` / `cat` / `grep` / 解包 / 复制 / 变更访问全部拒绝 |

「只拦内容访问」的分界：

| 操作 | 只拦内容访问模式下 | 整棵不可访问模式下 |
| --- | --- | --- |
| `ls`、`tree`、`du`、`stat` | 放行 | 拒绝 |
| `glob` 工具、`find`（不带 `-exec` / `-delete`） | 放行 | 拒绝 |
| `read`、`read_image`、`cat`、`head`、`sed`、`base64`、`tar`、`grep`、`rg` | 拒绝 | 拒绝 |
| `find -exec` / `find -ok`（会执行别的命令） | 拒绝 | 拒绝 |
| `write`、`edit`、`apply_patch`、`cp` 到里面、`rm` | 拒绝（`protectMutations: true`） | 拒绝 |

`ctx.fs` 服务按同一口径判定：`stat` / `lstat` / `listDir` / `watch` 算列目录（直接命中时
所有命中条目都 `listing: allow` 才放行），`readText` / `streamText` /
`readBytes` / `readByteRange` / `readRegular` 算内容访问，变更方法算变更访问。

## 4. 覆盖的通道

门禁分两个入口：所有工具调用的参数走 `tools/pre-execute`，模型工具执行期间经 `ctx.fs`
的访问由服务守卫检查。拒绝原因一律以「访问被拒绝」开头并包含 `dsh-file-read-blocking`。

### 工具参数（`tools/pre-execute`）

| 通道 | 判定口径 |
| --- | --- |
| `read`、`read_image` | `file_path` realpath 后比对；内容访问是直接命中即拒绝（目标必须存在） |
| `write`、`edit` | `file_path`；仅 `protectMutations: true` 时检查；直接命中受保护路径才拒绝 |
| `apply_patch` | 逐行解析 `*** Add / Update / Delete File:` 与 `*** Move to:`；更新算内容访问与变更访问，新增 / 删除 / 移动只算变更访问；每个目标走上面的路径判定 |
| `grep` | `path` 直接命中任一条目即拒绝；省略 `path` 时按会话 cwd 判定，cwd 位于受保护路径内才拒绝 |
| `glob` | 只返回文件名：直接命中时所有命中条目都是 `listing: allow` 才放行；祖先目录始终放行 |
| `bash`、`terminal_send` | 整条命令解析（见下）；`terminal_send` 看 `text`，无论 `submit` 真假 |
| `run_code` | 程序文本里出现受保护路径的字面形式（含 file URL 与百分号编码）即拒绝；程序里再调 `read` 等工具时，子调用同样走本门禁 |
| `db_*` | 见下「`db_*` 工具」一节 |
| 其它（未知 / 未来 / 插件 / MCP 工具） | 递归遍历参数，见下「通用参数门禁」一节 |

### shell 命令解析

`bash`、`terminal_send` 与未知工具的 `command` / `cmd` / `shell` / `script` 字段共用同一套
解析，覆盖的形式：

- 内容访问类命令（`cat`、`head`、`sed`、`awk`、`base64`、`tar`、`cp`、`rg`、`git` …）的每个路径参数；
- 列目录类命令（`ls`、`find`、`tree`、`stat`、`du` …）按「只拦内容访问」的规则放行或拒绝；
- 只有直接命中受保护路径才拒绝：祖先目录、规则根及其父目录与普通文件参数都放行；变更
  访问同样只拦直接命中；
- 命令本身是路径形态（绝对路径、含 `/`、以 `~` / `.` / `..` 开头）时，按会话 cwd 解析后
  先检查该路径，受保护路径下的可执行文件或脚本直接拒绝；裸命令名（`cat`、`bash`）不按
  cwd 解析；
- `.` / `source` 的脚本、`bash` / `sh` / `zsh` 调用的脚本、解释器（`python` / `node` …）的
  脚本参数：先把脚本路径本身按内容访问检查，命中直接拒绝（即使脚本内容为空或访问不到），再扫描
  脚本内容；
- `<` 输入重定向、`if=`（`dd`）、通配符展开；
- `cd dir && cat x`：按 `cd` 之后的目录解析相对路径；
- `sudo cat`、`timeout 5 cat`、`env cat`、`nice -n 10 cat`、`xargs cat` 这类包装；
- `sh -c '…'`、`eval '…'`、`. script`、`bash script.sh`：递归解析；
- `$(…)`、反引号、`<(...)`：内层命令单独递归；
- `printf 'cat %s' /x | sh`：按生产者实际输出的文本判定；
- `f=/x; cat "$f"`：同一段命令里的变量赋值会被展开；
- 变更访问语义单独区分：`>` / `>>`、`tee`、`mkdir`、`rm`、`chmod`、`sed -i`（仅 `protectMutations`）。

### 通用参数门禁（未知 / 未来 / 插件 / MCP 工具）

不在已知分支里、也不以 `db_` 开头的工具都走通用检查，新加的工具只要有常规路径或命令参数
就自动受保护：

- 递归遍历参数的对象与数组（有深度与节点数上限），嵌套参数同样检查；对象键名里出现受保护
  路径的字面量也拒绝。
- 键名（`toLowerCase` 后）为 `command` / `cmd` / `shell` / `script` 的字符串值交给 shell 解析（与
  `bash` 同一套规则），命中转成拒绝；这些字段不另做路径字面量扫描。
- 其它字符串先做字面量检查：绝对路径、`~/`、`$HOME`、真实路径、`file://` URL 与百分号编码
  形式都算命中。
- 字符串或键名像路径时（键名是 `path` / `file` / `dir` / `cwd` / `workdir` / `root` /
  `target` / `source` / `destination` / `from` / `to` / `folder` / `location` 等，或字符串
  以 `~` / `.` / `/` 开头、含 `/`、带盘符；非 `file:` 的 `http(s)://` 等 URL 除外），按文件
  路径解析：`file:` URL 转文件路径、百分号解码（失败忽略）、展开 `~` 与开头的 `$HOME` /
  `${HOME}`、相对路径按会话 cwd 解析，再 realpath 比对；直接命中受保护路径才拒绝。

### `db_*` 工具

`db_*` 不直接访问本地文件，但 SQLite 连接的 `host` 就是数据库文件路径，SQL 文本里也可能
出现受保护路径（例如 `ATTACH`）：

- `db_connection_create` / `db_connection_update`：检查 `host` 与 `url`。连接类型是 sqlite
  （`args.type`；update 缺省时查该 `id` 的现有记录），或类型未知但 `host` 像路径时，
  `host` 按数据库工作台的规则解析（`~` 展开，其余按 **dsh 进程**工作目录解析，不是会话
  目录），再 realpath 比对；直接命中受保护路径才拒绝（普通数据库文件不因落在规则根内
  被拒）。非 sqlite 的 `host` 也做字面量检查。`url` 里的 `file:` URL 解成路径检查，并另外
  做字面量检查。
- 任意 `db_*`：递归查找键名为 `sql`（`toLowerCase` 后等于 `sql`）的字符串做字面量检查，命中即拒绝。
- 带 `id` 打开 / 访问连接的工具（`db_connection_test`、`db_list_databases`、
  `db_list_tables`、`db_describe_table`、`db_schema_context`、`db_query`、`db_execute`、
  `db_mongo_write`、`db_redis_scan`、`db_redis_get`、`db_redis_command`）：访问
  `$DSH_HOME/state/db-connections/connections.json`（`DSH_HOME` 为空时用 `~/.dsh`）里该
  `id` 的记录；若记录是 sqlite 且 `host` 是字符串，按上面的规则解析并比对，命中即拒绝。
  状态文件缺失、解析失败或结构异常时跳过这一步；不打印密码等敏感字段。

### `ctx.fs` 服务守卫

插件装配时包装 `ctx.fs` 的访问与列目录方法，只在模型工具执行期间检查（`tools/execute`
标记带来会话 cwd）。工具执行之外——界面、宿主自身、其它插件直接调用 `ctx.fs`——全部原样
放行。没有配置受保护路径时不挂载；服务被替换时重新挂载。

| 方法 | 判定口径 |
| --- | --- |
| `readText`、`streamText`、`readBytes`、`readByteRange`、`readRegular`（存在才包） | 内容访问：任一直接命中即拒绝 |
| `stat`、`lstat` | 元数据：直接命中时所有命中条目都 `listing: allow` 才放行，否则拒绝 |
| `listDir`、`watch` | 列目录：直接命中同上（全部 `listing: allow` 才放行） |
| `writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile`、`moveFile` 的目标 | 仅 `protectMutations: true` 时检查；直接命中任一条目即拒绝 |
| `moveFile` 的源 | 移动会访问源文件内容：直接命中即拒绝，不看 `protectMutations` |

`FsTarget` 目标先经 `ctx.fs` 的 `processPath` 解析成路径，`lstat` 的相对路径按传入 `cwd` /
服务配置的 cwd 解析；统一绝对化并 realpath 后比对。拒绝时抛出普通 `Error`，消息以
「访问被拒绝」开头并包含 `dsh-file-read-blocking`。

内容访问的目标必须真实存在，路径参数会 realpath 后再比对，所以
`echo <路径>` 这类纯文本命令、`git status`、列 `listing: allow` 的目录不会误判；反过来，
`grep '/受保护/路径' 普通文件` 这种「模式串恰好是受保护路径」的情况会被拦下，未知工具的
参数里提到受保护路径字面量、或像路径的字符串解析后落到受保护路径时也会被拦下。

## 5. 边界

- **不是内核边界**：直接出现在 `run_code` 程序里的动态路径、运行时才拼出的路径与编码
  （Base64、多层编码、先拼接再解码）、动态生成的代码、heredoc 正文都可能绕过；参数里直接
  出现的 `file://` URL 与常见百分号编码会被识别，但覆盖不了所有变体。要硬边界就叠加系统
  权限：`chmod 000` / ACL、把受保护文件移出 dsh 进程可达目录，或用另一个用户跑 dsh。
- **只有两条入口受检**：进入 `tools/pre-execute` 参数、或经 `ctx.fs` 服务在模型工具执行
  期间发起的访问才会被检查。工具 / 插件 / 宿主用 `node:fs` 直接访问、路径既不在参数里也不
  经过 `ctx.fs` 的，插件看不到；模型工具执行之外的 `ctx.fs` 调用（UI、宿主）也不检查。
  未知工具的路径如果藏在不像路径的键名里、或运行时才拼出来，同样可能漏过。
- **DBX MCP bridge 端口**：DBX 通过 MCP bridge 端口提供的能力不在路径门禁内；经这类工具
  访问时只有参数里出现的路径和命令会被检查，端口与服务自身的鉴权由 DBX 负责。
- **非文件通道**：macOS Keychain（`security` 等）、网络、环境变量与进程内状态不是文件路径
  访问，不在本插件范围内。
- **`grep` 的搜索范围**：只有 `path`（省略时为会话 cwd）本身命中受保护路径才拒绝整次
  搜索；范围是祖先目录时放行，ripgrep 仍可能遍历到范围内的受保护目录并读取其中内容。
  要避免这一点，把 `path` 收窄到不含受保护目录的位置，或配合仓库的 ignore 规则：DSH 的
  `grep` 用 ripgrep 且不传 `--no-ignore` / `--hidden`，被 `.gitignore` 忽略的目录与隐藏
  目录本来就不会进入搜索（例如在仓库根 `.gitignore` 里写 `tmp/`、`.tmp/`）。插件本身不为
  范围搜索兜底。
- **文件名不是内容**：`listing: allow` 的目录里，文件名与目录结构对模型可见（这正是它的用途）；
  `glob` 扫祖先目录也不会被拦。
- **`terminal_send` 只看模型发过去的文本**：你自己在终端里敲的命令、以及终端里已经存在的
  输出，不在本插件范围内。
- **会话历史**：`session_search` / `session_event_read` 查的是历史消息，不是文件；如果
  受保护内容曾经进过会话，本插件不负责擦除。
- **超长或不可访问的路径**：判定候选路径时取元数据的 `stat` 是安全探测——路径过长
  （ENAMETOOLONG）、无权限（EACCES）、符号链接成环（ELOOP）等错误一律按「目标不存在」
  处理，不会让 `tools/pre-execute` 因此抛错。长文本参数（`message`、`description`、
  `prompt` 等，含 `/` 时同样按路径解析）、长 shell 参数、长 `file_path` 与长 sqlite
  `host` 不会因路径探测失败让工具调用报错，未命中受保护路径时照常放行。依赖「目标存在」
  的内容访问判定（例如 `read` / `read_image` 的直接命中）按不存在处理；变更访问保护不
  要求目标存在，仍按直接命中判定。受保护路径的字面量比对不依赖 `stat`，长文本里包含
  受保护路径字面量仍会拒绝。
- **停用即恢复原状**：在「设置 → 插件」里关掉这一行后，所有通道回到无保护状态。

## 6. 安装与验证

```bash
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-file-read-blocking
```

验证（以「lz-code 下 tmp 目录、listing: allow」与「DBX 路径」为例）：

1. `ls -la <某个 tmp 目录>` → 正常列出文件；
2. `glob { pattern: '**/*', path: '<某个 tmp 目录>' }` → 正常返回文件名；
3. `read { file_path: '<tmp 目录里的某个文件>' }` → 拒绝，`reason` 以「访问被拒绝」开头并带 `dsh-file-read-blocking`；
4. `bash { command: 'cat <tmp 里的文件>' }` → 同样拒绝；
5. `grep { pattern: 'x', path: '<tmp 目录>' }` → 拒绝（内容访问）；
6. `read { file_path: '<lz-code 根里的普通文件>' }` → 正常返回（规则根内普通文件不受影响）；
7. `read { file_path: '/Applications/DBX.app/Contents/Info.plist' }` → 拒绝；
8. `bash { command: 'ls /Applications' }` → 正常返回（祖先目录不拒绝）；
9. 宿主日志里能看到 `[dsh-file-read-blocking] 拒绝 read：访问 …` 的告警行。

## 7. 测试

```bash
cd dsh-file-read-blocking
node test/run-all.mjs      # 工具级判定 + shell 矩阵 + 目录名规则 + 通用门禁 + db_* + ctx.fs 守卫 + 会话工作目录 + 包形状
pnpm typecheck             # tsc --noEmit
```

仓库级 `pnpm check:shape` 也会校验包名、patch id、图标、locale 与 `docs/README.md` 表行。
