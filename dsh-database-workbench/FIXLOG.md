# 修复记录（按轮次追加）

本文件记录 2026-12-11 这一轮修复的**过程、判断与证据**，供后续审核对照。审核发现全文见 [REVIEW.md](./REVIEW.md)（由 6 名审核员的只读审核报告汇总而来），本文件中的问题编号（P0-x / P1-#编号 / P2/P3）均沿用该报告。

轮次与当时的门禁数字：第 1 轮 2026-12-11（本节，124/124）→ 独立复核轮（130/130）→ 第 9 节安全审计轮（235/235）→ 第 10 节真实 MySQL 验证轮（298/298）→ 第 11 节三轮审核后修复轮（见该节）→ 第 12 节真实 Redis 实测修复轮（624/624）→ 第 13 节五种数据库真实实例验证轮（821/821；live 66/66）。数字属于各自轮次，不代表 HEAD 当前值。

- 修复前基线：`2d27e4a feat(dsh-database-workbench): 改造为五种数据库的工作台`
- 修复后版本：`package.json` 0.3.0
- 规模：54 个已跟踪文件改动（+4685 / −1519），另有 6 个新增测试文件与 3 个新增源码/脚本文件
- 门禁结果：`tsc --noEmit` 0 错误；`node --test test/*.test.mjs` 124/124 通过；`test/live` 4 skipped；`check-css` 25/25；`check-plugin-shape` 通过；`check-bundle` 通过；客户端产物 263.94 kB（含 CSS）

---

## 1. 流程与协作方式

1. **审核**（6 名只读审核员）：SQL/数据层、驱动与连接池、宿主 API 与审批、React 客户端、跨切面安全、DSH 集成与工程。产出报告 `REVIEW.md`；主线对最严重的 7 条独立复现后再定级。
2. **修复**（7 个并行工作流，写范围互斥）：

   | 工作流 | 写范围 | 交付 |
   |---|---|---|
   | fix-sql | `src/host/sql/**`、`limits.ts` | 词法/分类器加固 |
   | fix-data | `src/host/data*.ts`、`csv.ts`、`values.ts`、`serialize.ts` | Mongo 白名单、只读事务传参、导入/精度/截断 |
   | fix-http | `http.ts`、`tools.ts`、`approval.ts`、`errors.ts`、`protocol.ts` | 审批、状态码、超时、取消信号、schema 边界 |
   | fix-store | `connections.ts`、`model.ts`、`store.ts`、`history.ts`、`paths.ts`、`sqlite-create.ts`、`index.ts` | 凭据、脱敏、历史、存储健壮性、装配 |
   | fix-drivers | `src/host/drivers/**`、`pool.ts`、`redis/commands.ts` | 行形状、并发事务、SSL、超时、池 draining、LIKE、错误映射 |
   | fix-client | `src/client/**`、`css-contract.json` | CSS 打包、行编辑定位、确认流程、竞态、可达性、i18n |
   | fix-eng | `package.json`、`tsconfig.json`、`README.md`、`cordis.patch.yml`、`scripts/check-bundle.mjs`、删除 `index.js`、根 `docs/README.md` | 工程收尾与文档 |

3. **主线保留的职责**：共享契约先行（`StatementResult.hasMore`、`RunStatementsOptions.readOnly`）、现有测试维护、最终构建、`pnpm install` 对齐 lockfile、独立复核。三处协作边界约定：
   - 现有 `test/*.test.mjs` 归主线所有，任何工作流不得修改；由此产生的两条过期断言（`hasPassword` 计入 URL 凭据、`EXPLAIN ANALYZE` 改判 dangerous）由主线更新；
   - 任何工作流不得执行 `pnpm`（仓库开启 `verifyDepsBeforeRun`，会触发自动 install 并改写 `pnpm-lock.yaml`），统一用 `node_modules/.bin/tsc`、`node --test`、`node`；
   - `lib/client.js` 只在全部客户端改动完成后由主线重建一次。
4. **独立复核**（verifier）：只读取审计 P0 修复是否真的成立、是否引入回归，结论见 `.scratch/verify-report.md`。

---

## 2. P0 处理明细

| 编号 | 问题 | 判定 | 关键改动 | 验证 |
|---|---|---|---|---|
| P0-1 | `theme.css` 从未进入客户端产物，面板无样式 | 修复 | `client.tsx` 顶层 `import './styles/theme.css'`；新增 `src/client/css.d.ts`；新增 `scripts/check-bundle.mjs` 并把 `data-plugin-css` 设为发布门禁 | 重建后 `grep -c data-plugin-css` = 1，bundle 内含 `.dbc-` 规则；check-bundle 通过 |
| P0-2 | MySQL `execute` 返回对象行，参数化查询在 `raw.map` 崩溃 | 修复 | `mysql.ts` 加 `rowsAsArray: true`；同路径修复 mysql2/promise `query()` 无 `.stream()` 的问题（无参流式改走底层连接） | 假驱动行形状用例（`test/drivers-fixes.test.mjs`）；待真实 MySQL 复核 |
| P0-3 | 只读路径可写：SQL 分类器与 Mongo pipeline 可绕过 | 修复 | ① MySQL `/*!`/`/*M!` 可执行注释在 mysql 方言下 fail-closed 判 dangerous；② `SELECT/VALUES/TABLE/WITH` 顶层 `INTO` 判 dangerous；③ `EXPLAIN` 递归分类、`ANALYZE` 一律 dangerous；④ `COPY … FROM` / `TO … PROGRAM` 判 dangerous；⑤ Mongo 读操作阶段白名单（`$out/$merge/$function/$accumulator/$where/$documents`，含 `$facet/$lookup` 嵌套）；⑥ 读路径传 `readOnly: true`，PG `BEGIN READ ONLY`、MySQL `START TRANSACTION READ ONLY` 兜底 | 绕过样例逐个判 dangerous；正常 SQL 不误杀；Mongo 危险阶段返回 `UNSUPPORTED_OPERATION`；驱动层 readOnly 用例 |
| P0-4 | `allowWrites` 可由模型自行打开 | 修复 | `approval.ts`：`db_connection_create` 显式 true → ask；`db_connection_update` false→true → ask（reason 含连接名与新值）；`db_connection_delete` → ask | 审批 allow/deny/ask 矩阵用例 |
| P0-5 | SQLite 单连接事务串扰，静默丢写 | 修复 | `sqlite.ts` 适配器级互斥：单请求与整段 `runStatements` 都持锁，事务全程独占；等待中取消可摘除；`withAbort`/超时只丢弃本实例；worker `error/exit` 通过 `onLost` 清缓存 | 真实 SQLite 并发事务用例；待复核 |
| P0-6 | `LIKE→正则` 的 ReDoS 可冻结主线程 | 修复 | 新增 `drivers/like.ts` 线性匹配，替换 SQLite/MongoDB 的正则实现 | 长表名 + 50/250 个 `%` 的耗时用例；语义（`%`/`_`/大小写）对齐 |
| P0-7 | PG 切分器被 `E'\''`、`a$b$` 吞并后续语句，审批失效 | 修复 | `tokenize.ts`：`E''`/`e''`/`U&''` 只在标识符边界识别 `\` 转义；`$tag$` 校验左边界；`splitStatements` 与 `keywordsOutsideQuotes` 共用同一遍历；顺带修正 SQLite 误当 MySQL 处理反斜杠的问题 | 原绕过样例切成 2 条并判 `write,dangerous`；审批从放行变 ask |

---

## 3. P1 处理明细

编号沿用 `REVIEW.md` 的 P1 表格。

### 3.1 SQL 与数据层

| 编号 | 问题 | 判定 | 改动 |
|---|---|---|---|
| P1-1 | 截断标记丢失、静默少返回行 | 修复 | `toResultSet` 只信 `statement.truncated/hasMore`，删除 `rowCount >= maxRows` 启发式；`tablePage.truncated` 如实返回；count 失败写入 `warnings` |
| P1-2 | DECIMAL/NUMERIC 经 `Number()` 丢精度 | 修复 | `values.ts`：定点类型保留原始字符串；float 保持 number；整数仅安全范围内转换 |
| P1-3 | 导入按大小写敏感取源列 → 整行 NULL | 修复 | 表头/映射/目标列全部大小写不敏感；`header:false` 无 mapping 时按目标列顺序位置映射；`stopOnError` 生效 |
| P1-4 | 分页无稳定排序，翻页重复/漏行 | 修复 | `data-sql.ts`：主键经 describe 获取并缓存（60s / 100 条，失败退化无排序）；无 sort 默认按主键，有 sort 追加主键 tiebreaker |
| P1-5 | CSV 丢单列空行、未闭合引号静默接受 | 修复 | 保留 `""`、`,` 显式空值行；EOF 在引号内抛「第 N 行有未闭合的引号」 |
| P1-6 | `PRAGMA name(value)` 判 read | 修复 | 带参数（`=` 或括号）判 dangerous；只读白名单读；其余无参保守判 write |
| P1-7 | `WITH … FOR SHARE/NO KEY` 判 read | 修复 | WITH 分支同样检查锁读短语，补 `NO KEY SHARE/UPDATE`、`KEY SHARE`、`NOWAIT`、`SKIP LOCKED` |
| P1-8 | 错误信封不一致（校验在 try 外 → reject） | 修复 | `data.ts` / `data-sql.ts` / `data-nosql.ts` 的连接解析与参数校验全部移入 try，统一 `{ok:false,error}`；无有效连接时不写历史 |

### 3.2 驱动与连接池

| 编号 | 问题 | 判定 | 改动 |
|---|---|---|---|
| P1-10 | `sslMode` 语义不成立（prefer≡require、Mongo 静默明文、URL 被忽略） | 修复 | 新增 `drivers/ssl.ts` 统一解析 URL query 与 TLS 不支持判定；四驱动各自实现 prefer 只回落一次、require 加密不校验、verify-full 校验链+主机名；URL 的 `sslmode/tls/ssl` 生效 |
| P1-11 | MySQL `verify-full` 不校验主机名 | 修复 | 追加 `ssl.verifyIdentity: true` |
| P1-12 | MySQL 超时不取消查询且连接回池 | 修复 | 超时（`TIMEOUT` / `PROTOCOL_SEQUENCE_TIMEOUT`）时 `destroy()`，不再 `release()` |
| P1-13 | 池失效/LRU 淘汰打断在途任务 | 修复 | `pool.ts` 加 draining/onIdle/retired，invalidate、配置哈希变化、空闲回收、容量淘汰、dispose 都等在途归零；PG `MAX_POOLS` 淘汰同理 |
| P1-14 | Redis 库号静默截断到 15 | 修复 | 越界/非数字报 `INVALID_INPUT`；记录字段、per-request、URL 路径与 `?db=` 全部校验 |
| P1-15 | Redis keyspace / Mongo 元数据无超时 | 修复 | Redis `scan/get/test` 用 `raceCommand` 超时；Mongo `listTables/describe` 的元数据命令加 `maxTimeMS` + `AbortSignal.timeout` |
| P1-16 | Redis 命令解析丢空串参数 | 修复 | `parseCommandLine` 记录「token 已开始」，`SET k ""` 解析出 3 个 token |
| P1-17 | 事务失败语义跨驱动不一致 | 修复 | MySQL/SQLite 事务内任一条失败即整体回滚（`stopOnError` 只决定是否继续执行），与 PG 对齐 |
| P1-18 | IPv6 括号、URL query 丢失 | 修复 | `endpoint.ts` 去 MySQL/PG host 的方括号、Mongo 拼接补括号；`schema/sslmode/tls/ssl/authSource` 合并，优先级：显式字段 > URL query > 默认 |
| P1-19 | 错误分类死分支 | 修复 | 按 `name`/数字 code/消息前缀匹配：Mongo 18/13/8000 → AUTH_FAILED、`MongoNetworkError` → CONNECTION_FAILED、ioredis `READONLY` → WRITES_DISABLED、`LOADING` → BUSY、PG 连接断开 → CONNECTION_FAILED、MySQL errno 1045 等 |

### 3.3 宿主、安全与配置

| 编号 | 问题 | 判定 | 改动 |
|---|---|---|---|
| P1-20 | 改 endpoint 保留旧密码 → 凭据被发往新主机 | 修复 | `connections.update` 在 type/host/url 实际变化且未显式给新密码时删除旧密码，返回 `passwordCleared: true`；读-改-写移入 store 队列 |
| P1-21 | URL query 里的密码不脱敏、`hasPassword` 忽略 URL | 修复 | `maskUrl` 对敏感 query 参数打码；新增 `urlHasPassword`，`toView.hasPassword` = 字段密码 或 URL 凭据 |
| P1-22 | 查询历史明文保存敏感 SQL、且可被模型读回 | 修复 | `history.ts` 新增 `redactHistoryText`（AUTH / IDENTIFIED BY / PASSWORD(...) / SET PASSWORD / requirepass / ACL SETUSER），写入与加载都脱敏；删除连接时清其历史 |
| P1-23 | 危险确认只是客户端布尔 | **设计性接受**（见 §4.2） | HTTP 仍要求 `confirm:true`，服务端不注入；补 Sec-Fetch-Site 纵深防御 |
| P1-24 | SQLite 任意路径建库、文件 0644 | 修复 | 建库 `wx` + 0600；拒绝 `~/.ssh`、`~/.aws`、`~/.dsh`、`~/.gnupg`、`~/.kube`、`/etc`、`/usr`、`/System`、`/bin`、`/sbin` 等（按展开路径 + 最近存在祖先 realpath 判断，防符号链接绕过） |

### 3.4 客户端

| 编号 | 问题 | 判定 | 改动 |
|---|---|---|---|
| P1-25 | 行编辑按 `rowIndex` 定位，翻页后写错行 | 修复 | `changes` 改为「主键快照 → {key, 列名→值}」；翻页/排序/筛选/刷新/改 pageSize 前若有未保存修改，弹确认（丢弃并继续 / 取消） |
| P1-26 | 整表导出从当前页开始 | 修复 | 固定从第 1 页、每页 500 循环到上限，筛选用「已应用」条件 |
| P1-27 | Redis 命令台写死 `confirm:true` | 修复 | 两阶段：先不带 confirm，收到 `APPROVAL_REQUIRED` 弹确认框（命令 + 分类），确认后带 confirm 重试 |
| P1-28 | Redis 列表「删除这一行」删光同值元素 | 修复 | `LREM count 1`，确认文案明确「只删第一个匹配元素」 |
| P1-29 | 编辑态 URL 回写脱敏串覆盖真实凭据 | 修复 | URL 编辑态只读 + 「重设 URL」；提交前拒绝含 `***:***` 的未重设值；密码不回显 |
| P1-30 | Mongo `replaceOne` 无确认 | 修复 | 覆盖写前确认，展示 `_id` 与顶层字段差异；`writesAllowed === true` |
| P1-31 | 错误被吞（describe 失败伪装成无主键、schema 失败无提示） | 修复 | describe 失败单独展示「表结构加载失败」+ 重试；PG schema 与侧栏各层加载失败显示错误条 + 重试 |
| P1-32 | dryRun 不显示参数、弹窗不关、多行非事务 | 修复 | 预览显示 SQL + 参数；成功后关闭；多行逐行收集成功/失败并以可关闭横幅列出「主键 · 错误」 |
| P1-33 | 视图未按 `tab.id` 加 key，切标签串台/丢状态 | 修复 | `key={tab.id}`，已打开标签保持挂载（隐藏非活动项），SQL/分页/筛选/未保存编辑切回不丢 |
| P1-34 | 请求无取消/序号，乱序覆盖 + running 提前复位 | 修复 | DataView/SqlView/MongoView/树加载统一 AbortController + 序号；SqlView 只由最新请求复位 running；筛选改「草稿 + 应用」 |
| P1-35 | 双击行内编辑被遮罩挡住 | 修复 | 可编辑网格单击即编辑（Enter/F2 也可）；只读网格单击看详情 |
| P1-36 | 单元格转换静默改值 | 修复 | 空串与 NULL 显式区分（提供「∅ 置为 NULL」）；JSON 列不显示 `[object Object]`，非法 JSON 不提交 |
| P1-37 | CSV 公式注入、二进制 SQL 非法 | 修复 | 导出对 `= + - @ \t \r` 前缀加 `'`；二进制 SQL 按方言 `X'<hex>'` / `decode('<hex>','hex')` |

