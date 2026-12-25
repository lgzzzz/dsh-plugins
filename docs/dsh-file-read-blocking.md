# 文件读取拦截

> **概述**：本插件在 `tools/pre-execute` 上拦下会读到受保护路径的工具调用，并直接返回
> `deny`。判定一律走 realpath，所以相对路径、`../`、符号链接、别名写法都落到同一个位置；
> 通道覆盖文件工具、搜索工具、shell 与 `run_code`。
>
> 除了按路径保护（`paths`），还支持**目录名规则**（`folders`）：某个仓库下任意层级的
> `tmp` 目录自动受保护，并且可以只拦文件内容、放开目录结构 —— 你可以 `ls` 看有哪些文件，
> 但读不到文件内容。

-----

## 1. 为什么需要一个插件

DSH 的文件沙箱只约束**写**：`read-only` 只拒绝写入，`workspace-write` 只把写限制在工作区，
读在两种模式下都不受限；审批（`approval`）按工具调用问，没有路径粒度；`ToolRestriction`
的 allow / deny 也只到工具名。所以「不让模型读某个文件」需要自己在工具调用进入执行之前拦。

拦截点选 `tools/pre-execute`，是因为它是共享流水线里所有工具调用的必经前置门禁：
返回 `deny` 后工具主体根本不执行，模型拿到的是一个带原因的失败结果。

## 2. 配置

```yaml
- id: dsh-file-read-blocking
  name: dsh-file-read-blocking
  config:
    # 精确路径：文件或目录（目录匹配整棵子树）。
    paths:
      - '~/secrets/'
      - '/Users/lz/work/app/.env'
    # 目录名规则：root 下任意层级叫这些名字的目录都受保护（不要求现在存在）。
    folders:
      - root: /Users/lz/IdeaProjects/lz-code
        names: [tmp, .tmp]
        listing: allow        # allow = 目录结构可列，只拦文件内容；deny（默认）= 整棵不可读
    protectMutations: true    # 默认 true：连写 / 改 / 删也拒绝
    grepAncestor: deny        # 默认 deny：grep 范围含受保护路径时整次拒绝
```

- `paths` 与 `folders` 的根都在插件装配时解析一次；`~` 会展开，相对路径按 dsh 进程的
  工作目录解析。目录条目匹配整棵子树，文件条目只匹配它自己。
- `folders` 的匹配是**纯路径比较**，不扫描磁盘：根下新出现的 `tmp` 目录自动生效，
  不用改配置。根目录本身可以不存在，条目照样成立。
- 条目**不要求目标已经存在**：写保护照样拦；读保护只看真实存在的目标——不存在的文件
  本来也读不到内容（也少误报模式串）。
- 改了配置要让插件重新装配才生效：在「设置 → 插件」里关掉再打开这一行（不需要重启 dsh）。

## 3. 两种保护强度

| 强度 | 配置 | 效果 |
| --- | --- | --- |
| 整棵不可读 | 默认（`listing: deny`，或 `paths` 里的目录） | 列目录、看文件名、读内容、写全部拒绝 |
| 只拦内容 | `folders[].listing: allow` | `ls` / `find` / `tree` / `stat` / `glob` 能看到有哪些文件；`read` / `cat` / `grep` / 解包 / 复制 / 写全部拒绝 |

「只拦内容」的分界：

| 操作 | 只拦内容模式下 | 整棵不可读模式下 |
| --- | --- | --- |
| `ls`、`tree`、`du`、`stat` | 放行 | 拒绝 |
| `glob` 工具、`find`（不带 `-exec` / `-delete`） | 放行 | 拒绝 |
| `read`、`read_image`、`cat`、`head`、`sed`、`base64`、`tar`、`grep`、`rg` | 拒绝 | 拒绝 |
| `find -exec` / `find -ok`（会执行别的命令） | 拒绝 | 拒绝 |
| `write`、`edit`、`apply_patch`、`cp` 到里面、`rm` | 拒绝（`protectMutations: true`） | 拒绝 |

## 4. 覆盖的通道

| 通道 | 判定口径 |
| --- | --- |
| `read`、`read_image` | `file_path` realpath 后比对（内容是读，命中即拒绝） |
| `write`、`edit` | `file_path`；仅 `protectMutations: true` 时拒绝 |
| `apply_patch` | 逐行解析 `*** Add / Update / Delete File:` 与 `*** Move to:`；更新 / 删除 / 移动算读，新增只算写 |
| `grep` | `path` 命中受保护路径或位于受保护目录内即拒绝；`path` 是它们的祖先时按 `grepAncestor` 处理 |
| `glob` | 只返回文件名：`listing: allow` 的条目放行；其它条目按目录命中判定 |
| `bash` | 整条命令解析：见下 |
| `terminal_send` | 同 `bash`（命令文本在 `text`，无论 `submit` 真假） |
| `run_code` | 程序文本里出现受保护路径的字面写法即拒绝；程序里再调 `read` 等工具时，子调用同样走本门禁 |

