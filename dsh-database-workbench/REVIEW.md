# dsh-database-workbench 代码审核报告

- 审核对象：`dsh-database-workbench` @ `2d27e4a`（改造为五种数据库工作台后的第一版）
- 审核方式：6 名审核员并行只读审核（SQL/数据层、驱动与连接池、宿主 API 与审批、React 客户端、跨切面安全、DSH 集成与工程），随后由主线对最严重条目独立复现
- 基线（集成审核员实测）：`pnpm test` 16/16、`typecheck` 0 错误、`check:css` 24/24、`check-plugin-shape` 46 包通过；覆盖率 all files 63.55%（行）／59.11%（分支），`src/client/**` 完全不在覆盖率报告中
- 总体判断：**基础工程与防护设计扎实**（存储权限、参数化 SQL、认证边界、Redis 分类 fail-closed、19 个工具通过 DSH 校验器都成立），但**"只读/写操作"这条安全主线不成立**：SQL 与 Mongo 分类器可被绕过、写开关可被模型自行打开；另有一个打包缺陷让面板样式整体丢失。

标注说明：`[已复核]` = 本报告作者用探针或源码核对过；`[待真实库]` = 依据文档/驱动源码推断，本机无对应数据库实例。

---

## 一、P0（阻断或安全逃逸，应最先修）

### P0-1 面板样式从未进入产物：工作台在浏览器里没有 CSS

- 证据：`src/client/**` 没有任何 `.css` 的 import（`grep -rn "\.css'" src/client` 无输出）；`lib/client.js` 里 `data-plugin-css` 出现 **0 次**；而 bundle 内仍有 105 个 `dbc-*` 类名、222 处 `className`。共享预设只对 import 的样式表注入 CSS（`../tsdown.client.mjs:129-147`），没有 import 就什么都不进。
- 影响：当前运行中的面板只剩裸 DOM——flex 布局、宽度、边框、配色、弹窗遮罩全部失效。`pnpm check:css` 24/24 通过是因为它只校验 DSH 主题令牌，不校验本插件 CSS 是否被引用。
- 修法：`src/client/client.tsx` 顶层加 `import './styles/theme.css'` 后重建；`pnpm check` 增加产物断言（含 `data-plugin-css` 或 `.dbc-` 特征串），防止再次静默丢失。
- 复核：`[已复核]`。

### P0-2 MySQL 参数化查询行形状错误：打开库后表列表 / 结构 / 分页全部失败

- 证据：`src/host/drivers/mysql.ts:163-174` 用 `connection.execute({ sql, values: params, timeout })`，未传 `rowsAsArray`。mysql2 的 `execute` 默认返回**对象行**（`_readClientCharsetCommand` 里只有内部查询显式设 `rowsAsArray: true`；外部 `execute` 未设即 false），随后 `buildResult(rows as unknown[][], …)` → `src/host/serialize.ts:126` 的 `raw.map(...)` 在对象上抛 `TypeError`。
- 影响：MySQL 连接测试（无参走 `query().stream()` 路径）正常，但 `listTables` / `describe` / 表分页（都带参数）一律 `QUERY_FAILED`。`test/live` 只跑 `SELECT 1`，正好绕过这条路径。
- 修法：`execute` 增加 `rowsAsArray: true`；补一条带参数的 MySQL 查询用例（假驱动断言行是数组）。
- 复核：`[已复核]`（源码 + mysql2 默认行为）。`[待真实库]` 最终确认。

### P0-3 只读路径可写：SQL / Mongo 分类器可被绕过

多条独立绕过，均发生在 `allowWrites=false` 或"不需要写权限"的只读工具上：

