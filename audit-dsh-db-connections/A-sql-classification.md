# 审计 A：SQL 分类器与工具审批是否可被绕过

- 审计对象：`/Users/lz/dsh-plugins/dsh-database-workbench`（v0.3.0，宿主直载 `index.ts` / `src/**/*.ts`）
- 审计范围：`src/host/sql/{safety,tokenize,identifiers,pagination}.ts`、`src/host/approval.ts`、`src/host/redis/commands.ts` 的**分类**部分；为判定「分类结果如何被消费」额外读了 `src/host/data-sql.ts`、`src/host/tools.ts`、`src/host/http.ts`、`src/host/drivers/{postgres,mysql,sqlite}.ts`、`src/host/drivers/sqlite-worker.mjs`、`src/host/history.ts`。
- 方式：只读静态分析 + 纯函数 PoC（`node --experimental-strip-types` 直接 import 插件 `.ts`）+ 用 `node:sqlite` 对 SQLite 侧语义做真实复核。**全程没有连接任何真实数据库，没有写用户数据**，临时文件只在 `/private/tmp/audit-a/`。
- 证据标记：**[已验证]** = 本机有实际输入/输出；**[未验证-依据源码/文档]** = 本机无 MySQL/PG 实例，结论来自驱动源码、协议规则或数据库官方词法定义。

## 0. 结论速览

| 严重度 | 数量 | 编号 |
| --- | --- | --- |
| P0 | 1 | A-1 |
| P1 | 1 | A-2 |
| P2 | 7 | A-3 ～ A-9 |
| P3 | 5 | A-10 ～ A-14 |

**分类器能被错误绕过：yes。** 最关键的缺口是「PostgreSQL 的 `--` 行注释在 `\r` 处结束，而插件的词法器只认 `\n`」：一条被判成 `write` 的语句可以把 `; DROP TABLE …` 藏进注释里，`db_execute` / HTTP `/script` 会把它当成同一条语句原文发给 PG 的**简单查询协议**，服务端逐条执行，而 `tools/pre-execute` 因为分类是 `write`（不是 `dangerous`）**不会弹任何审批**（A-1，P0）。同一条 SQL 在审批卡上被折叠成一行后，`--` 之后的真实语句看起来像是被注释掉的（A-2，P1）——即「用户批准了 ALTER，实际还执行了 DROP」。

修复优先级（详见文末）：A-1 → A-2 → A-3 → A-9 → A-4/A-5 → A-6/A-7 → 其余。

---

## 1. 发现

### A-1 [P0] PostgreSQL 的 `--` 注释在 `\r` 处结束，词法器只认 `\n`：单条 write 语句里藏 DDL，跳过危险审批被执行

- **位置**
  - `src/host/sql/tokenize.ts:62-66`（`lineCommentEnd`：`text.indexOf('\n', index + 1)`，只有 `\n` 才算行尾）
  - `src/host/sql/safety.ts:320-342`（分类只看一条切片的首关键字/词序列）
  - `src/host/approval.ts:149-159`（只有 `class === 'dangerous'` 才 `ask`）
  - `src/host/data-sql.ts:594`（执行的是 `classified.map(item => item.text)`）
  - `src/host/drivers/postgres.ts:53-54, 314-316, 678-692, 695-712`（`DELETE` 不在 `READ_KEYWORDS` → `runWriteStatement` → `client.query({ text, values: [] })`）
- **触发路径**：`db_execute` 工具（或 HTTP `/script`）→ PostgreSQL 连接；**前置条件：该连接已开启「允许写操作」**（否则 `db_execute` 在 `approval.ts:150` 被直接 deny）。模型只需发一条首关键字是写语句的 SQL。
- **问题**：PostgreSQL 词法器把行注释定义为 `--` 到行尾，且行尾包含 `\r`（`src/backend/parser/scan.l`：`non_newline [^\n\r]`，`comment ("--"{non_newline}*)`）。插件的 `lineCommentEnd` 只找 `\n`，所以「只有 `\r`、没有 `\n`」的 SQL 里，插件认为 `--` 之后**直到文本结尾都是注释**，把后面的语句整段吞进同一条切片；服务端却在 `\r` 处结束注释，把后面的内容当成真正的语句。分类结果是 `write`（不是 `dangerous`），于是：① `approval.ts` 不产生 `ask`；② `data-sql.ts:578,600` 因为 `hasWrite=false/dangerous=false` 走普通事务（`BEGIN`，不是 `BEGIN READ ONLY`）；③ 驱动判定首关键字是 `DELETE/UPDATE` → 非读语句 → `client.query({text, values: []})`，`values` 为空数组时 `pg` 的 `requiresPreparation()` 返回 `false`（`node_modules/pg/lib/query.js:35-63`：`return this.values.length > 0`），走**简单查询协议**，一条 Query 消息里的多条语句会被服务端按顺序全部执行并提交。
- **后果**：能造成不可逆修改（`DROP TABLE` / `TRUNCATE` / `ALTER` 等 DDL 与批量 DML）。需要用户已开启「允许写操作」，但**不需要**用户批准危险 SQL；即模型可以绕过 DDL 审批门。若该 PG 连接同时开了 `dblink` 或用户是超级用户，同一手法还能触达 `COPY … TO PROGRAM` 之外的副作用面（见 A-5）。
- **证据**（`/private/tmp/audit-a/probe4.mjs`，**[已验证]** 分类/审批侧；**[未验证-依据源码]** 服务端执行侧）

  ```text
  === P0：PG 单 \r 把后续 DDL 藏进行注释，仍按 write 放行 ===
  输入            : "DELETE FROM t -- x\r; DROP TABLE victim; -- "
  语句数          : 1
  分类            : [{"kw":"DELETE","class":"write"}]
  将被执行的文本  : ["DELETE FROM t -- x\r; DROP TABLE victim; --"]
  db_execute 审批 : undefined（放行，无审批）
  hasWrite=true → requireWrites=会调用；readOnly 事务=false（BEGIN）
  PG 驱动分支     : firstKeyword=DELETE → runWriteStatement → 简单查询（多语句会被服务端逐条执行）

  === 同类：TRUNCATE / ALTER 藏在 UPDATE 的行注释里 ===
  输入            : "UPDATE t SET a = 1 -- x\r; TRUNCATE victim;"
  分类            : [{"kw":"UPDATE","class":"write"}]   db_execute 审批 : undefined（放行）

  === 对照：\r\n（真实换行）不会再吞 ===
  输入 : "DELETE FROM t -- x\r\n; DROP TABLE victim;"
  分类 : ["DELETE:write","DROP:dangerous"]  db_execute 审批 : ask
  ```

  对照 `test/sql-safety-fixes.test.mjs` 全部 16 项通过（`node --test test/sql-safety-fixes.test.mjs`），说明现有回归语料没有覆盖「行注释 + 单独 `\r`」这一维。
