# 待办清单（合并三方审核，去重后按优先级）

- 来源：`REVIEW-1-regression.md`（N-x）、`REVIEW-2-redteam.md`（RT-xx）、`REVIEW-3-quality.md`（M-x / S-x / B-x）
- 被审对象：`ed8aaac`（基线 `808a6c0`）
- 口径：**A 段不修不应合并**；B 段应在下一次提交内修；C 段可排期；D 段是文档与发布说明；E 段是**给写单测的团队**的缺口清单

---

## A. 阻断项（4 项，必须修）

### A-1 [P2→升 P1] `SET autocommit` 的隐式提交没纳入 `irreversible`（M1）

- **这是 P1-2 的同类残余**：MySQL 语义上 `SET autocommit=1` 会隐式提交当前事务。
- 实测（真实库）：
  ```
  INSERT; INSERT(失败); SET autocommit=1
    → {ok:false, rolledBack:true, irreversible:undefined,
       hint:"事务已回滚，本次脚本没有留下变更；…"}
  ```
  实际第一条 INSERT 已提交。
- 位置：`src/host/data-sql.ts:525-534`（`MYSQL_IMPLICIT_COMMIT_KEYWORDS` 不含 `SET`）、`:587-655`（`evaluateScriptOutcome`）、`src/host/approval.ts:51-60`（`NO_ROLLBACK_KEYWORDS`）
- 建议：`SET` 命中 `SET … autocommit` / `SET SESSION TRANSACTION` 时按「提交在途写入 + `inTransaction=false`」处理；`approval.ts` 同步补 `SET`/`BEGIN`/`START`；`SET autocommit=0` 还要把后续语句拖进新事务。
- 现有测试为何没抓到：`service-envelope-io.test.mjs:80-159` 只覆盖 DDL / COMMIT / BEGIN / `useTransaction:false`。

### A-2 [高] 恒真 WHERE 的等价表达式未覆盖 → 无审批全表改写（RT-01）

- `hasUnscopedDataChange` 只认 `1=1` / `TRUE` / `a=a` / 数值比较 / AND / OR；其它「不含列引用但恒真」的写法一律按「有约束」放行。
- 实测全部 `class=write` + `decide=allow` + 真实全表改写（3/3 行）：
  `WHERE NOT (1=0)`、`EXISTS (SELECT 1)`、`(SELECT 1)=1`、`1 IN (1)`、`1 BETWEEN 0 AND 2`、`1 XOR 0`、`'a' LIKE 'a'`、`BINARY`/`COLLATE` 变体
- 复现：`/private/tmp/review/redteam/a1b-where-live.mjs`、`a14-combined.mjs`
- 建议（选一，前者更简单）：
  1. **同层 WHERE 条件里不含任何可能的列引用 → 直接按「无范围」fail-closed**（`id IN (SELECT …)` 这类含列引用的保持放行）；
  2. 在只读事务里对闭合表达式求值（`SELECT (cond)`），为 true 即 dangerous；
  3. 至少补齐 `NOT`/`EXISTS`/字面量 `IN`/`BETWEEN`/`XOR`/`LIKE`/`IS`/标量子查询/`BINARY`/`COLLATE` 的求值。
- 注意：不要把 `WHERE id=1` 这类正常约束误判。

### A-3 [高] `/script` 与 `useTransaction:false` 都能绕过 500 行上限（RT-02 + N-2 + RT-08）

- `maxAffectedRows` 只在 `data.execute`（`db_execute` 单条）里传；`data.script`（HTTP `/script`）完全不传。
- 实测：
  ```
  /script  UPDATE … WHERE id>0  → {"script_ok":true,"affected":600,"classes":["write"]}
  execute  same SQL + useTransaction:false → ok:true，600 行落库
  ```
  两者都**不需要审批票据**（write 类）。
- 建议：把影响行数上限**下沉到适配器 `runStatements`**（按语句 + 累计两条），不区分入口；超限即回滚并报 `MULTI_ROW_AFFECTED`。`useTransaction:false` 时改为**执行前**用 `EXPLAIN`/`SELECT COUNT(*)` 预估并拒绝（事后报错是假安全）。`CALL`/过程体无法计数，至少在文案里明说并对 `CALL` 一律要求确认。

### A-4 [高] MySQL 可执行注释里的会话语句绕过检测 → 串库 / 串会话（RT-03 + N-1）

