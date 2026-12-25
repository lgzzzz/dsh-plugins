# 审计 B：SQL 执行链路与驱动的事务 / 部分失败语义

- 审计对象：`dsh-database-workbench`（工作区 `c3a3a6b` 之后、`FIXLOG.md` 所述第二轮修复已应用的状态）
- 审计方式：只读源码 + 真实 SQLite 端到端 PoC（`/private/tmp/audit-b/` 下自建库，直接 import `src/host/*.ts` 构造 `connections / pool / history / data` 服务）；MySQL / PostgreSQL 本机无实例，相关结论为静态分析 + 官方语义，逐条标注「未实测」
- 基线：`node --test test/*.test.mjs` → **135 pass / 0 fail**；既有测试没有任何一条断言「服务层在语句失败时返回什么」，也没有覆盖 COMMIT 失败、删除 key 校验、主键识别、int64
- 安全红线：未对任何已保存连接或真实数据库执行写/删；所有破坏性实验都在 `/private/tmp` 新建 SQLite 文件上完成

## 历史修复检索结论（避免重复报）

`REVIEW.md` / `FIXLOG.md` 中与本范围相关且**确实已修**的：P0-3（分类器 + 读路径只读事务）、P0-5（SQLite 适配器互斥）、P0-7（PG 语句切分）、P1-1（截断标记）、P1-2（DECIMAL 精度）、P1-3/P1-4/P1-5（导入列匹配、分页排序、CSV 空行与未闭合引号）、P1-17（事务内语句失败整体回滚）、P1-12（MySQL 超时销毁连接）、P1-13（池 draining）。这些本次复核未发现回退。

**修复不完整 / 结论过强的有三处**，正是本报告的主要发现：

1. FIXLOG `4.7` 称「SQLite 本来就以 readOnly 打开」，但 `readOnly` 只由 `allowWrites` 决定**打开模式**，`runStatements` 完全忽略 per-request 的 `readOnly` → 见 B-10。
2. FIXLOG `4.9` 称「用适配器级互斥…保证事务绝不串扰」，但互斥只解决并发插队，**COMMIT 失败后事务留在 worker 里**，下一个请求直接串进去 → 见 B-3。
3. FIXLOG `P1-17` 称「事务内任一条失败即整体回滚」，语句失败确实回滚，但**回滚动作本身失败/提交失败**没有兜底，且服务层不检查 `results[i].ok` → 见 B-1 / B-3。

---

### B-1 [P1] 语句执行失败时 `db_execute` / `script` 仍返回 `ok: true`，查询历史也记为成功

- 位置：`src/host/data-sql.ts:591-609`（`runStatements` 的返回被直接信以为成功）、`src/host/data-sql.ts:603-608`（历史无条件 `ok: true`）、`src/host/drivers/sqlite.ts:531-544`（语句失败只写进 `results`，不抛错）
- 触发路径：`db_execute` 工具 / GUI SQL 视图 `/script` / HTTP `/script`
- 问题：驱动的 `runStatements` 把「SQL 报错」编码成 `results[index].ok = false` 并**正常返回**；`runScript` 只要没抛异常就走成功分支：

  ```ts
  // data-sql.ts:591
  const results = await runStatements(record, {...})
  await addHistory(history, record, {           // :603 无条件 ok: true
    kind: 'sql', text: sql, database, schema, startedAt,
    durationMs: Date.now() - started,
    rowCount: results.reduce((sum, item) => sum + (item.rowCount ?? 0), 0),
    ok: true,
  })
  return { ok: true, statements, results, useTransaction }   // :609
  ```

  `tools.ts:450` 的 `db_execute` 直接返回该信封，且 `output.schema` 是宽松 object、没有把 `results[].ok` 映射成失败；模型/工具消费者只看到 `ok: true`。
- 后果：**不会**直接改坏数据，但会让「失败被当成成功」进入自动化链路：模型看到 `ok:true` 后可能继续后续写操作、在总结里宣称已执行；历史视图把失败 SQL 标成成功，事后无法据此审计。若脚本中途失败（签名见 B-2/B-3），`ok:true` 还会掩盖「部分已提交 / 事务仍开着」的状态差异。
- 证据（**已验证**）：

  ```console
  $ cd /private/tmp/audit-b && node poc.mjs
  === A3 db_execute 单条失败 信封 ===
  { "ok": true,
    "results": [ { "index": 0, "ok": false,
                   "error": { "code": "QUERY_FAILED",
                              "message": "数据库操作失败：NOT NULL constraint failed: t.v" } } ] }

  === A3 历史记录（最近 4 条）===
  [ { "kind": "sql", "ok": true, "text": "INSERT INTO t (v) VALUES (NULL)" }, ... ]
  ```

  即：一条 100% 失败的 `db_execute`，信封 `ok:true`、历史 `ok:true`。
- 修复建议：`runScript` 在返回前检查 `results.some(r => !r.ok)`，以 `{ ok:false, error }` 返回（并保留 `results` 供 UI 展示逐条结果）；`addHistory` 用真实成功标志；或在 `db_execute` 工具层把 `results[0].ok === false` 转成失败信封。

### B-2 [P1] MySQL 的 DDL 隐式提交让「事务回滚」变成假象，结果信封仍是 `ok: true`

- 位置：`src/host/drivers/mysql.ts:304`（`transactional` 判定）、`:318-321`（`beginTransaction`）、`:360-363`（失败即 `rollback()`）、`src/host/data-sql.ts:609`（成功信封）
- 触发路径：HTTP `/script`、GUI SQL 视图多语句脚本（`useTransaction` 默认勾选）
- 问题：MySQL 的 `CREATE / ALTER / DROP / TRUNCATE / RENAME / GRANT / REVOKE / LOCK TABLES / SET autocommit=1` 等语句会**隐式提交当前事务**，且 DDL 本身不能被回滚。`runStatements` 用的是同一个 `beginTransaction()` / `rollback()` 模型，没有区别对待 DDL：

  ```ts
  // mysql.ts:318
  if (transactional) {
    if (options.readOnly === true) await connection.query('START TRANSACTION READ ONLY')
    else await connection.beginTransaction()
  }
  ...
  // mysql.ts:360
  if (transactional && !destroyed) {
    if (failed || options.signal?.aborted === true) await connection.rollback()
    else await connection.commit()
  }
  ```

  设脚本 `INSERT A; CREATE TABLE x(...); INSERT B(违反约束);`：
  1. `INSERT A` 在事务里，未提交；
  2. `CREATE TABLE x` 执行时 MySQL **先隐式提交**（A 落盘），DDL 自身立即生效；
  3. `INSERT B` 失败 → `failed = true`；
  4. `rollback()` 只回滚第 3 步空事务，A 与 x 都在磁盘上；
  5. `results = [ok, ok, fail]`，服务层返回 `ok:true`（B-1），历史记成功。