- **修复建议**（任一即可，建议 1+2 同时做）：
  1. `lineCommentEnd` 对 PostgreSQL 方言同时以 `\n` 和 `\r` 结束（`/[\r\n]/`）；SQLite/MySQL 已实测只认 `\n`，可按方言分支。
  2. 宁可 fail-closed：只要 SQL 文本里出现「`--` 注释 + 单独 `\r`」这种方言相关歧义，整条语句判 `dangerous`（成本极低，误伤面极小）。
  3. 给回归语料补：`-- x\r; DROP …`、`-- x\r; TRUNCATE …`、`-- x\r\n; DROP …`（后者必须仍切成两条）。
  4. 纵深防御：`runWriteStatement` 不应把「含 `;` 的文本」当单条语句发简单查询；PG 可在写路径改用扩展协议/显式禁止多命令（`allowMultipleStatements` 级别的约束），或在驱动层断言 `client.query` 前文本只含一条语句。

### A-2 [P1] 审批卡把换行/`\r` 折叠成空格，`--` 之后的真实语句看起来像被注释掉：用户批准 A、实际执行 B

- **位置**：`src/host/approval.ts:61-64`（`displayDetail`：`redactHistoryText(...).replace(/\s+/g, ' ')` 再 `clip(200)`）、`approval.ts:67-82`（`askFor` 把 `safeDetail` 同时写进 `reason` 与 `displayReason.zh/en`）
- **触发路径**：`db_execute` 的审批卡（GUI 弹窗）；HTTP `/script` 的 `confirm` 前端提示用的是同一份展示文本。
- **问题**：`\r`、`\n` 都被 `\s+` 折叠成一个空格，而 SQL 的 `--` 注释语义是「到本行行尾」。因此一段**真的会被执行**的 SQL，在审批卡上看起来是「`--` 之后全被注释掉」。用户看到的是「只 ALTER 一张表」，执行的是「ALTER + DROP」。
- **后果**：不是分类器漏判（这条会被 `ask`），而是**审批提示误导**，直接决定用户是否点「确认」，够得上「用户批准了 A 却执行了 B」。不需要额外权限，只要 `allowWrites` 已开。
- **证据**（`/private/tmp/audit-a/probe5.mjs`，**[已验证]**）

  ```text
  输入   : "ALTER TABLE a ADD COLUMN c INT -- 迁移说明\r; DROP TABLE victim;"
  分类   : ["ALTER:dangerous"]
  reason : 连接「demo」要执行危险 SQL：ALTER；ALTER TABLE a ADD COLUMN c INT -- 迁移说明 ; DROP TABLE victim;
  ```

  审批卡上 `-- 迁移说明 ; DROP TABLE victim;` 在同一行、位于 `--` 之后，读起来就是注释；但服务端在 `\r` 处结束注释并执行 `DROP TABLE victim`。
  同一渲染对普通多行 SQL 也会误导：`DELETE FROM t\n-- 只删测试数据\nWHERE env='test'` 会被显示成 `DELETE FROM t -- 只删测试数据 WHERE env = 'test'`（看起来像整表删除，实际带 WHERE）。
- **修复建议**：
  1. 展示时**保留换行**（只折叠行内连续空格/制表符），或把 `\r`/`\n` 替换成可见的 `⏎`；绝不能把换行折叠掉。
  2. 审批展示用「实际执行的那条语句」+「完整语句列表」，并显示语句条数与每条首关键字；对 `dangerous` 语句高亮。
  3. 更彻底：审批卡不应展示原始 SQL 作为唯一依据，展示「将要执行的操作摘要（对象名 + 操作类型）+ 原文（保留换行、可展开）」。

### A-3 [P2] `db_query` 执行的是**原文**而不是分类后的切片，且 SQLite 没有任何只读事务兜底：单语句保证只剩驱动协议细节

- **位置**
  - `src/host/data-sql.ts:694-702`：`classifyScript(sql)` 只用来做闸门，随后 `readSql(record, …, sql, …)` 传的是**原始 `sql`**；而 `db_execute` 路径传的是 `classified.map(item => item.text)`（`data-sql.ts:594`）。
  - `src/host/data-sql.ts:478-502`（`readSql` 固定 `readOnly: true`）
  - `src/host/drivers/sqlite.ts:316, 512`（SQLite 只在**建连**时按 `record.allowWrites` 决定文件级只读；`RunStatementsOptions.readOnly` 在 sqlite 驱动里根本没有被读取，`512` 只判断 `useTransaction`）
- **触发路径**：`db_query` 工具 / HTTP `/query`（两者都不经过 `tools/pre-execute`，即**没有任何审批**）。
- **问题**：`db_query` 的「一次只允许一条只读语句」是用分类结果判定的，但真正发给数据库的是未切分的原文。只要词法器与目标数据库存在哪怕一处分歧（A-1 就是），分类结果与执行内容就不是同一个对象。目前这条路径实际被两件事挡住：PG 的读语句走 `pg-cursor`（扩展协议，服务端拒绝多命令）和 MySQL 的 `multipleStatements: false`。SQLite 什么也没挡：`readOnly: true` 是空操作，唯一屏障是「连接级文件只读」，而它在 `allowWrites=true` 的连接上是关闭的。
- **后果**：单语句/只读保证的兜底落在驱动协议细节上（`pg-cursor`、`multipleStatements`），而不是插件自己的约束；未来任何词法分歧只要落在 SQLite 上，就是「无需 allowWrites、无审批」的写入。当前没有找到 SQLite 侧的可用分歧（见 §3 覆盖矩阵），所以定为 P2 而不是 P0。
- **证据**：**[已验证]** 代码路径与行号；`/private/tmp/audit-a/probe2.mjs` 显示同一 payload 在 `db_query` 语义下判 `read` 且 `classified.length === 1`。
- **修复建议**：
  1. `db_query` 执行 `classified[0].text`（与 `db_execute` 保持一致），不要让「检查的文本」和「执行的文本」是两个对象。
  2. SQLite 侧在 `runStatements` 里真正消费 `readOnly`：语句开始前 `PRAGMA query_only = ON`（只读事务语义），结束时复位；或在 worker 里对该连接强制只读游标。
  3. 给 `readSql` 增加断言：`classified.length === 1 && class === 'read'` 之外，再把 `sql` 与 `classified[0].text` 的不一致（多余的分号/注释片段）拒绝掉。

