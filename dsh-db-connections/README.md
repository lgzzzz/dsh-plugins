# 数据库连接（dsh-db-connections）

在 DSH 左侧栏里使用的数据库工作台：连接 **MySQL / PostgreSQL / SQLite / MongoDB / Redis**，浏览库表与键空间、执行查询、编辑数据。Host 半部提供同源 HTTP 接口与 19 个 Agent 工具，浏览器半部是完整的数据库面板。

## 功能

- **连接管理**：五种类型；新建 / 编辑 / 复制 / 删除 / 测试连通性；颜色标记；「允许写操作」开关（默认关闭；用户在面板里可直接切换，模型经 `db_*` 工具新建时打开、或把已有连接从关闭改为开启，要经用户批准）；删除连接配置经工具删除时也要批准；密码只写入不回显。
- **结构浏览**：库 →（PostgreSQL 多一级 schema）→ 表 / 视图 / 集合；字段、索引、外键、集合选项。
- **SQL 工作台**：只读查询（SELECT / SHOW / DESCRIBE / EXPLAIN / WITH，拒绝多语句、锁读、`EXPLAIN ANALYZE`；MySQL 可执行注释、`SELECT … INTO`、`COPY … FROM`、`COPY … TO PROGRAM`、`LOAD DATA`、只读语句里的副作用函数（`dblink_exec` / `pg_read_file` / `LOAD_FILE` / `load_extension` 等）、无 WHERE 的 UPDATE / DELETE 等按危险处理；行注释按方言结束：PostgreSQL / SQLite 的 `--` 到 `\r` 或 `\n`，**MySQL 的 `--` / `#` 只在 `\n` 结束**（服务端实测 `\r` 不结束注释，按 `\r` 切分会把服务端视作注释的语句拆出来执行）；PostgreSQL / MySQL 的只读查询在数据库级只读事务里执行，SQLite 只读请求用 `PRAGMA query_only`）；执行脚本（事务包裹、遇错停止、危险语句逐条列出并二次确认）；结果网格、耗时、行数、`truncated`（单元格 / 字节预算被切）与 `hasMore`（还有未读取的行，界面上是「加载更多」徽标）分开报告、查询历史；单语句查询读满 `maxRows` 后立即中断并销毁连接，多语句脚本仍整段缓冲读取（只有单语句走真中断）。**失败不再伪装成功**：任一语句失败时返回 `ok:false` + `SCRIPT_PARTIAL_FAILURE` + `failedCount` / `rolledBack` / `irreversible`，历史按真实结果记账。
- **表数据**：分页、列排序、筛选（列 / 运算符 / 值，点「应用」后才查询）；有主键的表支持行内编辑（单击进入；空串与 NULL 分开处理；JSON 列先校验）、新增行、删除行，保存前预览 SQL 与参数值（dryRun）、按编辑时的主键快照定位（翻页 / 排序不串行）、事务提交、冲突检测；**服务端校验 key 必须覆盖表结构里的全部主键列**，一条语句命中多行直接报 `MULTI_ROW_AFFECTED`，批量删除按「实际影响行数 ≤ 500」限制；有未保存修改时翻页 / 排序 / 筛选会先确认；CSV / JSON 导入（预览 + 列映射 + 事务 + 逐行错误 + `stopOnError`；宿主最多返回前 100 条错误并带 `errorCount` / `errorsTruncated`，界面逐行展示前 50 条并提示「另有 N 条」，不静默丢弃；JSON 缺键走 DEFAULT、显式 `null` 写 NULL，超 2^53-1 的整数按字符串保精度）；CSV / JSON / SQL 导出（整表导出固定从第 1 页开始）。导出约定：二进制列在 CSV / JSON 里写成 `0x<hex>`（可回导，旧的 `{type:'binary',base64}` 仍接受），SQL 里写 `X'…'`（PostgreSQL 为 `decode('…','hex')`）；JSON 列按 JSON 文本导出（顶层字符串带引号、数字 / 布尔保持 JSON 字面量），保证回导不改类型；CSV 公式注入防护只给文本加 `'` 前缀，负数与数字原样导出（`-5` 不会变成 `'-5`）。
- **MongoDB**：集合浏览、JSON 过滤与排序、文档查看 / 编辑 / 新增 / 删除（EJSON）；整文档覆盖写先展示 `_id` 与字段差异并二次确认；只读查询的聚合阶段走白名单，拒绝 `$out` / `$merge` / `$function` / `$accumulator` / `$where` / `$documents`。
- **Redis**：0–15 库、SCAN 模式匹配、键类型与 TTL、按类型查看与编辑（string / hash / list / set / zset / stream 只读）、TTL / 重命名 / 删除、命令控制台（只读 / 写 / 高危分类；多键 `DEL` / `UNLINK`、`RENAME`、`*STORE`、`LTRIM` / `ZREMRANGEBY*`、带 count 的 `LPOP` / `RPOP`、`SELECT` 等按高危处理，先由服务端要求票据，再在界面二次确认）；结构化删除 / 重命名键同样要票据；`SELECT` 执行后丢弃共享客户端，避免后续读写打到错误的库；列表「删除这一行」只删第一个匹配元素（`LREM count 1`）。默认库优先级：请求 `database` > 记录 `database` > URL 路径 `/N` > URL query `?db=N` > 0。
- **Agent 工具**：19 个 `db_*` 工具；写工具需要连接开启「允许写操作」，新建 / 修改连接时打开写开关、危险 SQL / 危险 Redis 命令 / Mongo 文档写（updateOne / updateMany / replaceOne / deleteOne / deleteMany，含单文档）、删除连接会经 `tools/pre-execute` 请求用户批准；审批文案按原始内容展示（`\r` / 换行转义成 `␍` / `⏎`），危险语句逐条列出（最多前 20 条、每条 300 字，超出注明剩余条数），整段文案 4000 字上限内保留头尾原文，不再只截前 200 字符。

