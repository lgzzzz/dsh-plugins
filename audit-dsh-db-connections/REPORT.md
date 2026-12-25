# dsh-database-workbench 安全审计报告

- **审计对象**：`/Users/lz/dsh-plugins/dsh-database-workbench` v0.3.0（git HEAD `c3a3a6b`，工作区未改动）
- **审计时间**：2026-12-14
- **审计方式**：5 路并行（SQL 分类 / 执行层 / HTTP 通道 / NoSQL / 本地状态与 UI）+ Lead 复核收敛
- **审计问题**：这个插件会不会**因为错误**对数据库造成**不可逆**的修改？
- **基线**：`node --test test/*.test.mjs` → **135 pass / 0 fail**
- **发现总数**：**76 条**（P0 × 3、P1 × 10、P2 × 36、P3 × 27）
- **修复状态**：见 [FIX-STATUS.md](</Users/lz/dsh-plugins/audit-dsh-db-connections/FIX-STATUS.md>)（2026-12-14 修复轮：P1 全部已修、P0 两条已修一条部分修）
- **修复记录**：[FIXLOG.md 第 9 节](</Users/lz/dsh-plugins/dsh-database-workbench/FIXLOG.md>)

---

## 0. 结论速览

**会。而且已经找到一条「不需要用户批准、就能在 PostgreSQL 上执行 DDL」的确切路径（P0-1）；另外三条路径需要用户已开启「允许写操作」。**

### 4 条真正会导致不可逆数据库修改的机制

| # | 机制 | 后果 | 严重度 |
| --- | --- | --- | --- |
| 1 | **PG 行注释的 `\r` 终止符**：PostgreSQL 把 `--` 注释的结束符认作 `\n` **或 `\r`**，插件的词法器只认 `\n`。含单个 `\r` 的 SQL 里，插件认为后面整段是注释、判成一条 `write`，PG 却在 `\r` 处结束注释并执行后面的语句；`pg` 在无参数时走简单查询协议，一条 Query 消息里的多条语句会全部执行 | 模型/用户发一条 `DELETE FROM t -- x␍; DROP TABLE victim;` 就能在**不触发 DDL 审批**的情况下执行 `DROP TABLE` | **P0** |
| 2 | **审批边界不在服务端**：HTTP 写通道完全不经 `tools/pre-execute`，`confirm` 是请求体里的布尔值；`/action` 还能无审批地把 `allowWrites` 打开 | 任何能带本机会话 cookie 的进程（包括有 bash 的模型）两步就能 DROP 表，用户看不到审批卡 | **P0** |
| 3 | **失败仍报成功 + MySQL DDL 隐式提交**：语句失败只写进 `results[i].ok`，信封和历史都是 `ok:true`；MySQL 的 DDL 会隐式提交，`rollback` 撤销不了 | 用户以为"事务回滚了"，实际 DDL 和它前面的 DML 已落盘；然后可能手工重跑，造成重复写 | **P1** |
| 4 | **删除/更新的定位条件由调用方声明，服务端不校验是否主键**：`/rows/delete`、`/rows/update` 直接用请求里的 key 拼 WHERE；GUI 还用"勾选行数"报告结果 | 复合主键少传一列、或用普通列当 key，一次删/改多行；500 条上限只数 key 个数 | **P1** |
| 5 | **确认信息不足 & 不可逆操作没有分级**：Mongo `deleteMany({})` 的审批卡与定向删除文案逐字相同；Redis 范围型删除（多键 `DEL`、`RENAME` 覆盖、`*STORE`、`LTRIM`）只要写开关、不弹审批；Redis `SELECT` 污染共享客户端，后续删除打到错误的库 | 一次误批准 = 清空集合/整库/覆盖目标键；删错库且界面显示的是另一个库 | **P1** |

另外两条与数据库无关但确实**不可逆**的本地损失：跨进程并发写 `connections.json` 会整份覆盖且**没有留档**（P1）；配置解析失败时整份留档后以空状态启动，UI 没有任何提示和恢复入口（P2）。

### 正面结论（同样重要）