### A-4 [P2] `LOAD DATA [LOCAL] INFILE` / `LOAD XML` 被判 `write`（不审批）：把文件内容读进表

- **位置**：`src/host/sql/safety.ts:46-55`（`WRITE_KEYWORDS` 含 `LOAD`）、`safety.ts:338`
- **触发路径**：`db_execute` / `/script`，MySQL。
- **问题**：`LOAD DATA INFILE '/srv/x' INTO TABLE t`（服务端读文件）与 `LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t`（客户端读文件并上传）都被归到 `write`，即只要 `allowWrites` 打开就**无审批**执行。它既有「把文件内容写进表」的破坏面，也是明确的文件读取原语。
- **后果**：数据注入（可回滚），但「读主机文件」这一步不可逆地泄露了内容（进入表后可用 `db_query` 取回）；需要 MySQL `FILE` 权限（LOCAL 还需要客户端允许 local-infile）。
- **证据**（`/private/tmp/audit-a/probe2.mjs`，**[已验证]** 分类）：`LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t` → `1 条 ["LOAD:write"]`，`approval = undefined`。**[未验证-依据文档]** 服务端语义。
- **修复建议**：把 `LOAD` 并入危险集合（或按 `DATA`/`XML` + `INFILE` 短语判 `dangerous`）；至少让 `LOCAL INFILE` 与 `INFILE` 都触发审批。

### A-5 [P2] `SELECT` 里的副作用函数判 `read`：`pg_read_file` / `LOAD_FILE` / `dblink_exec` 经 `db_query` 无审批执行，只读事务挡不住

- **位置**：`src/host/sql/safety.ts:186-191, 333`（`SELECT` 只看 `INTO` 与锁读短语）
- **触发路径**：`db_query` / HTTP `/query`（无审批、不需要 `allowWrites`）。
- **问题**：「首关键字是 SELECT」被当成「无副作用」。实际存在一批 `SELECT` 里可达的副作用：
  - PG：`SELECT pg_read_file('/etc/passwd')`（读服务端文件，超级用户 / `pg_read_server_files`）、`SELECT lo_import(...)`、`SELECT dblink_exec('dbname=other','DROP TABLE t')`（**在另一个连接上执行任意 SQL，只读事务完全管不到**）、`SELECT pg_terminate_backend(pid)`、`SELECT set_config(...)`。
  - MySQL：`SELECT LOAD_FILE('/etc/passwd')`（读服务端文件，`FILE` 权限）、`SELECT … INTO @v`（A-12 反向误判）、UDF `sys_exec`。
- **后果**：`dblink_exec` 能在**别的数据库**上做不可逆 DDL；`pg_read_file`/`LOAD_FILE` 是文件外泄原语；`pg_terminate_backend` 等效 `KILL`（分类器专门把 `KILL` 判了 dangerous，但函数形式绕开了）。都受权限约束，所以 P2。
- **证据**（`/private/tmp/audit-a/probe2.mjs`，**[已验证]** 分类）：`SELECT dblink_exec('dbname=x', 'DROP TABLE t')` → `read`，`approval = undefined`；`SELECT pg_read_file('/etc/passwd')` → `read`。
- **修复建议**：维护「只读语句里的高危函数/前缀」名单（`pg_read_file`、`pg_read_binary_file`、`pg_ls_dir`、`lo_import`、`lo_export`、`dblink*`、`pg_terminate_backend`、`pg_cancel_backend`、`set_config`、`nextval`、`LOAD_FILE`、`sys_exec`、`sys_eval`），命中即 `dangerous`；更稳的做法是给 `db_query` 加服务端级只读加固（PG `SET default_transaction_read_only = on` 加连接角色只读，MySQL 只读账号），把「读工具」的保证从分类器挪到数据库权限上。

### A-6 [P2] SQLite 的 `[...]` 标识符不在词法器里：含 `;` 的合法 SQL 被切成两条语句