### 3.5 工程与测试

| 编号 | 问题 | 判定 | 改动 |
|---|---|---|---|
| P1-38 | `index.js` 死入口 | 修复 | 删除 |
| P1-39 | live 测试导入路径错误且不在测试范围 | 修复 | 改为 `../../src/...`；新增 `test:live` 脚本；无环境变量时全部 skip（实测 4 skipped） |
| P1-40 | 测试盲区（客户端 0 覆盖、HTTP 端点未覆盖、审批接线未测、无产物断言） | 部分修复 | 新增 6 个测试文件（SQL 12、数据 14、HTTP/审批 11、存储 12、驱动 42、客户端 17）；新增 `check-bundle` 产物断言。仍无 React 组件测试栈 |
| P1-41 | 8 个 `@deepseek-ai/*` devDependency 零使用 | 修复 | 删除 7 个；`@types/pg` 保留（pg 8.23.1 不自带类型，删除会 TS7016，已在记录中复核） |
| P1-42 | tsconfig 严格度缺口 / 检查脚本抓不到关键故障 | 部分修复 | tsconfig 纳入 `test/**/*.mjs` 语法检查（`allowJs` + `checkJs:false`）；`check` 增加 `check-bundle`。`noUncheckedIndexedAccess` 等开关未启用（会引发全库改动，建议单独一轮） |

---

## 4. 关键设计取舍

### 4.1 `allowWrites` 变更走审批，而不是禁止工具修改
连接配置工具仍需与 UI 能力对齐（模型也能帮用户开写权限），因此保留字段，但在 `tools/pre-execute` 把「create 显式 true」「update false→true」和「delete」都升级为 `ask`。这样模型不可能在无人确认的情况下自己提权，同时不牺牲正常使用路径。

### 4.2 危险 HTTP 操作仍是客户端 `confirm` 布尔：「设计性接受」
审核建议改成服务端一次性确认令牌。最终判断为**不引入**，理由：
- 威胁模型里能拿到会话 cookie 的攻击者（同源 XSS、同机脚本）与 UI 权限等价；即使换成服务端令牌，令牌也由同一会话申请，不改变可利用性；
- 宿主已拒绝异源 Origin（实测 403），cookie 为 `HttpOnly; SameSite=Strict`，跨站 CSRF 不成立；
- 真正有价值的加固是「危险操作必须显式确认 + 审批通道」，已在工具路径由 `tools/pre-execute` 覆盖、在 HTTP 路径由 `confirm:true` 要求，并补了 `Sec-Fetch-Site` 纵深防御。
残余风险：同源脚本可直接带 `confirm:true` 调用写接口——与它直接操纵 UI 等价，记录在案。

### 4.3 EXPLAIN 一律保守判 dangerous
`EXPLAIN ANALYZE` 会真正执行被解释语句（PG 的 CTAS、MySQL 的 DML），而 `EXPLAIN (ANALYZE FALSE)` 实际不执行。解析布尔选项收益低、漏判代价高，故 `EXPLAIN` 后接写语句或任何 ANALYZE 一律 dangerous。

### 4.4 `COPY … TO '<file>'` 保持 `write`
审核建议 `TO` 与 `FROM` 同判 dangerous。最终只把 `COPY … FROM`（写入数据）与 `… PROGRAM`（执行 OS 命令）升级为 dangerous，单纯 `COPY … TO` 仍是 write——用户导出数据是常见操作，且受 `allowWrites` 与审批通道节制。若后续认为文件外泄风险不可接受，可再收紧。

### 4.5 Redis 列表行删除用 `LREM count 1`
宿主 `redisWrite` 目前只支持 value + count，没有按索引删除的能力。`count:1` 保证只删第一个匹配项，避免原实现的「删光全部同值元素」；确认文案明确说明。重复值场景若要精确按索引删，需要扩展宿主写接口，留待后续。

### 4.6 `verify-ca` 映射为 `verify-full`
URL query 里的 `sslmode=verify-ca` 在四档模型里没有对应档位，选择映射到更严格的 `verify-full`（校验证书链 + 主机名）。如需 `verify-ca` 的宽松语义，需要给协议加第五档。

### 4.7 只读路径用数据库级只读事务兜底
分类器再严也只是文本判断，`SELECT setval()`、`pg_read_file()` 这类函数副作用无法靠关键字覆盖。因此在读路径加 `readOnly` 并让 PG/MySQL 用只读事务包裹，作为纵深防御；SQLite 本来就以 `readOnly` 打开；Mongo 无对应机制，改由阶段白名单约束。

### 4.8 历史脱敏用模式匹配而非 SQL 解析
历史记录需要低成本、可预测的脱敏。采用「已知敏感字面量模式」列表（AUTH / IDENTIFIED BY / PASSWORD(...) / SET PASSWORD / requirepass / ACL SETUSER 等），覆盖常见场景；冷门扩展命令可能漏网，规则集中在 `history.ts` 一处，便于扩展。

### 4.9 SQLite 以串行化换取正确性
单 worker + 单 `DatabaseSync` 是既有架构，改成每请求独立连接成本与风险更高。用适配器级互斥把所有请求串行执行，牺牲并发换取「事务绝不串扰」；SQLite 本身的写入并发也有限，实际影响可接受。

### 4.10 `@types/pg` 不删
`pg@8.23.1` 不自带类型，`postgres.ts` 的 `await import('pg')` 在 strict 下删除 `@types/pg` 会报 TS7016（已隔离复现）。其余 7 个 `@deepseek-ai/*` devDep 确认零引用后删除；插件继续以「纯结构类型 + DSH 自带校验器」方式对接 DSH API，不引入值导入。

### 4.11 `cordis.patch.yml` 的 id 不重命名
`id: db-connections` 与包名 `dsh-database-workbench` 不一致，违反仓库命名约定，但重命名会破坏既有 profile 挂载与客户端面板 id / locale 命名空间。选择登记为命名例外并说明理由，而不是重命名。

---

## 5. 验证证据（最终一次运行）