## 连接字段

| 字段 | 说明 |
|---|---|
| `name` | 1–80 字符，大小写不敏感唯一 |
| `type` | `mysql` / `postgres` / `sqlite` / `mongodb` / `redis` |
| `host` | 主机名或 IP；SQLite 为数据库文件绝对路径（`~` 会展开） |
| `port` | 1–65535，默认 3306 / 5432 / 27017 / 6379 |
| `username` / `password` | 认证信息；Redis 为 ACL 用户名 |
| `database` | MySQL / PostgreSQL 默认库；MongoDB 认证库；Redis 库编号 0–15 |
| `schema` | 仅 PostgreSQL，默认 `public` |
| `sslMode` | `disable` / `prefer` / `require` / `verify-full`。URL query 里认 `sslmode` / `ssl-mode` / `ssl_mode` / `sslMode`（大小写不敏感，`_` 视同 `-`），取值 `DISABLED` / `PREFERRED` / `REQUIRED` / `VERIFY_CA` / `VERIFY_IDENTITY`；`VERIFY_CA` 按更严格的 `verify-full` 处理（额外校验证书主机名）。**无法识别的取值在新建 / 修改连接时报 `INVALID_INPUT`（400）**，不再静默回落 `prefer`；历史记录加载仍宽松，但带未知取值的旧记录在下次编辑保存时会被拒绝。`prefer` 先试 TLS，仅在服务器明确不支持 TLS 时回落一次明文（认证 / 证书错误不回落）；**Redis 的 `prefer` 例外：跟随 URL 协议**（`redis://` 与未填 URL 视为明文、`rediss://` 才启用 TLS；需要强制 TLS 时选 `require` / `verify-full`）；`require` 加密但不校验证书；`verify-full` 校验证书链与主机名。无自定义 CA |
| `url` | 连接 URL，优先于 host / port：`mysql://`、`postgres://`、`mongodb://`、`redis://` / `rediss://`。query 里的 `schema` / `sslmode`（或 `ssl-mode` / `ssl_mode` / `tls` / `ssl`）/ `authSource` 会并入连接参数，显式字段优先（**但 query 里的 ssl / tls 取值仍会被严格校验**，非法值即使同时给了显式 `sslMode` 也会在新建 / 修改时报 400）；视图里的 userinfo 与敏感 query 参数（`password`、`token`、`secret` 等）都替换成 `***`。密码段含**未编码**的 `#` / `?` / `@` 等特殊字符时也能正确脱敏（先按 `scheme://` 后最后一个 `@` 定位 userinfo，而不是交给 `URL` 解析）；**连接时**请按 URL 规则做百分号编码 |
| `allowWrites` | 是否允许写操作，默认 `false`；SQLite 在关闭时以只读模式打开。模型经工具打开这个开关需要用户批准；用户在面板里可直接切换 |
| `color` | 侧栏颜色标记：default / blue / green / amber / red / purple |