- **写开关是可靠的**：`allowWrites=false` 时所有数据写（`/rows/*`、`/import`、`/script` 含写、`/mongo/write`、`/redis/command` 非只读）都在数据层被 `requireWrites` 硬拒绝，逐端点核对未发现漏检。P0-1/P0-2 的前提都是"连接已开启允许写"（P0-2 的 `/action` 提权除外）。
- **SQL 分类器大部分是 fail-closed 的**：可执行注释 `/*!…*/`、多语句走私、`EXPLAIN ANALYZE`、`SELECT INTO`、`COPY FROM PROGRAM`、`PRAGMA` 赋值、`ATTACH`、`VACUUM INTO`、`HANDLER`、`DO/CALL/SET/USE/LOCK/KILL/SHUTDOWN`、未闭合引号、零宽字符、BOM、NUL 全部判 `dangerous`；2 万条随机串 × 3 方言 = 60,000 次分类 0 抛异常，没有输入落进"拿不到分类就放行"的分支。P0-1 是**行注释终止符**这一个具体语义差，不是整体失效。
- **空 WHERE 的 UPDATE/DELETE 在 SQL 构造层被硬拒绝**（`buildDelete`/`buildUpdate` 对空 key 抛错），不存在"漏写 WHERE = 全表删除"的窗口。
- **导入与多行写有事务包裹**，语句级失败整体回滚（三方言都实现）；MySQL 明确 `multipleStatements: false`；所有标识符经 `quoteIdentifier` 转义、值全部参数绑定；**未发现 SQL 注入**。
- **确认弹窗键盘行为安全**：默认聚焦"取消"、Esc 取消、Enter 不会直接确认、Tab 有焦点陷阱；"重试"按钮全部只调只读函数；面板切换/刷新不触发写。
- **凭据处理合格**：密码不回显、URL userinfo 打码、历史先脱敏再落盘（SQL/Redis 关键字形态全部有效）、配置目录 0700 / 文件 0600、`sqlite/create` 用 `wx` 不覆盖已有文件、删除连接要求 `confirmName` 精确匹配。

---

## 1. 审计方法与边界

| 分路 | 范围 | 分报告 |
| --- | --- | --- |
| A | SQL 分类器、tokenizer、审批判定一致性 | [A-sql-classification.md](</Users/lz/dsh-plugins/audit-dsh-db-connections/A-sql-classification.md>) |
| B | 执行链路与驱动事务语义 | [B-execution.md](</Users/lz/dsh-plugins/audit-dsh-db-connections/B-execution.md>) |
| C | Web/HTTP 写通道、审批绕过、参数校验 | [C-http.md](</Users/lz/dsh-plugins/audit-dsh-db-connections/C-http.md>) |
| D | MongoDB / Redis 写路径 | [D-nosql.md](</Users/lz/dsh-plugins/audit-dsh-db-connections/D-nosql.md>) |
| E | 本地状态持久化与客户端 UI 误操作面 | [E-state-ui.md](</Users/lz/dsh-plugins/audit-dsh-db-connections/E-state-ui.md>) |

**验证级别**（每条发现都标注）：

- **已验证**：在 `/private/tmp` 下自建 SQLite / 临时 HOME 上跑通 PoC，或直接 import 插件模块得到实际输出。
- **静态推断**：源码 + 官方语义（MySQL/PG/Mongo/Redis 本机无实例，无法端到端复现）。

**安全边界**：没有对用户任何已保存连接或真实数据库执行写操作；没有改动真实 `~/.dsh` 配置；所有破坏性实验都在 `/private/tmp` 下的临时 SQLite 与临时 HOME 里做；没有启动新服务、没有改动插件源码。

**局限**：MySQL / PostgreSQL / MongoDB / Redis 本机均无实例，服务端行为依赖驱动源码与官方语义；前端是 `.tsx`，只能静态审查 + 关键纯逻辑抽取验证，没有浏览器级 E2E。

---

## 2. P0（3 条，需立刻处理）

### P0-1 [P0] PostgreSQL 的 `--` 注释在 `\r` 处结束，词法器只认 `\n`：DDL 藏进"注释"里，跳过危险审批被执行

（= `A-sql-classification.md` A-1；分类侧**已验证**，服务端执行侧**静态推断**）

- **位置**：`src/host/sql/tokenize.ts:63-66`（`lineCommentEnd` 只 `indexOf('\n')`）、`src/host/sql/safety.ts:320-342`（分类只看切片首关键字）、`src/host/approval.ts:149-159`（只有 `dangerous` 才 `ask`）、`src/host/data-sql.ts:594`（执行 `classified.map(item => item.text)`，不重新切分）、`src/host/drivers/postgres.ts:678-692`（`client.query({ text, values: [] })` → `pg` 的 `requiresPreparation()` 返回 false → 简单查询协议）
- **已验证**（分类/审批侧，`poc/lead/cr.mts`）：

  ```text
  postgres "DELETE FROM t -- x\r; DROP TABLE victim; -- "
    => [{"cls":"write","kw":"DELETE","text":"DELETE FROM t -- x\r; DROP TABLE victim; --"}]
  postgres "DELETE FROM t -- x\n; DROP TABLE victim; -- "
    => [{"cls":"write","kw":"DELETE","text":"DELETE FROM t -- x"},{"cls":"dangerous","kw":"DROP","text":"DROP TABLE victim"}]
  postgres "DELETE FROM t -- x\r\n; DROP TABLE victim; -- "
    => 同 \n（正确切成两条）
  ```

  `decision = undefined`（不弹审批）；因为只有 `\r` 没有 `\n`，切片只有一条，`db_execute` 的"单语句"检查也放行。