- 后果：**可造成不可逆修改且与用户预期相反**。用户在确认弹窗里看到「事务」徽标，认为整段脚本要么全成要么全败；实际是「DDL 之前的一切已提交，DDL 本身永久生效，DDL 之后的语句被回滚」。MySQL 上没有任何补救手段（不能 `ROLLBACK` DDL）。前置条件：连接开启「允许写操作」、脚本里出现 DDL、DDL 之后有失败语句（或用户以为失败会撤销 DDL）。PG 的 DDL 可回滚、SQLite 的 DDL 也在事务内，**同一脚本在三种方言上语义完全不同**（见文末对照表）。
- 证据（**未实测**，无本地 MySQL）：MySQL 8.0 手册 *Statements That Cause an Implicit Commit* 明确列出上述语句；`mysql.ts` 只在 `stopOnError`/`failed` 时发一次 `ROLLBACK`，没有任何「是否发生过隐式提交」的跟踪。可复核的最小脚本：

  ```sql
  -- allowWrites=true，/script，useTransaction=true
  INSERT INTO audit_log(msg) VALUES ('about-to-be-committed');
  CREATE TABLE accidentally_persisted (id INT);
  INSERT INTO audit_log(msg) VALUES (NULL);   -- NOT NULL 失败
  ```
  之后 `SELECT * FROM audit_log; SHOW TABLES LIKE 'accidentally_persisted';` 两条结果都在。
- 修复建议：在 MySQL 脚本路径显式识别含隐式提交的语句（DDL / 事务控制 / LOCK），一旦出现就**在返回里声明「本脚本不保证原子性，已发生隐式提交」**并禁止勾选「事务」；或对 MySQL 多语句脚本默认 `useTransaction=false` 并在 UI 明确警告；最稳妥是把 DDL 与 DML 分成两次独立确认。无论哪种，`ok:true` 必须改掉（B-1）。

### B-3 [P1] SQLite `COMMIT` 失败后事务残留在 worker 里：后续写入谎报成功、新事务全部失败、外部写入被锁

- 位置：`src/host/drivers/sqlite.ts:546-548`（`commit`/`rollback` 在受保护的 `try` 之外、没有失败兜底）、`:554-559`（失败直接抛出并释放锁，worker 保留）、`src/host/drivers/sqlite-worker.mjs:176-185`（`commit`/`rollback` 操作）
- 触发路径：`/script`、`db_execute`、导入、行编辑——任何 `useTransaction: true` 的写操作；只要 COMMIT 失败
- 问题：COMMIT 失败（延迟外键、磁盘满、I/O 错误等）时，SQLite **不会自动结束事务**，失败后事务仍处于打开状态。适配器把它当普通异常抛出：

  ```ts
  // sqlite.ts:546
  if (inTransaction && !broken) {
    await sendRequest(active, { op: failed ? 'rollback' : 'commit' }, options.timeoutMs)
  }
  // ↑ 抛错 → 外层 catch(:554) 直接 throw；没有对 commit 失败补发 ROLLBACK，也没有 dropWorker
  ```

  于是同一个 `DatabaseSync` 上留下一个未结束的事务，而 `pool` 仍把这个适配器当健康实例复用。后续任何请求都跑在这个事务里。
- 后果：**不可逆的数据丢失 + 连接被永久污染**：
  1. 后续 `useTransaction: false` 的写（含用户取消勾选事务的脚本、`db_execute(useTransaction:false)`）被吞进泄漏事务，调用方拿到 `ok:true`，但另开连接/重启后数据不存在；
  2. 后续 `useTransaction: true` 的写全部报 `cannot start a transaction within a transaction`，**导入、行编辑、脚本全部不可用，直到 worker 空闲 5 分钟被回收或有人手工执行 `ROLLBACK`**；
  3. 泄漏事务持有 `BEGIN IMMEDIATE` 的写锁，同一数据库文件的其他进程/连接写入得到 `database is locked`。
- 证据（**已验证**，`/private/tmp/audit-b/poc2.mjs`）：

  ```console
  === B1 COMMIT 失败（deferred FK）===
  { "ok": false, "error": { "code": "QUERY_FAILED", "message": "数据库操作失败：FOREIGN KEY constraint failed" } }

  === B2 外部连接写入（泄漏事务仍持写锁）===
  database is locked

  === B3 泄漏事务内再执行“事务外” INSERT（调用方视角成功）===
  { "ok": true, "results": [ { "index": 0, "ok": true, "affectedRows": 1 } ] }
  === B3 同一连接可见（看似写入成功）===   父表 count = 1
  === B3 另开连接（宿主重启视角）看到的 parent 行数 ===  [ { c: 0 } ]

  === B4 之后任何新事务都起不来 ===
  { "ok": false, "error": { "message": "数据库操作失败：cannot start a transaction within a transaction" } }
  === B5 之后导入也失败（始终用事务）===  同上
  === B6 手工 ROLLBACK 才能收尾 ===       （父表 7 消失：“成功”的写入丢了）
  === B7 ROLLBACK 后事务恢复 ===          { "ok": true }
  ```

  复现脚本：`node /private/tmp/audit-b/poc2.mjs`（建表 + `PRAGMA defer_foreign_keys=ON` 后插入悬空外键，使 COMMIT 阶段才失败）。
- 修复建议：`commit`/`rollback` 各自 try/catch；**COMMIT 失败必须立即 `dropWorker()`（让连接关闭从而由 SQLite 回滚）并把适配器从池里摘除**，绝不能把带未结束事务的连接放回可用状态。更彻底一点：BEGIN 时记录事务句柄，`finally` 里用 `PRAGMA transaction_state`/内部标志确认已结束；或在 worker 里给每个事务维护状态机，任何 `inTransaction` 为真的请求结束前强制 `ROLLBACK`。