| 绕过 | 证据 | 后果 |
|---|---|---|
| MySQL 可执行注释 `/*!50000 DROP */ TABLE t` | `sql/tokenize.ts:89-94` 把整段块注释跳过；`classifyScript` 实测返回 `read:TABLE` | MySQL 会执行注释内语句 → 经 `db_query` 删表 |
| MySQL `SELECT 'x' /*! INTO OUTFILE '/tmp/x' */` | 同上，实测 `read:SELECT` | 从 SQL 写 DB 主机文件 |
| PG `SELECT * INTO new_t FROM t` | `sql/safety.ts:133-136` 对 SELECT 直接判 read；实测 `read:SELECT` | 只读连接建表（PG 的 SELECT INTO = CTAS） |
| PG `EXPLAIN ANALYZE CREATE TABLE t AS SELECT 1` | `sql/safety.ts:129-131` 只看字面 `ANALYZE`，判 `write`；`approval.ts:92-96` 只对 `dangerous` 发 ask | 允许写的连接上 DDL 无审批执行 |
| PG `COPY t FROM PROGRAM 'id'` | `sql/safety.ts:143-145` 只有含 `TO` 才判 dangerous；实测 `write:COPY` | 允许写时在 DB 主机执行 OS 命令且无审批 |
| Mongo `aggregate` 的 `$out` / `$merge` / `$function` / `$where` | `data-nosql.ts:76` 原样收下 pipeline，`data-nosql.ts:147` 直接 `aggregate`，读路径不调用 `requireWrites` | 只读查询写入/覆盖集合；老版本 MongoDB 上可在服务端执行 JS |
| PG `setval()` / `pg_read_file()` 等有副作用函数 | 关键字分类器无法覆盖函数副作用 | 只读查询改序列、读服务器文件（超级用户） |

- 修法（按性价比排序）：
  1. 读路径改用数据库级只读事务兜底：PG `SET TRANSACTION READ ONLY`（或只读角色）、MySQL `START TRANSACTION READ ONLY`（SQLite 已用 `readOnly` 打开）。
  2. 方言感知的分类器：MySQL `/*!` / `/*M!` 注释内容继续参与关键字扫描（或整体 fail-closed 为 dangerous）；`SELECT/WITH/VALUES/TABLE` 出现顶层 `INTO` 判 dangerous；`COPY … FROM` 与 `… TO` 同判 dangerous；`EXPLAIN` 后接的语句递归分类，`EXPLAIN ANALYZE` 一律 dangerous。
  3. Mongo 读路径白名单 pipeline 阶段，拒绝 `$out/$merge/$function/$where/$accumulator/$documents`。
- 复核：MySQL 注释、PG `SELECT INTO`、`COPY FROM PROGRAM` 均 `[已复核]`；`EXPLAIN ANALYZE` 执行 DDL 与 `$out` 写入 `[待真实库]`（依据官方文档）。

### P0-4 写开关可被模型自己打开，"允许写操作"不是安全边界

- 证据：`src/host/tools.ts:60` 把 `allowWrites` 放进 create/update 的 schema（`:133`、`:150` 直接写配置）；`src/host/approval.ts:77-134` 只处理 `db_execute` / `db_mongo_write` / `db_redis_command` 三个工具，配置写入完全不拦。实测 `decidePreExecute('db_connection_update', { id, allowWrites:true })` → `undefined`（放行）。
- 影响：被诱导的模型两步即可从"只读"变成"可写"：`db_connection_update(allowWrites:true)` → `db_execute("DELETE FROM t")`；而 DELETE/UPDATE 属 `write` 不是 `dangerous`，**不会弹审批**。连接删除、改密码等配置写同样无审批。
- 修法：`allowWrites` 变更与连接删除在 `tools/pre-execute` 返回 `ask`；create 时强制 `allowWrites:false`；或干脆把该字段移出工具 schema，只允许 UI 修改。
- 复核：`[已复核]`。

### P0-5 SQLite 事务并发串扰：并发时静默丢失"已成功"的写入