修改 `host` / `url` / `type` 时，如果没有同时显式给出新密码，旧密码会被清空（避免把凭据发往新主机）；需要重新输入。

**Redis TLS 升级提示**：旧版本的 `prefer` 对所有连接先试 TLS，所以已有「Redis + `prefer` + host/port（或 `redis://`）」连 TLS 实例的记录可能依赖先试 TLS。新版本 `prefer` 对 Redis 跟随 URL 协议（无 URL / `redis://` 走明文），这类记录升级后会转明文并连接失败；请把这些连接的 `sslMode` 改成 `require` / `verify-full`，或改用 `rediss://`。注意：面板新建 / 编辑连接时总会显式保存 `sslMode`（默认 `prefer`），显式字段始终优先于 URL query，所以对已有记录只改 URL 的 `?tls=true` / `?ssl=true` 不会生效（仅当记录没有显式 `sslMode` 时，URL query 才等价于 `require` / `disable`）。明文实例无需改动。

## 工具（19 个）

| 工具 | 用途 | 读/写 |
|---|---|---|
| `db_connection_types` | 类型目录与字段能力矩阵 | 只读 |
| `db_connection_list` | 列连接（脱敏） | 只读 |
| `db_connection_get` | 单条脱敏详情 | 只读 |
| `db_connection_create` | 新建连接（打开写操作需审批） | 写配置 + 审批 |
| `db_connection_update` | 修改连接（打开写操作需审批；改 endpoint 清密码） | 写配置 + 审批 |
| `db_connection_duplicate` | 复制连接 | 写配置 |
| `db_connection_delete` | 删除连接（需确认名） | 写配置 + 审批 |
| `db_connection_test` | 测试连通性 / 版本 / 延迟 | 只读 |
| `db_list_databases` | 库列表（Redis 为 0–15） | 只读 |
| `db_list_tables` | 表 / 视图 / 集合 | 只读 |
| `db_describe_table` | 字段 / 索引 / 外键 / 集合选项 | 只读 |
| `db_schema_context` | 紧凑 schema 摘要 | 只读 |
| `db_query` | 只读 SQL 或 MongoDB 查询（PostgreSQL / MySQL 走只读事务；Mongo 走阶段白名单） | 只读 |
| `db_execute` | 写 SQL（默认事务）；单次执行累计影响超过 500 行会回滚并报 `MULTI_ROW_AFFECTED`（409），hint 区分「影响行数超上限」与「主键定位不唯一」。`useTransaction:false` 时无法事后回滚，写语句在执行前按 500 行估算，估算不出（`CALL`、多表 UPDATE、`INSERT … SELECT` 等）或 SQLite 上无事务执行一律拒绝 | 写 + 审批 |
| `db_mongo_write` | MongoDB 文档写入（批量删 / 改需审批） | 写 + 审批 |
| `db_redis_scan` | SCAN 键（类型 + TTL） | 只读 |
| `db_redis_get` | 读取单键值 | 只读 |
| `db_redis_command` | 执行 Redis 命令 | 读 / 写 + 审批 |
| `db_query_history` | 最近查询历史 | 只读 |

工具统一返回 JSON：成功 `{ ok:true, … }`，失败 `{ ok:false, error:{ code, message, field?, hint? } }`。

「审批」指 `tools/pre-execute` 经 DSH 的审批通道请用户确认；面板里的写操作另有界面二次确认，两者不互相替代。

## HTTP 接口（Web UI 使用）