- **静态推断的执行侧**：PostgreSQL 词法器把行注释定义为 `--` 后跟 `[^\n\r]*`（`scan.l`: `non_newline [^\n\r]`），所以 `\r` 会结束注释；`pg` 的 `Query.requiresPreparation()` 在 `values.length === 0` 时返回 `false`，走**简单查询协议**，一条 `Query` 消息里的多条语句会被服务端按顺序全部执行并提交。MySQL（`multipleStatements:false`）与 SQLite（只认 `\n`）不受此影响。
- **后果**：在**已开启允许写操作**的 PostgreSQL 连接上，`db_execute` 可以执行 `DROP` / `TRUNCATE` / `ALTER` 而**不触发任何审批**。这是"因为错误造成不可逆修改"最直接的形态：用户/模型以为 `--` 后面是注释。
- **修复建议**：`lineCommentEnd` 改成"`\r` 或 `\n` 中先出现者"（`min`），并在 `splitStatements` 里把 `\r` 单独当行尾；补 `\r` / `\r\n` / `\n` 的回归用例；对 PG 的写语句强制 `values` 非空或改用扩展协议（`BEGIN` 后逐条 prepared），从协议层保证"一条语句就是一条语句"。

### P0-2 [P0] HTTP 写通道完全不经过用户审批，且同一通道可以无审批地打开写开关

（= `C-http.md` C-1）

- **位置**：`index.ts:94-99`（只注册 `tools/pre-execute`）、`src/host/http.ts:339-546`（全部写端点）、`src/host/http.ts:339-356`（`/action`）、`src/host/connections.ts`（`update` 不经审批）
- **事实**：
  1. `tools/pre-execute` 只对**模型发起的 `db_*` 工具调用**生效；GUI 与任何直接打 HTTP 的调用方走 `/db-connections-api/*`，这条路径上**没有任何审批**。
  2. `/action update {id, patch:{allowWrites:true}}` 直接成功——HTTP 通道上"打开写开关"没有审批，而工具通道有（`approval.ts:85-95` 的 `askForWrites`）。
  3. 认证只是 `webServer` 前缀的浏览器会话 cookie（`required` + peer）；同一 OS 用户能读 `~/.dsh/.credentials.yaml` 里的会话密钥自签 cookie。
- **已验证**：分报告用真实 `createApiHandler` + 自建 SQLite 走通：只读连接 `WRITES_DISABLED` → `/action update {allowWrites:true}` 200 → `/script {sql:"DROP TABLE …", confirm:true}` 200，表从 `sqlite_master` 消失。Lead 复核了"cookie 可自签"这一前提：按技能脚本生成 cookie 后 `GET /db-connections-api/state` 返回 **200**（只读请求，未做任何写）——**具备 bash 的模型无需浏览器、无需用户点击即可到达这条通道**。（当前 DSH home 下没有保存任何连接，因此眼下没有实际暴露面，但机制成立。）
- **修复建议**：HTTP 写端点复用 `decidePreExecute` 的判定，需要审批时通过宿主审批通道挂起询问；`/action` 的 `allowWrites` false→true 必须用户在场确认；在 README 写清威胁模型（审批边界是"模型↔用户"，不是"本机↔外部"）。

### P0-3 [P0] 危险操作的"确认"是请求体里的布尔值，服务端无法验证

（= `C-http.md` C-2；相关 `D-15`、`E-14`）

- **位置**：`src/host/data-shared.ts:227-231`（`approved || confirm` 即放行）、`src/host/http.ts:451-464`（`/script` 透传 `body.confirm`）
- **事实**：`confirm` 完全由调用方填写。合法 GUI 确实先弹确认框再置 `confirm:true`（`SqlView.tsx:279-302`），但服务端无法区分"用户点过确认"和"脚本里写死的 true"。
- **修复建议**：一次性确认令牌（服务端签发、绑定连接 + 操作 + SQL 哈希 + 过期）；令牌落地前 HTTP 端点的 `dangerous` 操作默认拒绝。

---

## 3. P1（10 条，本迭代内应修）

### P1-1 语句执行失败时 `db_execute` / `/script` 仍返回 `ok: true`，历史也记成功

（= `B-1` / `C-6` / `E-3`；**已验证**）

- **位置**：`src/host/data-sql.ts:557-609`（无条件 `return { ok:true, …, results }`）、`:594-606`（历史 `ok:true`）
- **已验证**：一条 100% 失败的 `db_execute`（自建 SQLite）返回 `{ ok: true, results: [{ ok: false, error: … }] }`。
- **后果**：模型依据 `ok:true` 判断成功，随后重跑或做依赖操作；在 P1-3 的 MySQL 场景下得到"既不全成也不全败"的库状态。
- **修复建议**：任一语句失败时信封 `ok:false` + `partialFailure`/`failedCount`；历史按结果记录；GUI 对已回滚的语句不显示"影响 N 行"。