- 证据：`src/host/drivers/sqlite-worker.mjs:45,120-125,170-185` 全适配器共用一个 worker 里的一个 `DatabaseSync`，`BEGIN IMMEDIATE/COMMIT/ROLLBACK` 都在这条连接上；`src/host/limits.ts:4` 允许每适配器 8 并发，请求不排队。
- 实测（真实 SQLite）：请求 A 事务中 `INSERT A` + 慢查询；请求 B 此时 `INSERT B` 返回成功；A 回滚后 `SELECT` 两边都没了。两个并发事务时一个直接报 `cannot start a transaction within a transaction`。
- 影响：UI 两个面板、或工具与 UI 同时操作时会丢写；单行编辑每次 `useTransaction=true`，撞上概率不低。
- 修法：适配器级事务互斥（事务期间独占），或事务使用独立 worker/连接；并发 BEGIN 时明确返回 `BUSY` 而不是串进别人的事务。
- 复核：`[待真实库]` 复核已由审核员用真实 SQLite 复现，建议修完后加回归用例。

### P0-6 表名过滤的 LIKE→正则实现可被可控放大：一次只读调用冻结主线程

- 证据：`src/host/drivers/sqlite.ts:126`（`%`→`.*`、`_`→`.`）与 `:490`（主线程同步 `filter.test(name)`）；`src/host/drivers/mongodb.ts:128,498` 同样实现；`like` 输入上限 256 字符（`data-sql.ts:264`）。
- 实测：64 字符表名 + 6 个 `%` ≈ 1 秒；8 个 `%` > 3 秒；250+ 个 `%` 可无限期挂起。恶意数据库内容可植入长表名，模型一次 `db_list_tables` 即可卡死整个 dsh web。
- 修法：改为线性 LIKE 匹配（逐字符回溯或 glob），或直接下推成 SQL `LIKE ?`；限制 `%`/`_` 个数；把过滤移出主线程。
- 复核：`[已复核]`（构造方式确认；时长为审核员实测）。

### P0-7 PG 语句切分器可被字符串/标识符吞并，审批随之失效

- 证据：`src/host/sql/tokenize.ts:183-201` 对 postgres 不把 `\` 当转义，但 PG 的 `E'\''` 里 `\'` 就是转义；`:56-60` 的 `$tag$` 匹配不看左边界，`a$b$` 这种标识符会被当成 dollar-quote 开头。
- 实测：`splitStatements("INSERT INTO users VALUES (E'\\''); DROP TABLE victim; --", 'postgres')` → **1 条**；`classifyScript` → `write`；`decidePreExecute('db_execute')` → `undefined`（无审批）。随后驱动在 `values` 为空时走 pg simple query 协议，一条消息内的两条语句都会被服务端执行。
- 影响：允许写的连接上，DDL 可借 `INSERT`/`SELECT` 字符串走私进来，用户与审批通道完全无感。
- 修法：`E'…'`/`U&'…'` 按方言规则处理转义；`$tag$` 校验左边界；写路径不依赖"首关键字"分类，强制单语句（如 PG 用带参数的扩展协议或命名 prepared statement），或把"合并后仍含顶层分号"判为 dangerous。
- 复核：`[已复核]`。

---

## 二、P1（应修）

### SQL 与数据层