### B-4 [P1] `/rows/delete`、`/rows/update` 不校验传入 key 是否覆盖主键：一个残 key 就能删/改多行

- 位置：`src/host/data-sql.ts:913-937`（`deleteRow` 已 `describeTable` 拿到结构，却只是用 `coerceRow` 转换后原样拼 WHERE）、`:862-870`（`updateRow` 同样）、`src/host/sql/pagination.ts:117-145 / 147-166`（只检查「key 非空」）
- 触发路径：HTTP `/rows/delete`、`/rows/update`（GUI 走这两条接口；任何同源脚本/客户端 bug/手工调用都会落到服务端）
- 问题：服务端的 key 语义只约定为「主键」，但从不验证。`buildDelete` 只要求 `keyColumns.length > 0`：

  ```ts
  // pagination.ts:147
  export function buildDelete(dialect, table, key) {
    const keyColumns = Object.keys(key)
    if (keyColumns.length === 0) throw new DbError('INVALID_INPUT', '缺少主键条件', { field: 'key' })
    ...
    return { sql: `DELETE FROM ${quoteTable(table, dialect)} WHERE ${where.join(' AND ')}`, params }
  }
  ```

  `deleteRow` 明明已经 `const description = await describeTable(...)`，却没有用 `primaryKeyColumnsOf(description)` 校验「key 至少包含全部主键列、且只包含主键列」。同理 `updateRow`。复合主键只给一半、用普通列当 key、给错列名（匹配 0 行）都会被接受。
- 后果：**是**可造成不可逆修改，且一次删/改多行。主键不完整的 key（如复合主键只传 `a=1`）会让 `WHERE a=1` 匹配整组行 → 一个请求删掉多行；非主键列当 key 等价于任意 WHERE。前置条件：连接 `allowWrites=true`（GUI 自身按完整主键构造，但这是唯一防线，服务端形同虚设）。
- 证据（**已验证**，`/private/tmp/audit-b/poc.mjs`，真实 SQLite，复合主键 `(a,b)`，4 行数据）：

  ```console
  === C1 只给复合主键的一半（a=1）删除 ===
  { "ok": true, "affectedRows": 2 }          # 期望删 1 行，实际 2 行
  === C2 只给复合主键的一半（a=2）更新 ===
  { "ok": true, "affectedRows": 2 }          # 两行 val 都被改成 BULK
  === C3 用非主键列当 key 删除 ===
  { "ok": true, "affectedRows": 2 }          # WHERE val='BULK'，剩余 0 行
  ```

- 修复建议：`deleteRow` / `updateRow` 在 `describeTable` 之后取主键列（`primaryKeyColumnsOf` 已有实现），**强制 key 的列集合与主键列集合完全一致**（大小写不敏感），并拒绝「无主键表」的行级删除/更新（或要求显式 `allowFullTable` 二次确认）；`DELETE` 后再校验 `affectedRows <= keys.length`，UPDATE 校验 `affectedRows === 1`。服务端不应把「调用方说是主键就是主键」。

### B-5 [P1] SQLite int64 读取直接失败；JSON 导入的大整数被静默改值

- 位置：`src/host/drivers/sqlite-worker.mjs:119-124`（`new DatabaseSync(...)` 未开 `readBigInts`）、`:147-159`（逐行 `rows.push(row)` 后经 `postMessage` 结构化克隆）、`src/host/values.ts:75-84`（只对字符串做安全整数检查）、`src/host/data-sql.ts:134-156`（`parseJsonSource` 直接采用 `JSON.parse` 的数字结果）
- 触发路径：表分页 `/rows`、只读查询 `/query`、导出、`describe` 之后的任何数据读取；导入 `/import`（format=json）
- 问题一（读）：`node:sqlite` 默认把 INTEGER 读成 JS `number`；值超出 ±2^53 时直接抛 `Value is too large to be represented as a JavaScript number`。worker 没有 `readBigInts: true`，适配器把这当成普通 SQL 错误。
- 问题二（写）：`coerceValue` 只对**字符串**做安全整数检查（`values.ts:75-84`），JSON 里的数字在 `JSON.parse` 阶段就已经被舍入成 double，随后原样绑定 —— 999…993 变成 999…992，落库成功且返回 `inserted`。
- 后果：**问题一是功能阻断**（任何含 bigint/snowflake id/纳秒时间戳/大额整数分位的 SQLite 表在插件里读不出来，分页直接报错，用户无法查看或修复）；**问题二是静默数据损坏**（导入成功、界面无警告，磁盘上的值与源文件不同）。
- 证据（**已验证**，`/private/tmp/audit-b/poc2.mjs`）：

  ```console
  === C1 tablePage 读取含 int64 的表 ===
  { "ok": false, "error": { "code": "QUERY_FAILED",
      "message": "数据库操作失败：Value is too large to be represented as a JavaScript number: 9007199254740993" } }
  === C3 绕过（CAST 成文本）才能读取 ===   [["9007199254740993","x"]]

  === D1 用 CAST 查看落库值 ===             JSON 导入的 9007199254740993 → "9007199254740992"
                                            CSV  导入的 9007199254740993 → "9007199254740993"
  === D2 直接读取会失败 ===                 Value is too large ...: 9007199254740992
  ```

  （CSV 路径之所以正确，是因为 `coerceValue` 对字符串走「不安全整数保留字符串」分支，SQLite 的 INTEGER 亲和性再无损转成整数。）
- 修复建议：worker 打开连接时加 `readBigInts: true`（`serialize.ts:42` 已能把 bigint 转字符串，链路本身是通的），或在 `statement()` 里对 `prepared` 调 `setReadBigInts(true)`（本机 Node v24.22.3 已实测两种方式都能读出 `9007199254740993n`）；JSON 导入遇到 `typeof value === 'number' && !Number.isSafeInteger(value)` 时必须报错或要求字符串，不能静默绑定；`coerceValue` 对**数字**入参也做同样的安全检查。

### B-6 [P2] UPDATE 没有「全主键 + 旧值」乐观锁；GUI 多行保存逐行独立提交，中途失败留下部分修改