### P1-2 审批卡把 `\r`/换行折叠成空格，`--` 之后的真实语句看起来像被注释掉：用户批准 A、实际执行 B

（= `A-sql-classification.md` A-2；**已验证**）

- **位置**：`src/host/approval.ts:61-64`（`displayDetail` 里 `replace(/\s+/g, ' ')` + `clip(…, 200)`）、`:67-83`（`askFor`）
- **已验证**：`ALTER TABLE a … -- 迁移说明\r; DROP TABLE victim;` 的 `reason` 显示为 `连接「…」要执行危险 SQL：ALTER；… -- 迁移说明 ; DROP TABLE victim;`——`\r` 被折叠成空格，用户看到的是"ALTER 加一句注释"，实际执行 `ALTER` + `DROP`。
- **后果**：审批卡是用户的唯一判断依据；它把不可见字符（`\r`）渲染成"看起来无关紧要的空格"，等于让用户在错误信息下批准不可逆操作。
- **修复建议**：审批文本**不得**把 `\r`/换行折叠成空格来"美化"；按原始行展示（保留行号），`\r`、零宽字符等不可见字符转义成可见形式（`\r` → `␍`）；超长脚本列出全部 `dangerous` 语句，而不是只看头部 200 字符（见 A-14）。

### P1-3 MySQL 的 DDL 隐式提交让"回滚"变成假象，结果信封仍是 `ok: true`

（= `B-2`；**静态推断**）

- **位置**：`src/host/drivers/mysql.ts:293-381`
- **问题**：`INSERT …; ALTER/DROP/CREATE …; <后续语句失败>` 时，DDL 触发隐式提交，它**之前**的 DML 与 DDL 已落盘；`rollback()` 只清空当前事务。PG/SQLite 的 DDL 可回滚——三种方言语义不同，信封却都是 `ok:true`（P1-1）。
- **修复建议**：含 DDL 的多语句脚本显式提示"MySQL 下无法整体回滚"，信封标注 `irreversible: true`；`README.md:127` 已写了这条限制，但 UI 与信封没有把它变成可见信号。

### P1-4 SQLite `COMMIT` 失败后事务残留在 worker：后续写入谎报成功，新事务全部失败

（= `B-3`；**已验证**，`poc/b/poc2.mjs`）

- **位置**：`src/host/drivers/sqlite.ts:546-548`（`commit`/`rollback` 抛错后不重建 worker）、`:557-559`（`finally` 只 `release()`）
- **已验证**：COMMIT 失败后：① 后续"事务外"写入返回成功但未提交（另开连接看不到，重启丢失）；② 新事务报 `cannot start a transaction within a transaction`；③ 外部进程写入 `database is locked`。
- **修复建议**：`commit`/`rollback` 失败即丢弃 worker 并返回 `TRANSACTION_STATE_UNKNOWN`；补"提交失败后继续请求"的回归测试。

### P1-5 删除/更新的定位条件由调用方声明，服务端不校验"是否覆盖主键"

（= `B-4` / `C-3`；**已验证**，`poc/b/poc.mjs`、`poc/c/bulk.mjs`）

- **位置**：`src/host/data-sql.ts:889-935`（`deleteRow`）、`:848-887`（`updateRow`）、`src/host/sql/pagination.ts:108-162`（只检查 key 非空）
- **已验证**：`keys:[{grp:"same"}]` 一条请求删 3 行；`key:{grp:"same"}` 一条 UPDATE 改 3 行；复合主键只传一半 → `affectedRows: 2`。`/rows/delete` 的"500 行上限"只数 key 个数，不数影响行数。
- **修复建议**：服务端校验 key 的列集合 ⊇ 主键列集合；`affectedRows > 1` 直接报错或要求显式确认；上限改成影响行数。

### P1-6 Mongo 批量写的审批文案不含 `filter`：空 filter 与定向删除的确认文字逐字相同

（= `D-1`；**已验证**，`poc/d/poc-d3.mjs`）

- **位置**：`src/host/approval.ts:160-170`（`askFor(record, '批量文档操作', `${op} ${collection}`)`）
- **已验证**：带 `filter:{status:'x'}` 与不带 filter（归一化为 `{}`）的审批 reason **完全一致**；驱动收到 `deleteMany({})` 返回 `deleted: 4207`。
- **修复建议**：文案带 `filter` 全文；`{}` 时明确写"**无条件：将删除集合内全部文档**"并要求输入集合名确认。

### P1-7 Redis `SELECT` 不在"连接态命令"集合里：命令台切库后共享客户端被污染

（= `D-2`；**已验证**，`poc/d/poc-d2.mjs`）