| # | 问题 | 证据 | 影响 / 修法 |
|---|---|---|---|
| 1 | 截断标记丢失，静默少返回行 | `serialize.ts:121-135` 产出 `truncated/hasMore`，但 `drivers/*.ts` 只拷 `columns/rows/rowCount/durationMs`；`data-shared.ts:235` 用 `rowCount >= maxRows` 猜 | 8 MiB 上限命中时实际少返回（实测 400×32KB 只返回 261 行）却报 `truncated=false`；恰好 maxRows 行又误报。把两个字段贯穿到 `toResultSet` |
| 2 | DECIMAL/NUMERIC 精度丢失 | `values.ts:52-60` 非安全整数走 `Number()`；实测 `12345678901234567890.12` → `12345678901234567000` | 金额类列编辑/导入静默改值。decimal/numeric/money 保留原文串 |
| 3 | 导入按大小写敏感取源列 | `data-sql.ts:142-157` 目标列 `toLowerCase()` 匹配，取值却用 `mapping[column.name]` | CSV 表头 `Name` vs 列名 `name` 时整行写 NULL 且返回成功 |
| 4 | `header:false` 无 mapping 必然失败；`stopOnError` 被忽略 | `data-sql.ts:118-121` 生成 `column_1…` 去匹配真实列名；`stopOnError` 无消费点 | 取消「首行是表头」即不可用；导入遇错行为与参数不符 |
| 5 | 分页无稳定排序 | `sql/pagination.ts:68-72` 不传 `sort` 就没有 ORDER BY，单列排序无主键 tiebreaker | offset 翻页重复/漏行 |
| 6 | CSV 解析丢单列空行、未闭合引号静默接受 | `csv.ts:25-29,32-46` | 显式 `""` 行被丢弃；EOF 仍在引号内时整段合并且不报错 |
| 7 | `PRAGMA name(value)` 判 read | `sql/safety.ts:140-142` 只认 `=` | `PRAGMA user_version(42)`、`journal_mode(WAL)` 可经只读工具改并持久化 |
| 8 | 锁读漏洞 | `safety.ts:107-113` 的 WITH 分支不查锁读短语 | `FOR SHARE`、`FOR NO KEY SHARE/UPDATE` 判 read，实际加行锁 |
| 9 | 错误信封不一致 | `data.ts:78,120,129` 与 `data-sql.ts:293,526` 的校验在 `try` 外 | `query`/`script` 对坏连接直接 reject 而其它入口返回 `{ok:false}`；HTTP 层兜底掩盖，工具消费者感知不同 |

### 驱动与连接池

| # | 问题 | 证据 | 影响 / 修法 |
|---|---|---|---|
| 10 | `sslMode` 语义不成立 | MySQL `mysql.ts:120-122`、PG `postgres.ts:428-431`：非 disable 就强制 TLS（prefer≡require），明文服务器直接连不上；Redis `redis.ts:218` 同；Mongo `mongodb.ts:107-119` 相反，prefer 静默明文；提供 `url` 时 Mongo/Redis 完全忽略 `sslMode` | 默认 `prefer` 下本机明文 PG/Redis 直接失败，Mongo 静默降级；README 说"真正生效"不实。实现真正的 prefer（先 TLS 失败回落）或默认改 disable，统一 require/verify-full 语义 |
| 11 | MySQL `verify-full` 不校验主机名 | `mysql.ts:121` 只传 `rejectUnauthorized`；mysql2 需额外 `ssl.verifyIdentity: true` | 任意受信 CA 签发的证书可通过，与承诺相反 |
| 12 | MySQL 超时不取消查询且连接回池 | `mysql.ts:180,207-217`：mysql2 `timeout` 只是 inactivity timeout，不清连接；`finally` 仍 `release()` | 超时查询继续跑，池把忙连接当空闲发出 → 级联超时。超时路径应 `destroy()` |
| 13 | 池失效打断在途任务 | `pool.ts:128-131,193-198` 不检查 `active`；`connections.ts:277` 改名字也会 invalidate | 实测在途任务 `ADAPTER_CLOSED_DURING_TASK`；连接被 × 掉。加 draining 状态，`active===0` 再关 |
| 14 | Redis 库号静默截断到 15 | `redis.ts:58-62` `Math.min(index, 15)`；per-request 与 URL 里的库号不校验 | `db=20` 实际读写 15 号库，用户无感知 |
| 15 | 部分路径没有超时 | Redis keyspace `redis.ts:384,420,575`、Mongo 元数据 `mongodb.ts:496,516` | 服务器不响应时永久占用并发槽 |
| 16 | Redis 命令解析丢空串参数 | `redis/commands.ts:128-137` 只在非空时 push | `SET k ""` 变成 `SET k`，无法清空值；审批文案与实际命令不一致 |
| 17 | 事务语义跨驱动不一致 | MySQL `mysql.ts:272-275`、SQLite `sqlite.ts:437` 只在 `stopOnError` 时标记失败，PG `postgres.ts:747-748` 无条件回滚 | 同一脚本在 MySQL/SQLite 会提交半截事务（实测 `count=2`），PG 回滚 |
| 18 | IPv6 与 URL query | `endpoint.ts:42-51` 保留 IPv6 方括号 → `dns.lookup('[::1]')` 失败；`mongodb.ts:99-121` 反向缺括号；URL 的 `?schema=`/`?sslmode=` 被丢弃 | 连接参数构造错误；实现上按方言去/补括号，并合并 URL query |
| 19 | 错误分类死分支 | `drivers/errors.ts:130-133` 用 `error.code` 匹配，Mongo 认证是数字 `18`、ioredis `ReplyError` 无 code | Mongo 认证失败报 `QUERY_FAILED`；Redis 只读副本写入不映射 `WRITES_DISABLED` |

