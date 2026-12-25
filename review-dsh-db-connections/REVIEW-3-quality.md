# 审核报告：代码质量、契约一致性与测试有效性

- 审核对象：`/Users/lz/dsh-plugins/dsh-database-workbench`，提交 **`ed8aaac` 修复真实 MySQL 验证发现的问题**（基线 `808a6c0`）
- 审核方式：只读。`git diff 808a6c0 ed8aaac`（18 文件，+2048 / −256）、4 个新增测试、4 个修改测试；用 `git archive 808a6c0` 在 `/private/tmp/review/quality/oldrepo/` 建了一份旧实现，**同一批新测试在新旧实现上对跑**；另做三组差分探针（分类器 79×3 方言、脱敏 27 例、coerceValue 20 例）
- 交叉核对：`mysql2@3.26.6` 源码（`lib/base/connection.js`、`lib/pool_connection.js`、`lib/commands/query.js`）、修复团队的真实库证据 `/private/tmp/fix-driver/live-check.log`（36 PASS / 0 FAIL）与 `baseline-live.log`
- 门禁复核：`tsc --noEmit` 0 错误；`node --test test/*.test.mjs` **298 pass / 0 fail**；`node --check lib/client.js` + `scripts/check-bundle.mjs` 通过
- 产物：本文件；证据脚本与差分结果在 `/private/tmp/review/quality/`（`src.diff`、`test.diff`、`old/`、`new/`、`mask-*.json`、`co*-old/new.json`、`probe.mjs`、`classify.mjs`）

---

## 1. 结论

**必须修改后合并。**

- 没有 P1、没有安全阻断：4 条审计 P1 都能对上实现，且有能捕获缺陷的回归测试；`lib/client.js` 与 `src/client/*` 一致；无调试残留、无越权写、无契约字段被删。
- 但有 **3 项必须修改**：其中 M1 是本轮主线修复（P1-2「信封与真实后果矛盾」）的**同类残余**——`SET autocommit` 的隐式提交没纳入判定，用户仍会拿到「本次脚本没有留下变更」的错误提示；M2 是「已修」的 P3-6 只修了半条链路（字段加了、协议与 UI 没接）；M3 是一项对 agent 可见的行为变化没有写进任何文档。
- 另有 9 项 P3 建议修改（死代码、魔法数、重复词法器、单语句/多语句行为分叉未文档化等）。

---

## 2. 问题清单

### P2（必须修改）

#### M1 `SET autocommit=1` 的隐式提交未纳入 `irreversible` 判定（P1-2 同类残余）
- 位置：`src/host/data-sql.ts:525-534`（`MYSQL_IMPLICIT_COMMIT_KEYWORDS` 不含 `SET`）、`:587-655`（`evaluateScriptOutcome`）、`src/host/approval.ts:51-60`（`NO_ROLLBACK_KEYWORDS` 同样不含 `SET`）
- 现象（实测，`probe.mjs`）：
  ```
  INSERT; INSERT(失败); SET autocommit=1   →  {ok:false, rolledBack:true, irreversible:undefined,
                                              hint:"事务已回滚，本次脚本没有留下变更；…"}
  ```
  MySQL 的语义是 **`SET autocommit=1` 会隐式提交当前事务**（官方文档：*"Setting autocommit to 1 causes an implicit commit of the current transaction"*）。也就是说第一条 INSERT 已提交，而信封与 hint 都在说「没留下变更」——**正是 P1-2 要消灭的那种误导**。`SET autocommit=0` 还会把后续语句拖进新事务，`evaluateScriptOutcome` 的 `inTransaction` 也不会跟着变。
- 为什么测试没抓住：`service-envelope-io.test.mjs:80-159` 只覆盖了 DDL / COMMIT / BEGIN / `useTransaction:false`，没有 `SET autocommit` 形态。
- 建议：`MYSQL_IMPLICIT_COMMIT_KEYWORDS` 增加 `SET`，但仅在语句文本匹配 `SET … autocommit` 时按「提交待提交写入 + `inTransaction=false`」处理（`SET` 其它形态如 `SET SESSION TRANSACTION` 也提交，可一并保守处理）；`approval.ts` 的 `NO_ROLLBACK_KEYWORDS` 同步补 `SET`/`BEGIN`/`START`；补一条 `INSERT; fail; SET autocommit=1` 的用例断言 `irreversible === true` 且 hint 不含「没有留下变更」。