前缀 `/db-connections-api`，同源会话 cookie 认证，只接受 GET / POST（方法不匹配回 405）；`Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 时回 403。普通请求体上限 256 KiB，导入 / 脚本 8 MiB；读取请求体超过 10 秒回 408，客户端断开时取消在途查询。

**危险操作的二次确认用一次性票据**：`POST /confirm/issue` 对「将要执行的请求体」算摘要，签发 90 秒有效、只能使用一次的票据（body 需带顶层 `kind`：`script` / `rows-write` / `mongo-write` / `redis-command` / `redis-write` / `config` / `history-clear`）；执行端点带 `ticket` 后由服务端重新核对摘要与用途。请求体里的 `confirm: true` 不再被当作授权。需要票据的操作：含危险语句的 `/script`、多 key 的 `/rows/delete`、`/mongo/write` 的 update / replace / delete、危险 Redis 命令与结构化删除 / 重命名键、`/history/clear`、`/action` 的写开关变化与删除连接、SQLite `ATTACH`（见「安全边界」）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/state` | 连接、类型目录、计数、最近历史 |
| POST | `/action` | create / update / delete / duplicate |
| POST | `/test` | 测试连接（支持未保存的表单） |
| GET | `/databases`、`/schemas`、`/tables` | 浏览 |
| POST | `/describe` | 表结构 |
| POST | `/query` | 只读 SQL / Mongo 查询 |
| POST | `/rows`、`/rows/insert`、`/rows/update`、`/rows/delete` | 表数据与行编辑（支持 `dryRun` 预览） |
| POST | `/import`、`/script` | 导入与脚本执行 |
| POST | `/mongo/query`、`/mongo/write` | MongoDB |
| GET | `/redis/keys` | SCAN |
| POST | `/redis/value`、`/redis/command`、`/redis/write` | Redis |
| GET | `/history`、POST `/history/clear` | 查询历史 |
| POST | `/sqlite/create` | 显式创建空 SQLite 文件 |
| POST | `/confirm/issue` | 为一份将要执行的请求体签发一次性确认票据 |

错误码：`INVALID_INPUT`、`FORBIDDEN`、`PAYLOAD_TOO_LARGE`、`REQUEST_TIMEOUT`、`UNKNOWN_TYPE`、`NAME_TAKEN`、`NOT_FOUND`、`CONFIRM_MISMATCH`、`CONFIRM_REQUIRED`、`CONFIRM_INVALID`、`CONFIRM_EXPIRED`、`LIMIT_REACHED`、`IO_ERROR`、`DRIVER_UNAVAILABLE`、`CONNECTION_FAILED`、`AUTH_FAILED`、`TIMEOUT`、`CANCELLED`、`BUSY`、`WRITES_DISABLED`、`DANGEROUS_SQL`、`DANGEROUS_COMMAND`、`MULTIPLE_STATEMENTS`、`QUERY_FAILED`、`CONFLICT`、`MULTI_ROW_AFFECTED`、`SCRIPT_PARTIAL_FAILURE`、`TRANSACTION_STATE_UNKNOWN`、`UNSAFE_VALUE`、`IMPORT_FAILED`、`SQLITE_NOT_FOUND`、`APPROVAL_REQUIRED`、`UNSUPPORTED_OPERATION`。

MySQL 错误码映射（相对于旧版是**破坏性变化**）：`1044` / `1142` / `1143` → `FORBIDDEN`（403，旧为 400）；`1205`（锁等待超时）/ `1213`（死锁）/ `1062`（重复键）/ `1451` / `1452`（外键）/ `3819`（CHECK 约束）→ `CONFLICT`（409）；`1792`（只读事务里写）/ `1290`（服务器只读）→ `WRITES_DISABLED`（403，旧为 400）；`1049` → `CONNECTION_FAILED`。`1146` / `1054` / `1052` / `1064` 仍是 `QUERY_FAILED`，但 `message` 改成中文、`detail` 只留 `errno / SQLSTATE`，不再回显驱动英文原文与 SQL 片段。注意 `WRITES_DISABLED` 现在有两种来源：连接没开「允许写操作」，或只读事务 / 只读服务器拒绝写入，hint 会说明是哪一种。`db_query` 不再把驱动错误统一塌缩成 `QUERY_FAILED`（`TIMEOUT` / `CONFLICT` / `FORBIDDEN` 原样透出）。