- 位置：`src/host/sql/pagination.ts:117-145`（WHERE 只用 key）、`src/host/data-sql.ts:848-888`（`updateRow` 只检查 `affectedRows === 0`）、`src/client/DataView.tsx:285-320`（`for (const item of items) await api.updateRow(...)`）
- 触发路径：GUI 行内编辑保存 / `/rows/update` / `db_execute` 的 UPDATE 不涉及（用户自己写 SQL）
- 问题：
  1. 服务端 WHERE 只有主键，不带「旧值」条件。两个客户端同时编辑同一行时，后保存者无条件覆盖前者的修改（lost update）；`affectedRows === 0` 只能发现「行没了/主键变了」，发现不了「行还在但内容已被别人改过」。
  2. 客户端多行保存对每一行单独调 `updateRow`（每行一个独立事务），第 3 行失败时前 2 行已提交；`saveErrors` 会列出失败行，但用户面对的是「部分已改、部分未改」的中间状态，重试会再次覆盖。
- 后果：可造成静默覆盖（不可逆，除非有 binlog/PITR）。为什么建议「全主键 + 旧值」：主键定位的是「这一行」，旧值定位的是「这一版」——没有版本条件的 UPDATE 在并发下语义上是「把我知道的字段写进去，其余字段可能已经被别人改成我看到的旧值」，用全部旧列做 WHERE 能把冲突变成 `affectedRows = 0`，从而报 `CONFLICT` 而不是覆盖。
- 证据：**多行 UPDATE 已验证**（`poc.mjs` C2：`affectedRows: 2`，说明 WHERE 粒度不受控）；并发覆盖为静态结论（服务端 SQL 可完整读出：`UPDATE t SET a=? WHERE id=?`，无旧值）。客户端逐行提交见 `DataView.tsx:291`。
- 修复建议：`updateRow` 增加可选 `expected`（旧行快照），生成 `WHERE 全主键 AND col1 IS ? AND col2 IS ? …`，并把 `affectedRows === 0` 报 `CONFLICT`；客户端保存时把同一批改动合并成一个 `/rows/update-batch` 服务端事务。退化方案：至少把「主键以外的 ORIGINAL 值」作为 UPDATE 条件交给服务端。

### B-7 [P2] 删除结果虚报：GUI 用「勾选行数」报告删除成功；NULL 主键静默删 0 行；服务端不比对 affectedRows 与 keys

- 位置：`src/client/DataView.tsx:356-380`（`onToast('ok', t('rowsAffected', { count: keys.length }))`）、`src/host/data-sql.ts:927`（只汇总 `affectedRows`，不比较 `keys.length`）、`src/host/sql/pagination.ts:147-166`（`= ?` 对 NULL 永不匹配）
- 触发路径：GUI 勾选删除 / `/rows/delete`
- 问题：`deleteRow` 的返回值里有真实 `affectedRows`，但客户端 toast 用 `keys.length`；服务端也不把「N 个 key 只删了 M 行（M<N）」当异常。另外主键列允许 NULL 的表（SQLite `TEXT PRIMARY KEY` 等）里，`rowKey` 会取到 `null`，生成 `WHERE id = ?` 且绑定 NULL → 永远 0 行。
- 后果：用户被告知「已删除 N 行」，实际可能是 0 行或更少；结合 B-4（残 key 删多行），**UI 显示的行数与真实影响完全脱钩**，用户无法从反馈里发现错删/漏删。不会直接改坏未选中的行。
- 证据（**已验证**，`poc.mjs`）：

  ```console
  === C4 NULL 主键删除（WHERE id = NULL 永远不匹配）===
  { "ok": true, "affectedRows": 0 }     # 界面会提示“已删除 2 行”
  === C4 剩余行（2 行都还在）===        null/n1, null/n2
  ```

- 修复建议：客户端用服务端 `affectedRows` 报告结果，`affectedRows !== keys.length` 时给出「部分行已不存在/被并发修改」警告；`deleteRow` 在 `affectedRows !== keys.length` 时返回 `warnings`（或 `CONFLICT`）；key 值含 `null`/`undefined` 时直接拒绝（主键不应为 NULL），而不是拼出永远不匹配的 `= NULL`。

### B-8 [P2] MySQL / PostgreSQL 的主键被 describe 标成 `PRI`，客户端只认 `PK`：行编辑、删除、导入入口在两种库上整体失效

- 位置：`src/client/DataView.tsx:187-188`（`filter(column => column.key === 'PK')`）、`src/host/drivers/mysql.ts:497`（`key` 直接取 `COLUMN_KEY`，MySQL 主键值为 `PRI`）、`src/host/drivers/postgres.ts:179`（`CASE … THEN 'PRI' END AS "key"`）、`src/host/drivers/sqlite.ts:643`（SQLite 才返回 `'PK'`）
- 触发路径：GUI 数据视图（MySQL / PostgreSQL 连接）
- 问题：客户端用 `key === 'PK'` 判定主键，服务端只有 SQLite 产 `'PK'`；MySQL `COLUMN_KEY` 与 PG 的常量都是 `'PRI'`。`primaryKey` 因此恒为空数组，`editable = allowWrites && primaryKey.length > 0 && !structureError` 恒 false。
- 后果：MySQL/PG 上「插入行 / 删除选中行 / 导入 / 单元格编辑 / 行选择」全部不渲染（见 `DataView.tsx:635-645, 708-713`）。这是**失效关闭**，不破坏数据，但意味着本报告 B-4/B-6/B-7 的破坏性路径在 GUI 上目前打不到 MySQL/PG，只能经 HTTP/工具触达；同时也说明「按主键定位」的修复（FIXLOG P1-25）在两种主力数据库上根本没被走通。
- 证据（**已验证代码路径，未起真实 PG/MySQL**）：`grep -rn "PRI" src/host/drivers` 只有上述两处产出；客户端没有任何归一化（`grep -n "PRI" src/client` 无输出）。SQLite 对照见 `test/sqlite.integration.test.mjs` 断言 `columns[0].key === 'PK'`。
- 修复建议：在协议层统一主键标记（如 describe 归一化为 `'PK'`），或客户端同时接受 `/^(pk|pri|primary)$/i`；补一条 MySQL/PG 假驱动的 describe → DataView 纯函数断言，防止再次只在 SQLite 上「看起来正常」。

### B-9 [P2] 池化连接的会话状态跨请求泄漏：MySQL `USE` / `SET autocommit=0` / `LOCK TABLES`，PG `SET search_path` / `SET ROLE`；释放前无 `RESET` / `DISCARD`