shell 解析覆盖的写法：

- 读类命令（`cat`、`head`、`sed`、`awk`、`base64`、`tar`、`cp`、`rg`、`git` …）的每个路径参数；
- 列目录类命令（`ls`、`find`、`tree`、`stat`、`du` …）按「只拦内容」的规则放行或拒绝；
- `<` 输入重定向、`if=`（`dd`）、通配符展开；
- `cd dir && cat x`：按 `cd` 之后的目录解析相对路径；
- `sudo cat`、`timeout 5 cat`、`env cat`、`nice -n 10 cat`、`xargs cat` 这类包装；
- `sh -c '…'`、`eval '…'`、`. script`、`bash script.sh`：递归解析；
- `$(…)`、反引号、`<(...)`：内层命令单独递归；
- `printf 'cat %s' /x | sh`：按生产者实际写出的文本判定；
- `f=/x; cat "$f"`：同一段命令里的变量赋值会被展开；
- 写语义单独区分：`>` / `>>`、`tee`、`mkdir`、`rm`、`chmod`、`sed -i`（仅 `protectMutations`）。

判定刻意偏保守：内容读的目标必须真实存在，路径参数会 realpath 后再比对，所以
`echo <路径>` 这类纯文本命令、`git status`、列 `listing: allow` 的目录不会误判；反过来，
`grep '/受保护/路径' 普通文件` 这种「模式串恰好是受保护路径」的写法会被拦下。

## 5. 边界

- **不是内核边界**：直接写在 `run_code` 程序里、用变量拼出来的路径、动态构造的代码、
  heredoc 正文、编码过的路径都可能绕过。要硬边界就叠加系统权限：`chmod 000` / ACL、
  把文件移出 dsh 进程可达目录，或用另一个用户跑 dsh。
- **`grep` 的祖先搜索**：`path` 是受保护路径的祖先目录时，ripgrep 仍会读到它；默认
  `grepAncestor: deny` 把整次搜索拒掉。代价是：在包含 `tmp` 的那层目录里 `grep` 也会被拒，
  即使你想搜的是同层的普通代码。放宽就写成 `grepAncestor: allow`（这时只拦直接指向
  受保护路径的搜索）。
  想让祖先 `grep` 既不误拒、又真的读不到受保护目录，可以配合 ignore 规则：DSH 的 `grep`
  用 ripgrep 且不传 `--no-ignore` / `--hidden`，所以被 `.gitignore` 忽略的目录与隐藏目录
  本来就不会进入搜索。在仓库根 `.gitignore` 里写一行 `tmp/`（再带上 `.tmp/`），
  再把 `grepAncestor` 设成 `allow`，祖先目录的普通代码可以照常搜，`tmp` 里的内容仍读不到。
  这条依赖仓库的 ignore 规则，插件本身不为它兜底。
- **文件名不是内容**：`listing: allow` 的目录里，文件名与目录结构对模型可见（这正是它的用途）；
  `glob` 扫祖先目录也不会被拦。
- **`terminal_send` 只看模型发过去的文本**：你自己在终端里敲的命令、以及终端里已经存在的
  输出，不在本插件范围内。
- **会话历史**：`session_search` / `session_event_read` 读的是历史消息，不是文件；如果
  受保护内容曾经进过会话，本插件不负责擦除。
- **停用即恢复原状**：在「设置 → 插件」里关掉这一行后，所有通道回到无保护状态。

## 6. 安装与验证

```bash
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-file-read-blocking
```

验证（以「lz-code 下 tmp 目录、listing: allow」为例）：

1. `ls -la <某个 tmp 目录>` → 正常列出文件；
2. `glob { pattern: '**/*', path: '<某个 tmp 目录>' }` → 正常返回文件名；
3. `read { file_path: '<tmp 目录里的某个文件>' }` → 拒绝，`reason` 里带 `dsh-file-read-blocking`；
4. `bash { command: 'cat <tmp 里的文件>' }` → 同样拒绝；
5. `grep { pattern: 'x', path: '<tmp 目录>' }` → 拒绝（内容是读）；
6. `read { file_path: '<tmp 之外的普通文件>' }` → 正常返回；
7. 宿主日志里能看到 `[dsh-file-read-blocking] 拒绝 read：…` 的告警行。

## 7. 测试

```bash
cd dsh-file-read-blocking
node test/run-all.mjs      # 工具级判定 + shell 矩阵 + 目录名规则 + 会话工作目录 + 包形状
pnpm typecheck             # tsc --noEmit
```

仓库级 `pnpm check:shape` 也会校验包名、patch id、图标、locale 与 `docs/README.md` 表行。