## 数据存储

- 连接：`$DSH_HOME/state/db-connections/connections.json`（`$DSH_HOME` 未设置时为 `~/.dsh`）。
- 历史：同目录 `history.json`，最多 500 条，单条文本截断 8 KiB；写盘按去抖批量合并。写入前对 SQL / Redis 命令里的凭据字面量（`AUTH <pass>`、`IDENTIFIED BY '<pass>'`、`SET PASSWORD`、`requirepass` 等）打码，旧历史在读取时也会再打码一次；删除连接会同时清掉该连接的历史。
- 目录 `0700`、文件 `0600`；原子写（临时文件 + rename）；损坏文件改名为 `*.corrupt-<时间戳>-<随机后缀>.json` 后以空状态启动。
- 连接数超过 200 条时启动阶段截断到上限继续运行并告警（不再当作损坏文件留档），下一次写入会以截断后的状态覆盖。
- 新建 SQLite 空库必须显式确认；文件以 `0600` 创建、已存在不覆盖（`wx`），并拒绝在 `~/.ssh`、`~/.aws`、`~/.dsh`、`~/.gnupg`、`~/.kube` 与系统目录下创建。
- **密码以明文保存在本机状态文件**（与旧版一致）：请勿保存生产环境密钥；同一系统用户可以读到该文件。所有 HTTP / 工具 / 日志输出都不回显密码。
- 状态文件带单调递增的 `revision`：写入前重新读盘比对版本与内容，**版本不一致时拒绝覆盖**并返回 `CONFLICT`（两个宿主实例同时使用同一 `DSH_HOME` 时不会静默丢配置），界面提示刷新后重试。
- 写盘顺序是「写临时文件 → fsync → rename → 尽力 fsync 目录」，降低断电后留下 0 字节配置的概率。
- 解析失败 / 版本不匹配时整份留档为 `*.corrupt-*`，留档路径通过 `/state` 的 `lastBackup` 返回并在面板顶部提示；`sanitize` 丢弃脏记录时，写盘前另存 `*.dropped-*`；退出阶段遇到并发冲突写 `*.conflict-*` 旁路文件。
- 历史单条文本截断 8 KiB 时带显式标记与 `truncated: true`；脱敏覆盖 Mongo JSON 的 `pwd` / `password` 键与连接串 userinfo。

## 命名与挂载

patch 的 `id` 是 `db-connections`，与包名 `dsh-db-connections` 不同：这是首版遗留的**命名例外**，客户端面板 id 与 locale 命名空间（`db-connections`、`db-connections.page`）沿用短名。重命名 id 会让既有 profile 的挂载行失效，也会让面板注册与词条查找一起失配，因此保留原 id；`cordis.patch.yml` 顶部已登记这条例外，新增插件不要照抄。

## 安装与构建

本插件是 DSH bundle：

```bash
cd /Users/lz/dsh-plugins
pnpm install          # 安装驱动（mysql2 / pg / pg-cursor / mongodb / ioredis）
pnpm -r build         # 生成 lib/client.js（浏览器半部）
```

然后用 DSH 的 `plugin_manager` 对插件目录的绝对路径执行 `install_bundle`，或对 profile 里已有的 `db-connections` 条目执行 `set_plugin enabled: true` 触发重组加载；浏览器半部更新后刷新页面。

浏览器半部产物是 `lib/client.js`，sourcemap 为 `lib/client.js.map`，两者都声明在 `package.json` 的 `files` 里，安装 / 发布后 DevTools 能取到源码映射。

驱动全部懒加载：缺依赖时工具与接口返回 `DRIVER_UNAVAILABLE` 并提示执行 `pnpm install`，插件本身仍可加载。

## 开发

```bash
pnpm -r typecheck
pnpm --filter dsh-db-connections test        # node:test：模型 / SQL 安全 / Redis / 存储 / HTTP / 工具 / SQLite 端到端
DSH_DB_MYSQL_URL='mysql://user:pass@127.0.0.1:3306/db' \
  pnpm --filter dsh-db-connections test:live # 真实库回归（默认 skip）：adapters / postgres / mongo / tls / data / http / sqlite
pnpm check && pnpm check:css && pnpm check:shape  # check 已包含 check:bundle 产物断言
```