- 位置：`src/host/drivers/mysql.ts:366-378`（`finally` 里只 `release()`，无会话复位）、`src/host/drivers/postgres.ts:774-782`（只复位 `statement_timeout`）、`src/host/pool.ts`（每个连接记录一个适配器，适配器内部再用 mysql2/PG 自己的连接池）
- 触发路径：`/script` 或 `db_execute` 执行 `USE` / `SET` / `LOCK`（分类器判 `dangerous`，用户确认后即可执行）
- 问题：MySQL 的 `USE db`、`SET SESSION sql_mode=...`、`SET autocommit=0`、`LOCK TABLES`、`SET @var`、临时表都绑定在物理连接上；PG 的 `SET search_path`、`SET ROLE`、`SET TIME ZONE` 同理。这些语句通过 `runStatements` 的 `BEGIN/COMMIT` 执行后只提交事务，**会话状态不受事务影响**，随后连接 `release()` 回池被下一个无关请求复用。
- 后果：可能把写操作导向错误的库/schema（`USE` + 后续未限定库名的写；`search_path` + 未限定 schema 的写）、留下未提交事务（`autocommit=0` 之后任何 `useTransaction:false` 的写都不会提交，之后某个 `START TRANSACTION READ ONLY`/`COMMIT` 会把它顺手提交或回滚）、`LOCK TABLES` 让表锁跟着连接回池并阻塞其他会话。是否命中取决于池里恰好分到哪条物理连接，**不可预测、难以复盘**。前置条件：`allowWrites` + 用户确认执行这些会话语句。
- 证据（**未实测**，无本地 MySQL/PG）：`grep -n "RESET\|DISCARD\|changeUser\|resetConnection" src/host/drivers/*.ts` 无输出；`mysql.ts:375` 与 `postgres.ts:782` 是唯一的收尾动作。MySQL 文档：`LOCK TABLES` 不随 `COMMIT` 释放，必须 `UNLOCK TABLES`；`autocommit=0` 是会话变量。PG 文档：`SET` 是会话级直到 `RESET`/`DISCARD ALL`。
- 补充（Lead 线索 4：MySQL 语句失败后的连接状态）：MySQL 的事务不会因单条语句报错而自动回滚，但 `runStatements` 在 `failed` 时统一走 `connection.rollback()`（`mysql.ts:361`），因此 `stopOnError=true` 的正常失败路径**不会**把未提交事务留给下一个请求；`release()` 前也没有额外的 `ROLLBACK` 兜底，真正的缺口是两条：① `commit()` / `rollback()` 自身抛错时（磁盘满、连接断开）`finally` 仍 `release()`，可能把处于未知事务状态的连接放回池；② 会话 `autocommit=0` 之后 `useTransaction:false` 的写不会提交，随后任何 `START TRANSACTION` 都会把它隐式提交。
- 修复建议：连接归还前按方言复位（MySQL：`ROLLBACK; UNLOCK TABLES; SET autocommit=1; USE <默认库>`；PG：`ROLLBACK; RESET ALL; DISCARD TEMP`），或对「会话类语句」拒绝执行只允许通过显式连接级操作；`SET`/`USE`/`LOCK` 这类 dangerous 语句应在执行后强制销毁连接（`destroy()`）而不是回池。

### B-10 [P2] SQLite 完全忽略 per-request `readOnly`：`allowWrites=true` 的读路径没有数据库级只读兜底（FIXLOG 4.7 的结论不成立）

- 位置：`src/host/drivers/sqlite.ts:496-560`（`runStatements` 只读 `options.useTransaction`，从未读 `options.readOnly`）、`:316`（`readOnly` 由 `record.allowWrites` 在**适配器创建时**决定）、`src/host/data-sql.ts:478-500`（`readSql` 传 `readOnly: true, useTransaction: false`）
- 触发路径：`/query`、表分页、只读脚本
- 问题：`readSql` 对 SQLite 传的 `readOnly: true` 被驱动丢弃，等于普通 `statement` 调用；当连接 `allowWrites=true` 时文件是以**可写**模式打开的（`sqlite-worker.mjs:121`），此时「读路径只读」只剩文本分类器一层。MySQL 用 `START TRANSACTION READ ONLY`、PG 用 `BEGIN READ ONLY` 都有数据库级兜底，只有 SQLite 没有。
- 后果：一旦分类器出现新的绕过（P0-3 已经修过一轮），在 MySQL/PG 上会被数据库拒绝，在 SQLite 上会直接 autocommit 生效。目前**未找到**能被判为 `read` 又实际写库的 SQLite 语句（只读 PRAGMA 白名单里的都是纯读；`WITH` 内嵌 DML 会判 write；`load_extension` 默认不可用），所以现阶段是纵深防御缺口而非可利用漏洞；但 FIXLOG 把「SQLite 以只读打开」当作等价兜底是错的，因为该模式只取决于 `allowWrites`。
- 副作用：纯读脚本默认 `useTransaction: true`，SQLite 走 `BEGIN IMMEDIATE`（写锁），一个长时间只读脚本会持有写锁并让外部写者 `database is locked`（最多 `busy_timeout` 5s），与「只读不应阻塞写入」的预期不符。
- 证据（**已验证**代码路径 + PoC）：`grep -n "readOnly" src/host/drivers/sqlite.ts` 只有 `:316/:383/:413`（打开模式）三处，`runStatements` 内零引用；`poc3.mjs` 中只读连接上的纯 SELECT 脚本能正常执行（`BEGIN IMMEDIATE` 在只读文件上也能开启），说明 SQLite 侧不存在「只读事务拒绝写」这一层。
- 修复建议：`sqlite.ts` 在 `runStatements` 里对 `options.readOnly === true` 使用 `BEGIN`（deferred，不取写锁）并在结束时 `COMMIT`，同时在校验层拒绝非 `read` 语句；更彻底的是读请求用一个以 `readOnly` 打开的独立连接（当前单 worker 架构下可用第二个 worker 实例）。
- 补充（Lead 线索 3b）：把 `allowWrites` 从 false 改成 true 后，**旧的只读 worker 不会被按旧模式复用**——`pool.ts` 的 `configHash` 把 `record.allowWrites === true` 计入哈希（`pool.ts:78-91`），配置一变就 `retireEntry` 旧适配器、新建以可写模式打开的实例（旧实例等在途任务归零后 `close()`）。所以不存在「已开写的连接仍在用只读打开的文件」这一半问题；缺的只是 per-request 的只读事务。