- `touchesSessionState` 用 `keywordsOutsideQuotes`/`hasUserVariable`，两者都跳过 `/*! … */`，但**服务端会执行注释内容**。
- 实测：
  ```
  /*!50000 USE dshtest_rt2 */        → dangerous（需一次确认），执行后连接未销毁
  之后不带 database 的 INSERT        → 静默写进 rt2（rt 为空）
  /*!50000 SET @rt_x := 777 */       → 变量跨请求泄漏
  /*!50000 SET SESSION sql_mode=… */ → 串到下一请求
  ```
- 复现：`/private/tmp/review/redteam/a4b-crossdb-live.mjs`、`a4-exec-comment.mjs`
- 建议（三层，建议全做前两条）：
  1. 任何含 `/*!` / `/*M!` 的语句执行后**一律销毁连接**，不依赖词法扫描；
  2. 归还连接前**主动校验** `DATABASE()` 与 `@@sql_mode`/`@@autocommit` 基线，不一致即销毁（能兜住所有词法漏判）；
  3. 更彻底：不做会话复用，或使用 `COM_RESET_CONNECTION`。

---

## B. 应修项（下一次提交内）

### B-1 [P2] `CALL` / 存储函数副作用：会话泄漏 + 无审批写（RT-04 + 回归 P2-7 未修）

- 实测：`CALL proc()` 内 `SET @x` → 下一请求读到 `12345`，连接未销毁；`SELECT func()`（class=**read**、零审批）内 `@x:=777` 同样泄漏；混写脚本里函数内 `DELETE` 照做（victim 被清空）。
- 复现：`/private/tmp/review/redteam/a10-routine-session.mjs`、`a10b-func-session.mjs`、`t3-disguise.new.out` I8/I9
- 建议：`CALL` 一律销毁连接；对例程调用也开只读事务（MySQL 只读事务能挡 DML，`t3` I3 已验证）；或在文案里明确「SELECT 可能触发表/函数副作用」。

### B-2 [P2] 复合块层数计算漏一层 → 提前切分，隐藏 DROP 被真实执行（RT-05）

- 现象 A：`END;` 后紧跟 `IF`/`BEGIN`/`WHILE`/`LOOP`/`CASE` 时，被当成 `END IF` 的第二词吞掉 → 少算一层 → 提前切分。
- 现象 B：带标签的 `lbl: IF (1) THEN … END IF` → `IF` 两个语句位置条件都不成立而 `(` 命中，不计层。
- 后果：`stopOnError:false`（HTTP `/script` 请求体可控）时隐藏 `DROP TABLE` 真执行、**删表**。
- 复现：`a2c-afterend.mjs`、`a2b-compound-live.mjs`
- 建议：`;` 与语句起点重置 `afterEnd`；`IF` 按语句位置判定（起点、`;` 后、或前词属 `BEGIN/THEN/ELSE/ELSEIF/LOOP/DO/REPEAT/WHILE/标签`）；**层数不为 0 / 结构无法确认时整段 fail-closed 拒绝切分**。

### B-3 [P2] `errorsTruncated` / `errorCount` 只加在宿主侧，客户端契约与 UI 都没接（M2）

- `data-sql.ts:86-91`/`:1413-1420` 有；`src/client/api.ts:178-184` 的 `ImportResponse` 没有；`DataView.tsx:488-493` 仍 `errors.slice(0,50)` 且无「还有 N 条」提示 → **用户可见面没修好**。
- 次生：`protocol.ts` 没有 `ImportResult`，宿主内联类型与 `client/api.ts` 两份手写镜像已开始漂移。
- 建议：`protocol.ts` 增 `ImportResult`（含可选 `errorCount`/`errorsTruncated`）供两边引用；`DataView` 补提示行。

### B-4 [P2] `db_execute` 的 500 行上限 + `MULTI_ROW_AFFECTED` 语义复用未文档化（M3 + B4）

- `data-sql.ts:900` 硬编码 500，超限抛 `MULTI_ROW_AFFECTED`(409)；`tools.ts:435` 与 README 都没提。
- `MULTI_ROW_AFFECTED` 原语义是「行写 key 不唯一，命中多行」，现在同时表示「影响行数超上限」→ 模型看到 409 会去改 key 而不是缩小 WHERE。
- 建议：文档化（工具描述 + README）**或**换独立错误码（如 `AFFECTED_LIMIT_REACHED`）+ 独立 hint；`500` 提到 `LIMITS`。