`typecheck` 用 `allowJs` + `checkJs: false` 把 `test/**/*.mjs` 纳入语法检查，但不把测试里的 JS 语义当成类型错误；`check:bundle` 断言 `lib/client.js` 带入口 id、`data-plugin-css` 与 `sidebar.panellist`，并检查产物 ≥100 KiB、`.dbc-` 出现 ≥100 次且含真实 `.dbc-xxx{…}` 规则与 `var(--…)` 主题令牌，防止截断 / 假产物或样式再次静默丢失。

`test/live/` 除上面四个主 URL 外，还按需读取 `DSH_DB_POSTGRES_ADMIN_URL` / `DSH_DB_POSTGRES_SSL_URL`、`DSH_DB_MYSQL_PLAIN_URL` / `DSH_DB_MYSQL_WRONG_NAME_URL`、`DSH_DB_MONGO_AUTH_*` / `DSH_DB_MONGO_TLS_*`、`DSH_DB_REDIS_TLS_URL` / `DSH_DB_REDIS_WRONG_NAME_URL` 等变量（完整矩阵见各 `*.live.test.mjs` 文件头）；没设置的用例 skip、不失败。`verify-full` 的成功用例需要进程信任测试 CA：启动时设 `NODE_EXTRA_CA_CERTS=<ca>`，再分别设 `DSH_DB_TLS_VERIFY=1` / `DSH_DB_MONGO_TLS_VERIFY=pass`；`test/live/sqlite.live.test.mjs` 只用 /private/tmp 临时文件，无需环境变量。

## 安全边界

- **票据不等于「人类在场」。** `/confirm/issue` 是同源 API：本机同一系统用户的任何进程（包括带 bash 的模型）都可以先签票、再执行。票据解决的是「请求体自证确认（`confirm:true` 不再算授权）、重放、批准 A 却执行 B」，不提供用户在场证明。
- **认证边界是本机会话 cookie，不是 OS 隔离。** 会话 cookie 的签名密钥在 `$DSH_HOME/.credentials.yaml`，同一系统用户可读；`SameSite=Strict` / `HttpOnly` 只防浏览器跨站。需要更强保证请用 OS 级隔离（独立用户 / 容器）。
- **真正的用户在场由 Agent 工具的审批通道提供**：`tools/pre-execute` 的 `ask` 是 DSH 的审批服务，HTTP 通道没有等价能力。
- **SQLite `ATTACH` 默认被拒绝**：`/script` 在 sqlite 连接上出现 `ATTACH` 语句时返回 `INVALID_INPUT`（即使带 `confirm:true`），只有该连接开启「允许写操作」且携带有效票据才放行；要访问其它 sqlite 文件请添加成独立连接。**会话状态不跨请求**：脚本里只要出现 `ATTACH` / `DETACH` / `PRAGMA` / `TEMP` 对象 / 显式事务控制 / 任何 DDL，请求结束后 worker 连接直接丢弃重建（一次获批的 ATTACH 不会让下一个请求继续访问外部库）；纯 SELECT / VALUES / TABLE / EXPLAIN / WITH 与普通 DML 仍复用连接。
- **MySQL 的 DDL 会隐式提交**，事务包裹对它不成立：脚本里 DDL 之前（含 DDL 本身）的变更无法回滚，**脚本失败且这些变更已生效时**结果信封会标 `irreversible: true`（成功脚本不标）。PG / SQLite 的 DDL 可随事务回滚，显式 `COMMIT` 或 autocommit 之后才计为不可回滚。`useTransaction: false` 的失败同样只在确有已落库的不可回滚变更时标 `irreversible`。
- **MySQL 明文连接的认证**：未走 TLS 的连接（`disable`，或 `prefer` 回落到明文）允许 `caching_sha2_password` 向服务端索取 RSA 公钥（`allowPublicKeyRetrieval`）；否则 MySQL 8 默认认证插件在服务端认证缓存冷启动（重启 / `FLUSH PRIVILEGES`）后会直接 `AUTH_FAILED`。代价是明文链路上的中间人可替换公钥；需要强保证请用 `require` / `verify-full`。
- **MySQL `verify-full` 的证书主机名复核在认证包发出之后**：mysql2 对 IP 字面量 host 不传 `servername`（Node 按 `localhost` 校验），插件在拿到连接后按真实 `host` 用 `tls.checkServerIdentity` 复核，失败即销毁连接且不回落。证书链校验仍在 TLS 握手时完成，但主机名拒绝会晚一步；需要强保证请使用受信任 CA 且确认服务端证书 SAN 覆盖实际连接地址。
- **`SET autocommit=1`、`BEGIN` / `START TRANSACTION`、`CALL` 同样会提交在途写入或改变事务边界**：`SET autocommit=1` 会隐式提交当前事务；`BEGIN` / `START TRANSACTION` 另起事务；`CALL` 里的例程可能做 DML 或 `SET @var`。这些语句之前（含它本身）的变更无法回滚，结果信封同样标 `irreversible: true`，hint 不会再说「没有留下变更」。`CALL` 与 MySQL 可执行注释（`/*!…*/` / `/*M!…*/`）里的会话语句无法安全回收，执行后连接直接销毁而不是归还池，避免切库 / 用户变量 / `sql_mode` 串到下一个请求。
- **禁用 / 卸载时用同步落盘**把去抖窗口内的历史写完；HTTP 票据是内存态，插件重载后全部失效。
- 连接文件与历史文件的 CAS 只覆盖「版本/内容比对」，两个进程恰好同时进入「读 → rename」的极短窗口仍可能互相覆盖；强互斥需要跨进程锁（尚未实现）。