### B-11 [P2] MySQL 的 `affectedRows` 语义让「值没变」的 UPDATE 误报 CONFLICT；MySQL 的截断警告被丢弃

- 位置：`src/host/data-sql.ts:880-882`（`affectedRows === 0` → `CONFLICT`）、`src/host/drivers/mysql.ts:54-71`（`statementResultOf` 只取 `affectedRows`，不看 `warningStatus`）、`:112-125`（连接选项未设 `CLIENT_FOUND_ROWS`）
- 触发路径：GUI 编辑后保存、`/rows/update`、导入（长字符串被 MySQL 截断）
- 问题：
  1. mysql2 默认不带 `CLIENT_FOUND_ROWS`，MySQL 的 `affected_rows` 对 UPDATE 是**实际改变的行数**。用户把某列改成与原来相同的值（或只改了被触发器覆盖的列）时 `affectedRows = 0`，插件报 `CONFLICT「记录可能已被修改或删除」`，把「成功但无变化」说成并发冲突。
  2. MySQL 非严格 `sql_mode` 下超长字符串/越界数值会被**截断并只回 warning**，`INSERT/UPDATE` 仍返回成功；驱动层不看 `warningStatus`，也没有把 `SHOW WARNINGS` 暴露给用户。SQLite/PG 默认严格会报错，所以这是 MySQL 独有的静默改值面。
- 后果：1 是误报（用户可能反复重试/刷新，最终误以为数据被并发改掉）；2 是静默数据损坏（落库值被截断/改成 0 或边界值，界面无提示）。前置条件：MySQL 连接 + 非严格模式（很多托管实例默认如此）。
- 证据（**未实测**，无本地 MySQL）：`statementResultOf` 返回对象只有 `index/ok/affectedRows/durationMs`；连接选项见 `mysql.ts:112-125`，无 `CLIENT_FOUND_ROWS`、无 `showWarnings`。可复核：`SELECT @@sql_mode` 不含 `STRICT_ALL_TABLES/STRICT_TRANS_TABLES` 时，`INSERT INTO t(varchar2) VALUES ('123456')` 截断成功且 `affectedRows=1`。
- 修复建议：更新路径改用 `SELECT … FOR UPDATE` + 比较，或读取 `changedRows`（mysql2 结果里同时提供）并与 `affectedRows` 区分；至少把「affectedRows=0 但行存在」与「行不存在」分开报错。写语句执行后读 `warningStatus`/`SHOW WARNINGS` 并放进 `warnings`，有截断警告时按失败处理（或至少显著提示）。

### B-12 [P2] PG `timestamp without time zone` 经 JS `Date` → `toISOString` 产生时区偏移，与 MySQL 的 `dateStrings` 不一致

- 位置：`src/host/drivers/postgres.ts`（`pg.Pool` 未注册自定义 type parser，也未设置 `types`）、`src/host/serialize.ts:52`（`value instanceof Date → value.toISOString()`）、`src/host/drivers/mysql.ts:117`（MySQL 用 `dateStrings: true` 保留原始字符串）
- 触发路径：任何读取 PG `timestamp` 列的查询 / 表分页 / 导出
- 问题：node-postgres 把 `timestamp`（OID 1114，无时区）解析成**本地时区**的 JS `Date`，`serialize` 再转成 UTC ISO 串。于是数据库里的 `2024-01-01 10:00:00` 在 Asia/Shanghai 显示为 `2024-01-01T02:00:00.000Z`，用户看到的挂钟时间整体偏移 8 小时；导出 CSV 再导入回去，写入的字符串就变了。`timestamptz`（1184）反而是正确的（带时区）。MySQL 因为 `dateStrings: true` 显示原始文本，跨驱动行为不一致。
- 后果：静默改值（显示层与导出/再导入链路），不会直接破坏库内数据，但会误导用户把错误的时间戳写回去。不具备「点一下就损坏」的性质。
- 证据（**未实测**，无本地 PG）：`grep -n "types\|setTypeParser" src/host/drivers/postgres.ts` 无输出；`serialize.ts:52` 明确 `toISOString()`。可在任意 PG 上复核：`SELECT '2024-01-01 10:00:00'::timestamp` 经数据层返回的字符串与 TZ 有关。
- 修复建议：为 `timestamp`（1114）注册 `setTypeParser` 保留原始字符串（与 MySQL `dateStrings` 对齐），只有 `timestamptz` 走 Date；或返回 `{value, timezone:'none'}` 结构化值。

### B-13 [P2] 取消 / 超时的结果不确定：提交后仍可能报 `CANCELLED`；MySQL 客户端超时不取消服务端语句

- 位置：`src/host/drivers/sqlite.ts:552`（提交成功后仍检查 `isAborted` 并抛 `CANCELLED`）、`src/host/drivers/mysql.ts:364-365`（同样）、`src/host/drivers/mysql.ts:214-217`（`onAbort` 直接 `destroy()`）、`:271-275`（`isTimeoutFailure` 才 destroy）
- 触发路径：GUI 取消按钮 / 请求断开 / 工具 `signal` 中止
- 问题：
  1. 事务的 `COMMIT` 已经执行完，但 abort 恰好在之后到达时，代码仍抛 `CANCELLED`。调用方（尤其模型）会认为「取消了、没写」，实际已提交，重试就重复写。
  2. mysql2 的 `timeout` 是客户端计时器，不会向服务器发 `KILL QUERY`；当前实现靠 `destroy()` 断开连接来间接触发服务端中止。断连到服务端真正回滚之间存在窗口，一条已进入提交阶段的写仍可能落盘，而调用方拿到 `TIMEOUT`。
  3. SQLite 超时直接 `worker.terminate()`：若超时恰好发生在 `COMMIT` 消息已投递、worker 正在执行时，提交可能已完成，但调用方拿到 `TIMEOUT`（连接随后被丢弃）。