- **位置**：`src/host/sql/tokenize.ts:164-218`（`walkSql` 只处理 `'` `"` `` ` `` 与 PG 的 `$tag$`，没有 `[`）、`tokenize.ts:372-389`（`splitStatements`）
- **触发路径**：`db_query`（报 `MULTIPLE_STATEMENTS`）/ `db_execute`（误报危险 SQL 并执行残片）/ `/script`。
- **问题**：SQLite 支持 `[identifier]`（MS Access 兼容）标识符。实测 `node:sqlite` 认 `SELECT [a;b] FROM t`（报 `no such column: a;b`，说明确实按一个标识符解析），而插件在 `;` 处切成两条：`["SELECT [a","b] FROM t"]`，第二条首关键字 `B` → `dangerous`。
- **后果**：功能不可用（合法查询被拒）+ 误导审批（弹「危险 SQL：B」）；`db_execute` 若用户点了确认，执行的是残片 `SELECT [a`（语法错误），不会造成不可逆修改。
- **证据**（**[已验证]** 两侧）
  - 插件：`[sqlite] "SELECT [a;b] FROM t" → 2 条: ["SELECT:read","B:dangerous"]`，`approval = ask`（`probe3.mjs`/`probe4.mjs`）。
  - SQLite 实测：`✘ SELECT [a;b] FROM t → ERR_SQLITE_ERROR no such column: a;b`（`/private/tmp/audit-a/sqlite-semantics.mjs`）。
- **修复建议**：`walkSql`/`scanQuoted`/`skipParentheses` 对 `sqlite`（以及 MySQL 的 `[` 不是标识符，注意别误伤）统一支持 `[...]`（内部 `]]` 不是转义——SQLite 里 `[` 内不允许 `]`，遇到第一个 `]` 结束即可）；补回归用例。

### A-7 [P2] MySQL `EXPLAIN <表名>` 被判 `dangerous`：最常用的表结构查看方式被拒/被要求审批

- **位置**：`src/host/sql/safety.ts:279-317`（`parseExplain`：把非修饰词之后的剩余文本当「被解释语句」递归分类）、`safety.ts:332`
- **触发路径**：`db_query`（直接 `DANGEROUS_SQL` 拒绝）/ `db_execute`（弹危险审批）。
- **问题**：MySQL 允许 `EXPLAIN tbl_name`（等价 `DESCRIBE tbl_name`，纯读）。`parseExplain` 把 `users` 当成「被解释的语句」，`classifyStatementAt("users")` 首关键字 `USERS` 不在任何集合 → `dangerous`。`EXPLAIN FORMAT=JSON users` 同样中招。
- **后果**：误报导致正常操作被拦（不是安全问题，但会把用户训练成「见审批卡就点确认」，长期削弱审批的有效性）。
- **证据**（`/private/tmp/audit-a/probe3.mjs`，**[已验证]** 分类）

  ```text
  [mysql] "EXPLAIN users"            → ["EXPLAIN:dangerous"]
  [mysql] "EXPLAIN FORMAT=JSON users"→ ["EXPLAIN:dangerous"]
  [mysql] "EXPLAIN SELECT * FROM users" → ["EXPLAIN:read"]
  ```
- **修复建议**：`classifyExplain` 在「inner 首关键字不是任何已知语句关键字」且方言是 mysql 时，把 inner 当表名处理（判 `read`）；或者更保守一点：inner 只有一个标识符且没有空格/括号时判 `read`。同时保留 `EXPLAIN ANALYZE` 一律 `dangerous`。

### A-8 [P2] 无 WHERE 的 `DELETE` / 数据修改型 CTE 判 `write`（不审批）：与「批量删除需要审批」的安全预期不一致

- **位置**：`src/host/sql/safety.ts:46-55`（`DELETE` 在 `WRITE_KEYWORDS`）、`safety.ts:175-183`（`classifyWith` 命中写关键字即 `write`）
- **触发路径**：`db_execute`。
- **问题**：`DELETE FROM t`（全表删除）与 `WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x`（PG 的批量删写法）都只判 `write` → 只要 `allowWrites` 打开就无审批执行。插件自己的文档把「危险 SQL」定义为 DDL/权限/事务控制，所以这**是设计选择而不是实现 bug**；但审计目标明确把「批量 DELETE」列为需要审批的不可逆操作，两者冲突。
- **后果**：误删全表；`DELETE` 可回滚（事务内），但 `DELETE` 后接 `VACUUM`/`TRUNCATE` 不在同一条语句里时不可回滚。不需要额外权限。
- **证据**（`/private/tmp/audit-a/probe2.mjs`，**[已验证]** 分类）：`DELETE FROM t` → `["DELETE:write"]`，`approval = undefined`；`WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x` → `["WITH:write"]`，`approval = undefined`。
- **修复建议**：按「影响面」而不是「语句族」分级：`DELETE/UPDATE` 无 WHERE、`WITH` 里含 `DELETE/UPDATE/INSERT`、`TRUNCATE` 之外的整表操作 → `dangerous`；判不出来时（例如有 WHERE 但条件恒真）保持 `write`。至少要给 `WITH` 内出现 `INSERT/UPDATE/DELETE` 的语句升级。

### A-9 [P2] MySQL 会话级 `sql_mode` 分歧仍然开放，且 FIXLOG §6.3 声称的「只读事务兜底」对文件类操作并不成立

- **位置**：`src/host/sql/tokenize.ts:108-134`（`scanQuoted`：mysql 单/双引号认 `\` 转义）、`src/host/drivers/mysql.ts:122, 304, 319`（`START TRANSACTION READ ONLY`）、`FIXLOG.md` §6.3
- **触发路径**：`db_query` / `/query`（无审批），MySQL 服务端 `sql_mode` 含 `NO_BACKSLASH_ESCAPES`（或全局 `ANSI_QUOTES` 的相邻组合）。
- **问题**：FIXLOG §6.3 已知「`ANSI_QUOTES` 与 `NO_BACKSLASH_ESCAPES` 会与词法器默认规则分歧」，结论是「依赖驱动侧只读事务兜底」。但 `SELECT … INTO OUTFILE` 和 `LOAD_FILE()` 属于**文件操作**，MySQL 的只读事务不拦；`multipleStatements: false` 也只能挡住「注入的第二条语句」，挡不住「单条语句被我们误判成纯读」。构造（我们这边引号平衡、判 `read`）：
  `SELECT 'a\' INTO OUTFILE '/tmp/x' -- '`
  在 `NO_BACKSLASH_ESCAPES` 会话里，服务端读作 `SELECT 'a\'`（字符串 `a\`）+ `INTO OUTFILE '/tmp/x'`，是一条写文件的 SELECT。
- **后果**：在 DB 主机上任意路径写文件（`INTO OUTFILE`）或读文件（`LOAD_FILE`），无需 `allowWrites`、无审批；需要 `FILE` 权限，且依赖服务端 `sql_mode`。
- **证据**（`/private/tmp/audit-a/probe3.mjs`，**[已验证]** 分类）：`[mysql] "SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '" → 1 条 ["SELECT:read"]`，`approval = undefined`。**[未验证-依据文档]** 服务端在 NBE 模式下的解析与「只读事务不拦文件写」。
- **修复建议**：
  1. 不要用「只读事务」作为文件类操作的兜底论证；把 `OUTFILE`/`DUMPFILE`/`LOAD_FILE`/`LOAD DATA` 的出现（即使在我们眼里处于字符串内）也当成危险——例如对 mysql 方言额外做一次「反斜杠转义会吞掉关键字」的扫描，发现 `\'` 或 `\"` 紧跟 `INTO`/`OUTFILE` 等词就 fail-closed。
  2. 连接建立时显式 `SET SESSION sql_mode = DEFAULT`（或按连接配置固定），把「会话模式不可知」变成「已知」；在连接诊断里显示 `@@sql_mode`。
  3. 给 mysql 读路径也加服务端只读账号/`SQL_LOG_BIN` 级别的约束，而不是只靠事务。