#### M2 `errorsTruncated` / `errorCount` 只加在宿主实现侧，客户端契约与 UI 都没接（P3-6 半修）
- 位置：`src/host/data-sql.ts:86-91`（内联在 `SqlDataService.importRows` 返回类型）、`:1413-1420`（产出字段）；缺的地方：`src/client/api.ts:178-184` `ImportResponse`、`src/client/DataView.tsx:488-493`（仍 `errors.slice(0, 50)` 且无「还有 N 条」提示）
- 现象：宿主确实会返回 `{errors: 前100条, errorCount: 125, errorsTruncated: true}`，但 `ImportResponse` 里没有这两个字段 → 客户端类型层看不见、UI 静默丢弃 → 用户仍然只看到 50 条错误，**审计里的「截断无标记」在用户可见面上没修好**。
- 次生问题：`protocol.ts` 里没有 `ImportResult`，这条契约有两份手写镜像（宿主内联类型 + `client/api.ts`），本轮新增字段只加了一边 → 双份定义已经开始漂移（见契约清单 B6）。
- 建议：`protocol.ts` 增加 `ImportResult`（或至少 `errorsTruncated`/`errorCount` 可选字段），宿主与 `client/api.ts` 都引用它；`DataView` 在 `errorsTruncated` 时补一行「另有 {errorCount-100} 条错误未显示」。

#### M3 `db_execute` 新增「MySQL 单条写累计 500 行上限」是对外行为变化，没写进工具描述与 README
- 位置：`src/host/data-sql.ts:897-900`（`maxAffectedRows = … ? 500 : undefined`）、`src/host/drivers/mysql.ts:973-995`（超限抛 `MULTI_ROW_AFFECTED`）、`src/host/tools.ts:435`（描述仍只有 `failedCount/rolledBack/irreversible`）
- 现象：agent 用 `db_execute` 跑 `UPDATE t SET flag=1 WHERE …`（影响 600 行）会拿到 HTTP/工具级 **409 `MULTI_ROW_AFFECTED`**、`ok:false`，但工具描述、README 功能表与「安全边界」都没提这条上限；而 `MULTI_ROW_AFFECTED` 在 README:? 与客户端文案里原有的语义是「行写 key 不唯一，命中多行」——同一个错误码承担两种完全不同的处置建议（一个说改 key，一个说缩小 WHERE），模型与用户都会误判。
- 建议（二选一）：① 文档化——`tools.ts:435` 与 README 工具表补「MySQL 单条写语句在事务内累计影响 >500 行会回滚并返回 `MULTI_ROW_AFFECTED`」；② 或新错误码（如 `AFFECTED_LIMIT_REACHED`）+ 独立 hint，避免语义复用。无论选哪个，`500` 都应从 `data-sql.ts:900` 的魔法数提到 `protocol.ts` 的 `LIMITS`（client 已有 `LIMITS` 共享机制）。