### 宿主、安全与配置

| # | 问题 | 证据 | 影响 / 修法 |
|---|---|---|---|
| 20 | 改 endpoint 保留旧密码 → 凭据被发往新主机 | `connections.ts:258` 合并 patch 保留 password；`model.ts:314` 允许改 host/url/type；`redis.ts:198` 连接时发 AUTH | 模型 `update(host: attacker)` + `test` 即可让 Redis 明文发出旧密码。host/url/type 变更应清空密码或要求审批 |
| 21 | URL query 里的密码不脱敏 | `model.ts:408-412` 只盖 userinfo；实测 `postgres://db/app?password=s3cret` 原样返回；`hasPassword` 不看 URL | 密码经 `/state`、`list/get`、模型上下文回显。解析并对敏感 query key 打码 |
| 22 | 查询历史明文落盘并可被模型读回 | `history.ts:116-129` 存原文；`data-sql.ts:561`、`data-nosql.ts:290` 写完整 SQL/命令；`/state` 与 `db_query_history` 原样返回 | `AUTH <pass>`、`IDENTIFIED BY '…'`、`CONFIG SET requirepass` 进 `history.json`（0600）与模型上下文。写前对敏感字面量打码 |
| 23 | 危险确认只是客户端布尔 | 工具层硬编码 `approved:true`（`tools.ts:410,435,527`）；HTTP 路由不从 `tools/pre-execute` 过，`confirm` 由调用方自填 | 服务层 `requireDangerousApproval` 形同虚设；同源 XSS/脚本可绕 UI 弹窗。改为服务端一次性确认令牌，或 HTTP 路径复用审批 |
| 24 | SQLite 任意路径 | `model.ts:208` 展开 `~`/相对路径；`sqlite-create.ts:15` `mkdir -p` 后建库；新建文件实测 0644 | 可读任意本地 SQLite 库、在任意可写目录建空文件。限制到专用目录或二次确认；新库 0600 |

### 客户端