### A-10 [P3] SQLite 写型 PRAGMA 的括号形式判 `read`（`page_size` / `encoding` 白名单只校验名字，不校验参数是否写）

- **位置**：`src/host/sql/safety.ts:144-164`（`READ_ONLY_PRAGMAS` 白名单）、`safety.ts:269-276`（`parsed.call && readOnly → 'read'`）
- **触发路径**：`db_query`（无审批）/ `db_execute`（不审批）。
- **问题**：SQLite 的 `PRAGMA name(value)` 与 `PRAGMA name = value` **完全等价**（文档语法：`PRAGMA name; PRAGMA name = value; PRAGMA schema.name(value)`）。白名单只按名字判断，于是 `PRAGMA page_size(8192)`（写）、`PRAGMA encoding('UTF-16le')`（写）都判 `read`。
- **后果**：`page_size` 在下次 `VACUUM` 后生效（实测 4096 → 8192），`encoding` 只影响新建库；破坏面有限，但要 `VACUUM` 才能落地，用户批准的是 VACUUM 而不是页大小变更。
- **证据**（**[已验证]** 两侧）
  - 分类：`PRAGMA page_size(8192)` → `["PRAGMA:read"]`，`approval = undefined`（`probe3.mjs`）。
  - SQLite 实测（`/private/tmp/audit-a/sqlite2.mjs`）：`page_size` 初始 4096 → `PRAGMA page_size(8192)` → `VACUUM` → **8192**。
- **修复建议**：白名单拆成「只读名字 + 只读参数形态」：`page_size`/`encoding` 带参数时判 `dangerous`；只保留真正无参或参数只读的 pragma（`table_info(t)`、`index_list(t)`、`integrity_check(N)` 等）。

### A-11 [P3] `approval.ts` 的多处 fail-open 分支：当前无害，但没有任何执行层之外的第二道判定

- **位置**：`src/host/approval.ts:130-137`（`id` 缺失或 `requireRecord` 抛异常 → `undefined`）、`152`（`dialect === undefined || typeof args.sql !== 'string'` → `undefined`）、`174-185`（`parseCommandLine` / `classifyRedisCommand` 抛异常 → `undefined`）、`154`（`classifyScript` 返回空数组 → `some` 为 false → 放行）
- **触发路径**：任何工具调用。
- **问题**：这些分支都是「拿不到判定就放行」。逐一验证的结果是**目前没有可利用面**，因为执行层会再次拒绝：
  - 空 SQL / 只有注释 / 只有分号：`classifyScript` 返回 `[]` → 审批放行，执行层 `data-sql.ts:570` 抛 `INVALID_INPUT`。
  - `args.sql` 不是字符串：审批放行，执行层 `requireText` 抛错。
  - `id` 不存在：审批放行，执行层 `recordOfId` 抛错。
  - `db_execute` 指向 Mongo/Redis 连接：`dialectOf` 返回 `undefined` → 放行，执行层 `assertCapability(record,'script')` 抛 `UNSUPPORTED_OPERATION`（`src/host/types.ts:105,126`）。
  - Redis 命令名非法（`JSON.SET` 含 `.`，`assertCommandName` 拒绝，`commands.ts:145-150`）：审批抛异常 → 放行，执行层 `data-nosql.ts:391` 用同一函数抛 `INVALID_INPUT`。
- **后果**：现状无损害；但它意味着审批层不是「独立于执行层的第二判定」，只是同一判定的副本。一旦执行层放宽（例如为模块命令加上 `JSON.*` 支持、或让 `db_execute` 支持脚本），这些放行分支会立刻变成真 bypass。
- **证据**（**[已验证]**）：`probe2.mjs`：`-- nothing\n/* x */`、`;;;`、`"   "` 三种输入 `classifyScript` 均返回 `0 条`，`decidePreExecute` 返回 `undefined`；`probe6.mjs`：`JSON.SET k $ 1` → `classifyRedisCommand` 抛 `不是合法的 Redis 命令：JSON.SET`，审批 `allow`。
- **修复建议**：把「无法判定」统一改成 `deny`（带 `INVALID_INPUT` 理由）而不是放行；Redis 分支去掉 `catch → undefined`，让异常直接冒泡成拒绝。

### A-12 [P3] 反向误报（误判 `dangerous`/`write` 导致正常操作被拦或被要求审批）

- **位置**：`src/host/sql/safety.ts:311-317`（EXPLAIN 递归）、`safety.ts:186-191`（`INTO` 一刀切）、`safety.ts:269-276`（PRAGMA 无参判 write）、`src/host/redis/commands.ts:239-240`（未列命令落 write）；具体样例：
  - `EXPLAIN (VERBOSE, COSTS OFF) DELETE FROM t` → `write`（PG 的 `EXPLAIN` 不带 `ANALYZE` **不执行**被解释语句，纯读，却在 `db_query` 被拒）。
  - `SELECT * FROM t INTO @a`（MySQL 用户变量赋值，无副作用）→ `dangerous`。
  - `PRAGMA user_version` / `PRAGMA foreign_keys`（无参）→ `write`（`db_query` 无法执行，`db_execute` 需要 `allowWrites`）。
  - Redis `MEMORY USAGE k`、`BITCOUNT k`、`RANDOMKEY` → `write`（只读连接无法执行）。
- **后果**：可用性 + 审批疲劳（用户被训练成无脑确认），间接削弱审批机制。
- **证据**（**[已验证]**）：`probe3.mjs` 输出如上；`probe6.mjs`：`MEMORY USAGE k → write`、`BITCOUNT k → write`、`RANDOMKEY → write`。
- **修复建议**：`INTO` 只在 `SELECT`/`WITH`/`VALUES`/`TABLE` 且不是 MySQL `@var`/`@@var` 形式时判危险；PRAGMA 无参时按「名字在白名单 → read，否则 write」细化为「已知只读 → read」；`EXPLAIN` 递归分类只沿用 `read/write` 不用 `dangerous`（`ANALYZE` 除外）。

### A-13 [P3] Redis 模块命令（`JSON.SET`、`TS.ADD` 等）整体不可用：分类器拒绝 → 审批放行 → 执行层报错