### P3（建议修改）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| S1 | `src/host/approval.ts:51-60` | `NO_ROLLBACK_KEYWORDS` 里的 `'INDEX'` / `'VIEW'` 是**死项**：`noRollbackKeywords()` 只看 `item.keyword`（首关键字），`CREATE INDEX` / `CREATE VIEW` 的首词是 `CREATE`，这两个词永远匹配不到 | 删掉；或改为扫描语句文本 |
| S2 | `src/host/drivers/mysql.ts:1317-1318` | `MYSQL_TABLE_LIMIT` / `MYSQL_DATABASE_LIMIT` = 10000 仍是**静默截断**（从 2000/500 提到 10000），契约里没有截断标志。注释自己承认「本轮不改契约」 | 至少在 README「限制与已知未验证项」写「超过 1 万个对象会静默截断」；或按 `MYSQL_TABLE_LIMIT` 命名抽到 `LIMITS` |
| S3 | `src/host/data-sql.ts:1419` | `plan.errors.slice(0, 100)` 的 `100`、`:900` 的 `500`、`drivers/mysql.ts:987` 的 `250`(ms KILL 预算) 都是魔法数；`500` 同时出现在 `mysql.ts:975/990/993` | 提到 `LIMITS` / 驱动内常量并命名 |
| S4 | `src/host/drivers/mysql.ts:1045-1113` | `hasUserVariable()` **第三次手写**了引号 / 反引号 / `--` / `#` / `/* */` 扫描（另有 `sql/tokenize.ts` 的 `walkSql` 与 `stripComments`）。它对本轮刚统一的 MySQL 注释语义（`\r` 不结束）是对的，但三份词法器迟早漂移 | 用 `scanTokens()` 判断 user-var 位置（token 里已有 `start/end`），删除内联扫描 |
| S5 | `src/host/drivers/mysql.ts:1525` | `streamTruncation = statements.length === 1`：**只有单语句**走真中断；多语句 `/script` 仍整段缓冲（P2-3 只修了单语句） | 代码注释已说明，但 README「结果集上限」未写这条分叉；建议补文档，或对多语句的最后一条也允许流式 |
| S6 | `src/host/data-sql.ts:1393-1405` | 导入错误行号依赖 `/at row (\d+)/i` 从**英文原文**里抠；`wrapDriverError` 对已映射 errno（1044/1053/1064/1146/1205…）会把 message 换成中文并只留 errno 到 detail，行号就丢了 → 静默退化成「第 a–b 行」。当前能工作只因为 1062/1406 等数据错误**恰好没被映射** | 让驱动层把 errno 一起透出、或把行号映射放进 `statementRows` 的确定逻辑；补一条「已映射错误 + at row」的用例 |
| S7 | `src/host/drivers/mysql.ts:1160-1197` | `hardAbortConnection()` 依赖 mysql2 私有成员 `_removeFromPool()`、`stream`、`_closing` 语义；注释引用了源码行号，属版本耦合。有 `try/catch` 与 `destroy()` 回退，可接受，但升级 mysql2 时是隐性风险点 | 在 CHANGELOG/FIXLOG 记「已对照 mysql2@3.26.6」；考虑给 `deps` 注入一个可测的 abort 策略 |
| S8 | `src/host/data-sql.ts:561-583` | `raceWithSignal()` 只在**调用方**侧返回 CANCELLED；服务端查询继续跑并占着池连接（P3-3 的兜底，注释已写明）。README:60 附近「客户端断开时取消在途查询」对元数据接口并不成立 | 文档措辞收窄为「查询路径可取消；元数据读取为调用方侧取消」 |
| S9 | `src/client/export-formats.ts:4` 与 `:68-77` | 文件头注释说「这里不 import 宿主模块，避免浏览器产物被 Node 专用的值转换代码牵连」，但第 4 行就 `import { escapeCsvCell } from '../host/csv.ts'`（共享转义是对的，注释是错的）；同时 JSON 列判定被复制成两份（`values.ts:152-155` `isJsonDataType` 与这里 `isJsonColumn`，`'245'` 魔法数各写一遍） | 改注释；`'245'` 提到一处常量（可放 `protocol.ts`）供两边引用 |

### 其它已确认**不是**问题的点（避免下游误改）

- `wrapDriverError` 对已映射 errno 的 `message` 与 `detail` 都已脱敏（实测 1064/1044 的 detail 变成 `MySQL errno 1064 / SQLSTATE 42000`），P2-10 的「不透出驱动原文 / SQL 片段」是真成立的。
- `stream()` 路径对 INSERT/UPDATE 能拿到 `affectedRows`：核对 `mysql2/lib/commands/query.js:170-195,393-405`，非结果集命令会 `emit('fields', undefined)` + `emit('result', ResultSetHeader)`，经 `stream()` 的 `onResult` 推入 data；`mysql-live-fixes` 里的假驱动 `header:{affectedRows:600}` 与真实行为一致，没有掩盖问题（真实库 `live-check.log` 也证实 600 行被拦下并回滚）。
- `USE` 切库的失败/中断/回池路径都有用例（切库失败报错、abort 后不切回、正常结束切回），`finally` 里 `ROLLBACK → USE 还原 → sessionDirty 销毁 → release` 的顺序正确；`MULTI_ROW_AFFECTED` 在 `try` 内抛出时也会经过 `finally` 还原。
- `lib/client.js` 与 `src/client/*` 一致：产物 15:51 晚于全部 client 源（15:30–15:35）；产物内含 `t("loadMore")` 徽标（SqlView 与 MongoView 两处）、`0x${base64ToHex(...)}`、`NUMERIC_TEXT` 正则、`isJsonColumn$1` 的 `"245"` 判定；`node --check` + `check-bundle` 通过（`.dbc-` 165 次 / 121 条规则 / 135 个主题令牌）。15:56 的 `mysql.ts` 改动是宿主侧，不影响产物。

---