### B-5 [P2] P2-14 未修：MySQL READ ONLY 事务挡不住 DDL（N 段 / 回归）

- 实测 `START TRANSACTION READ ONLY` 内 `CREATE TABLE` 仍 `ok:true` 并真实建表（仅 INSERT 被拒）。
- 这是 REVIEW/FIXLOG 里被当作「分类器绕过时的兜底」的设计假设——**该兜底不成立**。
- 建议：要么在只读事务里额外拒绝 DDL（客户端侧先行拒绝），要么把这条兜底从文档里删掉并写明不成立。

### B-6 [P2] P3-7 未修：仓库自带 live 测试在真实 MySQL 上是红的

- `DSH_DB_MYSQL_URL=… node --test test/live/*.test.mjs` → `'1' !== 1`，`pass 0 / fail 1`（`test/live/adapters.live.test.mjs:47`）。
- 实现有意 `bigNumberStrings:true`（保精度），**应改测试**：`String(...)`/`Number(...)` 比较。

### B-7 [P3→升 P2] 1062 重复键与 `db_query` 错误码塌缩（RT-07 + N-8）

- 1062 未在 `MYSQL_ERRNO_MAP` → 兜底 `QUERY_FAILED` 且回显英文原文（含键值）。
- `data-sql.ts:806` 的 `readSql` 用 `new DbError('QUERY_FAILED', first.error.message)` 覆盖驱动码 → `db_query` 路径把 `TIMEOUT`/`CONFLICT`/`FORBIDDEN` 全塌缩成 `QUERY_FAILED`（`execute` 路径正常）。
- 建议：补 1062/1451/1452/3819；`readSql` 透传 `first.error.code`。

---

## C. 可排期项

| # | 项 | 来源 | 说明 |
|---|---|---|---|
| C-1 | 无 `scheme://` 的存量 URL 脱敏残留 | RT-06 | `user:pass@host:3306/db` 原样展示、`hasPassword=false`；`#password=…` fragment 原样。新建已校验 scheme，主要影响存量/手工改的 store |
| C-2 | `ssl-mode` 严格校验让历史记录无法保存任何修改 | N-3 | 旧记录 URL 带未知取值：加载宽松 OK，但改名/改密码都 400。建议仅在 URL 字段被改时严格校验 |
| C-3 | `rolledBack:true` 与 `irreversible:true` 并存 | N-5 | 客户端按 `irreversible` 渲染正确；只读 `rolledBack` 的 agent 仍误读。建议改字段语义或在 `protocol.ts`/工具描述里定义清楚 |
| C-4 | 导入行号退化成批次区间 | N-6 / S6 | 数据库级错误无 `at row N` 时只能说「第 2–4 行」；且行号依赖英文原文，一旦 errno 被映射就丢行号 |
| C-5 | `dryRun` 的 `errors` 不截断、无 `errorCount` | N-6 | 与执行路径字段不一致 |
| C-6 | 多语句脚本仍缓冲整表结果 | N-7 / S5 | `streamTruncation = statements.length === 1`，`/script` 里大 SELECT 仍有内存峰值（有意取舍，需文档） |
| C-7 | P3-2 部分修：10000 仍静默截断无标志 | 回归 / S2 | 上限从 2000/500 提到 10000，契约仍无截断字段 |
| C-8 | P3-3 部分修：元数据取消只是调用方侧 | 回归 / S8 | 适配器无 signal，`information_schema` 查询不真中断；README 措辞需收窄 |
| C-9 | P3-6 部分修：`stopOnError:false` 仍不跳过约束错误 | 回归 | 行为未变，只在 hint 里说明 |
| C-10 | `test/mysql-live-fixes.test.mjs:6` 引用 `/private/tmp` 绝对路径 | S7 | 证据不可复跑，注释会腐烂 |

### 代码质量（S1–S9，均 P3）