- 后果：写操作的结果不确定（提交了但报失败 → 重试/重复；未提交但报成功 → 见 B-1）。前置条件：写操作 + 取消/超时。
- 证据（**静态**，时序类难以稳定复现）：`sqlite.ts:546-553`、`mysql.ts:358-365` 的顺序都是「先 commit/rollback，再 `if (aborted) throw CANCELLED`」；`mysql.ts:273` 只在 `isTimeoutFailure(error)` 时 destroy。建议用注入时钟/假驱动做确定性单测（在 commit 后、返回前触发 abort）。
- 修复建议：提交完成后不再把 abort 映射成 `CANCELLED`（返回成功并标注「已提交，取消未生效」）；写路径的超时/取消在结果里明确「unknown outcome」，不要伪装成未执行；MySQL 超时改用 `KILL QUERY`/`KILL CONNECTION` 并等待 `ER_QUERY_INTERRUPTED`。

### B-14 [P3] PG 元数据查询没有 `statement_timeout`；MySQL `runStatements` 的读路径会把整个结果集物化进内存

- 位置：`src/host/drivers/postgres.ts:595-620`（`queryRows` 只接受 `signal`，无 `statement_timeout`）、`:800-860`（`listDatabases/listTables/describe` 都走 `queryRows`）、`src/host/drivers/mysql.ts:342-347`（无参读 SQL 走 `connection.query`，非流式）
- 触发路径：`db_list_tables` / `describe` / `db_schema_context`（PG）；`/query` 的大结果（MySQL）
- 问题：PG 的 `statement_timeout` 只在 `runStatements` 里、且只对用户 SQL 生效；元数据查询可无限挂起，占住每库 4 条连接之一（`MAX_POOLS=4`，每池 `max:4`），最终整库操作排队。MySQL 的读路径在 `runStatements` 里用 `connection.query`（非 `query().stream()`），先完整物化结果再 `buildResult` 截断，`SELECT * FROM 大表` 的 `/query` 可能直接把 host 内存打满。
- 后果：可用性问题（挂起/内存压力），不直接改数据；PG 连接池被占满后写操作也会排队失败。
- 证据：**静态**；`queryRows` 的 `grep statement_timeout` 无命中；`mysql.ts:339-347` 与 `:183-212` 的流式实现并存说明作者知道差别。
- 修复建议：PG 的每次借连接都 `SET statement_timeout`（例如元数据 15s）；MySQL 读 SQL 统一走 `runReadStatement` 的 stream 路径。

### B-15 [P3] 导入的三个语义坑：空单元格 → NULL 而不是 DEFAULT；无幂等去重；`total` 与 `inserted` 含义不同

- 位置：`src/host/data-sql.ts:941-1003`（导入主流程）、`src/host/values.ts:55-58`（空串在非文本列转 `null`）、`data-sql.ts:971-980`（按 500 行分批、全部包在一个事务里）
- 触发路径：GUI 导入 / `/import`
- 问题：
  1. CSV 里留空的单元格被 `coerceValue` 变成 `NULL`，不是让列使用 `DEFAULT`。对「`NOT NULL` + 有默认值」的列，整批导入直接失败（而不是用默认值）；对可空列则写入 NULL，可能覆盖用户期望的默认语义。
  2. 导入没有幂等键/去重，重复点两次同样的 CSV 会在无唯一约束的表里产生两倍数据；`ON CONFLICT`/`INSERT IGNORE` 也没有选项。
  3. `total` 是源行数（含转换失败行），`inserted` 是 `affectedRows` 之和；两者不等时界面只显示其中一个，容易误判「全导入成功」。
- 后果：1 造成导入失败或语义偏差（不破坏已有数据，因整批回滚）；2 是可预期但不可逆的重复数据（用户操作失误被放大两倍）；3 是展示层误导。
- 证据（**已验证**，`poc.mjs` D3/D4）：`stopOnError=true` 时空单元格导入带默认值的 NOT NULL 列返回 `IMPORT_FAILED / NOT NULL constraint failed`，提示「整批已回滚，未写入任何行」；重复主键导入同样整批回滚（事务包裹本身是正确的，见「已核实无问题」）。
- 修复建议：空单元格与 NULL 显式区分（提供「空值映射为 DEFAULT / NULL / 空串」三选一，或对目标列有默认值时省略该列）；导入前显示 `total/inserted/errors` 三项并二次确认；可选按唯一键做 `ON CONFLICT DO NOTHING`。

### B-16 [P3] 被截断的单元格 / BLOB 预览在网格里可直接编辑回写，写回的是截断值

- 位置：`src/host/serialize.ts:44-47`（>64KiB 文本追加 `…[truncated]`）、`:24-35`（BLOB 只保留前 4096 字节的 base64 预览）、`src/client/DataView.tsx:261-268`（单元格编辑直接取网格里的值）
- 触发路径：GUI 行内编辑
- 问题：`truncated` 只作为整页的一个标记返回，`DataView` 不知道**哪一格**被截断。用户对超长文本单元格双击编辑时，输入框里是截断后的字符串，保存后 64KiB 之后的真实内容被永久丢弃；BLOB 单元格显示的是 `{type:'binary',base64,...}` 预览对象，编辑/保存没有还原二进制的能力。
- 后果：单个单元格的不可逆数据丢失（前端显示值 ≠ 库内值，且没有任何提示）。前置条件：列内容 > 64KiB 或 BLOB > 4KiB，且用户编辑该格。
- 证据：**静态**；`serialize.ts:44-47` 的拼接 + `DataView.tsx:261-268` 的 `value` 直接入 changes；`truncated` 在 `tablePage` 里是整页布尔（`data-sql.ts:801-804`）。
- 修复建议：驱动层返回每列/每单元格的 `truncated` 标记，客户端对截断单元格设为只读并提示；BLOB 用「下载/替换文件」而不是文本编辑。

### B-17 [P3] 分页稳定性依赖 60s 主键缓存，describe 失败会被缓存成「无主键」；`hasMore` 在满页时恒为 true