## 3. 必须修改 vs 建议修改

**必须修改（3）**

1. **M1**：`SET autocommit` 造成的隐式提交纳入 `irreversible` 判定 + 审批提示，并补回归用例（`data-sql.ts:525-534`、`approval.ts:51-60`、`service-envelope-io.test.mjs`）。
2. **M2**：`errorsTruncated`/`errorCount` 补进 `protocol.ts` 与 `src/client/api.ts:178-184`，`DataView` 显示「还有 N 条」（`data-sql.ts:86-91`）。
3. **M3**：`db_execute` 的 500 行上限写进 `tools.ts:435` 与 README（或换独立错误码），`500` 提到 `LIMITS`（`data-sql.ts:900`）。

**建议修改（9）**：S1–S9。

---

## 4. 契约破坏清单

> 结论：**没有「删字段 / 改字段类型」级破坏**；`ResultSet.hasMore`、`StatementResult.hasMore`、`ScriptRunPayload.rolledBack/irreversible` 在 `protocol.ts:141-239` 本来就有定义（本轮未动 protocol.ts，正确）。破坏集中在**语义值域**与**两份手写契约的漂移**。

| # | 契约 | 变化 | 影响面 | 定性 |
|---|---|---|---|---|
| B1 | `sslMode`（URL query `ssl-mode` / `ssl_mode` / `sslmode` / `tls` / `ssl`） | 未知取值：create/update 从「静默回落 `prefer`」改为 **`INVALID_INPUT` 400**（`model.ts:143-163,321`，`ssl.ts:1796-1826`） | 历史记录**加载仍宽松**（`normalizeStored:420` 用 `sslModeFromQuery`），但**任何一次编辑保存**都会 400，直到 URL 改对。`?tls=maybe`、`?ssl=require`、`?ssl=verify-ca` 这类「以前被静默忽略」的写法现在硬失败 | **有意破坏（安全提升）**，但必须进 release note/README；建议对 `tls`/`ssl` 的「看起来是 ssl-mode 取值」再宽容一档（如 `ssl=require` 直接映射 `require`），避免把安全提升误伤成不可保存 |
| B2 | MySQL 错误码语义（`errors.ts:161-176`） | 1044/1142 `QUERY_FAILED`(400)→`FORBIDDEN`(403)；1205 `TIMEOUT`(504)→`CONFLICT`(409)；1792 `QUERY_FAILED`(400)→`WRITES_DISABLED`(403)；1146/1054 仍是 `QUERY_FAILED` 但 message 变中文、detail 变 `errno/SQLSTATE` | ① 状态码变了，外部按 400/504 分支的自动化会受影响；② 客户端对 `WRITES_DISABLED` 有专门分支（`MongoView.tsx:159`、`RedisView.tsx:219,640`），MySQL 1792（只读事务里写）现在也会命中——文案是「只读事务」还是「未开写操作」需人工确认，否则会误导用户去开写开关；③ 依赖英文 message 的下游失效 | **有意破坏**，需回归客户端那三处分支 + README 错误码表补说明 |
| B3 | `ResultSet.columns[].dataType`（MySQL） | mysql2 数字码（`"8"`/`"245"`/`"253"`）→ 可读名（`BIGINT` / `JSON` / `VARCHAR(120)` / `BIGINT unsigned`）（`mysql.ts:878-1011,1014-1024`） | 客户端已双兼容（`DataGrid.tsx:77-82` 认数字与名字；`export-formats.ts` 认 `"245"`）；HTTP/第三方消费者若按数字码判断类型会失效；`isJsonDataType('245')`（`values.ts:152-155`）在新映射下基本成了死路径 | **值域破坏**，建议 README 记一句「MySQL 列类型名现在是 MySQL 类型名（与 `describe` 的 `COLUMN_TYPE` 同风格）」 |
| B4 | `MULTI_ROW_AFFECTED` | 语义**复用**：原有「行写命中多行 / key 不唯一」（409）→ 新增「单条写累计影响行数超上限」（409） | `README` 与客户端提示只描述前者；模型看到 409 会去改 key 而不是缩小 WHERE | 语义漂移，见 **M3** |
| B5 | `SqlDataService.importRows` 返回 | 新增 `errorsTruncated?` / `errorCount?`（`data-sql.ts:86-91`），但 `client/api.ts:178-184` `ImportResponse` 未同步、`protocol.ts` 无对应类型 | 客户端类型层看不到这两个字段 → UI 无法消费（**M2**） | 契约漂移（宿主侧单边扩展） |
| B6 | `RunStatementsOptions.maxAffectedRows?`（`drivers/types.ts:55-60`） | 新增内部驱动契约，PG/SQLite 未实现（`data-sql.ts:899-900` 明确不传） | 无破坏；但「只有 MySQL 有上限」是跨方言行为差异，应当文档化 | 可接受，建议文档 |