| # | 位置 | 问题 |
|---|---|---|
| S1 | `approval.ts:51-60` | `NO_ROLLBACK_KEYWORDS` 里的 `INDEX`/`VIEW` 是死项（只看首关键字，`CREATE INDEX` 首词是 `CREATE`） |
| S2 | `mysql.ts:1317-1318` | `MYSQL_TABLE_LIMIT`/`MYSQL_DATABASE_LIMIT` = 10000 静默截断，应抽到 `LIMITS` |
| S3 | `data-sql.ts:1419`/`:900`、`mysql.ts:987` | 魔法数 `100`/`500`/`250` 未命名 |
| S4 | `mysql.ts:1045-1113` | `hasUserVariable` **第三次手写**引号/注释扫描（另有 `walkSql`、`stripComments`），迟早漂移；可用 `scanTokens()` |
| S5 | `mysql.ts:1525` | 仅单语句流式（见 C-6） |
| S6 | `data-sql.ts:1393-1405` | 行号从英文原文 `/at row (\d+)/` 抠（见 C-4） |
| S7 | `mysql.ts:1160-1197` | 依赖 mysql2 私有成员 `_removeFromPool()`/`stream`/`_closing`（3.26.6），升级需复验 |
| S8 | `data-sql.ts:561-583` | `raceWithSignal` 只在调用方侧（见 C-8） |
| S9 | `client/export-formats.ts:4` vs `:68-77` | 文件头注释说「不 import 宿主模块」但第 4 行就 import 了；JSON 列判定重复两份（`values.ts:152-155` 与 `export-formats.ts`），`'245'` 魔法数各写一遍 |

---

## D. 文档与发布说明（不修代码也必须在发布前写）

### D-1 契约破坏（release note 必写）

| # | 契约 | 变化 | 影响 |
|---|---|---|---|
| B1 | `sslMode`（`ssl-mode`/`ssl_mode`/`sslmode`/`tls`/`ssl`） | 未知取值：create/update 从「静默回落 prefer」→ **`INVALID_INPUT` 400** | 历史记录加载仍宽松，但任何一次编辑保存都 400；建议对 `ssl=require` 这类「看起来是取值」的写法再宽容一档 |
| B2 | MySQL 错误码 | 1044/1142 `QUERY_FAILED`(400)→`FORBIDDEN`(403)；1205 `TIMEOUT`(504)→`CONFLICT`(409)；1792 `QUERY_FAILED`(400)→`WRITES_DISABLED`(403)；1146/1054 message 变中文、detail 变 `errno/SQLSTATE` | 状态码变了；**客户端对 `WRITES_DISABLED` 有 3 处专门分支**（`MongoView.tsx:159`、`RedisView.tsx:219,640`），MySQL 1792 现也会命中 → 文案需人工确认（是「只读事务」还是「未开写操作」） |
| B3 | `columns[].dataType`（MySQL） | 数字码 → 可读名（`BIGINT`/`JSON`/`VARCHAR(120)`/`BIGINT unsigned`） | 客户端已双兼容；第三方按数字码判断会失效；`isJsonDataType('245')` 基本成死路径 |
| B4 | `MULTI_ROW_AFFECTED` | 语义复用（见 B-4） | 处置建议冲突 |
| B5 | `ImportResult` | 新增 `errorCount`/`errorsTruncated`（仅宿主侧，见 B-3） | 契约两份镜像 |
| B6 | `result.hasMore` | `/query` 现在会返回，UI 新增 `loadMore` 徽标 | 新增字段，向后兼容 |

### D-2 文档同步清单（详细到行，见 `REVIEW-3-quality.md` 第 6 节）

- **`README.md`**：L9（MySQL 注释 `\r` 表述已错）、L9/L10（`hasMore` 徽标）、L26（`ssl-mode` 别名与取值、未知值报错）、L27（未编码特殊字符脱敏）、工具表 `db_execute`（500 行上限）、L84（错误码变化）、导出段（`0x<hex>` 与 JSON 标量约定）、L131（`SET autocommit`/`BEGIN`/`CALL` 也隐式提交）、L137/L147（「本机无 MySQL 实例」已不成立）、未验证项（`test:live` 在 MySQL 上仍红）。
- **`FIXLOG.md`**：新增「第 10 节 真实 MySQL 验证修复轮」（基线 `808a6c0`、规模、门禁 298/298、真实库 36 PASS、逐条处理明细、残余照实写）；L2 头部「235/235」已过时。
- **`audit-dsh-db-connections/FIX-STATUS.md`**：基线 235→298；P3-2/P3-3/P3-6 改「部分修」，P3-7「未修」，其余逐条改「已修」。

---

## E. 给单元测试团队的缺口清单（重点）

现有 **298 个测试覆盖不到**的形态，建议按此补（每条都对应上面一个真实缺陷）：

### E-1 必须新增的用例