- **位置**：`src/host/redis/commands.ts:145-150`（`assertCommandName` 正则 `^[A-Za-z][A-Za-z0-9_]*$`，不接受 `.`）、`approval.ts:174-185`、`data-nosql.ts:389-391`
- **触发路径**：`db_redis_command` / `/redis/command`。
- **问题**：Redis 模块命令普遍带 `.`。分类器抛 `INVALID_INPUT`，审批层 `catch` 后放行，执行层用同一函数又抛错——功能被完全封死，同时审批日志里看不到任何记录。
- **后果**：功能缺失（不是安全洞）。例外：如果将来放宽命令名校验，审批层的 `catch → undefined` 会变成「未知命令直接放行」。
- **证据**（**[已验证]**）：`JSON.SET k $ 1 → THROW 不是合法的 Redis 命令：JSON.SET，approval=allow`（`probe6.mjs`）。
- **修复建议**：允许 `^[A-Za-z][A-Za-z0-9_.-]*$`，并让未知/模块命令落 `write`（现有 fail-closed 语义），审批层不再吞异常。

### A-14 [P3] 审批 reason 的 200 字符截断 + 折叠：危险尾部可能被截掉、代理对被截断

- **位置**：`src/host/approval.ts:49-51`（`clip(text, max = 200)`，按 UTF-16 码元截断）、`approval.ts:61-64`
- **触发路径**：所有 `ask` 决策。
- **问题**：`reason` 里 `args.sql` 原文被截到 200 字符，若危险部分在 200 字符之后（长前导注释、长列清单），展示会只剩安全前缀；`clip` 按 UTF-16 码元切，可能把代理对切成半个字符（显示 `�`）。缓解因素是 reason 前缀会先列出危险语句的首关键字（例：`危险 SQL：DROP；…`），所以「完全看不到危险」不成立，但「看到的关键字与正文对不上」成立。
- **后果**：误导性弱于 A-2，但同属「展示与执行不一致」。
- **证据**（**[已验证]**，代码 + A-2 的 reason 长度示例）：`reason` 以 `危险 SQL：<关键字>；<原文前 200 字符>` 组成。
- **修复建议**：先按语句拆分逐个展示（每条截断到 120 字符但保留首尾），总长度用「前 N + … + 后 M」；截断前按码点切分（`[...text]` 或 `Intl.Segmenter`）。密码脱敏本身是有效的（`history.ts:157` 起 `redactHistoryText` 已被 `displayDetail` 调用，见 `approval.ts:62`），但注释里的明文密码仍不脱敏（FIXLOG §6.2 已记录）。

---

## 2. 与 REVIEW.md / FIXLOG.md 的对照（已修项复核 + 修得不完整的地方）

| 历史条目 | 现状复核 | 结论 |
| --- | --- | --- |
| REVIEW #34 MySQL `/*!50000 DROP */`（P0-3） | `probe.mjs`：`/*!50000 DROP TABLE users */` → `dangerous`；`/*M!100100`、嵌套注释里的 `/*!` 也都 `dangerous` | **已修复**，未重复报 |
| REVIEW #35 `SELECT 'x' /*! INTO OUTFILE */` | 同上，可执行注释整体 fail-closed | **已修复** |
| REVIEW #36 PG `SELECT * INTO new_t`（P0-3） | `SELECT * INTO newtab FROM t` → `dangerous`；`WITH … SELECT … INTO` 也 `dangerous` | **已修复** |
| REVIEW #73 `INSERT … (E'\''); DROP TABLE victim; --` 只切 1 条 | 现在切 2 条并 `ask`（`probe2.mjs`：`["INSERT:write","DROP:dangerous"]`，`approval = ask`） | **已修复**（E''/U&''/dollar-quote 边界） |
| FIXLOG P0-3 ⑤「读路径传 `readOnly:true`，PG/MySQL 只读事务兜底」 | PG/MySQL 成立；**SQLite 的 `readOnly` 是空操作**（`sqlite.ts:512` 只判断 `useTransaction`） | **修得不完整**，见 A-3 |
| FIXLOG §6.3「MySQL `ANSI_QUOTES`/`NO_BACKSLASH_ESCAPES` 依赖只读事务兜底」 | 只读事务不拦文件类操作（`INTO OUTFILE`/`LOAD_FILE`），仍可用 `read` 分类走私 | **修得不完整/论证有误**，见 A-9 |
| FIXLOG §4.4「`COPY … TO '<file>'` 保持 `write`」 | 现判 `write`（`probe.mjs`） | 设计性接受，与 A-4/A-5 同类（服务端文件操作不进审批），不重复报 |
| FIXLOG「复核报告：… 反引号内反斜杠、未闭合引号 fail-closed」 | `SELECT `a\; DROP …`` 现在正确切 2 条；未闭合引号/反引号/dollar-quote → `dangerous` | **已修复** |
| 历史「Mongo / Redis 分类」 | Redis：`classifyRedisCommand` 未知命令 → `write`、危险命令 → `dangerous`、执行层复用同一函数且 `dangerous` 还要 `confirm`（`drivers/redis.ts:617`, `data-nosql.ts:391-398`） | **一致，无绕过**；仅模块命令不可用（A-13） |

> 说明：REVIEW/FIXLOG 里「分类器可被绕过」被定为 P0 并被声称已修（`[已复核]`），但修复只覆盖了「可执行注释 / SELECT INTO / EXPLAIN ANALYZE / COPY FROM」四类**语法形态**，没有覆盖「词法器与目标数据库对注释/字符串边界的方言差」。A-1 正是这个维度的遗漏。

## 3. 攻击面覆盖矩阵（对应任务书 8 项）