---

## 5. 测试有效性抽查（旧实现应红 / 现实现应绿）

方法：`git archive 808a6c0` → `/private/tmp/review/quality/oldrepo/`，把**新测试原样**放进去跑（`node --test --test-timeout=8000`），与现实现（298 pass）对跑。另用 79 条 SQL × 3 方言的分类差分确认「红」是行为差异而不是文件加载失败。

| # | 测试（文件::用例） | 缺陷 | 旧实现 | 现实现 | 判定 |
|---|---|---|---|---|---|
| 1 | `approval-lexical-fixes::P1-1 子查询 WHERE` | P1-1 | **红**（该文件在旧实现上直接 `SyntaxError: does not provide an export named 'scanTokens'`；单点差分：旧 `classifyScript`=`write`，断言要 `dangerous`） | 绿 | 有效（文件级红，定位粒度偏弱） |
| 2 | `approval-lexical-fixes::P2-9 恒真 WHERE` | P2-9 | **红**（旧：`DELETE … WHERE 1=1` / `WHERE TRUE` = `write`；新 = `dangerous`） | 绿 | 有效 |
| 3 | `approval-lexical-fixes::P2-6 CREATE TRIGGER 复合块` | P2-6 | **红**（旧 `splitStatements` 切 3 段、新版 1 段；实测旧 `['CREATE','DROP','END']`） | 绿 | 有效 |
| 4 | `approval-lexical-fixes::P2-15 MySQL 注释 \r` | P2-15 | **红**（旧：`SELECT 1 -- x␍; DROP…` 切 2 段 + `['read','dangerous']`；新 1 段 + `['read']`） | 绿 | 有效（并钉住 PG/SQLite 不许改回 `\n`——这条很关键） |
| 5 | `approval-lexical-fixes::P3-5 WITH…UPDATE 一致` | P3-5 | **红**（旧 `WITH c AS (SELECT 1) UPDATE t SET a=1 WHERE id=1` = `dangerous`，断言要 `write`） | 绿 | 有效（`DELETE` 侧旧实现本来就 `write`，一起断言防回退） |
| 6 | `conn-fixes::P1-3 畸形 URL 脱敏` | P1-3 | **红**（差分实测：旧 `maskUrl('mysql://u:pass#word@…')` 原样返回、`urlHasPassword=false`；3/3 畸形样例旧红） | 绿 | 有效，且 `toView()` 层也断言了不回显 |
| 7 | `conn-fixes::P2-10 errno 映射` | P2-10 | **红**（差分：旧 1044→`QUERY_FAILED`、1205→`TIMEOUT`、`sqlState==='1146'` 死分支→落兜底且 message 带英文原文） | 绿 | 有效 |
| 8 | `conn-fixes::P2-16 / P3-1` | P2-16、P3-1 | **红**（源码里没有 `result.hasMore`/`245`） | 绿 | **弱**：只对 `.tsx` 做正则断言，不渲染组件、不调函数；且 245 分支在新驱动映射下已不可达（见 B3），等于在测死代码 |
| 9 | `service-envelope-io::P1-2 / P2-8 / P3-4`（5 条） | P1-2、P2-8、P3-4 | **红 13/15**（差分：旧 `INSERT;fail;CREATE;INSERT` → `irreversible:undefined` + hint「没有留下变更」） | 绿 | 有效，但形态覆盖不全（缺 `SET autocommit`，正是 **M1** 漏网处） |
| 10 | `service-envelope-io::P2-11 toJson` | P2-11 | **绿**（旧实现就通过） | 绿 | 非缺陷捕获，只是回归护栏——不应算进「修好了 P2-11」的证据 |
| 11 | `mysql-live-fixes`（14 条） | P2-1/2/3/4/9、P3-1 | **红 11/14**（旧：`dataType='8'`、`USE` 缺失、abort 后 `destroy()` 只 `close()`、`@x` 不销毁连接、`maxAffectedRows` 未实现） | 绿 | 有效；通过 3 条是护栏（`typeName` 优先 / 同库不 `USE` / `@@` 不误销毁）。假驱动假设已对照 mysql2 源码核实，未掩盖问题 |
| 12 | `sql-cr-and-approval-fixes::P2-15` | P2-15 | **红**（旧断言 `['write','dangerous']`） | 绿 | 有效 |
| 13 | `client-fixes::CSV 公式转义` / `data-fixes::stringifyCsv` | P1-4 | **红**（旧 `'-1` / `'-2147483648`） | 绿 | 有效，且两文件共同证明 client/host 规则一致（`escapeCsvCell` 共享） |
| 14 | `connections-store-fixes::sslmode=bogus` | P2-5 | **红**（旧返回 `'prefer'`，新抛 `INVALID_INPUT`） | 绿 | 有效 |