## 限制与已知未验证项

- 不支持 SSH 隧道、自定义 CA、Redis Cluster / Sentinel、JDBC / Agent 数据库。
- MySQL 的 DDL 会隐式提交，事务包裹对 DDL 不成立（结果里标 `irreversible`）；MongoDB 批量写非事务。
- 没有主键的表不能行内编辑 / 删除。
- 行级删 / 改要求 key 覆盖全部主键列；主键元数据不可信（例如声明了主键但实际不唯一）时，命中多行会报 `MULTI_ROW_AFFECTED`，但此时变更可能已经提交（驱动在语句级事务里完成）。
- 导入只支持 CSV / JSON（无 XLSX）；导出上限 20000 行。
- SQL 编辑器是纯文本（无语法高亮 / 自动补全）；MongoDB 只支持结构化 JSON 操作，不支持 shell 语法。
- 没有 ER 图、执行计划、结构 / 数据对比、整库 dump、存储过程浏览。
- 每个请求独立执行，没有常驻执行会话。
- 插件不删除任何数据库中的数据；禁用 / 卸载后连接配置与历史保留在状态目录。

### 已验证与未验证项

- **2026-12-22 真实实例验证轮**：在本地临时实例上复跑 PostgreSQL 16.2 / 17.6（SSL）、MongoDB 8.0.14（明文 / `--auth` / TLS）、MySQL 26.10.0（TLS / 明文-only / 错名证书）、Redis 8.12.2（明文 / 仅 TLS）与真实 SQLite（node:sqlite），逐项覆盖连接、元数据、查询、写入 / 事务、错误映射、取消与超时、URL query 合并、TLS 四模式，并修复这一轮发现的问题（逐条与证据见 `FIXLOG.md` 第 13 节）。可复跑的用例是各 `test/live/*.live.test.mjs`（默认 skip，环境变量见「开发」与文件头）。
- **仍未被真实服务端覆盖的残余**：
  - TLS 只验到自签 CA + `NODE_EXTRA_CA_CERTS`（无自定义 CA 配置字段）与 TLS 1.3：未测 TLS 1.2、过期 / 吊销证书、公网 CA、IPv6 监听；Redis 的 `prefer + rediss://` 遇到「明文服务收到 ClientHello 不回应」仍会挂到 10s 超时（上一轮已知）。
  - PostgreSQL：元数据查询的服务端取消仍是调用方竞速（适配器契约没有 signal）；建连阶段 abort 仍等连接超时；`DO` 块 / `EXPLAIN ANALYZE DELETE` / 过程体与触发器内的 DML 无法从 `affectedRows` 计量，可能绕过 `maxAffectedRows`（这些语句分类为 dangerous、需要审批）；物化视图不列在 `listTables`；`verify-full` 主机名不匹配只有手动探针，未进自动 live。
  - MongoDB：只验单机（无副本集 / `mongodb+srv` / 事务），认证只验 SCRAM（未测 X.509 等），AbortSignal 真库中断只有离线覆盖；`verify-full` 失败仍等满 10s 才报错；`test()` 的未认证探测依赖 `connectionStatus.authInfo`；其余 MongoServerError 数字码（如 BadValue）仍是 `QUERY_FAILED` + 英文 detail；**URL 没有 path 的 `--auth` 连接**请用 URL path 或 `?authSource=` 指定认证库（host/port 字段形式自动用 `database`）；`db_schema_context` 对集合只给 `_id` 占位列。
  - 浏览器 UI 本轮未做可视验证（只读源码核对）；宿主 cookie 认证层未纳入 HTTP live 测试（直接调插件 handler）；请求体 10s 读取超时与客户端断开取消只有离线单测。
  - URL 里的用户名 / 密码请按 URL 规则做百分号编码：未编码 `#` / `?` / `@` 只保证脱敏展示正确，不保证连接解析。