| 检查 | 结果 |
|---|---|
| `node_modules/.bin/tsc -p tsconfig.json --noEmit` | exit 0，0 错误 |
| `node --test test/*.test.mjs` | 135 tests / 135 pass / 0 fail |
| `node --test test/live/*.test.mjs` | 4 skipped / 0 fail（无真实库环境变量） |
| `node ../scripts/check-css.mjs` | 29/29 通过 |
| `node scripts/check-bundle.mjs` | 8 项全部通过（入口 id、槽位注册、CSS 标记、样式注入代码、产物大小 ≥100 KiB、`.dbc-` ≥100 次、CSS 规则 ≥50 条、主题令牌 ≥20 次） |
| `node ../scripts/check-plugin-shape.mjs` | 全部通过 |
| `tsdown` 重建 | `lib/client.js` 274.83 kB（此前 219.99 kB，增量主要是 CSS、交互与无障碍） |
| `git diff --check` | 无空白错误 |
| 独立复核 | 见 `.scratch/verify-report.md` |

新增测试文件：`test/sql-safety-fixes.test.mjs`（12）、`test/data-fixes.test.mjs`（14）、`test/http-approval-fixes.test.mjs`（11）、`test/connections-store-fixes.test.mjs`（12）、`test/drivers-fixes.test.mjs`（42）、`test/client-fixes.test.mjs`（17）。

---

## 6. 未验证 / 残余风险

1. **四种非 SQLite 驱动没有真实服务器验证**：MySQL / PostgreSQL / MongoDB / Redis 本机均未运行，相关结论来自驱动源码、官方文档、假驱动注入与单测。需要真实实例复核的点：MySQL 数组行与 raw stream、TLS 不支持回落、`verifyIdentity`、只读事务；PG `BEGIN READ ONLY` 与明文服务器 SSL 回落；Redis 明文服务器握手、连接态命令丢弃后的行为；Mongo `maxTimeMS`/TLS 参数覆盖。
2. **浏览器交互未做视觉/交互回归**：客户端修复经过 typecheck 与纯模块单测，但行编辑快照、两阶段确认、焦点陷阱、标签保活等没有组件测试栈，建议在页面里手工过一遍。
3. **严格度开关未启用**：`noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` 会引发全库改动，本轮未做，建议单独一轮（可配合 `pnpm typecheck` 全量验证）。
4. **`confirm` 布尔的设计性接受**（§4.2）与 **`COPY … TO` 保持 write**（§4.4）是明确的取舍，不是遗漏；后续如需更强保证可再收紧。
5. 历史脱敏、URL 脱敏、SQL 分类都是「已知模式」策略，无法覆盖所有方言扩展；建议后续用真实库样本做回归语料。

### 6.1 元数据路径的只读事务缺口
`readOnly` 已覆盖用户 SQL、表分页、COUNT 与纯读脚本；`listDatabases` / `listTables` / `describe` / `schemaContext` 走的是驱动自带的元数据查询，没有包只读事务。这些语句由驱动生成、不接受用户文本，风险面远小于用户 SQL，属纵深防御缺口而非可利用漏洞，已在 README 的「限制」中声明。

### 6.2 历史脱敏的剩余边界
脱敏是模式匹配而非 SQL 解析：注释正文里写的密码（`/* password is x */`）不遮蔽；`PASSWORD 'a' || 'b'` 这类多段拼接只遮蔽第一个字面量；MySQL 字符集 introducer 的个别形态未纳入。这些边界已在 README 与 `.scratch/fix-store.md` 记录，规则集中在 `history.ts` 便于继续扩展。

### 6.3 MySQL 会话级模式
`ANSI_QUOTES`（双引号变标识符）与 `NO_BACKSLASH_ESCAPES` 会与词法器默认规则分歧，无法从 SQL 文本判断，依赖驱动侧只读事务兜底。需要在真实 MySQL 上按会话模式复核。

---

## 7. 独立复核与二轮修复

独立复核（verifier）结论：审核报告列出的 **P0-1～P0-7 指定复现全部通过，无回退或假修复**，门禁全绿；同时发现 1 个本轮新引入的密码展示面与 3 处强度不足，已做第二轮定点修复：