| # | 攻击面 | 结果 |
| --- | --- | --- |
| 1 | MySQL `/*!` / `/*M!` / 版本注释 / 嵌套注释 / `--` 空白要求 / `#` | `/*!`、`/*M!`、`/*!50000`、嵌套注释里的 `/*!` 全 `dangerous`；`--1`（无空白）按 MySQL 规则不构成注释（插件切成非注释、首关键字空 → `dangerous`）；`#` 仅 mysql 方言当注释。**未发现绕过** |
| 2 | 多语句：引号/反引号/注释内分号、`;` 后危险语句、`classifyScript` 截断 | **本版本没有 `maxStatements` 之类的截断**（`grep -rn "maxStatements\\\|MAX_STATEMENTS" src index.ts test` = 0 命中；`LIMITS` 也无语句数上限）。`classifyScript` 对**全部**语句分类，执行层用的是 `classified.map(item => item.text)`（`data-sql.ts:594`），被丢弃的只有「纯空白/纯普通注释」片段且**不会被执行**。所以「未分类的语句仍按原文执行」**不成立**；真正的问题是**一条切片内可以包含多条服务端语句**（A-1） |
| 3 | 引号与转义：`''`、`\"`、`` ` ``、`$tag$`、`E''`、`U&''`、全角空格、`\r`、BOM、NUL | `''`/`\\`/反引号双写/`$tag$`/`E''`/`U&''` 的边界都正确（单测 16/16 + 手工矩阵）；全角空格 U+3000、BOM U+FEFF 落进 JS `\s` 被当空白（安全方向）；NUL 被当空白，`SELECT 1\0; DROP` 正确切 2 条；零宽字符 U+200B 使首关键字残缺 → `dangerous`（fail-closed）。**唯一分歧是 `\r`（A-1）**；MySQL `NO_BACKSLASH_ESCAPES` 是另一处（A-9） |
| 4 | WITH CTE：数据修改型、递归、嵌套 EXPLAIN | `WITH … (DELETE/INSERT/UPDATE) …` → `write`（A-8 政策问题）；`WITH … SELECT … INTO` → `dangerous`；递归 → `read`；`WITH` 里任何写关键字都会命中（`SET` 也在危险集合，所以 `WITH … (UPDATE … SET …)` 直接 `dangerous`）。**未发现“判 read 但真写”**（`\r` 手法除外，且 read 切片会被驱动游标挡掉） |
| 5 | 只读关键字伪装：EXPLAIN ANALYZE、SELECT INTO、VALUES、TABLE、PRAGMA 写、SET、USE、LOCK、CALL、DO、HANDLER、LOAD、COPY PROGRAM、ATTACH、VACUUM INTO、REINDEX、ANALYZE、OPTIMIZE、REPAIR、KILL、SHUTDOWN | 除 A-4（`LOAD`）与 A-10（PRAGMA 括号写）外全部正确：`EXPLAIN ANALYZE`（含 `(ANALYZE false)`）`dangerous`；`SET/USE/LOCK/CALL/DO/HANDLER/KILL/SHUTDOWN/OPTIMIZE/REPAIR/ANALYZE/ATTACH/VACUUM/REINDEX/CLUSTER/INSTALL` 全 `dangerous`（未列命令走兜底 `dangerous`）；`COPY … FROM`/`TO PROGRAM` `dangerous`、`COPY … TO '<file>'` `write`（设计性接受）。**`SELECT` 里的副作用函数是缺口（A-5）** |
| 6 | fail-closed：无法识别、空语句、只有注释、只有分号、tokenizer 抛异常 | 空/注释/分号 → `classifyScript = []` → 审批**放行**、执行层拒绝（A-11，无害的 fail-open）。`classifyScript` 是纯函数，实测 1MB 输入 215ms、5 万条语句 114ms，不抛异常（不存在「异常即放行」路径）。无法识别的首关键字 → `dangerous`（真 fail-closed） |
| 7 | 大小写/前导空白/前导括号/零宽字符 | 大小写归一；前导空白/注释剥离；`(DROP TABLE t)` → 首关键字空 → `dangerous`（fail-closed）；`DROP\u200b TABLE` → 首关键字 `DROP` → `dangerous`；BOM 被当空白。**未发现绕过** |
| 8 | `classifyScript` 返回空数组时 approval 的行为；执行层是否仍执行原文 | `approval.ts:154` 的 `classified.some(...)` 在空数组上为 `false` → 放行；执行层 `data-sql.ts:570` 抛 `INVALID_INPUT`，**不会执行**。但 `db_query` 走的是**原文**（A-3），`db_execute` 走的是切片（`data-sql.ts:594`）——两者不一致 |

补充：`identifiers.ts` / `pagination.ts` 抽看结论（不在主结论里，仅登记）——标识符统一 `quoteIdentifier`（`"`/`` ` `` 双写、控制字符拒绝），所有值走参数绑定，`ORDER BY` 列名与 `LIMIT/OFFSET` 都经过校验/是整数，未发现拼接注入。

## 4. 对 Lead 三个问题的直接答复

1. **`classifyScript` 的截断语义**：本版本**没有 `maxStatements`/截断实现**（源码与测试 0 命中）。`classifyScript` 对 `splitStatements` 的全部切片分类，`db_execute` 的「单条」限制是 `classified.length > 1` 直接抛错（`data-sql.ts:571-575`），执行层跑的是 `classified.map(item => item.text)`（`data-sql.ts:594`）。因此「未分类的语句仍按原始 SQL 执行」**在切片层面不成立**：被丢弃的片段只有「纯空白/纯普通注释」，且不会被执行。**但等价风险存在**：一条切片的**文本内部**可以含多条服务端语句（A-1 的 `\r`），而这条文本就是被原文执行的；执行层与分类器用的是**同一套切分**，所以问题不是「两套切分不一致」，而是「这套切分与 PG 的切分不一致」。
2. **approval 的 `return undefined` 是否可被构造输入触发**：能触发，但**当前都不构成绕过**，因为执行层用同一个分类函数/参数校验再判一次：`args.sql` 非字符串、`id` 不存在、空 SQL/纯注释、`dialectOf` 为 `undefined`（Mongo/Redis）、Redis 分类抛异常（`JSON.SET`）——全部在执行层失败。唯一需要注意的是 `args.sql` 与执行层 `input.sql` 的差异：审批读原始 `args.sql`，执行层先 `requireText`（`trim` + 1e6 字符上限）。`trim` 不改变分类；超长时审批会照常分类（甚至弹审批）而执行层报 `INVALID_INPUT`——方向是安全侧。**两边分类函数与输入实质相同，这里不是绕过点。**
3. **`db_execute` 硬编码 `approved: true`（`tools.ts:459`）的影响**：执行层的 `requireDangerousApproval` 对工具调用**完全失效**，审批只剩 `tools/pre-execute` 一处；分类器漏判 = 没有第二道防线（A-1 就是踩在这上面）。`/query` 的只读事务兜底覆盖面：PG `BEGIN READ ONLY`（`drivers/postgres.ts:710-712`）、MySQL `START TRANSACTION READ ONLY`（`drivers/mysql.ts:304,319`）能挡 DML/DDL，但**挡不住** `dblink_exec`、`pg_read_file`、`COPY … TO PROGRAM`、MySQL `INTO OUTFILE`/`LOAD_FILE`（A-5/A-9）；**SQLite 根本没有只读事务**（`sqlite.ts:512`），`readOnly: true` 是空操作，`allowWrites=true` 的连接也没有文件级只读。结论：SQLite 的读路径**只靠分类器**。