- **位置**：`src/host/redis/commands.ts:125-142`（缺 `SELECT`）、`src/host/drivers/redis.ts:169-180`（按库号 Map 缓存）、`:273-285`
- **已验证**：命令台执行 `SELECT 3` 后仍按"库 0 的客户端"缓存；后续 `SCAN`/`GET`/`DEL`/`FLUSHDB` 全打在库 3；ioredis 重连后恢复库 3，污染持续到客户端被淘汰。
- **修复建议**：`SELECT` 加入连接态命令（执行后丢弃客户端，与 `MULTI`/`AUTH` 同等处理），或在命令台拦截并引导用库选择器。

### P1-8 两个宿主实例并发写连接文件时后写者整份覆盖，且没有留档

（= `E-1`；**已验证**，`poc/e/poc2-concurrent.mjs`）

- **位置**：`src/host/store.ts:184-197`（进程内串行队列）、`:72-139`（整份 tmp+rename）、`:150-160`（`load()` 只在启动读一次）
- **已验证**：两个 store 实例各写一条，磁盘只剩后写者那条，前一条静默消失；损坏留档不覆盖这条路径。
- **修复建议**：写前 `reload` + 文件内 `revision` CAS，冲突则拒绝并提示；或引入文件锁。

### P1-9 MySQL / PostgreSQL 的主键被 describe 标成 `PRI`，客户端只认 `PK`：行编辑/删除/导入入口整体失效（回归）

（= `E-2` / `B-8`；**已验证**，`poc/e/poc6-pk.mjs`）

- **位置**：`src/client/DataView.tsx:186-190`、`src/host/drivers/mysql.ts:497`（`COLUMN_KEY` 原样返回）、`src/host/drivers/postgres.ts:179`（`CASE … THEN 'PRI'`）、对照 `src/host/drivers/sqlite.ts:643`（`'PK'`）与 `src/host/data-sql.ts:425`（服务端 `/^(pri|pk|p)$/i`）
- **已验证**：MySQL `UI=[] / 服务端=["id"]`；PG `UI=[] / 服务端=["tenant","id"]`；SQLite 一致。
- **后果**：MySQL/PG 上"编辑行 / 删除行 / 插入 / 导入"整体不渲染，徽标谎报"该表没有主键"。失效方向是"关闭"，但会把手滑的用户推向手写 SQL（本报告最危险的通道）。属 `P1-25/32` 修复引入的回归，无组件测试兜住。
- **修复建议**：host 侧 `describe` 统一成单一标记（推荐 `PK`），客户端不做第二套判断；补组件测试。

### P1-10 SQLite int64 读取直接失败；JSON 导入的大整数被静默改值

（= `B-5`；**已验证**，`poc/b/poc2.mjs`）

- **位置**：`src/host/drivers/sqlite-worker.mjs`（未开 `readBigInts`）、`src/host/values.ts`（JSON 路径用 `Number`）、`src/host/csv.ts`（CSV 路径反而正确）
- **已验证**：含 bigint/snowflake id 的表读取直接报错；JSON 导入 `9007199254740993` → `9007199254740992`（静默丢精度，**不可逆**）。
- **修复建议**：SQLite 开 `readBigInts` 并统一序列化 bigint；JSON 导入对超 `MAX_SAFE_INTEGER` 的整数按字符串处理或拒绝（与 CSV 路径对齐）。

---

## 4. P2（36 条，摘要）