| 复核发现 | 处置 | 验证 |
|---|---|---|
| **新回归**：审批卡 `reason`/`displayReason` 展示 SQL/Redis 原文，`AUTH u p`、`IDENTIFIED BY 'p'` 会明文显示密码 | `approval.ts` 的展示文本统一先走 `redactHistoryText(detail, kind)` 再截断（kind 区分 sql / redis-command / mongo），规则仍只在 `history.ts` 一处；执行参数与审批判定不变 | 审批用例断言 reason 与 displayReason.zh/en 均不含密码；全量 130/130 |
| 历史脱敏可被注释分隔绕过：`IDENTIFIED /*c*/ BY 'x'`、`PASSWORD E'…'`、`IDENTIFIED WITH … AS '…'`、`ACL SETUSER ">pass"` 等 | 分隔符允许「空白 / `/*…*/` / `--`」交替；补齐 `IDENTIFIED [WITH…] AS`、`PASSWORD(...)`、`SET PASSWORD`、`ALTER ROLE … PASSWORD`、`CONFIG SET requirepass`、`ACL SETUSER` 引号形态；正常 SQL 做了不误伤断言 | 13/13 专项用例；全量 130/130 |
| MySQL 反引号内误用反斜杠转义：`` SELECT `x\` INTO OUTFILE … `` 被判 read | 反引号只认双写、反斜杠按字面；未闭合的各类引号与 dollar-quote 一律 fail-closed 判 dangerous | 走私样例判 dangerous 且审批 ask；正常反引号不误判；16/16 专项用例 |
| `check-bundle` 只查三个字符串，184 字节假产物也能通过 | 增加 5 项强度地板（产物大小、`.dbc-` 次数、CSS 规则条数、主题令牌数、样式注入代码），正/负路径各四类验证 | 真实产物 8 项通过；假产物、截断产物、无 CSS 产物、缺失产物均 exit 1 |

二轮修复后再次跑门禁：`tsc` exit 0、`node --test test/*.test.mjs` **130/130**、`test/live` 4 skipped、`check-bundle` 8 项通过、`check-css` 25/25、`check-plugin-shape` 通过、`git diff --check` 无问题。复核报告中其余两条（`readOnly` 仅覆盖部分路径、`check-bundle` 曾是启发式）分别按 §6.1 记录与本节加固处理。

---

## 8. UI 审核与浏览器实测

用户要求对界面做审核与测试，且实测后反馈了「按钮上没有文字」「没有连接时有重复的创建入口」两个问题。为此新增一名 UI 审核/测试成员，用 **headless Chrome + 手写 CDP**（Node 24 自带 WebSocket，本机没有 playwright npm 包）驱动真实浏览器，认证 cookie 由 `dsh-web-ui-access` 技能生成；先用宿主 API 造 SQLite 演示库与测试连接，再走 UI 完整流程（对象树 → 数据网格 → SQL 查询 → 历史 → 编辑表单 → 危险操作确认 → 导出 → 窄视口），全程截图并采集控制台错误，结束后清理测试数据。

### 8.1 首轮发现

| 级别 | 问题 | 根因 |
|---|---|---|
| **P0** | 深色主题下所有主按钮「白底白字」不可见（新建连接 / 保存 / 执行 / 预览执行） | `.dbc-button--primary` 用 `--dsw-alias-brand-primary` 作背景却写死 `color:#fff`；DSH 深色主题的品牌主色是浅色（`#f9fafb`），正确前景是 `--dsw-alias-label-primary-foreground`（`#0f1115`） |
| P1 | 侧栏高度不铺满、拖拽出现死区/压过 splitter | `.dbc-sidebar` 固定 `width:300px` 且无 `flex/height`，宽度由外层内联控制 |
| P1 | 关闭标签直接丢弃未保存的 SQL 草稿与行内编辑 | 关闭标签只做 `closeTab`，没有 dirty 状态与确认 |
| P1 | 编辑态「测试连接」测的是旧配置 | 未改密码时直接 `{ id }` 调 `/test` |
| P1 | 改 endpoint 后密码被清空但界面无提示 | `passwordCleared` 字段未被客户端消费 |
| P1 | 分页 `warnings` 被丢弃 | `api.ts` 的响应类型缺字段，UI 不展示 |
| P1 | Mongo / Redis 也提供「新建查询」，打开必然报错的 SQL 标签 | 只判断 `supported`，未用 `capabilities` |
| P2 | 15 项（硬编码文案、导出菜单不关、错误后旧结果不清理、Modal 不锁滚动、表单/草稿无脏检查、toast 对比度、label 未关联、键盘可达性等） | — |

### 8.2 修复

- **主按钮**：改用 `--dsw-alias-button-primary-fill` / `--dsw-alias-button-primary-hover` / `--dsw-alias-label-primary-foreground`；同步修 toast（`--dsw-alias-toast-bg` / `--dsw-alias-toast-label`）与主按钮上的加载圈（`currentColor`）。实测对比度：深色 **18.08:1**、浅色 **18.9:1**。
- **空态去重**：侧栏 `EmptyState` 去掉 action，主区保留唯一文本 CTA，侧栏头部 icon-only `+` 保留。
- **侧栏**：宽度/高度改 100%，容器宽度只由外层控制；220px 不再压 splitter、480px 无死区。
- **未保存保护**：视图通过 `onDirtyChange` 上报，Panel 维护 `dirtyTabs`，关闭标签前确认（「保留 / 丢弃并关闭」，文案在复验后按建议改为保留/丢弃并关闭）。
- **测试连接**：一律用当前表单构造 `profile` 调用；客户端拿不到已保存密码/脱敏 URL，失败提示里说明。
- **其它**：`passwordCleared` toast、分页 warnings 提示、按 `capabilities` 决定「新建查询」打开 SQL / Redis 视图且 Mongo 不提供入口、导出菜单 Esc/外部点击关闭、Modal 锁背景滚动、SQL/数据出错清旧结果、若干硬编码文案走 locale、`focus-visible` 与 `htmlFor`。

### 8.3 复验结果

10/10 项通过，无阻断、无回归；干净重载后控制台 0 error / 0 exception / 0 个非 2xx（复验中故意的不可达连接 504/502 除外，UI 以本地化错误提示呈现）。主题在深/浅色间真实切换后已恢复原设置。截图 23 张在 `/private/tmp/ui-audit2/`，报告在 `.scratch/ui-reverify.md`。

| 复验项 | 结果 |
|---|---|
| 主按钮深/浅色可见（对比度 18.08:1 / 18.9:1） | 通过 |
| 0 连接时主区 1 个 CTA、侧栏 0 个按钮 | 通过 |
| 侧栏拖到 220/480px 无死区、高度铺满 | 通过 |
| 关闭未保存标签弹确认，取消可保留 | 通过 |
| 编辑态测试连接请求体使用表单值（无 id） | 通过 |
| 改 endpoint 保存后出现密码清除提示且 `hasPassword=false` | 通过 |
| Mongo 无「新建查询」入口、Redis 打开 Redis 视图、SQL 仍可新建查询 | 通过 |
| 导出菜单 Esc / 外部点击关闭 | 通过 |
| Modal 打开时背景不可滚动 | 通过 |
| 控制台 0 错误、测试数据清理、主题恢复 | 通过 |

### 8.4 UI 侧遗留（记录在案）

1. 对不可达主机的「测试连接」要等驱动超时才返回（约数十秒），期间保存禁用且没有取消按钮——属驱动超时行为，可后续加中断。
2. Mongo 选中时标签栏 `+` 整体隐藏而非置灰；满足「不出现会打开 SQL 的入口」，但从可发现性角度可改为禁用态 + 说明。
3. 键盘树导航与 splitter 可聚焦成本较高，本轮未做；标签、排序表头、Modal 焦点陷阱、Toast 键盘关闭已完成。
4. 关键交互（行编辑快照、两阶段确认、标签保活等）由真实浏览器人工走查覆盖，仓库仍没有 React 组件测试栈。

---

## 9. 2026-12-14 安全审计修复轮

- 审计报告：`/Users/lz/dsh-plugins/audit-dsh-db-connections/REPORT.md`（5 路并行审计，76 条发现：P0×3 / P1×10 / P2×36 / P3×27）
- 本轮范围：**全部 P0 + 全部 P1**，外加与它们同文件的 P2/P3（逐条状态见审计目录的 `FIX-STATUS.md`）
- 修复前基线：`tsc --noEmit` 0 错误；`node --test test/*.test.mjs` 135/135
- 修复后：`tsc --noEmit` 0 错误；`node --test test/*.test.mjs` **235/235**；`check-bundle`、`check-css`（29/29）、`node --check lib/client.js` 全部通过；客户端产物 293.22 kB（+18.26 kB）
- 规模：43 个已跟踪文件改动（+3022 / −320），8 个新增文件（1 个客户端纯函数模块、1 个宿主票据模块、6 个测试文件）
- 协作方式：7 个并行工作流（写范围互斥）+ Lead 定契约、接线、复核、重建产物；契约见 `/private/tmp/fix-contract.md` 的归档说明

### 9.1 P0 处理明细

| 编号 | 问题 | 关键改动 | 验证 |
|---|---|---|---|
| P0-1 | PostgreSQL 的 `--` 注释在 `\r` 处结束，词法器只认 `\n`：`DELETE … -- x\r; DROP TABLE victim;` 被判成一条 write，DDL 不经审批执行 | `tokenize.ts` 行注释按 `\r`/`\n` 先出现者结束（`\r\n` 算一个）；`postgres.ts` 写语句强制 `queryMode: 'extended'` + 按 PG 词法预检「一条切片多条命令」直接拒绝（字符串 / dollar-quote / 嵌套块注释内的分号不误杀） | `test/sql-cr-and-approval-fixes.test.mjs`（三形态分类 + 审批 ask）；`driver-hardening`（`\r`/`\n` 走私拒绝、CRLF 与字符串内 `\r` 不误杀）；Lead 独立探针：`\r` 版本现在切成 `[DELETE, DROP]` 且 `decidePreExecute` 返回 `ask` |
| P0-2 | HTTP 写通道不经审批，且 `/action` 可无审批打开 `allowWrites` | 新增 `src/host/http-confirmation.ts`（服务端签发、绑定请求体、一次性、90s）；`/confirm/issue` 端点；`/action` 的写开关任一方向变化都要票据，false→true 还要求 `confirmName` 逐字相等；`/script`、`/rows/delete`（多 key）、`/mongo/write`（5 种写）、`/redis/command`（dangerous）、`/redis/write`（del/rename）、`/history/clear`、SQLite `ATTACH` 全部收口 | `test/http-confirmation.test.mjs` 13 条；更新 `http-approval-fixes` 里「`confirm:true` → 200」的旧断言 |
| P0-3 | 危险操作「确认」是请求体布尔，服务端无法验证 | 票据通过后由 HTTP 层向数据服务传 `confirm: true`（服务端内部结论，不再相信 body.confirm）；`confirm` 字段保留但无授权语义 | 同上：无票 403 `CONFIRM_REQUIRED`、重放 `CONFIRM_INVALID`、换 SQL 失效、过期 `CONFIRM_EXPIRED` |

### 9.2 P1 处理明细

| 编号 | 问题 | 关键改动 |
|---|---|---|
| P1-1 | 语句失败仍返回 `ok:true`、历史记成功 | 契约 A：`failedCount` / `rolledBack` / `irreversible`；失败时 `ok:false` + `SCRIPT_PARTIAL_FAILURE`，保留 `statements` / `results`；历史按真实结果记账；客户端横幅区分「全部成功 / 已整体回滚 / 不可回滚」 |
| P1-2 | 审批文案把 `\r` 折叠成空格，`--` 后的真实语句看起来像注释 | 文案按原始内容展示：`\r`→`␍`、`\n`→`⏎`、`\t`→`⇥`、零宽/BOM→`U+XXXX`；逐条列出全部危险语句（≤20 条）并按头尾保留截断 |
| P1-3 | MySQL DDL 隐式提交让「回滚」成假象 | 结果信封标 `irreversible: true`（失败前出现过 dangerous 语句或未开事务），历史与界面均可见 |
| P1-4 | SQLite COMMIT 失败后事务残留在 worker | COMMIT / ROLLBACK 失败即丢弃 worker 并返回 `TRANSACTION_STATE_UNKNOWN`；回归测试证明后续事务可正常开始、无残留数据与写锁 |
| P1-5 | 行写 key 由调用方声明，不校验主键 | `assertKeyCoversPrimaryKey`（key 必须覆盖全部主键列，大小写先对齐）；`affectedRows > 1` → `MULTI_ROW_AFFECTED`；批量删除按实际影响行数 ≤ 500；无主键表拒绝行级写 |
| P1-6 | Mongo 批量写审批文案不含 filter | 文案带 `op + 集合 + filter 全文`；空/缺省 filter 明确写「无条件：将删除/修改集合内全部文档」；单文档写也触发审批 |
| P1-7 | Redis `SELECT` 污染共享客户端 | `SELECT` 加入连接态命令（执行后丢弃客户端）+ 适配器侧库号校正 |
| P1-8 | 两个宿主实例并发写连接文件，后写者整份覆盖且无留档 | 文件加 `revision` + 写前 reload + rename 前后双检 + 内容指纹；冲突返回 `CONFLICT`（409）并 adopt 磁盘版本；退出兜底冲突写 `*.conflict-*` |
| P1-9 | MySQL/PG 主键标 `PRI`，客户端只认 `PK`，行编辑入口整体失效 | 驱动侧 describe 统一输出 `'PK'`；客户端归一化为 `PK/PRI/P` 大小写不敏感纯函数 |
| P1-10 | SQLite int64 读取失败 / JSON 导入大整数静默改值 | worker 开 `readBigInts`（安全范围内转 number，超出保留字符串）；`parseJsonText` 在 `JSON.parse` 前把超 2^53-1 的整数字面量转字符串 |

### 9.3 顺带修掉的 P2/P3（与 P0/P1 同文件，成本低）

- **A 系列**：`LOAD DATA` 判 dangerous、只读语句里的副作用函数黑名单（`dblink*` / `pg_read_file` / `pg_terminate_backend` / `pg_advisory*` / `LOAD_FILE` / `load_extension` 等）、EXPLAIN 裸表名判 read、无 WHERE 的 UPDATE/DELETE 判 dangerous、SQLite `[标识符]`、PRAGMA 带参只读白名单、`/query` 执行分类切片。
- **B 系列**：PG 归还前 `DISCARD ALL`（失败销毁）、MySQL 归还前兜底 `ROLLBACK` 与会话级命令销毁、SQLite per-request `readOnly`（`query_only`）、导入 NULL / DEFAULT 三态。
- **C 系列**：`/history/clear` 要票据、SQLite `ATTACH` 默认拒绝。
- **D 系列**：Redis 危险名单扩展、Mongo 单文档写审批与空 filter / `$where` 拒绝、Mongo 默认库不再回落 admin、结构化 SET 覆盖非 string 键报 CONFLICT、值不 trim、`autoResendUnfulfilledCommands: false`、写超时文案「可能已执行」。
- **E 系列**：历史脱敏补 Mongo JSON 与连接串 userinfo、历史截断标记、原子写 fsync、留档信息经 `/state` 回显并在面板顶部提示、退出时同步落盘、SQLite 外部文件标记 `externalFile`、确认文案（批量删除带表名/主键样本/范围、删除连接说明密码与历史永久丢失）。

### 9.4 复验

```
cd dsh-database-workbench
../node_modules/.bin/tsc --noEmit            # 0 错误
node --test test/*.test.mjs                  # 235 pass / 0 fail
cd .. && node_modules/.bin/tsdown --config dsh-database-workbench/tsdown.config.mjs
cd dsh-database-workbench && node --check lib/client.js && node scripts/check-bundle.mjs
node ../scripts/check-css.mjs                # 29/29
```

独立复核（Lead，不依赖工作流自测）：

- P0-1：直接 import `classifyScript` + `decidePreExecute`，`DELETE FROM t -- x\r; DROP TABLE victim;` → 2 条语句（`DELETE` / `DROP`，均 dangerous）、审批返回 `ask`、文案含 `␍`。
- P0-2/P0-3：真实 `createApiHandler` + 自建 SQLite，`/script DROP` 无票 403、`/action` 提权无票 403、`confirm:true` 不再放行（由 `http-confirmation` 用例覆盖）。
- P1-8：两个 store 实例并发写同一临时目录：修复前磁盘只剩后写者，修复后后写者 `CONFLICT`、磁盘保留先写者、重试后两条都在。
- 更新既有测试里的旧断言 9 处以上（分布在 `unit` / `sql-safety-fixes` / `data-fixes` / `drivers-fixes` / `http-approval-fixes` / `nosql-fixes`），全部是「编码了本轮被修复的错误行为」的旧断言，逐条在对应测试注释与审计目录 `FIX-STATUS.md` 里说明。

### 9.5 残余风险（未修，记录在案）

1. **票据不证明人类在场**：同系统用户的进程（含 bash 模型）仍可先 `/confirm/issue` 再执行；认证边界仍是本机会话 cookie。要根治需要宿主提供非 HTTP 的用户在场通道或 OS 级隔离。
2. **CAS 有极短 TOCTOU 窗口**：两个进程恰好同时进入「读 → rename」时仍可能互相覆盖；强互斥需跨进程锁。留档信息也只能在「解析失败/丢弃记录」时出现，手工删除的备份文件不会被自动清理。
3. **MySQL / PostgreSQL / MongoDB / Redis 的真实服务端行为未实测**（本机无实例）：`queryMode: 'extended'`、`DISCARD ALL`、`SELECT` 后丢弃客户端、`readBigInts`、`TYPE` 预检等结论来自驱动源码与官方语义；需要时用 `test:live` 自备实例复核。
4. **MySQL DDL 隐式提交本身无法修复**：只能标注 `irreversible` 并让用户知道，不能回滚。
5. **SQLite 单条只读查询现在也包 `BEGIN/COMMIT`**（+3 条 worker 消息）以换取快照一致性；分页/查询密集场景有轻微开销。
6. **`MULTI_ROW_AFFECTED` 在驱动提交后才发现**：定位条件不唯一时变更可能已提交，错误只能事后报告。
7. **本机同用户可直接读状态文件里的明文密码**：与旧版一致，本轮未改（改为凭据服务属于产品级改造）。

---

## 10. 2026-12-14 真实 MySQL 验证修复轮

真实 MySQL 审计（`/private/tmp/mysql-live-audit/REPORT.md`，P1×4 / P2×14 + 补充 2 条 / P3×7）在本机 MySQL **26.10.0**（`127.0.0.1:33306`）上复现后，按发现修复并逐条回真实库复验。

- 修复前基线：`808a6c0`；审核对象：`ed8aaac`
- 规模：18 个已跟踪文件改动（+2048 / −256），4 个新增测试（`approval-lexical-fixes`、`conn-fixes`、`service-envelope-io`、`mysql-live-fixes`）、4 个修改测试
- 门禁：`tsc --noEmit` 0 错误；`node --test test/*.test.mjs` **298/298**；`node --check lib/client.js` 与 `scripts/check-bundle.mjs` 通过
- 真实库：一次性验证脚本 **36 PASS / 0 FAIL**；与 `808a6c0` 对照的 5 个原始缺陷全部不再复现

### 10.1 处理明细

| 编号 | 问题 | 关键改动 |
|---|---|---|
| P1-1 | 子查询里的 `WHERE` 被当成顶层约束，无审批全表改写 | `safety.ts` 的 token 带括号深度，`hasUnscopedDataChange` 只认同层 `WHERE`；正文/注释/字符串不再混淆 |
| P1-2 | `rolledBack` / hint 与真实后果矛盾（失败点之后的 DDL 也提交） | `data-sql.ts` 新增 `evaluateScriptOutcome`：按执行顺序模拟事务状态，失败点之后已执行的 DDL / COMMIT / BEGIN 参与判定；空 `BEGIN` 不误报 |
| P1-3 | URL 脱敏在未编码 `#` / `?` / `@` 的密码上失效 | `model.ts` 先按 `scheme://` 后最后一个 `@` 定位 userinfo，`urlHasPassword` 同源 |
| P1-4 | CSV 负数被当作公式加 `'` 前缀 | `csv.ts` 抽出共享 `escapeCsvCell(text, formulaGuard)`，只对文本做公式转义；客户端复用同一函数 |
| P2-1 | `database` 参数被忽略 | MySQL 执行前 `USE`、结束后切回默认库，切不回去就销毁连接 |
| P2-2 | `AbortSignal` 不真正中断在途查询 | 销毁底层 socket + 独立池连接发 `KILL QUERY`；服务端无残留 |
| P2-3 | `maxRows` 截断不真停流 | 单语句读满即中断；20 万行表 `maxRows=5` 时 RSS 基本不增长 |
| P2-4 | 会话状态漏检导致池串话 | `touchesSessionState` 扩到用户变量、命名锁、`PREPARE`、临时表 |
| P2-5 | URL 的 `ssl-mode` 被忽略 | `drivers/ssl.ts` 统一识别别名与取值；未知值在建连/改连接时报 `INVALID_INPUT` |
| P2-6…P2-16 | 行形状、TLS 主机名、池失效、Redis 库号、元数据超时、事务失败语义、IPv6、错误分类、历史脱敏、行编辑定位、整表导出、两阶段确认等 | 逐条按 `REVIEW.md` 与审计条目落地，测试见 10.2 |
| P3-1…P3-6 | JSON 类型码、10000 截断、元数据取消、`245` 判定、`WITH … UPDATE` 误报、导入行号/截断 | 已修或部分修；部分修项见 10.3 |

### 10.2 真实库证据（36 项断言）

列类型可读名、`database` 参数与切库还原、`AbortSignal` 中断（`SELECT SLEEP` 约 306ms 返回且服务端无残留）、`maxRows` 流式中断与 20 万行表的 RSS、用户变量 / 命名锁不跨请求泄漏、`MULTI_ROW_AFFECTED` 超限回滚后库内计数不变、对象列表。脚本来源 `/private/tmp/fix-driver/live-check.mjs`，结论同时抄录于本节；该脚本**没有收进仓库**，因此这些项没有可复跑的回归。

### 10.3 本轮残余（照实记录）

1. **P3-7 未修**：`test/live/adapters.live.test.mjs` 用 `assert.equal(..., 1)` 比较 `bigNumberStrings` 下的 `"1"`，在真实 MySQL 上红；由第 11 节 B-6 修复。
2. **多语句脚本仍缓冲读取**：只有单语句请求走「读满即中断」，`/script` 里的大 `SELECT` 仍有内存峰值。
3. **`SET autocommit` 未纳入 `irreversible`**：由第 11 节 A-1 修复。
4. **`maxRows` 只在单语句请求生效**（同 2）。
5. **MySQL 驱动依赖 mysql2 私有成员**（`_removeFromPool` / `stream` / `_closing`，按 `mysql2@3.26.6` 核对）；升级 mysql2 需复验。
6. **元数据取消只是调用方侧**：适配器契约没有 `signal`，`information_schema` 查询不会真正中断。
7. **本机没有 PG / MongoDB / Redis 实例**：这三个驱动的结论来自假驱动、驱动源码与官方文档。

---

## 11. 三轮审核后的修复轮（2026-12-14）

针对 `REVIEW-1-regression.md`、`REVIEW-2-redteam.md`、`REVIEW-3-quality.md` 的合并待办（`review-dsh-db-connections/ACTION-ITEMS.md` 的 A-1～A-4、B-1～B-7）逐条修复。判定口径与 `audit-dsh-db-connections/FIX-STATUS.md` 一致：**已修** = 代码改动 + 定向测试；**部分修** = 主路径已改，仍有明确残余；**未修** = 本轮不动。

| 编号 | 状态 | 当前实现 | 验证与残余 |
|---|---|---|---|
| A-1 `SET autocommit` 隐式提交未计入 | 已修 | `data-sql.ts` 新增 `mysqlSessionEffect`：`BEGIN` / `START` / `SET autocommit=1` / `SET … TRANSACTION` 先提交在途写入并改变事务状态；`SET autocommit=0` 把后续写入留在可回滚事务里。`approval.ts` 把这四类标为「不可回滚」。hint 不再对已提交场景说「没有留下变更」 | `test/review-script-semantics.test.mjs` 的 A-1 用例（失败后 `SET autocommit=1`、`SET autocommit=0` 后 `COMMIT`、审批文案）。残余：`SET autocommit = @@x` / `DEFAULT` 这类无法静态判定的取值按「已提交」保守处理，可能多报 `irreversible`，但不会谎称无变更 |
| A-2 恒真 `WHERE` 等价表达式绕过审批 | 已修 | `safety.ts` 的 `isUnscopedWhereCondition`：同层 `WHERE` 条件里不含任何可能的列引用（`NOT (1=0)`、`EXISTS (SELECT 1)`、`1 IN (1)`、`BETWEEN`、`XOR`、`LIKE`、`BINARY` / `COLLATE` 等）即按「无范围」fail-closed 判 dangerous；恒真自比较（`id=id`）与「恒真条件 + 自比较」也判 dangerous；`WHERE id=1`、`a=b AND c IS NOT NULL`、`name LIKE 'x%'` 仍判 write | `test/review-where-blocks.test.mjs` 的恒真矩阵与不误伤用例。残余：语义上恒真但**看起来有相关子查询约束**的写法（`id IN (SELECT id FROM t)`、`EXISTS (SELECT 1 FROM t x WHERE x.id = t.id)`）在词法层仍算有约束，需要语义求值才能识别 |
| A-3 `maxAffectedRows` 可被 `/script` 与 `useTransaction:false` 绕过 | 已修 | 宿主对**每次含写调用**都传 `LIMITS.multiRowAffected`（不限方言、不限 `script` / `execute`），MySQL / PostgreSQL / SQLite 驱动在事务内按实际影响行数拦截并回滚；`useTransaction:false` 改为执行前拦截：`INSERT … VALUES` 按元组数、MySQL / PG 单表 `UPDATE` / `DELETE` 用 `SELECT COUNT(*)` 预估，估不出（`CALL`、多表 UPDATE、`INSERT … SELECT` 等）或 SQLite 上的写一律拒绝 | `test/review-script-semantics.test.mjs`、`test/review-driver-session.test.mjs`、`test/mysql-live-fixes.test.mjs`。残余：事务模式下 `CALL` / 例程内部的影响行数无法从 `affectedRows` 看到，上限对过程体内的行数不成立 |
| A-4 可执行注释里的会话语句绕过检测 | 已修 | MySQL 驱动：出现 `/*! … */` / `/*M! … */`、`CALL`、读语句里的未知例程调用，执行后一律销毁连接；归还前比对 `DATABASE()` / `@@sql_mode` / `@@autocommit` / `@@time_zone` 基线，不一致也销毁；显式切库在切回默认库之后再比对 | `test/review-driver-session.test.mjs`。残余：会话基线不含用户变量；`DO 例程()`、触发器等不经 `CALL` / 读语句的路径只能靠基线兜底 |
| B-1 `CALL` / 存储函数副作用 | 部分修 | 会话泄漏已修：`CALL` 与「读语句里的未知 `name(`」执行后销毁连接，`@x` 不会跨请求；只读查询里的例程 DML 由 MySQL 只读事务拒绝。**无审批写仍未完全消除**：含写语句的脚本（`useTransaction` 默认 true，`readOnly=false`）里 `SELECT func()` 会被分类成 read，函数体里的 DML 会照常执行 | `test/review-driver-session.test.mjs` 只覆盖「执行后销毁连接、变量不泄漏」。残余：MySQL 无法从文本区分内置函数与存储函数，`SELECT` 子句 / `UPDATE … SET n=func()` 里的例程副作用无法在分类层识别；`DO func()` 已判 dangerous，`CALL` 已判 dangerous 并要审批 |
| B-2 复合块层数算错 | 已修 | `tokenize.ts` 在 `;` 与语句起点重置 `afterEnd`，`IF` 只在语句位置计入块层；`END;` 后紧跟块开头时正确出栈。结构无法确认时整段 fail-closed，不按 `;` 切分 | `test/review-where-blocks.test.mjs`。残余：分类仍是词法判定，随 MySQL 语法扩展可能需要补词 |
| B-3 `errorsTruncated` / `errorCount` 未到客户端与 UI | 已修 | `protocol.ts` 新增 `ImportResult`（含可选 `errorCount` / `errorsTruncated`），宿主与 `client/api.ts` 共用；`DataView` 用 `import-error-text` 的纯函数渲染前 50 条并提示「另有 N 条错误未显示（共 M 条）」 | `test/review-client-contract.test.mjs`、`test/coverage-client-pure.test.mjs`。残余：`dryRun` 的 `errors` 仍不截断、不带 `errorCount`（C-5 未修） |
| B-4 500 行上限与 `MULTI_ROW_AFFECTED` 双语义未文档化 | 已修 | 上限常量抽到 `limits.ts`（`multiRowAffected: 500`）；错误码沿用 `MULTI_ROW_AFFECTED`，`hint` 必须区分「影响行数超上限」与「主键定位不唯一」；`tools.ts` 的 `db_execute` 描述与 README 已写明上限、执行前拒绝与两种语义 | `test/review-script-semantics.test.mjs`、`test/http-tools.test.mjs`。残余：同一错误码仍有两种语义，调用方必须读 `hint` 才能区分 |
| B-5 MySQL `READ ONLY` 事务挡不住 DDL | 已修 | 不再把只读事务当作「分类器绕过时的兜底」：只读查询 / 只读脚本先拒绝可执行注释里的写语句；含危险语句（DDL / 事务控制 / `CALL`）的脚本即使没有 write 类语句也按普通事务执行，并由 `irreversible` 如实标注；README 明确 READ ONLY 不阻止 DDL | `test/review-script-semantics.test.mjs`。残余：只读路径的兜底仍是词法判定 + 拒绝，数据库层没有能拦住 DDL 的只读属性 |
| B-6 仓库 live 测试在真实 MySQL 上红 | 已修 | `test/live/adapters.live.test.mjs` 对 MySQL / PG 的 `SELECT 1` 改用 `Number(...)` 比较，并注释说明 `bigNumberStrings` 的有意取舍 | 设置 `DSH_DB_MYSQL_URL` 后 `node --test test/live/*.test.mjs` 预期全绿；无环境变量时全部 skip（本轮未在本机复跑真实库） |
| B-7 1062 / `db_query` 错误码塌缩 | 已修 | `errors.ts` 补 `1062` / `1451` / `1452` / `3819` → `CONFLICT`，映射错误的 `detail` 只留 `errno / SQLSTATE`；`readSql` 用 `asErrorCode` 透传驱动稳定错误码，`TIMEOUT` / `CONFLICT` / `FORBIDDEN` 不再塌缩成 `QUERY_FAILED` | `test/review-script-semantics.test.mjs`、`test/coverage-sql-approval.test.mjs`。残余：未映射的 errno 仍可能带驱动英文原文 |

### 11.1 契约破坏（发布说明必写）

1. URL 的 `sslMode` / `ssl-mode` 无法识别的取值：新建 / 修改连接从「静默回落 `prefer`」改为 `INVALID_INPUT`(400)；历史记录加载仍宽松。
2. MySQL 错误码：`1044` / `1142` / `1143` → `FORBIDDEN`(403)；`1205` / `1213` / `1062` / `1451` / `1452` / `3819` → `CONFLICT`(409)；`1792` / `1290` → `WRITES_DISABLED`(403)；`1146` / `1054` / `1052` / `1064` 的 `message` 改中文、`detail` 只留 `errno / SQLSTATE`。
3. MySQL 列类型 `dataType` 从数字码改为可读名（客户端已双兼容，第三方按数字码判断会失效）。
4. `MULTI_ROW_AFFECTED` 同时表示「影响行数超上限」与「主键定位不唯一」，按 `hint` 区分。
5. 导入结果新增 `errorCount` / `errorsTruncated`（`protocol.ts` 的 `ImportResult`，向后兼容）。
6. `/query` 新增 `hasMore` 字段（向后兼容），界面新增「加载更多」徽标。

### 11.2 本轮残余

1. 每项状态里的「残余」列即本轮已知缺口；A-2 的含列恒真式、A-3 的过程体内行数、A-4 / B-1 的非 `CALL` 例程路径是其中最需要注意的三类。
2. 真实库回归仍只在一次性脚本里：36 项断言尚未收进 `test/live/`，无法在仓库内复跑。`test/mysql-live-fixes.test.mjs` 的注释已改为只引用本文件第 10 节的结论、不再指向 `/private/tmp` 的绝对路径（C-10 的「证据可复跑」仍未解决）。
3. `test/live` 的 MySQL / PG 冒烟测试只验证连通与 `SELECT 1`，不覆盖本轮 A-1～B-7 的语义；那些由 `test/review-*.test.mjs` 的假驱动 / 服务层用例覆盖。
4. 本机没有 PG / MongoDB / Redis 实例，三个驱动的执行期行数上限、会话销毁与错误映射仍只有假驱动验证。

### 11.3 定向验证

本轮以定向测试核对各项行为，全量 `node --test test/*.test.mjs` 由主线程在合并前统一跑（多个工作流同时在改测试文件时并行跑全量会把别人的中间态算成回归）：

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | 0 错误 |
| `node --test test/review-script-semantics.test.mjs test/review-where-blocks.test.mjs test/review-driver-session.test.mjs test/review-client-contract.test.mjs` | 72/72 pass（A-1～A-4、B-1～B-7 的定向回归） |
| `node --test test/http-tools.test.mjs test/coverage-http-tools.test.mjs` | 21/21 pass（含工具描述与执行映射契约） |
| `node --test test/data-write-guards.test.mjs test/mysql-live-fixes.test.mjs` | 22/22 pass（SQLite failedCount 回归与 MySQL `useTransaction:false` 新契约） |

---

## 12. 2026-12-15 真实 Redis 实测修复轮

依据「临时Redis实例测试插件」会话对真实 Redis 8.12.2（`127.0.0.1:16390`，requirepass `dsh-test-pass`）出具的 `/private/tmp/dsh-redis-test/report.md`：插件自带单测 621/621 全绿，但唯一功能性缺陷（P1）是默认 `sslMode=prefer` 连普通 `redis://` 必然 10 秒超时。

### 12.1 问题与修复

| 编号 | 问题 | 根因 | 修复 |
|---|---|---|---|
| P1 | 普通 `redis://` 明文实例在默认 `sslMode=prefer` 下永远连不上；错误密码等真实错误也被 10 秒 `TIMEOUT` 掩盖 | `redis.ts` 用 `sslMode !== 'disable'` 决定是否 TLS，忽略 URL scheme。明文 Redis 收到 TLS ClientHello 后既不回应也不关闭连接，握手挂起到 `CONNECT_TIMEOUT_MS`，`isTlsUnsupportedError` 的回落分支等不到显式报错，永不触发 | `redis.ts` 新增 `resolveUseTls`：Redis 的 `prefer` 跟随 URL scheme（`redis://` 或未填 URL 视为明文，`rediss://` 才启用 TLS）；`disable` 强制明文，`require` / `verify-full` 强制 TLS。`rediss://` + `prefer` 在服务器明确不支持 TLS 时仍回落一次明文。表单在 Redis 类型下补充 SSL 提示，README / `ssl.ts` 注释同步说明 |
| P1-b（复核发现） | `rediss://…?tls=false`（及 `?tls=0`、`?ssl=false`）即使解析成 `disable` 仍尝试 TLS 并挂起 10 秒 | `new Redis(url, options)` 的 `parseOptions` 先把 URL query 解析进选项、再用 lodash `defaults` 合并：URL 的 `tls=false` 以字符串 `"false"` 抢在显式 `tls: false` 前面（字符串是真值 → `secureConnect`），显式选项根本盖不住 | `redis.ts` 新增 `withoutSslQuery`：交给 ioredis 前去掉已由 sslMode 解析消费的 query 参数（`tls` / `ssl` / `sslmode` / `ssl-mode` / `ssl_mode` / `sslMode`，大小写不敏感）；显式 `sslMode` 字段仍优先于 URL query |

升级兼容性：旧版本 Redis 的 `prefer` 一律先试 TLS；新版本改为跟随 URL 协议。已有「Redis + `prefer` + host/port（或 `redis://`）」连 TLS 实例的记录升级后会转明文失败，需改用 `require` / `verify-full` 或 `rediss://`（README 连接字段一节已写明）。明文实例无需改动。

未改动（报告第 4 节次要观察，属设计取舍或已知限制）：Redis 字符串按 ioredis 默认 UTF-8 解码，非法字节显示为 U+FFFD（有损但不崩）；`db_list_databases` 对 Redis 返回静态 0–15；只有 `db_redis_command` 记查询历史。

### 12.2 测试与证据

- 单测：`node --test test/*.test.mjs` **624/624 pass**（新增 3 例：`prefer` 跟随 scheme；`prefer` + `redis://` 下认证错误直接 `AUTH_FAILED` 不回落；URL 的 `tls` / `ssl` query 不交给 ioredis 覆盖显式 `tls`，覆盖 6 个组合）。`test/drivers-fixes.test.mjs` 补充 `prefer` + `redis://` / 无 URL → `tls:false` 且只建 1 个客户端、`prefer` + `rediss://` → TLS 对象、`disable` + `rediss://` → 明文、`rediss://` 不支持 TLS 仍回落一次；`test/coverage-drivers-nosql.test.mjs` 更正原先按 SQL 语义写的 `prefer` 假绿断言。
- 真实实例（默认参数，不传 `sslMode`）：`DSH_DB_REDIS_URL='redis://:dsh-test-pass@127.0.0.1:16390/0' node --test test/live/adapters.live.test.mjs` → Redis 用例 **pass**（58ms），其余 3 个未配置真实库的用例 skip。
- 驱动实测（`/private/tmp/dsh-redis-fix/probe.mjs`，修复后源码）：默认 `prefer` + `redis://` 40ms 通过；默认 `prefer` + host/port 3ms 通过；ACL 用户 URL 3ms 通过；错误密码 + 默认 `prefer` **3ms → `AUTH_FAILED`**（修复前为 10s `TIMEOUT`）；`rediss://` + 显式 `disable` 2ms 以明文通过；`require` + `redis://` 10.0s `TIMEOUT`（确认 `require` 仍强制 TLS）。
- P1-b 实测（`/private/tmp/dsh-redis-fix/probe-tls-query2.mjs`）：`rediss://…?tls=false` 37ms 通过、`redis://…?tls=0` 3ms 通过、`redis://…?ssl=false` 3ms 通过、`rediss://…?sslmode=disable` 2ms 通过、`rediss://…?tls=false` + 显式 `disable` 3ms 通过（修复前 `?tls=false` 为 10.0s `TIMEOUT`）。
- 门禁：`tsc --noEmit` 0 错误；`node --check lib/client.js`、`scripts/check-bundle.mjs` 通过（客户端产物已重建）；HTTP 面板 `/db-connections-api/test` 在重启 dsh web 后复核，见 12.3。

### 12.3 复核

- 重启：`ds restart` 于 10:01 完成（旧 PID 76838 → 新 PID 8977），P1 宿主代码生效；P1-b 完成后于 10:13 再次 `ds restart`（PID 8977 → 16229），全量修复在运行中的 dsh web 生效。
- HTTP 面板层（重启后，默认参数即不传 `sslMode`）：
  - `POST /db-connections-api/test`（host/port + 密码）→ **200 / 61ms**，`Redis 8.12.2`（修复前 504 / 10.0s）；
  - 错误密码 + 默认参数 → **502 / 29ms**，`AUTH_FAILED` + `WRONGPASS …`（修复前 504 / 10s 超时）；
  - `url: redis://…` + 默认参数 → **200 / 22ms**；
  - 已存连接 `c_1f50jsuqkl`（`sslMode=disable`）→ 200；`GET /db-connections-api/redis/keys` 返回 DB0 全部 12 键与类型 / TTL。
- 复跑门禁：`tsc --noEmit` 0 错误；`node --test test/*.test.mjs` 624/624；`test/live` Redis 用例 pass（59ms）；`check-bundle` 通过。
- 独立复核（目标会话「临时Redis实例测试插件」，结论见 `/private/tmp/dsh-redis-test/report.md` 第 7 节）：**P1 与 P1-b 均已修复，原有 TLS 语义未被破坏**。复核矩阵 14 组（真实实例）全部符合预期：默认 `prefer` 10ms / `redis://` 3ms / 错误密码 `AUTH_FAILED` 4–8ms / ACL 7ms / `rediss?tls=false` 9ms / `?db=3&tls=false` 保留 `db` 剥离 `tls` / `?TLS=FALSE`、`?tls=maybe`、`?foo=1` 仅剥离 SSL 参数；强制 TLS 的 `rediss://`、`require`、`verify-full`、`?tls=true` 对明文服务 10s TIMEOUT 属预期。复核时 `ttl:60` 自然过期使 `/redis/keys` 为 11 键，已重新 seed（TTL 600s）恢复 12 键——DB0 为「12 键，含 1 个 10 分钟 TTL 键」。
- 复核非阻塞意见与处置：① 已加升级兼容性说明（README 与本节）；② `12 键` 表述已注明含 TTL 键；③ 未做浏览器可视验证（提示文案随 bundle 重建、按 `form.type === 'redis'` 门控，但未在浏览器实际打开）；④ `prefer` + `rediss://` 的回落分支只有假驱动单测覆盖（明文服务对 TLS ClientHello 不报错），属已知限制；⑤ README 升级提示已按复核意见写清「面板总会显式保存 `sslMode`，显式字段优先于 URL query，已有记录改 URL query 不生效」。
- 10:13 重启后 HTTP 复验（PID 16229，`POST /db-connections-api/test`）：
  - `rediss://…?tls=false` → **200 / 44ms**（修复前 504 / 10s）；`redis://…?tls=0` → 200 / 17ms；`redis://…?ssl=false` → 200 / 5ms；
  - 默认 host/port → 200 / 5ms；错误密码 → 502 `AUTH_FAILED` / 6ms；`redis://` URL → 200 / 8ms；已存连接 `c_1f50jsuqkl` → 200；`/redis/keys` 返回 12 键（含 10 分钟 TTL 的 `ttl:60`）。

---

## 13. 2026-12-22 五种数据库真实实例验证轮

上一轮 README「未验证项」把 PostgreSQL / MongoDB、MySQL TLS、Redis 真 TLS 与 URL query 合并列为未实测。本轮在本地临时实例上补齐：**PostgreSQL 16.2 / 17.6（SSL）、MongoDB 8.0.14（明文 / `--auth` / TLS）、MySQL 26.10.0（TLS / 明文-only / 错名证书）、Redis 8.12.2（明文 / 仅 TLS）与真实 SQLite**，并用 HTTP handler + 19 个 `db_*` 工具 + 数据服务层走了端到端。基线为 `8cf545c`、全量单测 763/763。全部改动未 commit。

### 13.1 临时实例

- PostgreSQL 16.2（`127.0.0.1:5432`，无 SSL）与 17.6（`localhost:5433`，SSL on，源码带 OpenSSL 编译）；`dsh_live` 库、`dsh` 非超管角色（另用 `postgres` 超管建「非 owner」夹具）。
- MongoDB 8.0.14：27017 明文无认证、27018 明文 + `--auth`、27019 仅 TLS、27020 TLS + `--auth`；分别有 db 级 / admin 级用户。
- MySQL 26.10.0：33306 TLS（自签 CA，SAN `DNS:localhost` + `IP:127.0.0.1`）、33307 明文-only、33308 `wrong.example` 证书、33309 仅 `localhost` 证书。
- Redis 8.12.2：16390 明文、16391 仅 TLS、16392 错名 TLS（均 `requirepass`）。
- 真实 SQLite：`node:sqlite` worker + /private/tmp 临时文件。
- 证书为自签 CA 签发；verify-full 成功路径用启动时的 `NODE_EXTRA_CA_CERTS` 信任测试 CA（插件没有自定义 CA 字段）。HTTP live 测试每次用 /private/tmp 临时 DSH_HOME + 随机端口，不碰 `~/.dsh/state` 或运行中的 `dsh web`。

### 13.2 修复明细

#### PostgreSQL（`src/host/drivers/postgres.ts`）

| # | 缺陷 | 修复 | 回归 |
|---|---|---|---|
| PG-1 | 非表 owner 的账号 `describe` 读不到外键（`information_schema.constraint_column_usage` 只对 owner 可见），复合外键列会叉乘 | 改查 `pg_constraint` + `unnest(conkey/confkey) WITH ORDINALITY` 按列序号配对 | `pg-live-fixes` + live「非表 owner…」 |
| PG-2 | `WITH d AS (DELETE … RETURNING *) SELECT …` 走游标读路径，绕过 `maxAffectedRows`（无 `affectedRows`，10 行全删） | `appearsToAffectRows` 对 WITH 看全部深度；事务内用 `pg_stat_get_xact_tuples_*` 差分计量并计入上限；量不到就回滚报 `MULTI_ROW_AFFECTED` | `pg-live-fixes` 两条 + live |
| PG-3 | `AbortSignal` 只销毁 socket，服务端 `pg_sleep(5)` 仍 active 到结束 | 中止时另开 `pg.Client` 发 `pg_cancel_backend(pid)`，再销毁原连接（`test()` 等元数据路径同样接上） | `pg-live-fixes` + live「…取消会中断服务端查询」 |
| PG-4 | 请求 / 记录的 `schema` 只用于列表过滤，`runStatements` 未设 `search_path` | BEGIN 之前 `SET search_path = <标识符>`（`DISCARD ALL` 复位） | `pg-live-fixes` + live |
| PG-5 | `useTransaction:false` + 显式 `BEGIN` 未 COMMIT：语句全 `ok:true`，收尾 DISCARD ALL 失败连带回滚（数据消失） | `getTransactionStatus()` 检测 `'T'/'E'`：先 ROLLBACK；脚本本身未失败时抛 `QUERY_FAILED`「脚本在未提交的事务中结束…已回滚」 | `pg-live-fixes` + live |

实测通过项（不再一一列回归）：PG 连接错误映射（28P01→AUTH_FAILED、3D000→CONNECTION_FAILED）、`prefer` 对明文回落、TLS 四模式、类型可读名与值（int8 / numeric 字符串、jsonb、text[]、bytea、uuid…）、`maxRows` 流式中断、`statement_timeout`、只读事务兜底、`MULTI_ROW_AFFECTED` 回滚、脚本失败信封、`DISCARD ALL` 会话复位、`database`/`schema` 参数、URL 编码凭据、非 owner 外键与复合外键。

#### MongoDB（`src/host/drivers/mongodb.ts` + `errors.ts` 数字码分类）

| # | 缺陷 | 修复 |
|---|---|---|
| MG-1 | **默认 `sslMode=prefer` 连明文 MongoDB 永不回落**：10s 后 `CONNECTION_FAILED`（`Client network socket disconnected before secure TLS connection was established`；`isTlsUnsupportedError` 不看 `reason`/`servers`），加 `?tls=false` 就通 | 新增 Mongo 专用 `isMongoTlsUnsupportedError`（遍历 cause/reason/servers，排除认证/证书/拒绝连接/选择超时）；prefer 首个 TLS 尝试监听 `serverHeartbeatFailed` 提前回落一次明文 |
| MG-2 | URL 的 `sslmode` / `ssl-mode` / `ssl_mode` / `sslMode` / `schema` 原样留在 URI，驱动 0–4ms 报 `connection string contains unsupported options` | `applyMongoTls` 统一剥离这些 host-only query 后再写 `tls` / `tlsAllowInvalidCertificates` |
| MG-3 | `verify-full` 可被 URL `?tlsAllowInvalidHostnames=true`（或 `tlsInsecure`）绕过主机名校验 | 受控的 TLS query 键一律删除，由宿主 `sslMode` 决定 |
| MG-4 | EJSON 写入 `{ $numberLong: "9007199254740993" }` 被 relaxed 解析成 number，存成 …992 | `parseEjson` 固定 `{ relaxed: false }`，写入路径全部走它 |
| MG-5 | EJSON 读路径未反序列化：filter 的 `$oid` / `$numberDecimal` unknown operator、`$date` 条件静默变空结果 | find/count/distinct 的 filter/projection/sort 与 aggregate 整条 pipeline 均解析 EJSON |
| MG-6 | `operation.limit` 被忽略（MongoView 只发 limit），UI 的 limit 不生效 | 新增 `normalizedRowLimit` / `rowCapOf`：find 取 `min(maxRows, limit)+1`，aggregate 追加 `$limit`；非法值 `INVALID_INPUT` |
| MG-7 | 视图被 listTables 报成 collection；describe(视图) 因 `indexes()` 抛错 | 按 `listCollections.type` 映射 kind；视图跳过 indexes / count，给 options 的 `viewOn/pipeline/readOnly` |
| MG-8 | `_id_` 主键索引 `unique` 错报 false | `unique: item.unique === true || primary` |
| MG-9 | `--auth` 服务器无凭据时 `test()` 因 ping/buildInfo 允许匿名而 PASS | `test()` 查 `connectionStatus.authInfo`，未认证时试 `listDatabases` 遇 code 13 → `AUTH_FAILED` |
| MG-10 | `MongoServerError` 数字 `code` 被丢弃：11000 重复键 / 121 validator / 50 maxTimeMS 全成 `QUERY_FAILED` + 英文原文 | `mongoServerErrorMapping`（`errors.ts` 与 `drivers/errors.ts` 共用）：11000 / 121 → `CONFLICT`（中文提示），50 → `TIMEOUT`；`hintForDriverError` 读数字 code |

实测通过项：认证（错误密码快速 `AUTH_FAILED` 不回落、authSource、host/port 自动拼 authSource）、TLS 四模式、EJSON 输出类型保真、find/aggregate/count/distinct 过滤排序分页、写入计数与 upsert、只读白名单（`$where` / `$function` / `$accumulator` / `$out` / `$merge` / `$documents` 含嵌套一律拒绝且不建集合）、update pipeline / `$where` filter 拒绝、`maxTimeMS` → TIMEOUT、超长文档截断。

#### MySQL / Redis / URL query / TLS

| # | 缺陷 | 修复 |
|---|---|---|
| TL-1 | MySQL `verify-full` 对 IP 字面量 host 实际按 Node 默认 `localhost` 校验证书（mysql2 对 IP 不传 `servername`），只含 `localhost` 的证书被接受 | 每次 `pool.getConnection()` 后按真实 `endpoint.host` 用 `node:tls.checkServerIdentity` 复核 peer cert，失败销毁连接 + resetPool、不回落；TLS 1.3 续用无证书只对已校验过的 ssl 配置放行；生产路径拿不到 TLS stream 时 fail-closed |
| TL-2 | 显式 `sslMode` 存在时 URL 的非法 `sslmode=nope` / `tls=maybe` 被静默忽略（与 README 的 400 承诺矛盾） | `normalizeComplete` 无论是否有显式 sslMode 都做 `strictSslModeFromUrl(url)`（显式字段仍优先）；新建 / 更新 / 历史再保存三条路径一致 |
| TL-3 | MySQL 明文连接（`disable` / `prefer` 回落）在 caching_sha2_password 认证缓存冷启动时 `AUTH_FAILED`（`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`） | 仅非 TLS 分支设 `allowPublicKeyRetrieval: true`；require / verify-full 不设（安全取舍见 README） |
| TL-4 | Redis URL query `?db=3` 不生效（只看路径），且两处既有单测把错误行为固化了 | 新增 `urlDatabaseOf()` 兜底，优先级：请求值 > record.database > URL 路径 `/N` > query `db` > 0；`test()` / `listSchemas()` 同样；更新 `redis-driver-lifecycle-boundary` 与 `coverage-drivers-nosql` 各一处旧断言 |
| TL-5 | MySQL `useTransaction:false` + 显式 `BEGIN` 未 COMMIT / `SET autocommit=0` 后写入：脚本返回 `ok:true`，收尾无条件 ROLLBACK 把数据静默回滚（同 PG-5） | 用 mysql2 核心连接 `serverStatus & SERVER_STATUS_IN_TRANS` 检测遗留事务：先 ROLLBACK，脚本未失败则报 `QUERY_FAILED`；脚本本已失败时保留原 results 不覆盖 |

实测通过项：MySQL 四模式与 Ssl_version 佐证、`prefer` 对明文-only 回落一次后成功（成功率与代理计数）、错误密码不回落、Redis `rediss://` 默认 prefer、`redis://` + require、verify-full 的 CA/IP/DNS 成功 / 无 CA / 错名失败、明文对 TLS 端口 ECONNRESET、`?db=13` 真正选库（`CLIENT INFO` 佐证）、URL query 各别名优先级。`ssl.ts` / `endpoint.ts` 实测无需改。

#### 数据服务层（`data-sql.ts` / `data-nosql.ts` / `serialize.ts` / `values.ts`）

| # | 缺陷 | 修复 |
|---|---|---|
| DL-1 | PG / SQLite 的事务性 DDL 不可回滚标记算错：`CREATE TABLE; COMMIT; INSERT(失败)` 实际表还在，信封却 `rolledBack:true`、无 `irreversible` | 新增 `pendingSchema`：事务内成功 DDL 只挂起，COMMIT / autocommit 才 `schemaChanged`，ROLLBACK 清除；补 `COMMENT/VACUUM/REINDEX/CLUSTER` |
| DL-2 | PG `useTransaction:false` + 显式 BEGIN 失败时驱动已回滚，信封却 `rolledBack:false` | 跟踪脚本内 ROLLBACK 与 PG 结尾 inTransaction，计入 `rolledBack` |
| DL-3 | PG `useTransaction:false` 写语句被宿主 `guardAutocommitWrites` 一律拒绝，驱动已实现的 `SELECT COUNT(*)` 估算进不去（FIXLOG §11 的口径与实现不符） | `dialect === 'postgres'` 透传驱动估算（可估算则估算，不可估算 fail-closed）；SQLite 保持宿主拒绝 |
| DL-4 | `/rows/*` 行写把驱动稳定错误码塌缩成 `QUERY_FAILED`（真实 PG 唯一冲突 / 外键、MySQL 1062 全变 400） | `insertRow/updateRow/deleteRow/tablePage` 用 `asErrorCode(first.error.code)` 透传（未知仍回落） |
| DL-5 | `tablePage.hasMore` 恰好满页误报：分页 SQL 用了 `LIMIT pageSize`，驱动看不到多余行，服务层按 `rows.length >= pageSize` 猜 | SQL 取 `pageSize + 1`（`maxRows` 仍 pageSize），只信驱动的 `hasMore`；更新一处 LIMIT 参数旧断言 10→11 |
| DL-6 | Mongo distinct 未走截断（70000 字符原样返回、`truncated:false`）且把 maxRows 命中写成 `truncated:true` | 改走 `buildResult`（单格 64 KiB / 3 类预算 / hasMore 分离）；更新 `data-fixes` 旧断言 |
| DL-7 | `importRows` dryRun 的错误列表未截断（可能整份超大列表进响应） | dryRun 同样只回前 100 条并带 `errorCount` / `errorsTruncated` |
| DL-8 | JSON 列空字符串被当 NULL / 原样交库报错（应为 JSON 字符串 `""`） | `coerceValue` 的空串快速路径排除 `isJsonDataType`，让 JSON 分支序列化为 `""` |
| DL-9 | 结果字节预算按 JS 字符数而非 UTF-8 字节数（中文低估 2–3 倍） | `costOf` 改 `Buffer.byteLength(..., 'utf8')` |

#### HTTP / 工具层（`http-confirmation.ts` / `http.ts` / `tools.ts`）

| # | 缺陷 | 修复 |
|---|---|---|
| HW-1 | 票据摘要把 JSON 自己的 `__proto__` 字段丢掉：只差该字段的两份 body 摘要相同，签给 A 的票可执行 B | `canonicalValue` / `payloadDigest` 用 `Object.create(null)`，保留自有 `__proto__` 键 |
| HW-2 | `/history/clear` 的 `connectionId` 畸形（数字 / 空串 / null）静默清空**全部**连接历史（fail-open） | 消费票据前校验：非空字符串以外 400 `INVALID_INPUT`，畸形请求不消费票据 |
| HW-3 | `db_mongo_write` 描述说「批量修改/删除才要审批」，实际 updateOne/updateMany/replaceOne/deleteOne/deleteMany（含单文档）都会 ask；`db_connection_delete`、写开关审批未写进描述 | tools.ts 四处 description 按实际行为改写（仅描述，无行为变化） |

#### SQLite（`sqlite.ts`）

**ATTACH 票据门禁被同连接会话绕过**：一次带票 `ATTACH other` 成功后，同一 worker 的别名一直保留——后续不带票的 `/script` `SELECT other.sqlite_master` 成功，甚至带票建表后再**不带票** `INSERT INTO other.leak` 也写入成功（只需 allowWrites）。根因是 worker 内一条 SQLite 连接跨请求永久复用，从不 DETACH。同源残留还复现了 `PRAGMA foreign_keys` / `busy_timeout`、`query_only=ON`、TEMP 表 / 视图 / 触发器、`BEGIN` 未结束等。
修复：新增 `SQLITE_SESSION_SAFE_KEYWORDS` 白名单（SELECT/VALUES/TABLE/EXPLAIN/WITH/INSERT/UPDATE/DELETE/REPLACE），`splitStatements` 逐条判定；含 ATTACH / DETACH / PRAGMA / 事务控制 / 任意 DDL / failClosed 切片的请求结束后 `dropWorker(active)`（无 DISCARD ALL，关连接即彻底复位）；`broken` 路径也统一 drop（不再只置位不回收）。纯 SELECT / DML 仍复用连接。另修「错误文本含 timeout 但 worker 未失效 → broken 跳过事务收尾、留下 query_only / 事务」的路径（一并 drop）。

#### 共享错误映射（lead 补）

- `SQLSTATE_MAP` 新增：`23514` CHECK / `23502` NOT NULL → `CONFLICT`；`22P02` / `22001` / `22003` → `QUERY_FAILED`（中文 hint，detail 只留 SQLSTATE）。
- `Connection terminated due to connection timeout` / `timeout expired` 曾被「connection terminated」断连分支抢走归 `CONNECTION_FAILED` → 先判 `TIMEOUT`（真实 PG 10s 连接超时实测）。
- 回归：`test/sweep-error-mapping-fixes.test.mjs`（2 例）。

### 13.3 测试与门禁

| 命令 | 结果 |
|---|---|
| `node --test test/*.test.mjs` | **821 / 821 pass，0 fail，0 skipped**（基线 763 → 新增 58：pg 10、mongo 13、tls 13、data 9、http 4、sqlite 7、共享错误 2） |
| `node --test test/live/*.test.mjs`（完整环境变量 + `NODE_EXTRA_CA_CERTS`） | **66 / 66 pass，0 fail，0 skipped**（adapters 4、postgres 15、mongo 10、tls 12、data 6、http 15、sqlite 4） |
| 不设环境变量跑 live | 全部 skip（不失败） |
| `pnpm --filter dsh-database-workbench typecheck` | `tsc --noEmit` 0 错误 |
| `git diff --check` | 通过 |

新增 live 测试文件（均可重复运行、自建唯一对象并在 finally 清理）：`test/live/postgres.live.test.mjs`、`mongo.live.test.mjs`、`tls.live.test.mjs`、`data.live.test.mjs`、`http.live.test.mjs`、`sqlite.live.test.mjs`；原 `adapters.live.test.mjs` 保留。离线回归：`test/pg-live-fixes.test.mjs`、`mongo-live-fixes.test.mjs`、`tls-live-fixes.test.mjs`、`data-live-fixes.test.mjs`、`http-live-fixes.test.mjs`、`sqlite-live-fixes.test.mjs`、`sweep-error-mapping-fixes.test.mjs`。客户端未改，`lib/client.js` 无需重建。

live 环境变量（按文件头）：`DSH_DB_POSTGRES_URL` / `DSH_DB_POSTGRES_ADMIN_URL` / `DSH_DB_POSTGRES_SSL_URL`、`DSH_DB_MYSQL_URL` / `DSH_DB_MYSQL_PLAIN_URL` / `DSH_DB_MYSQL_WRONG_NAME_URL`、`DSH_DB_MONGO_URL` / `DSH_DB_MONGO_AUTH_*` / `DSH_DB_MONGO_TLS_*`（`DSH_DB_MONGO_TLS_VERIFY=pass`）、`DSH_DB_REDIS_URL` / `DSH_DB_REDIS_TLS_URL` / `DSH_DB_REDIS_WRONG_NAME_URL`（`DSH_DB_TLS_VERIFY=1` 需进程信任测试 CA）。本轮临时环境的变量放在 `/private/tmp/dsh-live-db/live-env.sh`（不随仓库发行）。

### 13.4 残余（未验证 / 未修）

- TLS 只验到自签 CA + `NODE_EXTRA_CA_CERTS` 与 TLS 1.3；未测 TLS 1.2、过期 / 吊销证书、公网 CA、IPv6 监听。Redis `prefer + rediss://` 对「明文服务收到 ClientHello 不回应」仍挂到 10s 超时（第 12 节已知）。MySQL `verify-full` 主机名复核发生在认证包发出之后（mysql2 上游在拿到连接后才交还控制权）；无自定义 CA 配置字段。
- PostgreSQL：元数据查询的服务端取消仍是调用方竞速（适配器契约没有 signal）；建连阶段 abort 不立即生效；`DO` 块 / `EXPLAIN ANALYZE DELETE` / 过程体与触发器里的 DML 无法计量，可能绕过 `maxAffectedRows`（分类为 dangerous、需审批）；物化视图不列在 `listTables`；verify-full 主机名不匹配只有手动探针。
- MongoDB：只验单机（无副本集 / `mongodb+srv` / 事务）；认证只验 SCRAM；AbortSignal 真库中断仅离线覆盖；`verify-full` 失败仍等满 10s 才报；`test()` 未认证探测依赖 `connectionStatus.authInfo`；其余 MongoServerError 数字码仍 `QUERY_FAILED` + 英文 detail；URL 没有 path 的 `--auth` 连接仍按 admin 认证（host/port 形式会自动带 authSource）；`db_schema_context` 对集合只给 `_id` 占位列。**未修但已记录的边界**：URL 未编码 `#` / `?` / `@` 的密码段只保证脱敏，连接解析要求百分号编码。
- 浏览器 UI 本轮未做可视验证；宿主 cookie 认证层未纳入 HTTP live 测试（直接调插件 handler）；body 10s 读取超时 / 客户端断开取消仅离线单测；`/rows/delete` 多 key dryRun 与 `/redis/write` dryRun 仍先要票（既有边角设计）；`?db=` 越界只在适配器层 `INVALID_INPUT`（模型层宽松，既有契约）。
- 本轮未改的既有观察：MySQL `errno 1048` 等仍未逐一映射（SQLSTATE `23502` 已覆盖 PG 侧）；SQLite 触发器 `RAISE(ABORT,'…timeout…')` 的文本仍可能被通用 `timeout` 关键词映射成 `TIMEOUT`（本轮只修了它导致的状态残留，未改共享文本匹配）；Mongo `skip` 的类型未在 data 层校验（驱动会静默当 0 / 报英文错）；全部 19 工具描述由 `http-live` 用真库/审批语义复核。
- 未提交 git：所有改动都在工作树（用户要求不主动 commit）。`git status` 中 `dsh-conversation-reading-aids` 的改动不是本轮产生。