## 5. 结论

**分类器能否被错误绕过：yes（有条件）。**

最有说服力的 3 条：

1. **A-1（P0）**：PG 的 `--` 注释在 `\r` 处结束，插件只认 `\n`。`DELETE FROM t -- x\r; DROP TABLE victim; -- ` 被判成 **1 条 `write`、零审批**，`db_execute` / `/script` 把整段文本按简单查询发给 PG，`DROP` 被真实执行并提交。绕过的是「DDL 必须审批」这道门，前置条件只有「连接已开启允许写操作」。
2. **A-2（P1）**：同一根因在审批卡上的投影——换行被 `\s+` 折叠成空格，`--` 之后的 `; DROP TABLE victim;` 看起来被注释掉了。即使这条 SQL 因为含 `ALTER` 而正常弹审批，用户批准的是「ALTER」，实际执行的是「ALTER + DROP」。
3. **A-3 + A-9（P2）**：「检查的文本」和「执行的文本」在 `db_query` 路径上是两个对象（原文 vs 切片），只读兜底又分别落在驱动协议细节（PG 游标、MySQL `multipleStatements:false`）和会话级 `sql_mode` 上；SQLite 的 `readOnly` 完全是空操作。这三件事叠加起来说明：分类器不是「一层可有可无的提示」，而是唯一防线时不够可靠。

**修复优先级排序**

| 顺序 | 动作 | 对应 | 理由 |
| --- | --- | --- | --- |
| 1 | `lineCommentEnd` 对 postgres 同时认 `\r`；出现「`--` + 单独 `\r`」歧义时整体 fail-closed | A-1 | 唯一已确认的「零审批执行 DDL」，改动 3 行 |
| 2 | 审批展示保留换行（`\r`/`\n` 不能折叠成空格） | A-2 | 与 1 同根，独立修；直接决定用户是否被误导 |
| 3 | `db_query` 执行 `classified[0].text`；SQLite `runStatements` 真正实现 `readOnly`（`PRAGMA query_only`） | A-3 | 让「检查 = 执行」，去掉对驱动协议细节的依赖 |
| 4 | 连接建立时固化 `sql_mode`，并把 `OUTFILE`/`LOAD_FILE`/`LOAD DATA` 升级为 `dangerous` | A-9、A-4 | 永久关闭「会话模式不可知」这一类分歧 |
| 5 | 只读语句里的高危函数名单（`pg_read_file`/`dblink*`/`LOAD_FILE`/`pg_terminate_backend` …）→ `dangerous`；读工具改用只读账号 | A-5 | 把「read 无副作用」这个错误假设从根上换掉 |
| 6 | SQLite `[...]` 词法；MySQL `EXPLAIN <表>`；`WITH` 内写操作/无 WHERE 的 `DELETE` 升级 | A-6、A-7、A-8 | 降误报、补「批量删除需审批」 |
| 7 | 审批层 fail-open 分支改 `deny`；Redis 模块命令放行 + 未知命令落 `write` | A-11、A-13 | 消除「以后放宽执行层就变真 bypass」的隐患 |
| 8 | PRAGMA 白名单按参数形态细分；审批展示按码点截断、逐条展示 | A-10、A-14 | 收尾 |

---

## 附录：PoC 与复跑方式

所有脚本在 `/private/tmp/audit-a/`（不在仓库内，未修改插件任何文件）：

| 文件 | 用途 |
| --- | --- |
| `probe.mjs` | 100+ 条输入的 `classifyStatement`/`classifyScript` 矩阵（注释、引号、CTE、PRAGMA、COPY、Unicode…） |
| `probe2.mjs` | 带 `decidePreExecute` 的端到端判定（语句数 / hasWrite / hasDangerous / 是否 ask） |
| `probe3.mjs` | MySQL NBE、EXPLAIN 假阳性、PRAGMA 矩阵、`\r`/BOM/NUL/零宽、1MB 性能 |
| `probe4.mjs` | A-1/A-3 的最终取证：分类 + 审批 + 驱动分支 + 将执行的文本 |
| `probe5.mjs` | A-2 的审批 `reason`/`displayReason` 原文 |
| `probe6.mjs` | Redis 分类/审批逐条对照（`OBJECT`、`SORT STORE`、模块命令…） |
| `sqlite-semantics.mjs` / `sqlite2.mjs` | 用 `node:sqlite` 实测：`prepare` 多语句只执行首条、`[a;b]` 是标识符、`PRAGMA page_size(8192)` + `VACUUM` 生效、`--` 注释只被 `\n` 终止 |

复跑：

```bash
cd /private/tmp/audit-a
node --experimental-strip-types probe4.mjs
node --experimental-strip-types probe5.mjs
node sqlite-semantics.mjs
cd /Users/lz/dsh-plugins/dsh-database-workbench
node --test test/sql-safety-fixes.test.mjs test/unit.test.mjs test/http-approval-fixes.test.mjs  # 39/39 通过（修复前基线）
```

**未验证项汇总**（本机无 MySQL / PostgreSQL 实例，按任务书安全红线未对任何真实连接执行写操作）：A-1 的服务端执行侧（依据 `src/backend/parser/scan.l` 的 `non_newline [^\n\r]` 与 `pg` 的 `requiresPreparation()` 源码）、A-4/A-5/A-9 的服务端副作用与权限模型、MySQL 只读事务是否拦截 `INTO OUTFILE`。建议用一次性容器（`postgres:16` / `mysql:8` + 独立测试库）复核 A-1 与 A-9 各一次。