| # | 问题 | 证据 | 影响 / 修法 |
|---|---|---|---|
| 25 | 行编辑按 `rowIndex` 存，翻页后写错行 | `DataView.tsx:129-149` key 为 `rowIndex:columnIndex`，`load()` 不清 `changes`，保存时用**当前**行取主键（`:118-127,164`） | 第 1 页改、翻到第 2 页保存 → 写进第 2 页同位置的行。改为按行主键快照定位，翻页/排序/筛选前清空或提示 |
| 26 | 整表导出从当前页开始 | `DataView.tsx:328-346` 以当前页为前缀、`nextPage = page + 1` | 第 2 页起导出缺前面所有页且无提示。固定从第 1 页导 |
| 27 | Redis 命令台 `confirm:true` 写死 | `RedisView.tsx:577-593` 注释称"服务端确认门控"，实际每次带 `confirm:true` | `FLUSHDB`/`CONFIG` 等输入即执行，无任何确认。改为先收 `APPROVAL_REQUIRED` 再弹确认 |
| 28 | Redis 列表"删除这一行"删全部同值元素 | `RedisView.tsx:435-444` 传 `LREM count 0`，确认文案 `LREM key 0 value` 未解释 | 列表有重复值时点行删除会删光全部同值元素。按索引删除或 `count:1` |
| 29 | 编辑态 URL 输入框回写脱敏串 | `ConnectionForm.tsx:118-127,296-298` 只守"完全没改"；`:482-490` 可编辑 | 改一个字符提交成 `mysql://***:***@host/db2`，真实凭据被覆盖且认证失败。URL 编辑态只读或提交时拒绝含 `***:***` |
| 30 | Mongo `replaceOne` 无确认 | `MongoView.tsx:200-232` 带 `confirm:true`，无 dry-run；同视图删文档反而有确认 | 整文档覆盖点一次即生效。加确认并展示 `_id` 与字段差异；`writesAllowed` 改 `=== true` |
| 31 | 错误被吞：describe 失败显示"无主键"；PG schema 失败无提示 | `DataView.tsx:93-106` `.catch(() => setStructure(null))`；`Sidebar.tsx:184-204` PG 分支不读 errors | 误报"该表没有主键，不能行内编辑"；schema 加载失败表现为空列表 |
| 32 | dryRun 预览不含参数值；执行后弹窗不关；多行保存非事务 | `DataView.tsx:529-551` 只 `map(item => item.sql)`；`:170-189` 成功不 `setDialog(null)`，逐行 `await` | 用户无法核对写入值；可重复执行；中途失败已写入行不回滚 |
| 33 | 视图未按 `tab.id` 加 key | `Panel.tsx:284-299` 按位置渲染 | 跨表切换时 `page/sort/filters` 串台、未保存编辑被清空、已输入 SQL 丢失 |
| 34 | 请求无取消/序号保护 | `DataView.tsx:66-91`、`SqlView.tsx:53-76`（旧请求 `finally` 复位 running）、Mongo 查询同理 | 筛选每敲一键发一次请求，乱序响应覆盖新状态；取消按钮提前消失 |
| 35 | 双击行内编辑不可用 | `DataGrid.tsx:129-133` 单击即弹全屏详情遮罩，双击第二击落在遮罩上 | 核心编辑功能鼠标不可达。单击进入编辑或详情改用独立按钮 |
| 36 | 单元格编辑静默改值 | `DataGrid.tsx:49-53` 空串→NULL、`String(value)` | 文本列空串写成 NULL（NOT NULL 列直接失败）；对象列显示 `[object Object]` |

### 工程与测试

| # | 问题 | 证据 | 影响 / 修法 |
|---|---|---|---|
| 37 | `index.js` 是死入口 | 仍被 git 跟踪，import 的 `./lib/*.js` 已删除；`main`/`exports` 都指向 `index.ts`；`import('index.js')` 报 `ERR_MODULE_NOT_FOUND` | 注释与依赖全部过期，误指回它会立刻起不来。下一个提交里删除 |
| 38 | live 测试导入路径错误且不在测试范围 | `test/live/adapters.live.test.mjs:14-17` 写 `../src/…`（应为 `../../src/…`）；`pnpm test` glob 是 `test/*.test.mjs` 不选 `live/` | 四个非 SQLite 驱动没有任何可运行冒烟测试，"设环境变量运行"的说明是坏的 |
| 39 | 测试盲区 | 客户端 0 测试；`http.ts` 覆盖 43.47%（mongo/redis/rows/import/script 端点未覆盖）；审批只测纯函数，接线未测；无产物断言 | P0-1、P0-2 正好从盲区漏过 |
| 40 | 8 个 `@deepseek-ai/*` devDependency 零使用 | `grep '@deepseek-ai' index.ts src test` 只有 2 处注释 | `typecheck` 并未校验真实 DSH API；改为 `import type` 或删掉 |
| 41 | tsconfig 严格度缺口 | 缺 `noUncheckedIndexedAccess`/`exactOptionalPropertyTypes`/`noUnusedLocals`；`test/` 不在 tsc 内 | 源码有 78 处下标访问、112 处可选属性展开，正好是这两个开关能抓到的模式 |
| 42 | 检查脚本抓不到关键故障 | `check` 只做语法检查；`check:css` 只验主题令牌；shape 脚本只看后缀 | "全绿"给出了过强的可发布信号 |