- SQL 分类是词法规则而不是数据库语义：已知的副作用函数（`dblink*`、`pg_read_file`、`pg_terminate_backend`、`pg_advisory*`、`LOAD_FILE`、`load_extension` 等）已列入黑名单，但无法穷举所有扩展函数与自定义函数；PostgreSQL / MySQL 的只读事务与 SQLite 的 `query_only` 是 DML 层面的额外兜底，**MySQL 的 READ ONLY 事务不阻止 DDL**，不能把只读事务当成「分类器被绕过也安全」的保证。
- **MySQL 无法从 SQL 文本区分内置函数与存储函数**：`CALL` 已判为危险并要求审批，但含写语句的脚本里 `SELECT func()` 或 `UPDATE … SET n = func()` 会被分类成 read / write，函数体里的 DML 会照常执行且不额外弹审批。MySQL 的 `READ ONLY` 事务能挡住只读查询里的这类 DML，但含写脚本不用只读事务。不要把带副作用的存储函数写进 SQL，或在执行前自行确认函数体。
- MySQL 会话级 `sql_mode`（`ANSI_QUOTES` / `NO_BACKSLASH_ESCAPES`）会与词法器产生语义分歧，无法从 SQL 文本判断；靠 `multipleStatements: false`、PostgreSQL 侧的多命令预检与只读事务兜底。含 `SET` / `USE` / `LOCK` / 临时表的脚本会把该连接销毁而不是归还池（避免会话状态泄漏），代价是多关一条物理连接。
- MongoDB 只读查询按阶段 / 操作符白名单拒绝写集合与执行服务端 JS，但无法覆盖服务端扩展或未来新增阶段。
- 历史脱敏是正则规则，覆盖常见的 `AUTH` / `IDENTIFIED BY` / `SET PASSWORD` / `requirepass` 写法，不保证覆盖所有方言的凭据语法；不要把密码直接写进 SQL 文本。
- 打开已有 SQLite 文件不限制路径，只受进程文件权限约束；只有新建空库才做敏感目录拒绝与 `0600`。

### 字段级取舍

- 结果集上限：单格 64 KiB、二进制 4 KiB 截断、整次查询 8 MiB；`truncated` 表示单元格或字节预算被切，`hasMore` 表示还有未读取的行，两者分开报告，不再用行数猜。
- DECIMAL / NUMERIC / MONEY 等定点列在写入时保留字符串，不经过 JS number；整数类型只在安全范围内转 number，超出保留字符串；浮点类型按 number 处理。
- `hasPassword` 同时看显式 `password` 字段与 URL 里的密码段 / 敏感 query 参数；连接更新时若 endpoint 变化且没有显式传新密码，旧密码会被清空。