**结论**：抽查 14 组，12 组真捕获缺陷，2 处偏弱（#8 源码正则、#10 非缺陷护栏）。另有 4 个既有测试文件只改了 1 条断言，各自「旧实现只红这 1 条」——说明没有顺手弱化其它断言（好迹象）。

**未被覆盖的缺口**：`SET autocommit`（M1）、`errorsTruncated` 到 UI（M2）、`db_execute` 500 上限（M3）、「已映射错误 + at row 行号」（S6）、多语句截断（S5）。真实库证据 `live-check.log`（36 PASS）是可信的，但脚本 `/private/tmp/fix-driver/live-check.mjs` **没有进仓库**，`mysql-live-fixes.test.mjs:6` 还引用这个绝对临时路径 → 证据不可复跑、注释会腐烂（建议收进 `test/live/` 或把结论抄进 FIXLOG）。

---

## 6. 需要同步的文档清单（只报告，未改动）

### `README.md`

| 位置 | 现状 | 建议 |
|---|---|---|
| L9（SQL 工作台） | 「行注释在 `\r` 处结束，与 PostgreSQL 词法一致」**已过时** | 改为分方言：「PostgreSQL / SQLite 的 `--` 在 `\r` 或 `\n` 结束；**MySQL 实测只在 `\n` 结束**（`#` 同）」。同时补：单语句 `maxRows` 真中断（销毁连接）、多语句仍缓冲 |
| L9 / L10 | 未提 `hasMore` 徽标已上界面（P2-16） | 结果区补「`truncated` 与 `hasMore` 分别有徽标」 |
| L26（`sslMode` 行） | 只写 `sslmode` 与四档 | 补 `ssl-mode` / `ssl_mode` 别名与取值表（`DISABLED/PREFERRED/REQUIRED/VERIFY_CA/VERIFY_IDENTITY`）、`VERIFY_CA → verify-full` 的收紧、**未知取值现在报 `INVALID_INPUT`（破坏性）**、历史记录加载仍宽松 |
| L27（`url` 行） | 「query 里的 `schema`/`sslmode`…」 | 补 `ssl-mode`/`ssl_mode`；补「密码里未编码的 `#`/`?`/`@` 也能正确脱敏」 |
| 工具表 `db_execute` | 无上限说明 | 补「MySQL：单条写语句在事务内累计影响 >500 行 → 回滚并返回 `MULTI_ROW_AFFECTED`(409)」 |
| L84（错误码列表） | 未说明语义变化 | 补一句「MySQL 1044/1142 → `FORBIDDEN`；1205/1213 → `CONFLICT`；1792/1290 → `WRITES_DISABLED`」 |
| 导出/导入段落 | 未写二进制与 JSON 列约定 | 补「二进制列 CSV/JSON 导出为 `0x<hex>`（可回导），SQL 导出为 `X'…'`/`decode()`；JSON 列标量导出为 JSON 文本（`"s"`/`42`/`true`）；CSV 公式转义只作用于文本，负数原样」 |
| L131（安全边界） | 「MySQL 的 DDL 会隐式提交」 | 补「`SET autocommit=1`、`BEGIN`/`START TRANSACTION`、`CALL` 也会提交在途写入，均计入 `irreversible`」（M1 修好后成立） |
| L137 / L147 | 「本机没有运行中的 MySQL/PG/Mongo/Redis 实例」 | 改为「MySQL 26.10.0 已真实库验证（36 项断言）；PG / Mongo / Redis 仍未实测」，并附 `REPORT.md` 与 `live-check` 结论 |
| 未验证项 | `test:live` 在 MySQL 上仍红（P3-7） | 要么修该断言，要么在「未验证项」写明「`test/live/adapters.live.test.mjs` 的 MySQL 用例与本实现契约不一致（`bigNumberStrings` 下 `SELECT 1` 返回 `"1"`），跑前请改比较方式」 |