| 编号 | 一句话 | 分报告 |
| --- | --- | --- |
| P2-1 | `db_query` 执行的是**原文**而不是分类后的切片；SQLite 的 `readOnly` 是空操作，读路径只剩分类器一道 | A-3 |
| P2-2 | MySQL `LOAD DATA [LOCAL] INFILE` / `LOAD XML` 判 `write`（不审批）：可把服务端文件内容读进表 | A-4 |
| P2-3 | `SELECT` 里的副作用函数判 `read`：`pg_read_file`/`LOAD_FILE`/`dblink_exec` 经 `db_query` 无审批执行，只读事务挡不住 | A-5 |
| P2-4 | SQLite 的 `[...]` 标识符不在词法器里：含 `;` 的合法 SQL 被切成两条语句 | A-6 |
| P2-5 | MySQL `EXPLAIN <表名>` 被判 `dangerous`：最常用的表结构查看方式被拒或要求审批 | A-7 |
| P2-6 | 无 WHERE 的 `DELETE` / 数据修改型 CTE 判 `write`（不审批），与"批量删除需要审批"的预期不一致 | A-8 |
| P2-7 | MySQL `sql_mode`（`ANSI_QUOTES`/`NO_BACKSLASH_ESCAPES`）分歧仍开放；只读事务兜不住文件类操作（`INTO OUTFILE`/`LOAD_FILE`） | A-9 |
| P2-8 | UPDATE 没有"全主键 + 旧值"乐观锁；GUI 多行保存逐行独立提交，中途失败留下部分修改 | B-6 |
| P2-9 | 删除结果虚报：GUI 用"勾选行数"报告成功；NULL 主键静默删 0 行；服务端不比对 `affectedRows` 与 keys | B-7 |
| P2-10 | 池化连接的会话状态跨请求泄漏（MySQL `USE`/`SET autocommit=0`/`LOCK TABLES`，PG `SET search_path`/`SET ROLE`），释放前无 `RESET`/`DISCARD` | B-9 |
| P2-11 | SQLite 完全忽略 per-request `readOnly`：`allowWrites=true` 时读路径没有数据库级只读兜底 | B-10 |
| P2-12 | MySQL 的 `affectedRows` 语义让"值没变"的 UPDATE 误报 CONFLICT；MySQL 截断 warning 被丢弃 | B-11 |
| P2-13 | PG `timestamp without time zone` 经 JS `Date` → `toISOString` 产生时区偏移，与 MySQL `dateStrings` 不一致 | B-12 |
| P2-14 | 取消/超时结果不确定：提交后仍可能报 `CANCELLED`；MySQL 客户端超时不取消服务端语句 | B-13 |
| P2-15 | `/script` 可用 SQLite `ATTACH` 写任意本机路径的 sqlite 文件，绕过 `/sqlite/create` 的目录黑名单 | C-4 |
| P2-16 | `/action` 可挂载任意本机 sqlite 文件读取（`allowWrites=false` 也能读） | C-5 |
| P2-17 | `/history/clear` 无任何门槛，可一次清空全部连接的审计历史 | C-7 |
| P2-18 | 写端点没有幂等键，失败/断连后的重试会重复执行写 | C-8 |
| P2-19 | Mongo `replaceOne`/`deleteOne`/`updateOne` 无服务端确认，filter 可省略（= `{}`） | C-9 / D-4 |
| P2-20 | Mongo 写省略 `database` 时落到 `admin`，而不是 URL/连接里的默认库（工具描述承诺相反） | D-3 |
| P2-21 | Redis 危险名单只覆盖固定命令：多键 `DEL`/`UNLINK`、`RENAME` 覆盖、`*STORE`、`LTRIM`/`ZREMRANGEBY*` 只要写开关、不弹审批 | D-5 |
| P2-22 | Redis 写超时/取消后命令可能已在服务端执行，界面却报 `TIMEOUT`；写路径不接取消信号 | D-6 |
| P2-23 | Mongo 批量写部分成功不回滚，失败响应还丢掉"已插入/已修改"计数 | D-7 |
| P2-24 | Mongo 写与 Redis 结构化写不进查询历史：破坏性操作没有审计线索 | D-8 |
| P2-25 | 默认 TLS 是"加密但不校验证书"，`prefer` 还会回落明文；凭据可被中间人截获 | D-9 |
| P2-26 | Redis 结构化 `set` 无视键现有类型（`SET` 覆盖 hash/list/zset）；`ttlMs` 对 `set` 被静默忽略 | D-10 |
| P2-27 | Redis 结构化写/命令台与 LRU 客户端淘汰、断连并发时会互相踩踏 | D-11 |
| P2-28 | 配置解析失败或版本不匹配时整份留档 + 空状态启动，UI 零提示、无恢复入口 | E-4 |
| P2-29 | 执行脚本的确认框不显示"事务包裹/遇错停止"的实际取值，失败会半提交时用户无从判断 | E-5 |
| P2-30 | 批量删除的确认只有一句数量：没有表名、没有主键样本，也不说明"全选"只覆盖当前页 | E-6 |
| P2-31 | 删除连接的文案在安抚用户，实际会永久丢掉保存的密码和该连接的全部历史 | E-7 |
| P2-32 | 历史脱敏漏掉 Mongo JSON 的 `pwd`/`password` 与连接串 userinfo 密码（17 个样本中 4 个泄漏） | E-8 |
| P2-33 | 历史文本被截断到 8192 字符且无标记，从历史恢复成 SQL 再执行会执行半截脚本 | E-9 |
| P2-34 | 原子写没有 fsync：断电/崩溃可能留下 0 字节配置，直接触发 P2-28 的整份留档 | E-10 |
| P2-35 | `db_execute`/`db_mongo_write`/`db_redis_command` 工具硬编码 `approved: true`，危险操作审批只靠一个 `tools/pre-execute` 钩子；钩子缺失/改名时静默退化为"只需 allowWrites" | Lead |
| P2-36 | 执行层的失败语义跨方言不一致（MySQL 隐式提交、SQLite 提交失败残留、PG 每语句 `SET statement_timeout`），却被统一包装成 `ok:true` | Lead（汇总 B/A） |

## 5. P3（27 条，摘要）