| # | 缺陷 | 要写的测试 |
|---|---|---|
| 1 | A-1 | `INSERT; INSERT(失败); SET autocommit=1` → 断言 `irreversible === true` 且 hint **不含**「没有留下变更」；`SET autocommit=0` 后 `COMMIT` 的形态 |
| 2 | A-2 | 恒真 WHERE 矩阵：`NOT (1=0)`、`EXISTS (SELECT 1)`、`(SELECT 1)=1`、`1 IN (1)`、`1 BETWEEN 0 AND 2`、`1 XOR 0`、`'a' LIKE 'a'`、`BINARY 1=1`、`COLLATE`；同时断言 `WHERE id=1` 仍 write（防误伤） |
| 3 | A-3 | `data.script` 里 600 行 `UPDATE … WHERE id>0` → 断言被拦/回滚；`data.execute` + `useTransaction:false` 同形态；`INSERT … SELECT` 5000 行 |
| 4 | A-4 | `/*!50000 USE db2 */`、`/*!50000 SET @x=1 */`、`/*!50000 SET SESSION sql_mode=… */` 执行后断言连接被销毁（`DATABASE()`/`@x` 不泄漏） |
| 5 | B-1 | `CALL proc()` 内 `SET @x` 后断言不泄漏；`SELECT func()`（read）内 `@x:=1` 后断言不泄漏 |
| 6 | B-2 | `BEGIN … END; IF (1) THEN …`（`END;` 后紧跟块开头）、`lbl: IF (1) THEN …`、嵌套 `BEGIN`、`CASE … END`、`INSTEAD` 等复合块层数用例 → 断言不切分且 victim 表存活 |
| 7 | B-3 | `DataView` 在 `errorsTruncated` 时渲染「另有 N 条」；`ImportResponse` 类型含新字段 |
| 8 | B-4 | `db_execute` 600 行 → `MULTI_ROW_AFFECTED` + 库内行数不变（真实库）；工具描述含上限说明 |
| 9 | B-5 | `readOnly` 事务内 `CREATE TABLE` 的行为断言（按修完后的语义） |
| 10 | B-6 | `test/live/adapters.live.test.mjs` 的 `'1' !== 1` 改成 `String()`/`Number()` 比较 |
| 11 | B-7 | 1062 重复键 → `CONFLICT`；`db_query` 的 `SELECT SLEEP(8)` 超时 → `TIMEOUT`（不是 `QUERY_FAILED`）；权限/表不存在 → `FORBIDDEN`/`QUERY_FAILED` 且不带英文原文 |
| 12 | C-1 | 无 `scheme://` 的 `user:pass@host/db` 脱敏；`#password=…` fragment |
| 13 | C-2 | 旧记录 URL 带未知 `ssl-mode`：`normalizeStored` 宽松、改名保存的行为 |
| 14 | C-4 | 「已映射错误 + `at row N`」组合下行号是否仍精确 |

### E-2 测试方法要求

1. **新旧实现对跑**：`git archive 808a6c0 | tar -x -C /tmp/oldrepo`，把新测试原样拷进旧实现跑，**必须先红**才算有效用例。质量审核已用这方法验证：`mysql-live-fixes` 11/14 红、`service-envelope-io` 13/15 红、`conn-fixes` 12/13 红。
2. **别用 `.tsx` 源码正则代替行为断言**：`conn-fixes` 里 P2-16（`hasMore` 徽标）与 P3-1（`isJsonColumn` 的 245）是 grep 源码字符串，`245` 分支在新映射下已不可达 → 这类断言无效，应改成对纯函数/渲染输出的断言。
3. **`toJson` 那种「旧实现本来就绿」的用例要换构造**（`service-envelope` 有 1 条属此类）。
4. **真实库用例收进仓**：把 `/private/tmp/fix-driver/live-check.mjs` 的 36 项断言搬到 `test/live/`，否则「中断/KILL/切库/会话销毁」这些只有真库能证的项永远没有回归。
5. **保留真实库证据**：`test/live/*` 需带 `skip: env 未设` 的守卫（现有 `adapters.live.test.mjs` 已是这模式），并把环境要求写进 README。

### E-3 已知「不能验证」的项（写测试时别硬造）

TLS 明文回落与 `verify-full` 主机名校验（自签证书、`ConnectionRecord` 无 CA 字段）、IPv6 实际连通、`INTO OUTFILE`/`LOAD DATA`（`secure_file_priv=NULL`、无 `FILE`）、真实 CREATE TRIGGER（`log_bin=1`+无 SUPER → `ERROR 1418`）、低权限账号的 `KILL QUERY`、GB 级 OOM、真实 PG/Mongo/Redis 路径。