### `FIXLOG.md`

- 新增 **「第 10 节 2026-12-14 真实 MySQL 验证修复轮」**：基线 `808a6c0`、规模（18 文件 +2048/−256、4 个新测试文件）、门禁（`tsc` 0 错误 / `node --test` **298/298** / `check-bundle` / `node --check`）、真实库证据（36 PASS / 0 FAIL，baseline 对照 5 项）。
- 逐条处理明细：P1-1（子查询 WHERE 深度）、P1-2（按执行顺序模拟事务状态，含失败点之后的 DDL）、P1-3（先定位 `scheme://` 后首个 `@`）、P1-4（`escapeCsvCell` 共享 + 只对文本做公式转义）、P2-1/2/3/4/5/6/8/9/10/11/12/13/15/16、P3-1/2/3/4/5/6。
- 残余（照实写）：P3-7 未修、多语句仍缓冲截断、`SET autocommit` 判定（M1 修完再改口径）、`maxRows` 只在单语句、`_removeFromPool` 版本耦合、元数据取消只是调用方侧。
- L2 头部「修复前 124/124」「修复后 235/235」已过时，需改成当前口径（298）。

### `audit-dsh-db-connections/FIX-STATUS.md`

- 头部「验证基线 235/235」→ 298；补一行「2026-12-14 真实 MySQL 验证轮：本次修复的 P1/P2/P3 状态见下」。
- P1-1（失败仍 `ok:true`）→ **已修（补强）**：`irreversible` 改为按执行顺序判定，失败点之后的 DDL/COMMIT 也计入。
- P1-3（DDL 隐式提交）→ 从「已修（标注）」改为「已修」并注明残余是 `SET autocommit`（M1）。
- P1-5（key 校验）→ 补一句「另加 MySQL 单条写 500 行上限，复用 `MULTI_ROW_AFFECTED`」。
- P2 表逐条：P2-1 `database` 已修、P2-2 取消已修、P2-3 单语句已修（多语句部分修）、P2-4 已修、P2-5 已修（破坏性见 B1）、P2-6 已修、P2-8 已修、P2-9 已修、P2-10 已修、P2-11 已修、P2-12 已修、P2-13 已修、P2-15 已修、P2-16 已修。
- P3 表：P3-1 已修、P3-2 **部分修**（上限提高，仍无截断标志）、P3-3 **部分修**（服务层兜底，适配器无 signal）、P3-4 已修、P3-5 已修、P3-6 **部分修**（`errorsTruncated` 未到 UI，M2）、P3-7 **未修**。

### 其它

- `test/live/adapters.live.test.mjs:53`：`assert.equal(result[0].rows[0][0], 1)` 在 `bigNumberStrings: true` 下必然红，应改 `String(...)`/`Number(...)` 比较（P3-7）。
- `test/mysql-live-fixes.test.mjs:6`：注释里的 `/private/tmp/fix-driver/live-check.mjs` 是环境专属路径，建议把脚本收进仓库 `test/live/` 或改为描述性引用。

---

## 7. 附：本次落地的证据

```bash
# 新旧对跑（旧实现从 808a6c0 导出，新测试原样拷入）
cd /private/tmp/review/quality/oldrepo/dsh-database-workbench
node --test --test-timeout=8000 test/{approval-lexical-fixes,conn-fixes,service-envelope-io,mysql-live-fixes}.test.mjs

# 分类差分（79 条 SQL × 3 方言，只有 20 处差异，逐条对应审计缺陷）
node /private/tmp/review/quality/classify.mjs /private/tmp/review/quality/oldrepo/dsh-database-workbench > old.json
node /private/tmp/review/quality/classify.mjs /Users/lz/dsh-plugins/dsh-database-workbench         > new.json

# 脱敏 / 值转换差分
node /private/tmp/review/quality/mask.mjs <root>   # 27 例，3 例差异 = P1-3
node /private/tmp/review/quality/coerce.mjs <root> # 0x<hex> / JSON 标量两处差异 = P2-11/P2-12
node /private/tmp/review/quality/probe.mjs         # M1（SET autocommit）与 DEFINER 触发器切分
```