**A**：A-10 SQLite 写型 PRAGMA 的括号形式判 `read`（白名单只校验名字不校验参数）· A-11 `approval.ts` 的多处 fail-open 分支当前无害，但审批层不是独立第二判定 · A-12 反向误报（`SELECT … INTO @var` 等被要求审批，稀释审批信号）· A-13 Redis 模块命令（`JSON.SET`、`TS.ADD`）整体不可用 · A-14 审批 reason 200 字符截断可能截掉危险尾部。

**B**：B-14 PG 元数据查询无 `statement_timeout`；MySQL 读路径物化整个结果集 · B-15 导入三坑（空单元格 → NULL 而非 DEFAULT、无幂等去重、`total`≠`inserted`）· B-16 被截断的单元格/BLOB 预览可直接编辑回写，写回的是截断值 · B-17 分页稳定性依赖 60s 主键缓存，describe 失败被缓存成"无主键"。

**C**：C-10 `/sqlite/create` 可在任意非黑名单目录建目录 + 空库（不覆盖已有文件）· C-11 CSRF：浏览器跨站已挡住，缺失 `Sec-Fetch-Site` 一律放行；同源 XSS 等同全权 · C-12 SQLite 的 `/script` 没有数据库级只读事务兜底。

**D**：D-12 Mongo 写路径不拒绝 `$where`（读路径禁止的服务端 JS 在写 filter 里仍可用）· D-13 Redis 结构化写的值被 `trim()`（无法写入空串/首尾空白）· D-14 ioredis `autoResendUnfulfilledCommands` + 插件重连可能重发非幂等写 · D-15 `/redis/write` 连"确认布尔"都没有 · D-16 Redis 命令确认框不显示目标库号；Mongo 未显式设 writeConcern。

**E**：E-11 历史写盘去抖 + 卸载时 `void flush()`，最后一批历史可能丢 · E-12 `sanitize` 静默丢弃脏记录；超 200 条截断后下一次写盘即永久删除 · E-13 SQLite"已存在库"路径不受限；相对 `DSH_HOME` 会把含明文密码的状态落进工作区 · E-14 "创建空库"在 API 层写死 `confirm: true`，UI 无二次确认 · E-15 单元格失焦即计入待保存（值没变也算）· E-16 删除行成功提示用请求 key 数而不是 `affectedRows` · E-17 草稿会被静默丢弃（Redis 切键/切库、页面刷新）· E-18 删除确认框无 busy 态，重复点击会重复提交 · E-19 两处文案与语义不符（纯读脚本提示"会修改数据"；"清空历史"未说明范围）· E-20 Redis 键删除确认只显示键名，不显示类型与元素数量。

---

## 6. 已核实"没有问题"的设计（避免误判，也给维护者信心）

1. **写开关可靠**：`allowWrites=false` 时全部数据写被 `requireWrites` 拒绝；逐端点核对没有漏检的数据库写端点。P0-1 的前提也是"已开启允许写"。
2. **分类器整体 fail-closed**（P0-1 是行注释终止符这一个语义差，不是整体失效）：可执行注释、多语句、`EXPLAIN ANALYZE`、`SELECT INTO`、`COPY FROM PROGRAM`、`PRAGMA` 赋值、`ATTACH`、`VACUUM INTO`、`HANDLER`、`DO/CALL/SET/USE/LOCK/KILL/SHUTDOWN`、未闭合引号、零宽字符、BOM、NUL 全部判 `dangerous`；空语句/纯注释被拒（不是放行）；60,000 次随机分类 0 抛异常。
3. **`buildDelete`/`buildUpdate` 拒绝空 key**，不存在"漏写 WHERE = 全表"的窗口。
4. **`multipleStatements: false`**（`mysql.ts:122`）+ `db_execute` 强制单语句（P0-1 是单条切片内的多条语句，属分类器与 PG 的语义差，不是"多语句走私"）。
5. **导入/多行写有事务**，语句级失败整体回滚；SQLite 有适配器级互斥（P0-5 修复有效，P1-4 是"提交失败"而非"并发插队"）。
6. **外键**：SQLite 默认开启外键约束，`ON DELETE CASCADE` 生效，不会删父行留孤儿。
7. **池化重试安全**：`pool.run` 的"换条目重试一次"只发生在任务开始前，不会把已执行的写重试一遍。
8. **确认弹窗键盘行为安全**：默认聚焦"取消"，Enter 只激活当前聚焦按钮，Esc 取消，Tab 有焦点陷阱——本轮 UI 问题都是"确认信息不足"，不是"没有确认"。
9. **重试不重复写**：`ErrorBanner.onRetry` 的所有调用点都是只读函数。
10. **行编辑不直连数据库**：pending → `dryRun` 预览（含 SQL + 参数）→ 确认 → 逐行提交；WHERE 用完整主键快照。
11. **凭据处理**：`toView` 永不返回 password，URL userinfo 打码，历史先脱敏再落盘（SQL/Redis 关键字形态全部有效），目录 0700 / 文件 0600，`sqlite/create` 用 `wx`，删除连接要求 `confirmName` 精确匹配。
12. **无 SQL 注入**：表/列/筛选/排序列全部 `quoteIdentifier`，值全部参数绑定；HTTP 的 `schema`/`table`/`connectionId` 没有拼进 SQL 的路径；错误信封与 401/403 不回显密码或 DSN。

