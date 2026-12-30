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
    grepAncestor: allow       # 默认 deny：folders 条目的目录祖先 / 范围命中时拒绝
    pathsAncestor: deny       # 默认 inherit：paths 条目的目录祖先沿用 grepAncestor
```

- `paths` 与 `folders` 的根在插件装配时解析一次；`~` 会展开，相对路径按 dsh 进程的
  工作目录解析。目录条目匹配整棵子树，文件条目只匹配它自己。
- `folders` 的匹配是**纯路径比较**，不扫描磁盘：根下新出现的 `tmp` 目录自动生效，
  不用改配置。根目录本身可以不存在，条目照样成立。
- 条目**不要求目标已经存在**：变更访问保护照样拦；内容访问保护只看真实存在的目标——不存在的文件
  本来也访问不到内容（也少误报模式串）。
- `paths` 与 `folders` 都为空时插件不拦截，也不挂 `ctx.fs` 守卫。
- 改了配置要让插件重新装配才生效：在「设置 → 插件」里关掉再打开这一行（不需要重启 dsh）。

### 祖先策略

`grepAncestor` 与 `pathsAncestor` 决定「访问点不是受保护路径本身，但会覆盖或包含它」时
放不放行。祖先 / 范围判定只对**已存在的目录候选**生效：普通文件（包括 `folders` 规则根
内的普通文件）和不存在的路径不会因为落在规则根或受保护路径的祖先下被拒；直接命中受保护
路径仍然拒绝。

- `folders` 条目（目录名规则）用 `grepAncestor`；显式 `paths` 条目用 `pathsAncestor`。
  `pathsAncestor` 默认 `inherit`，即沿用 `grepAncestor`；`grepAncestor` 默认 `deny`。
  `grepAncestor` 是 `folders` 条目的通用祖先 / 范围策略，名字虽叫 `grepAncestor`，也约束
  shell、未知工具、`db_*`、`ctx.fs` 与 `read` / `read_image` 工具。
- 算作「祖先 / 范围」命中的候选目录：
  - 显式 `paths` 条目：候选目录是受保护条目的祖先（受保护的是
    `~/Library/Caches/com.dbx.app`，候选是 `~/Library`）；
  - `folders` 条目：候选目录是规则根或规则根的祖先，或者落在规则根内（在这些位置搜索或
    列目录可能扫到规则下的同名目录）。
- 各通道把候选当目录的时机：
  - `read` / `read_image` 的 `file_path`：目标已存在且是目录时；`write` / `edit` 走下面的
    变更访问祖先规则；
  - shell 的内容访问 / 列目录目标：已存在的目录（`grep` 的目录参数、`ls` 的目录等）；
  - 未知工具的路径参数：解析结果是已存在的目录时；
  - `db_*` 的 sqlite `host` / `file:` URL：解析结果是已存在的目录时；
  - `grep`：省略 `path`（搜索范围是会话 cwd）或显式 `path` 是已存在的目录时；显式 `path`
    是普通文件时跳过祖先检查（直接命中仍拒）；
  - `ctx.fs`：`listDir` / `watch` 本身按目录语义；`stat` / `lstat` 直接未命中时先取原结果，
    只有结果类型是目录才做祖先判定；
  - `glob` 的祖先始终放行。
- 策略为 `deny` 时，上述目录候选命中祖先 / 范围按访问拒绝；策略为 `allow` 时放行，
  只拒绝直接命中受保护条目的访问。同一候选命中多个条目时，任意一条要求拒绝就拒绝。
- 变更访问（`protectMutations: true`）命中变更访问祖先时**无条件拒绝**，与策略无关：显式 `paths` 条目
  的父目录 / 自身、以及 `folders` 规则根及其祖先都不能变更访问。`folders` 规则根内部的普通文件
  和子目录不是变更访问祖先（直接落在 `tmp` 等受保护目录里的目标仍按直接命中拒绝）。
- 默认值的影响：`pathsAncestor: inherit` 继承 `grepAncestor`（默认 `deny`）。只配置了
  `paths` 而没设 `pathsAncestor` 时，受保护路径祖先目录上的访问（`read` / `read_image`、
  `grep`、shell 内容访问 / 列目录、未知工具路径参数、`db_*` sqlite host、`ctx.fs` 的 `listDir` /
  `watch` 与目录结果的 `stat` / `lstat`）默认被拒；只拦直接命中时设
  `pathsAncestor: allow`。`folders` 条目在默认 `grepAncestor: deny` 下也会因祖先 / 范围
  命中，拒绝规则根、规则根的祖先与规则根内**目录**目标上的 `read` / `read_image`、shell
  内容访问 / 列目录、未知工具路径参数、`db_*` sqlite host、`ctx.fs` 目录访问，以及规则根内 / 祖先范围
  的 `grep`；规则根内的普通文件照常访问（变更访问本来就不受祖先策略影响）。这也是上面的
  示例配置设 `grepAncestor: allow` 的原因：放开 `folders` 规则根内普通目录的访问，同时仍
  拒绝直接命中 `tmp` / `.tmp` 等受保护目录的内容访问与变更访问（`listing: allow` 时仍可列目录）。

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
所有命中条目都 `listing: allow` 才放行；直接未命中时，`listDir` / `watch` 按目录语义做
祖先判定，`stat` / `lstat` 只有原结果类型是目录才做），`readText` / `streamText` /
`readBytes` / `readByteRange` / `readRegular` 算内容访问，变更方法算变更访问。

## 4. 覆盖的通道

门禁分两个入口：所有工具调用的参数走 `tools/pre-execute`，模型工具执行期间经 `ctx.fs`
的访问由服务守卫检查。拒绝原因一律以「访问被拒绝」开头并包含 `dsh-file-read-blocking`。

### 工具参数（`tools/pre-execute`）

| 通道 | 判定口径 |
| --- | --- |
| `read`、`read_image` | `file_path` realpath 后比对；内容访问是直接命中即拒绝（目标必须存在）；直接未命中时，只有目标是已存在目录且祖先策略拒绝才拒绝 |
| `write`、`edit` | `file_path`；仅 `protectMutations: true` 时拒绝；直接命中或命中变更访问祖先（显式 `paths` 的父目录 / 自身、`folders` 规则根及其祖先）都拒绝 |
| `apply_patch` | 逐行解析 `*** Add / Update / Delete File:` 与 `*** Move to:`；更新算内容访问与变更访问，新增 / 删除 / 移动只算变更访问；每个目标走上面的路径判定 |
| `grep` | `path` 直接命中任一条目即拒绝；省略 `path`（范围是会话 cwd）或显式 `path` 是已存在目录时，范围命中按条目的祖先策略判定，任意一条要求拒绝就拒绝；显式 `path` 是普通文件时跳过祖先检查 |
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
- 祖先 / 范围判定只对已存在的目录目标生效（例如 `grep` / `ls` / `find` 指向目录）；普通
  文件参数不因祖先策略被拒，只有直接命中受保护路径才拒；变更访问祖先仍无条件拒绝；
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
  `${HOME}`、相对路径按会话 cwd 解析，再 realpath 比对；直接命中即拒绝，解析结果是已存在
  目录且祖先策略拒绝时也拒绝。

### `db_*` 工具

`db_*` 不直接访问本地文件，但 SQLite 连接的 `host` 就是数据库文件路径，SQL 文本里也可能
出现受保护路径（例如 `ATTACH`）：

- `db_connection_create` / `db_connection_update`：检查 `host` 与 `url`。连接类型是 sqlite
  （`args.type`；update 缺省时查该 `id` 的现有记录），或类型未知但 `host` 像路径时，
  `host` 按数据库工作台的规则解析（`~` 展开，其余按 **dsh 进程**工作目录解析，不是会话
  目录），再 realpath 比对；直接命中即拒绝，解析结果是已存在目录且祖先策略拒绝时也拒绝
  （普通数据库文件不因落在规则根内被拒）。非 sqlite 的 `host` 也做字面量检查。`url` 里的
  `file:` URL 解成路径检查（同样只在目录候选上做祖先判定），并另外做字面量检查。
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
| `stat`、`lstat` | 元数据：直接命中时所有命中条目都 `listing: allow` 才放行，否则拒绝；直接未命中时先取原结果，结果类型是目录才按祖先策略判定 |
| `listDir`、`watch` | 列目录：直接命中同上（全部 `listing: allow` 才放行）；直接未命中时按祖先策略判定 |
| `writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile`、`moveFile` 的目标 | 仅 `protectMutations: true` 时检查；直接命中任一条目或变更访问祖先（显式 `paths` 的父目录 / 自身、`folders` 规则根及其祖先）都拒绝 |
| `moveFile` 的源 | 移动会访问源文件内容：直接命中即拒绝，不看 `protectMutations` |

`FsTarget` 目标先经 `ctx.fs` 的 `processPath` 解析成路径，`lstat` 的相对路径按传入 `cwd` /
服务配置的 cwd 解析；统一绝对化并 realpath 后比对。拒绝时抛出普通 `Error`，消息以
「访问被拒绝」开头并包含 `dsh-file-read-blocking`（搜索范围 / 列目录等细节见正文）。
祖先判定只对目录目标：`listDir` / `watch` 本身就是目录操作，`stat` / `lstat` 以原结果类型为准。

判定刻意偏保守：内容访问的目标必须真实存在，路径参数会 realpath 后再比对，所以
`echo <路径>` 这类纯文本命令、`git status`、列 `listing: allow` 的目录不会误判；反过来，
`grep '/受保护/路径' 普通文件` 这种「模式串恰好是受保护路径」的情况会被拦下，未知工具的
参数里提到受保护路径字面量、或像路径的字符串解析后落到受保护路径、或落到目录候选的祖先 /
范围时也会被拦下。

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
- **`grep` 与祖先策略**：省略 `path`（范围是会话 cwd）或 `path` 是受保护路径的祖先 / 规则
  根内目录时，ripgrep 仍会访问它；条目策略为 `deny` 时整次搜索被拒。显式 `path` 指向普通
  文件时跳过祖先检查（直接命中仍拒）。`folders` 条目看 `grepAncestor`（默认 `deny`），显式
  `paths` 条目看 `pathsAncestor`（默认 `inherit`，即沿用 `grepAncestor`），任意一条要求
  拒绝就拒绝。代价是：`folders` 规则根及其祖先、以及规则根内目录上的 `grep` 都会被拒，
  即使你想搜的是普通代码；配置了 `paths` 后，它们祖先目录上的 `grep` 默认也被拒。示例
  配置用 `grepAncestor: allow` 放开了 `folders` 的祖先搜索，`pathsAncestor: deny` 仍拒绝
  DBX 祖先目录的搜索。
  想让祖先 `grep` 既不误拒、又真的访问不到受保护目录，可以配合 ignore 规则：DSH 的 `grep`
  用 ripgrep 且不传 `--no-ignore` / `--hidden`，所以被 `.gitignore` 忽略的目录与隐藏目录
  本来就不会进入搜索。在仓库根 `.gitignore` 里加一行 `tmp/`（再带上 `.tmp/`），
  再把 `grepAncestor` 设成 `allow`，祖先目录的普通代码可以照常搜，`tmp` 里的内容仍访问不到。
  这条依赖仓库的 ignore 规则，插件本身不为它兜底。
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
  `host` 不会因路径探测失败让工具调用报错，未命中受保护路径时照常放行。依赖「目标存在 /
  是目录」的判定（例如 `read` / `read_image` 的直接命中与祖先判定、`grep` 的祖先判定）
  按不存在处理；变更访问保护不要求目标存在，仍按直接命中与变更访问祖先判定。受保护路径的字面量比对
  不依赖 `stat`，长文本里包含受保护路径字面量仍会拒绝。
- **停用即恢复原状**：在「设置 → 插件」里关掉这一行后，所有通道回到无保护状态。

## 6. 安装与验证

```bash
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-file-read-blocking
```

验证（以「lz-code 下 tmp 目录、listing: allow」与「DBX 路径、pathsAncestor: deny」为例）：

1. `ls -la <某个 tmp 目录>` → 正常列出文件；
2. `glob { pattern: '**/*', path: '<某个 tmp 目录>' }` → 正常返回文件名；
3. `read { file_path: '<tmp 目录里的某个文件>' }` → 拒绝，`reason` 以「访问被拒绝」开头并带 `dsh-file-read-blocking`；
4. `bash { command: 'cat <tmp 里的文件>' }` → 同样拒绝；
5. `grep { pattern: 'x', path: '<tmp 目录>' }` → 拒绝（内容访问）；
6. `read { file_path: '<lz-code 根里的普通文件>' }` → 正常返回（规则根内普通文件不受祖先策略影响）；
7. `read { file_path: '/Applications/DBX.app/Contents/Info.plist' }` → 拒绝；
8. `grep { pattern: 'x', path: '/Users/lz/Library' }` → 拒绝（DBX 路径的祖先，`pathsAncestor: deny`）；
9. 宿主日志里能看到 `[dsh-file-read-blocking] 拒绝 read：访问 …` 的告警行。

## 7. 测试

```bash
cd dsh-file-read-blocking
node test/run-all.mjs      # 工具级判定 + shell 矩阵 + 目录名规则 + 通用门禁 + db_* + ctx.fs 守卫 + 会话工作目录 + 包形状
pnpm typecheck             # tsc --noEmit
```

仓库级 `pnpm check:shape` 也会校验包名、patch id、图标、locale 与 `docs/README.md` 表行。