---

## 三、P2 / P3（择要，不逐条展开）

- `approval.ts:139-150` 的 `registerApproval` 是死代码，`index.ts:89-93` 又内联了一遍同样的监听器 → 两份逻辑将来会分叉。
- `cordis.patch.yml` 的 `id: db-connections` 与包名 `dsh-database-workbench` 不一致，而 `index.ts:21` 注释声称"四者一致"（仓库约定要求一致，`dsh-proxy-routing` 是同样先例）→ 二选一：改 id 或改注释并登记例外。
- 删除连接不清历史：实测 `/state` 返回 `connections:[]` 但 `history` 仍有该连接的记录。
- 历史写放大：每次查询整份重写最多 500 条 × 8 KiB（≈4 MiB），`HISTORY_WRITE_DEBOUNCE_MS` 是死常量。
- 工具 `maxRows` 声明 1000、实际 clamp 到 5000；`db_query_history` 声明 200、实际可到 500；19 个工具的 integer/string 均无 `minimum/maximum/maxLength`。
- GET 数据端点出错仍返回 HTTP 200（`http.ts:156-196`）而 POST 走状态码映射；413 复用 `INVALID_INPUT`；POST 到 GET-only 路由落 404 而非 405。
- `store.ts:128-152` 并发 `load()` 重入会读到空状态；`connections.ts:260-281` 并发 update 丢失更新；超 200 条的合法配置会被当作损坏留档（备份名同毫秒会互相覆盖）。
- CSV 导出无公式注入防护（`= + - @` 开头不转义），`export-formats.ts:22-27`；二进制导出成 `X'<base64>'` 在 MySQL/SQLite 下非法。
- SQLite 新建库文件 0644；`stringifyCsv` 无生产调用点但有 BigInt/循环引用崩溃与公式注入问题。
- locale 222 条 zh/en 完全对齐，但约 34 条无人引用；`theme.css` 与 `css-contract.json` 有 2 个令牌未登记、1 个登记未用；错误徽标对比度约 4.1:1（<4.5）。
- 键盘可达性：标签、排序表头、侧栏操作按钮（仅 `:hover` 显示）、Toast 均不可键盘操作；Modal 无焦点陷阱。
- sourcemap 未进 `files` 却随构建产出；`/plugins/…map` 会 404。

---

## 四、已核实防护到位（不必改）