- 位置：`src/host/data-sql.ts:416-420`（TTL 60s / 100 条）、`:528-550`（describe 失败缓存 `[]`）、`:437-465`（无主键时直接放弃排序）、`:801`（`hasMore: first.hasMore === true || rows.length >= pageSize`）
- 触发路径：表分页翻页
- 问题：60 秒内表结构变化（或首次 describe 因权限/瞬时错误失败）会让分页在没有 `ORDER BY` 的情况下用 `OFFSET`，并发写/删除时重复或漏行；`hasMore` 对「恰好满页的最后一页」永远返回 true，UI 会多显示一页空页。
- 后果：只影响读（漏行可能让用户误以为数据被删），不直接改数据。
- 证据：**静态**；`primaryKeyOf` 的 `catch { columns = [] }` 后仍写入缓存。
- 修复建议：describe 失败不缓存（或缓存很短）；无主键表在分页响应里给 `stableOrdering:false` 并在 UI 提示；`hasMore` 用「多取一行」判断而不是 `rows.length >= pageSize`。

---

## 三方言事务 / 部分失败语义对照（本报告结论汇总）

| 行为 | MySQL（`mysql.ts`） | PostgreSQL（`postgres.ts`） | SQLite（`sqlite.ts`） |
|---|---|---|---|
| 多语句脚本包事务 | 是（`beginTransaction`） | 是（`BEGIN`，只读时 `BEGIN READ ONLY`） | 是（`BEGIN IMMEDIATE`，只读也取写锁） |
| 事务内语句失败 | 回滚整个事务 | 回滚整个事务 | 回滚整个事务 |
| DDL 在事务中 | **隐式提交，不可回滚**（B-2） | 可回滚（`CREATE INDEX CONCURRENTLY` 等例外会报错） | 可回滚 |
| COMMIT 失败 | 抛错，连接 `release()` 回池（是否可靠取决于 mysql2 状态） | catch 里补 `ROLLBACK`，失败则忽略并释放 | **事务残留 worker，污染后续请求**（B-3） |
| 读路径只读兜底 | `START TRANSACTION READ ONLY` | `BEGIN READ ONLY` | **无**（B-10） |
| 语句超时 | 客户端 timeout + 超时 destroy，不取消服务端（B-13） | 每语句 `SET statement_timeout`，元数据查询无超时（B-14） | worker 超时即 terminate |
| 会话状态复位 | 无（B-9） | 仅 `statement_timeout`（B-9） | 无（事务/锁随 worker 死亡消失） |
| 失败上报 | `results[i].ok=false`，服务层仍 `ok:true`（B-1） | 同（B-1） | 同（B-1） |

## 已核实「没有问题」的执行层设计（避免误报）

- `pool.run` 的「换条目重试一次」只发生在任务开始前（`draining` 检查），**不会把已执行的写操作重试一遍**（`pool.ts:212-230`）。
- MySQL 明确 `multipleStatements: false`（`mysql.ts:122`）；`db_execute` 强制单语句（`data-sql.ts:573-577`），多语句走私已由 P0-7 修复并有回归用例。
- 导入 / 行写入 / 删除的**语句级失败**确实整体回滚（SQLite/MySQL/PG 均验证/审阅；`poc2.mjs` D4 的重复主键导入后表行数不变）。
- P0-5 的 SQLite 适配器互斥在正常并发下有效（`sqlite.ts:300-360`），本报告 B-3 是「互斥解决不了的提交失败」而非并发插队。
- SQLite 外键约束默认开启（`node:sqlite` 的 `enableForeignKeyConstraints` 默认 true，PoC 中 `ON DELETE CASCADE` 生效），不存在「删除父行留孤儿」的问题。

## 结论

**执行层最可能导致不可逆损坏的三个机制：**

1. **「失败仍报成功」+ MySQL DDL 隐式提交**：服务层对语句失败只写在 `results[i].ok`，信封与历史都是 `ok:true`（B-1）；MySQL 脚本里一旦出现 DDL，之前的 DML 与 DDL 本身已提交、之后的语句却被回滚（B-2）。用户看到「事务」与「部分成功」，得到一个**既不是全成也不是全败、且 DDL 无法撤销**的数据库状态。
2. **删除/更新的「主键」完全由调用方声明，服务端不校验**：`/rows/delete`、`/rows/update` 只用请求里的 key 拼 WHERE（B-4），复合主键缺列、用普通列当 key 都会删/改多行；叠加 GUI 用勾选行数报告结果（B-7）和 NULL 主键永远匹配 0 行，用户对「到底改了几行」完全失去可信反馈。
3. **连接/事务状态不受控地跨请求泄漏**：SQLite COMMIT 失败留下未结束事务，后续成功响应实为未提交、新事务全部失败、外部写入被锁（B-3，PoC 复现）；MySQL/PG 的 `USE`/`SET`/`LOCK` 会随池化连接泄漏到无关请求（B-9）；MySQL/PG 的连接归还路径没有 `ROLLBACK`/`RESET` 兜底。这类泄漏没有对应的用户选择，也不会在响应里体现。

**「错误操作是否会被部分提交」的一句话判断：会。** 在 MySQL 上带 DDL 的多语句脚本必然部分提交且无法回滚；在 SQLite 上 COMMIT 失败会让后续「成功」的写入悬在一个未提交事务里（重启即消失、手工 `ROLLBACK` 即回滚）；在三种方言上，任何语句失败都不会让 `db_execute`/`script` 返回 `ok:false`，所以调用方默认拿到的都是「成功」这一侧的信号。

---

## 附录：PoC 复现方式

全部脚本位于 `/private/tmp/audit-b/`，只操作各自 `mkdtemp` 出来的临时 SQLite 文件：

| 脚本 | 覆盖 | 运行 |
|---|---|---|
| `poc.mjs` | B-1（A1/A2/A3）、B-4（C1-C3）、B-7（C4）、B-15（D3/D4） | `node /private/tmp/audit-b/poc.mjs` |
| `poc2.mjs` | B-5（C/D）、B-3（B1-B7，含外部连接写锁与「成功写入丢失」） | `node /private/tmp/audit-b/poc2.mjs` |
| `poc3.mjs` | SQLite 只读连接行为、外键级联默认开启、500×66 批量插入（排除项） | `node /private/tmp/audit-b/poc3.mjs` |
| `check-bigint.mjs` | B-5 修复建议验证：`readBigInts` / `setReadBigInts` 均可读出 int64 | `node /private/tmp/audit-b/check-bigint.mjs` |

> 所有 PoC 通过 `createConnectionsService` + `createPoolManager` + `createDataService` 走与 HTTP/GUI 完全相同的服务层代码路径；SQLite 驱动是真实的 `node:sqlite` + worker 线程（Node v24.22.3 / SQLite 3.54.1）。