---

## 7. 修复路线图

**立刻（P0）**

1. **P0-1**：`lineCommentEnd` 认 `\r`（或 `\r|\n` 取先者）；PG 写语句强制扩展协议（`values` 非空）以从协议层保证单语句；补 `\r`/`\r\n`/`\n` 回归用例。这一条改动最小、收益最大。
2. **P0-2**：HTTP 写端点接入服务端审批（复用 `decidePreExecute`），`/action` 的 `allowWrites` 提权必须用户在场确认。
3. **P0-3**：引入一次性确认令牌（绑定连接 + 操作 + SQL 哈希 + 过期）；令牌落地前 HTTP 端点的 `dangerous` 操作默认拒绝。
4. 文档写清审批边界的威胁模型（本机同用户进程 + 会话 cookie 视为可信）。

**本迭代（P1）**

5. 失败信封 `ok:false` + `partialFailure`/`irreversible` 标记，历史按真实结果记录；MySQL 含 DDL 的脚本显式警告"无法整体回滚"。
6. 审批卡按原始行展示、转义不可见字符、列出全部 `dangerous` 语句（P1-2）。
7. 服务端校验删除/更新的 key 必须覆盖主键；`affectedRows > 1` 拒绝或显式确认；上限改成影响行数。
8. SQLite `commit`/`rollback` 失败即丢弃 worker；补"提交失败后续请求"回归测试。
9. Mongo 审批文案带 filter、空 filter 强制二次确认；`SELECT` 加入 Redis 连接态命令集合。
10. 连接文件加 `revision` CAS 或文件锁；`PRI|PK|P` 统一归一化（host 单一标记 + 组件测试）。
11. SQLite bigint 读取与 JSON 大整数导入按字符串处理，超安全整数直接拒绝。

**下迭代（P2）**

12. 池化连接释放前 `RESET`/`DISCARD ALL`；MySQL/PG 补会话状态复位。
13. `/history/clear` 加确认；写请求引入 `requestId` 幂等；Mongo 单文档写加确认；SQLite `ATTACH` 路径校验。
14. 历史脱敏补 Mongo JSON 键与连接串 userinfo；历史截断加显式标记。
15. `allowWrites` false→true 时 UI 显式列出"该连接可执行不可逆操作"；删除连接文案改为"密码与历史将永久丢失"。

**测试缺口**

- **缺 `\r` 行尾的 SQL 分类回归用例**（P0-1 的直接教训）。
- `test/http-approval-fixes.test.mjs:515-549` 把"请求体 `confirm:true` → 200"固化成正确行为，应改成断言 403。
- `test/http-tools.test.mjs` 的 data 是假实现，没有覆盖 `/action → allowWrites → /script` 真实链路。
- 客户端没有任何组件测试，P1-9 这类回归 135/135 全绿也抓不到。

---

## 8. 附录

- 分报告：`A-sql-classification.md`（14 条，含 P0-1）、`B-execution.md`（17 条）、`C-http.md`（12 条）、`D-nosql.md`（16 条）、`E-state-ui.md`（20 条）
- PoC 脚本（已从 `/private/tmp` 归档到本目录，全部只操作临时 SQLite / 临时 HOME）：

| 目录 | 覆盖 |
| --- | --- |
| `poc/a/` | 分类器探针，含 P0-1 的 `\r` 行注释 PoC、SQLite 语义复核 |
| `poc/lead/` | `matrix.mts` 73 条分类矩阵、`fuzz.mts` 6 万次随机分类、`cr.mts` 复核 `\r`/`\r\n`/`\n` |
| `poc/b/` | B-1/B-3/B-4/B-5/B-7/B-15 端到端 SQLite PoC |
| `poc/c/` | HTTP handler PoC（`/action` 提权 + `/script DROP`、`ATTACH`、批量删改） |
| `poc/d/` | Redis 命令分类表、Mongo 空 filter/审批文案、`SELECT` 污染、默认库 `admin` |
| `poc/e/` | 连接文件并发覆盖、脱敏样本、`sqlite/create`、历史截断、主键口径、文件权限 |

复现方式见各分报告末尾的"附录：PoC 复现方式"。所有 PoC 均可在 macOS + Node 24 上直接运行（部分需 `--experimental-strip-types`），不依赖真实数据库实例。