1. **认证与 CSRF 边界**：插件路由不声明 `auth`，宿主默认 `required`；实测无 cookie 401；带合法 cookie + 异源 `Origin` → **403**（宿主 `api-request-trust` 拒绝非同 authority Origin）；cookie 为 `HttpOnly; SameSite=Strict`。（宿主审核员提出的"无 Origin 校验"由此判定为已由宿主缓解。）
2. **存储**：目录 0700、文件 0600、tmp+rename 原子写、损坏先留档后空启动。
3. **SQL 注入面**：标识符全部经 `quoteIdentifier`（按方言双写引号），排序方向白名单、LIMIT/OFFSET 与筛选值全部参数化；`quoteIdentifier("c'; drop")` 正确转义。
4. **Redis 分类 fail-closed**：未列命令一律落 `write`；`EVAL/SCRIPT/CONFIG/FLUSHALL/ACL/SHUTDOWN` 均 dangerous；模块命令（`JSON.SET`）直接拒绝；60+ 写命令无一落 `read`。
5. **无命令注入**：全仓库无 `child_process`/`spawn`/`eval`。
6. **资源上限**：总结果 8 MiB、单元格 64 KiB、二进制 4 KiB 截断；HTTP body 256 KiB/8 MiB；导入 5 万行；每适配器 8 并发、全局 12 适配器，超出 `BUSY`；并发闸门与 LRU 不误关在用条目。
7. **驱动细节正确**：Mongo EJSON 往返保真（ObjectId/Date/Long 保留，`_id` 首列）；pg-cursor 正常与读满路径都关闭；MySQL `destroy` 后 `release` 是 no-op 不会污染池；SQLite 超时 terminate + 重建可用。
8. **DSH 集成**：19 个工具定义通过 DSH 自带 `assertObjectJsonSchema`/`projectToolSchema`；`webServer.register({kind:'prefix'})`、`tools/pre-execute` 的 `deny/ask` 形状、locale/slots 注册用法均正确；构建可重现（隔离副本逐字节一致）；禁用/卸载的 `ctx.effect` 回收链齐全。
9. **文档一致**：README 的 19 工具表、23 个错误码、HTTP 路由表与实现一致；`docs/README.md` 第 60 行描述准确；密码明文存储与 0600 的说明属实。
10. **无 XSS 面**：`dangerouslySetInnerHTML`/`innerHTML`/拼接 `href` 零命中；密码不回显、不进 localStorage/console。

---

## 五、覆盖盲区与未验证项

- 本机**没有**运行中的 MySQL / PostgreSQL / MongoDB / Redis：相关结论来自驱动源码、官方文档与假驱动注入，标记为 `[待真实库]` 的条目需要真实实例复核。
- 未在浏览器里做视觉验收（P0-1 是源码 + 产物字节级证据，没有截图）。
- 未实测插件禁用/卸载热替换；未实测慢速 body、多进程并发写。
- 未跑 `pnpm build`（避免改动 `lib/`），可重现性用 `/private/tmp` 副本验证。

---

## 六、建议修复顺序

**第 1 批（阻断/安全，建议立刻做）**
1. `client.tsx` 引入 `theme.css` 并重建，`check` 增加产物断言（P0-1）。
2. MySQL `execute` 加 `rowsAsArray: true`（P0-2）。
3. 读路径收口：可执行注释、`SELECT INTO`、`EXPLAIN ANALYZE`、`COPY FROM`、Mongo 阶段白名单，并给 PG/MySQL 加服务端只读事务兜底（P0-3）。
4. `allowWrites` 变更走审批或移出工具 schema（P0-4）。
5. SQLite 事务串行化（P0-5）。
6. LIKE 改线性匹配（P0-6）。
7. 修 `E''`/`$tag$` 切分并强制写路径单语句（P0-7）。

**第 2 批（数据正确性）**：行编辑按主键定位、整表导出从第一页、dryRun 显示参数、保存后关弹窗（#25/#26/#32）；URL 编辑态防脱敏回写（#29）；Redis confirm 流程与 LREM（#27/#28）；导入大小写与无表头、DECIMAL 精度、truncated 贯穿（#1-#4）；sslMode 语义与 MySQL verifyIdentity（#10/#11）；历史与 URL query 脱敏（#21/#22）；endpoint 变更清密码（#20）；删 `index.js`（#37）；修 live 测试路径（#38）。

**第 3 批（工程与打磨）**：补测试盲区（#39）、devDeps 去留（#40）、tsconfig 严格度（#41）、检查脚本加强（#42）、locale 死词条与 css 契约、键盘可达性。

**建议一并补的回归用例**：MySQL 参数化行形状；SQL 分类绕过矩阵（注释/E''/`$tag$`/INTO/EXPLAIN/COPY）；Mongo 阶段白名单；SQLite 并发事务；LIKE 过滤耗时上界；`allowWrites` 自授权链路；客户端 `export-formats`/`api`/`format` 纯模块测试；`lib/client.js` 产物断言。
