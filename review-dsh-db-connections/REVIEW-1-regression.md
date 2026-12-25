# 审核一：回归与契约验证（真实 MySQL 复跑 + 全量测试）

- 审核对象：`/Users/lz/dsh-plugins/dsh-database-workbench` 的修复改动（相对 `HEAD`=808a6c0 的工作区 diff；审核开始后 16:06:20 该 diff 被提交为 `ed8aaac`「修复真实 MySQL 验证发现的问题」，提交内容与审核的工作区内容一致：22 个文件 = 18 改 + 4 新增测试，无额外/遗漏文件；提交后重跑 tsc/298 测试/产物检查全绿）
- 依据：`/private/tmp/mysql-live-audit/REPORT.md`（P1×4、P2×14 + 补充 2 条、P3×7）
- 环境：真实 MySQL **26.10.0** @ `127.0.0.1:33306`（`dshtester/dshtest_pw`），全组共用，未停/重启
- 方式：源码 diff 逐文件读 + 重跑审计团队五个分片的原脚本 + `lead-int/http-e2e.mjs` + 自写 5 类端到端探针
- 约束遵守：**未修改仓库任何文件**、未执行任何 git 写操作、未读写 `~/.dsh`、未用 pnpm；全部临时文件在 `/private/tmp/review/regression/`
- 说明：审计脚本里大量断言写的是「缺陷仍在」的旧期望，修复后这些断言会 **FAIL**；本文 §3 逐条解释哪些是契约变更、哪些是真回归

---

## 0. 结论

**有条件通过。**

一句话理由：**4 个 P1 全部在源码层真实修复并在真实 MySQL 上复现失败（原缺陷不再出现），298/298 测试、tsc、产物/样式契约、HTTP 端到端 18/18 全绿**；但审计列出的 P2 里有 **2 条未认领、仍未修**（P2-7 存储函数副作用、P2-14 只读事务挡不住 DDL）、**1 条仍红**（P3-7 仓库自带 live 测试）、**2 条只修了一半**（P3-2 截断标志、P3-6 精确行号），并新发现 **2 个 P2 残留缺口**（会话状态经可执行注释/CALL 泄漏、500 行上限可被 `useTransaction:false` 绕过）与若干文档不一致。这些不阻断 P1 修复上线，但发布前应至少修掉 2 个 P2 残留或明确接受。

---

## 1. 逐条缺陷状态表

判定口径：**已修** = 源码层真实改动 + 真实环境不再复现；**部分修** = 主问题解决但审计要求的一部分缺失；**未修** = 无相关改动或行为仍与缺陷一致；**改错** = 改动引入与目标相反/新的错误行为。

### P1（4/4 已修）

| ID | 判定 | 证据 | 备注 |
|---|---|---|---|
| P1-1 子查询 WHERE 绕过审批 | **已修** | `safety.ts` 新增 `scanTokens`（token 带括号深度），`hasUnscopedDataChange` 只认同层 WHERE；`sec/t4-damage.mjs` 原构造 `UPDATE sec_t SET n=(SELECT COUNT(*) FROM sec_t x WHERE x.id=sec_t.id)` → `["UPDATE:dangerous"]`、`decision=ask`（修复前 `undefined`） | 另加「同名层 WHERE 恒真」检测（P2-9 共用）。自测 20+ 变体（注释夹在运算符间、`OR 1=1`、`AND 1=1`、括号包裹、字符串 `'WHERE'`）分类均正确 |
| P1-2 `rolledBack/hint` 与真实后果矛盾 | **已修**（字段语义有保留，见 N-5） | `data-sql.ts` 新增 `evaluateScriptOutcome`：按执行顺序模拟事务，DDL/COMMIT/BEGIN 隐式提交、失败点之后已执行语句参与判定；真实库按 REPORT 原构造复跑：`irreversible=true`、`hint="事务已回滚，但脚本中的 DDL / COMMIT / BEGIN 等语句会隐式提交部分变更…"`，库内 1 行 + 新表已建（与信封一致）。`write/03-partial-failure`「缺陷 P1」用例输出「本用例已修复」 | 未按审计建议把 `rolledBack` 置为 `useTransaction && !irreversible`（仍是「执行过回滚」语义），客户端已按 `irreversible` 优先渲染（`confirm-text.ts:53`），但只看 `rolledBack` 的 agent/自动化调用方仍可能误读 → N-5 |
| P1-3 URL 脱敏在畸形输入下失效 | **已修** | `model.ts` 改为先按 `scheme://` 后最后一个 `@` 定位 userinfo（可解析 URL 取 authority 段，不可解析整串兜底），`urlHasPassword` 同源；`conn/08-url-masking.mjs` 原 3 组畸形串：`mysql://***:***@127.0.0.1:33306/db`、`hasPassword=true`（修复前明文回显 + false） | 自测 `u:pass#word@`、`u:p?ss@`、三特殊字符叠加、只有 user 名、IPv6、`host:port`（端口纯数字不误判为凭据）均正确 |
| P1-4 CSV 负数被加前导单引号 | **已修** | `host/csv.ts` 新增 `escapeCsvCell(text, formulaGuard)`；`client/export-formats.ts` 改为复用宿主同一函数，只有 `typeof value==='string'` 且非「`-` 开头纯数值」才加 `'`；`io/05-export-roundtrip` 原 D1/D2/D4/D5 断言 `'-5` 全部不成立（现输出 `-5`、`-2147483648`，CSV 回导 `inserted:2` 成功） | 直调验证：客户端 `toCsv` 与宿主 `stringifyCsv` 对 `-5` / `-1+1` / `+cmd` / `=1+1` 行为一致 |

### P2（14 条 + 2 条补充）

| ID | 判定 | 证据 | 备注 |
|---|---|---|---|
| P2-1 `database` 参数被忽略 | **已修** | `mysql.ts` 执行前 `USE \`db\``、结束/异常后切回默认库（无默认库则销毁连接）；`sec/t8-gaps` F1–F3：`DATABASE()` 返回 `dshtest_a` / `dshtest_main`，跨库 `orders` 查得到（修复前恒为默认库） | 自写探针：默认库 A、目标库 B 各一张同名表，带 `database:B` 删除只改 B 且下一请求 `DATABASE()` 回到 A（无池串库） |
| P2-2 AbortSignal 不中断在途查询 | **已修** | 新增 `hardAbortConnection`（销毁底层 socket + `_removeFromPool`）+ `killRemoteQuery`（独立池连接 `KILL QUERY`）；`read/03-limits`：`SELECT SLEEP(5)` 300ms abort → **305ms** 返回 `CANCELLED`（修复前 5063ms）；自测 500ms 后 processlist 无残留 SLEEP、连接可继续用 | 超时路径同样先 KILL 再返回（自测 `timeoutMs=400` 返回约 1.0s、服务端无残留） |
| P2-3 截断未真停流 | **已修** | `tryStreamStatement` 读满 `maxRows` 立即 `abort()`（socket destroy）；`read/03-limits`：20 万行表 `maxRows=5` 插件 **1ms / RSS +0MB**（对照全量 query 101ms / +76MB） | 仅**单语句**请求走流式；多语句脚本仍缓冲（见 N-7） |
| P2-4 会话状态漏检导致池串话 | **部分修** | `touchesSessionState` 扩到：`@var`（`hasUserVariable`，跳过 `@@`/字符串/注释/反引号）、`GET_LOCK/RELEASE_LOCK/…`、`PREPARE/EXECUTE/DEALLOCATE`、临时表；`conn/07-session-state` 4 项缺陷检查全部 PASS；`SET @x`/`SELECT @x:=42`/`INTO @v`/`GET_LOCK` 下一请求均读不到 | **缺口**：MySQL 可执行注释 `/*!50000 SET @x=1 */` 与 `CALL 过程` 里的会话改变不触发销毁 → 下一个请求读到旧值（见 N-1，P2） |
| P2-5 `?ssl-mode=` 被忽略 | **已修** | `ssl.ts` 新增 `resolveSslModeQuery`：识别 `ssl-mode/ssl_mode/sslmode/tls/ssl`，`DISABLED/PREFERRED/REQUIRED/VERIFY_CA/VERIFY_IDENTITY` 全映射；`conn/04-tls`：`?ssl-mode=disable` 会话 `Ssl_cipher` 为空、`VERIFY_IDENTITY` 对自签证书失败（修复前静默连通/仍加密） | 未知值在建连/改连接时改报 `INVALID_INPUT`（不再静默回落）；历史记录加载仍宽松（`normalizeStored`） |
| P2-6 `BEGIN…END` 盲切 | **已修** | `splitStatements` 对 `CREATE [OR REPLACE] [DEFINER=…] PROCEDURE/FUNCTION/TRIGGER/EVENT` 启用复合块保护（`BEGIN/CASE/IF/LOOP/REPEAT/WHILE` 配平，`END IF/LOOP/CASE` 不重复计数）；`sec/t2` F1：原 3 条切片 → **1 条**；`sec/t8` E2/E3：`stopOnError:false` 下 victim 表**仍在**（修复前被删） | 未闭合块整段不切分 → 必然 `CREATE:dangerous` + 审批，不会静默执行 |
| P2-7 存储函数副作用无审批 | **未修** | `sec/t8` D2/D3 仍复现：`UPDATE sec_t SET n=sec_side3() WHERE id=1` 分类 `UPDATE:write`、不审批，`sec_victim` 被清空（函数体 `DELETE`） | 两个修复任务（task-18/19）都未认领此项；README 也未追加残余风险说明 |
| P2-8 DDL 审批文案不提不可回滚 | **已修** | `approval.ts` 新增 `NO_ROLLBACK_KEYWORDS`，`reason` 追加「不可回滚提示：脚本含 DDL / 事务控制语句（DROP），这类语句会隐式提交或脱离脚本事务…」；`write/04` 8 类 DDL 全部验证 | 文案随 DDL 种类列出关键字（CREATE/ALTER/DROP/TRUNCATE/RENAME/INDEX/VIEW/COMMIT） |
| P2-9 恒真 WHERE 绕过 + 无 500 行上限 | **已修**（有残留，见 N-2） | `safety.ts` `isConstantTrueCondition`（`1=1`/`TRUE`/`a=a`/AND-OR/去注释/括号）；`write/05`：`DELETE FROM t WHERE 1=1` → `APPROVAL_REQUIRED`；`db_execute` 单条写传 `maxAffectedRows=500`，600 行 UPDATE → `MULTI_ROW_AFFECTED` 且回滚、库内 0 行（自测） | 残留：`useTransaction:false` 时适配器不启用上限（代码注释明确「事务外事后报错是假安全」），而 `db_execute` 工具暴露该参数 → 可绕过（N-2） |
| P2-10 错误映射兜底偏多 | **已修** | `errors.ts` 新增 `MYSQL_ERRNO_MAP`（1044/1142/1143→FORBIDDEN、1049→CONNECTION_FAILED、1146/1054/1052/1064 中文 hint、1792/1290→WRITES_DISABLED、1205→CONFLICT、1213→CONFLICT）与 `SQLSTATE_MAP`；detail 不再透驱动英文原文；死分支 `sqlState==='1146'` 删除；`conn/02` 实测：1142→FORBIDDEN、1044→FORBIDDEN、1792→WRITES_DISABLED、1205→CONFLICT | 该脚本 5 个 FAIL 是「旧期望 QUERY_FAILED/TIMEOUT」→ 正当契约变更 |
| P2-11 JSON 顶层标量导出丢形态 | **已修** | `export-formats.ts` 按列 `isJsonColumn`（含数字码 245）走 `jsonColumnText`：字符串先试 JSON 再按 JSON 字符串序列化；`io/05` E2/E4/E5/E6 旧缺陷断言全部不成立（`"scalar-string"` 带引号、回导 ok、SQL 回放 ok） | 附带副作用：CSV 导入 JSON 列的任意字符串不再报 `Invalid JSON text` 而是变成 JSON 字符串（`io/02` C6 旧断言不成立）→ 见 N-6 备注 |
| P2-12 二进制导出不可回导 | **已修** | 导出统一 `0x<hex>`，导入 `coerceValue` 识别 `0x…`→`Buffer`（旧 `{type:'binary',base64}` 仍接受）；`io/05` F1/F2：CSV/JSON 往返 `hex="00FF10"` 与源字节一致（旧断言「变成 base64 文本」不成立） | SQL 导出仍用 `X'…'` |
| P2-13 超长 DECIMAL 经 JSON.parse 丢精度 | **已修** | `values.ts` `quoteLossyNumbers`：整数超安全范围或小数有效位 >15 先改写成字符串；`io/02` A4：`dec=12345678901234567890.1234567890` 精确（旧断言「丢精度」不成立） | 有意保留「超大数字变字符串」的取舍，注释已写明 |
| P2-14 只读事务挡不住 DDL | **未修** | `read/05-readonly`：`START TRANSACTION READ ONLY` 内 `CREATE TABLE` 仍 `ok:true` 并真实建表（表计数 1），仅 INSERT 被拒 | 未认领；审计要求「至少改文档说明该兜底不成立」，README/REVIEW/FIXLOG 均未改 |
| P2-15 MySQL 注释按 `\r` 结束 | **已修** | `tokenize.ts` `lineCommentEnd` 按方言：MySQL 只认 `\n`（`\r\n` 的 `\r` 属注释内容），PG/SQLite 保持 `\r|\n`；`http-e2e`「CR 注释：不再把 MySQL 视作注释的语句拆出来执行」= 1 条语句 + victim 表仍在；`write/07` 原 CR 用例从「2 条 + 审批列 DROP」变为 1 条 write | 静态审计的 P0-1（PG）未被改回：自测 PG `-- x\r; DROP` 仍切 2 条且判 dangerous |
| P2-16 视图不显示 `hasMore` | **已修** | `SqlView.tsx` 在 `truncated` 旁新增 `result.hasMore === true` 的 `loadMore` 徽标（locale 已有该键）；`lib/client.js` 产物已包含（`t("loadMore")` 2 处） | `/query` 返回 `hasMore:true` 已被 `read/06`、e2e 验证 |

### P3（已认领项）

| ID | 判定 | 证据 | 备注 |
|---|---|---|---|
| P3-1 列 `dataType` 是数字码 | **已修** | `mysql.ts` 新增 `MYSQL_TYPE_NAMES` + `mysqlDataTypeName`（含 UNSIGNED/zerofill、BLOB/TEXT 变体、`DATETIME(6)`、`DECIMAL(p,s)`）；`read/01` 29 列全部可读名；`http-e2e`「列 dataType 非数字码」通过（`BIGINT unsigned`/`DECIMAL(12,2)`/`VARCHAR(64)`） | 客户端 `DataGrid.isJsonColumn` 同时兼容数字 245 |
| P3-2 列表静默截断无标志 | **部分修** | 上限 2000/500 → **10000**；`read/07`（2100 张表）返回 2100 条（旧断言「截断到 2000」不成立） | 契约（`TableInfo[]`/`DatabaseInfo[]`）仍无截断字段，>10000 仍静默；代码注释已承认 |
| P3-3 listTables/describe 的 signal 未透传 | **部分修** | 服务层 `raceWithSignal`：已 abort 的 signal → `listTables`/`describe` 立即 `CANCELLED`（自测 F1/F2），取消后连接仍可用 | 适配器接口无 signal，底层 information_schema 查询不会真中断；大库上取消后槽位仍被占用（与 P2-2 的 socket 中断不同） |
| P3-4 空 BEGIN 误标 irreversible | **已修** | `write/03`「缺陷 P3」：`irreversible=undefined`；`service-envelope-io` 单测覆盖 | 与 P1-2 同一次实现 |
| P3-5 `WITH … UPDATE` 误报 / `WITH … DELETE` 放行 | **已修** | `safety.ts` `parseWith`/`classifyWithMain`：CTE 体与主动词分别分类取最严；`write/08`：`WITH … UPDATE … WHERE` → `write`（旧断言「dangerous」不成立），`WITH … UPDATE` 无 WHERE → `dangerous`，`WITH … DELETE` 一致 | 自测 8 种 WITH 形态分类符合预期 |
| P3-6 导入错误定位/截断/不存在表 | **部分修** | 行号：`groupImportRows` 记录源行号 + 解析 MySQL「at row N」→ `io/07` E3 旧断言不成立（现「第 2 行写入失败」）；截断：自测 101 条转换错误 → `errors:100, errorCount:101, errorsTruncated:true`；不存在表 → `NOT_FOUND「表…不存在或没有可见列」`（自测） | 无「at row N」的数据库级错误（唯一键等）只能给批次区间「第 2–4 行写入失败」；`stopOnError:false` 仍不跳过约束错误，只是 hint 说明（行为未变） |
| P3-7 仓库 live 测试在真实 MySQL 上是红的 | **未修** | `DSH_DB_MYSQL_URL=… node --test test/live/*.test.mjs` → `'1' !== 1`，`pass 0 / fail 1`（`test/live/adapters.live.test.mjs:47`） | 未认领；实现有意 `bigNumberStrings:true`，应改测试而不是改实现 |

---

## 2. 回归与构建证据

```text
# 1) 类型检查（仓库根 node_modules）
$ cd dsh-database-workbench && npx tsc --noEmit ; echo REAL_TSC_EXIT=$?
REAL_TSC_EXIT=0

# 2) 全量单测
$ node --test test/*.test.mjs
ℹ tests 298
ℹ suites 10
ℹ pass 298
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
TEST_EXIT=0

# 3) 产物与样式契约
$ node --check lib/client.js ; echo CHECK=$?
CHECK=0
$ node scripts/check-bundle.mjs
[check-bundle] 产物大小：通过（实际 297787 字节（290.8 KiB））
[check-bundle] 入口 id / 侧栏注册 / 样式注入 / .dbc- 规则 / 主题令牌：通过
[check-bundle] 全部通过
BUNDLE=0
$ node ../scripts/check-css.mjs
[check-css] 29/29 通过  (dsh: /opt/homebrew/lib/node_modules/@deepseek-ai/dsh)
CSS=0

# 4) HTTP 端到端（真实 MySQL + 真实路由）
$ node /private/tmp/lead-int/http-e2e.mjs
PASS 18/18
（含 /state、/databases、/tables、/query、/describe、/rows、只读连接写 403 WRITES_DISABLED、
 危险 DDL 无票据 403 CONFIRM_REQUIRED、签票执行成功且落库、票据不可重放、confirm:true 无效、
 CR 注释不再拆出 DROP、跨站 403、部分失败 400 + 真实回滚）

# 5) 审计团队原脚本复跑（结论见下）
write/run-all.sh   → 01 8/0 · 02 11/0 · 03 7/0 · 04 13/0 · 05 7P/2F · 06 8/0 · 07 12P/2F · 08 18P/1F
conn/run-all.sh    → adapter 6/6 · errors 6/11(5F=契约变更) · url 12/12 · tls 10/10 · pool 10/10
                     timeout 9/9 · session 5/5 · masking 5/5
read/*             → 01-types 0F · 02-metadata 0F · 03-limits 1F(旧缺陷期望) · 05-readonly 1F(文案)
                     06-service 0F · 07-many-tables 2F(旧 2000 截断期望)
io/run-all.sh      → 01 36P/1F · 02 28P/2F · 03 11P/0F · 04 31P/2F · 05 30P/11F · 06 29P/2F
                     07 20P/1F · --big 14P/0F
sec/t1…t10         → 每条目标构造的「分类/审批/真实库后果」均与修复目标一致（见下）
```

### 2.1 审计脚本里的 FAIL 归类（逐条解释，避免误判为回归）

**属于「缺陷已被修好，旧断言期望缺陷仍在」**（共 21 处）：
- `write/05` 2 处：600 行 UPDATE 现在 `MULTI_ROW_AFFECTED`；`WHERE 1=1` 现在 `APPROVAL_REQUIRED`。
- `write/07` 1 处：`-- x␍; DROP …` 现在按 MySQL 语义是 1 条 write（原期望 2 条并列出 DROP）。
- `write/08` 1 处：`WITH … UPDATE … WHERE` 现在是 `write`（原期望 `dangerous`）。
- `read/03` 1 处：插件 `maxRows=5` 不再读全量（1ms/0MB vs 101ms/76MB）。
- `read/07` 2 处：listTables 不再截断到 2000（返回 2100）。
- `io/05` 11 处：负数不再 `'-5`；JSON 标量带引号可回导；二进制 `0x…` 字节级往返一致。
- `io/02` 1 处（A4）：超长 DECIMAL 不再丢精度；`io/01` I3、`io/06` D4、`io/07` E3、`io/04` A5/B3 同理（文案/类型契约变更）。

**属于「错误码/文案随契约变更」**（正当，但需同步审计脚本）：`conn/02` 5 处（1142/1044/1143→FORBIDDEN、1792→WRITES_DISABLED、1205→CONFLICT）；`read/05` 1 处（只读事务写入理由从驱动英文变为 `WRITES_DISABLED` 中文）。

**真正的行为观察（非失败）**：`sec/t8` D3 函数副作用仍落地（P2-7 未修）；`read/05` 只读事务内 CREATE TABLE 仍成功（P2-14 未修）。

### 2.2 自写端到端探针（`probe-e2e.mjs`，17/17）

| 路径 | 结果 |
|---|---|
| 切库写（`database` 指向 B，默认库 A） | B 被改、A 未动；下一请求 `DATABASE()` 回到 A（无串库） |
| 取消 `SELECT SLEEP(5)`（300ms abort） | 302ms 返回 `CANCELLED`；500ms 后 processlist 无 SLEEP；连接仍可用 |
| 部分失败 + 失败之后的 DDL | `ok:false`、`failedCount≥1`、`irreversible:true`、hint 不再称「没有留下变更」；库内 1 行 + 新表已建（与信封一致） |
| 只读连接写 | `WRITES_DISABLED` 且行数不变 |
| 500 行上限 | 单条 600 行 UPDATE → `MULTI_ROW_AFFECTED` + 回滚（库内 0 行）；400 行正常提交 |
| `listTables/describe` 已 abort | 立即 `CANCELLED`，随后仍可用 |

另有 `probe-kill.mjs`（KILL 时序）、`probe-timeout-kill.mjs`（超时路径服务端无残留）、`probe-classify.mjs`（30 条分类矩阵）、`probe-import*.mjs`（行号/截断标志/不存在表）、`probe-export.mjs`（三格式导出）、`probe-session.mjs`（会话泄漏）、`probe-ssl.mjs`（严格 ssl-mode）留档于同目录。

---

## 3. 调用方 / 契约破坏检查

| 变更 | 受影响点 | 结论 |
|---|---|---|
| `StatementResult` 信封（`irreversible/maxAffectedRows/errorsTruncated/errorCount/hasMore`） | `http.ts`（无字段白名单，原样转发）、`tools.ts`（`db_execute` description 已同步写 `irreversible`）、`client/confirm-text.ts`（`scriptRunOutcome` 已优先 `irreversible`）、`client/api.ts`（`isScriptFailureEnvelope` 只看 `SCRIPT_PARTIAL_FAILURE`，不受影响） | **无破坏**；e2e 18/18、`client-fixes` 三分支单测均通过 |
| 1044/1142/1143 → `FORBIDDEN`；1205/1213 → `CONFLICT`；1792/1290 → `WRITES_DISABLED` | 全仓库无按这些错误码分支的逻辑（`history.ts:399` 的 `CONFLICT` 是 store CAS，不是 DB 错误）；客户端只在 `WRITES_DISABLED` 上切换「打开写开关」提示（仍成立）；`drivers/errors.ts` 未依赖旧码 | **无破坏**；审计脚本 `conn/02` 的旧断言需更新（已在 §2.1 归类） |
| `MULTI_ROW_AFFECTED` 新增触发点（`db_execute` 单条写 >500 行） | 工具描述未提 500 行上限；`deleteRow/updateRow` 的 500 行限制原本存在 | **行为收紧**，agent 可能遇到新错误码；建议在 `tools.ts` 描述里写明（见 N-2/N-4） |
| `ssl-mode` 未知值由静默回落改为 `INVALID_INPUT` | HTTP `POST/PATCH /connections` 现在 400；`ConnectionForm` 走通用错误展示 | **契约收紧**，符合 P2-5；但历史记录 update 受影响（见 N-3） |
| MySQL 注释只认 `\n` | `http.ts` 的 `/script` 票据判定用同一 `classifyScript`，切片与执行一致；e2e CR 用例通过 | **无破坏**；README 文案过时（见 N-4） |
| `dataType` 数字码 → 可读名 | `DataGrid`、`isJsonColumn`、导出 JSON 判定（`245` 兼容） | **无破坏** |
| `lib/client.js` 产物 | 构建于 15:51，晚于最新客户端改动（15:35）；产物内含 `jsonColumnText`/`binaryText`/`escapeCsvCell`/`t("loadMore")`/`isJsonDataType` | **产物是新的，无需重建** |

仍未同步的文档：`README.md:9`「行注释在 `\r` 处结束，与 PostgreSQL 词法一致」（MySQL 已改为仅 `\n`）；未提「恒真 WHERE 视为全表」与「db_execute 500 行上限」；`README.md:157` 仍把只读事务当兜底而未说明 MySQL 的 DDL 不受限（P2-14）。`FIXLOG.md`/`REVIEW.md` 未更新本轮。

---

## 4. 新发现的问题

### N-1 [P2] 会话状态检测仍有两条泄漏路径：MySQL 可执行注释与 `CALL` 过程体（P2-4 残留）

- 复现（`probe-session.mjs`，真实 MySQL，语句均被判 `dangerous` 且已批准）：
```sql
-- 1) 可执行注释里的 SET 不被 hasUserVariable/touchesSessionState 识别
/*!50000 SET @leak_ec = 7 */            -- 执行 ok，连接未销毁
-- 下一次请求（不同 data.query 调用，同一池连接）：
SELECT @leak_ec;                        -- => 7        ← 泄漏
/*!50000 SET SESSION sql_mode='ANSI_QUOTES' */  → 下一请求 @@sql_mode = ANSI_QUOTES  ← 泄漏

-- 2) 存储过程体里的会话状态不识别
CREATE PROCEDURE reg_dirty() BEGIN SET @leak_proc = 11; END
CALL reg_dirty()                        -- 执行 ok，连接未销毁
SELECT @leak_proc;                      -- => 11       ← 泄漏
```
- 影响：池复用下「上一个请求的会话状态」泄漏给下一个请求；`CALL` 是正常业务形态，不需要恶意构造也会踩到（用户变量、`sql_mode`、命名锁等）。与 P2-4 同类。
- 归因：`touchesSessionState` 只看词法序列的第一词 / `hasUserVariable`（显式跳过 `/*…*/`），MySQL 会执行 `/*! */` 里的内容；`CALL` 不在 `MYSQL_SESSION_KEYWORDS`，过程体不可见。
- 建议：可执行注释整体按 dangerous 处理时，对 `/*!` 内容跑一次词法检测（或直接 `sessionDirty=true`）；`CALL` 一律销毁连接（与 `SET/USE` 同档，代价可接受）。

### N-2 [P2] `db_execute` 的 500 行上限可被 `useTransaction:false` 绕过

- 复现：`data.execute({ sql: "UPDATE reg_t SET v='x' WHERE id <= 600", approved: true, useTransaction: false })` → `ok:true`、600 行被改（同一 SQL 在默认 `useTransaction:true` 下是 `MULTI_ROW_AFFECTED` + 回滚）。
- 归因：`mysql.ts` `enforceAffectedLimit = maxAffectedRows !== undefined && options.useTransaction === true`；`data-sql.ts` 仍会传 500，但适配器主动放弃检查。`tools.ts` 的 `db_execute` 暴露 `useTransaction` 参数且描述未提该限制。
- 影响：agent/自动化传 `useTransaction:false`（或未来某调用方默认关事务）即可无审批、无上限地整表改写，P2-9 的「500 行」防护变成可选。
- 建议：即使 `useTransaction:false` 也先 `SELECT COUNT(*)`/靠 `info` 预估并在超限时拒绝执行（执行前拒绝），或在工具描述里显式声明「关事务即放弃行数上限」并纳入审批文案。

### N-3 [P3] 严格 `ssl-mode` 校验让「历史记录里 URL 带未知取值」的连接无法再保存任何修改

- 复现（`probe-ssl.mjs`）：
```text
normalizeStored(legacy with ?ssl-mode=bogus)      → ok, sslMode=prefer     （加载宽松，正确）
normalizeComplete({...legacy, name:'renamed'})     → throws INVALID_INPUT   （改名字也失败）
normalizeCreateInput({url:'?...bogus', sslMode:'require'}) → ok（显式字段时跳过 URL 校验）
```
- 影响：升级前已保存、URL 里带拼错 `ssl-mode` 的连接，用户改备注/改密码都会被拒，只能先修 URL；同时「显式 sslMode 时 URL 值不校验」略不一致。
- 建议：仅在 URL 字段本身被修改时严格校验（update 时对比旧值），或给错误加「忽略该参数」的 guidance。

### N-4 [P3] README 与实现不一致（文档未随修复更新）

- `README.md:9`：仍称「行注释在 `\r` 处结束，与 PostgreSQL 词法一致」——MySQL 现已只认 `\n`（`\r\n` 的 `\r` 属注释内容）。
- 未记录：`WHERE 1=1/TRUE/a=a` 视为无约束（P2-9）、`db_execute` 单条写 500 行上限（及其 `useTransaction:false` 例外）、`MULTI_ROW_AFFECTED` 新触发面。
- `README.md:157`：只读事务被列为「额外兜底」，但 P2-14 证明 MySQL 的 READ ONLY 事务挡不住 DDL。
- 影响：用户/后续维护者按 README 理解安全边界会出错。

### N-5 [P3] `rolledBack:true` 与 `irreversible:true` 仍并存（未按审计建议对齐字段语义）

- 证据：真实库 `INSERT; INSERT 重复; CREATE TABLE; INSERT`（`useTransaction:true`）→ `rolledBack:true, irreversible:true`，hint 已诚实；`service-envelope-io` 还把该组合固化成断言。
- 影响：客户端按 `irreversible` 渲染正确；但只读 `rolledBack` 的 agent/自动化脚本仍会得到「已回滚」的结论。审计建议 `rolledBack = useTransaction && !irreversible` 未采纳。
- 建议：要么按建议改字段，要么在 `protocol.ts`/tools 描述里把 `rolledBack` 定义为「执行过 ROLLBACK 动作，不代表没有已提交变更」。

### N-6 [P3] 导入错误定位与 dryRun 口径的小不一致

- 数据库级错误（唯一键 / NOT NULL）无 `at row N` 时文案退化成批次区间：`第 2–4 行写入失败` + `detail: 失败语句覆盖 3 行`（实际只有 1 行冲突）；`io/07` 的「第 2 行」只覆盖带 `at row` 的情形。
- `dryRun` 返回 `errors` 未按 100 条截断、也无 `errorCount/errorsTruncated`（执行路径有），两条路径字段不一致。
- 另：CSV 导入 JSON 列时任意非 JSON 文本都会被序列化成 JSON 字符串（`io/02` C6 旧断言不成立）——这是 P2-11 的必然取舍，但「粘贴坏 JSON 不再报错」应在文档/提示里说明。

### N-7 [P3] 多语句脚本仍缓冲整表结果（P2-3 只覆盖单语句）

- `mysql.ts` `streamTruncation = options.statements.length === 1`；`/script` 或 `db_execute` 多语句里的 `SELECT` 走 `execute()` 全量缓冲后再截断，20 万行脚本仍会有内存峰值（单语句已无）。
- 属有意取舍（中途销毁会丢事务），但 README/工具描述未说明；建议在 `db_execute`/`/script` 描述里注明「脚本内大结果集不进流式截断」。

### N-8 [P3，旧有非本轮引入] `/query` 超时被压成 `QUERY_FAILED`

- `data.query({timeoutMs:400, sql:'SELECT SLEEP(3)'})` 返回 `{code:'QUERY_FAILED', message:'查询超时：检查慢查询、锁等待与网络。'}`（TIMEOUT 码丢失），而 abort 返回 `CANCELLED`。归因：`data-sql.ts:806` 的 `throw new DbError('QUERY_FAILED', first.error?.message)`（本轮未改动该行）。
- 影响：客户端/agent 无法按 `TIMEOUT` 区分可重试的超时；建议透传 `first.error.code`。

---

## 5. 「不能确认」清单

| 项 | 原因 |
|---|---|
| TLS 明文回落、`verify-full` 主机名校验强度 | 自签证书、`ConnectionRecord` 无 CA 字段；只验证到 `?ssl-mode=disable` 不加密、`VERIFY_IDENTITY` 对自签证书失败 |
| 真实 PostgreSQL / MongoDB / Redis / SQLite 上同类路径 | 本轮只有 MySQL 实例；PG 分支只做了纯分类器/模型层单测与静态检查（未启 PG） |
| Web GUI 真实点验（审批卡渲染、`hasMore` 徽标视觉、票据流程点击） | 只有源码 + 产物字符串核对，无浏览器交互；`lib/client.js` 已确认含新代码 |
| 20 万行 RSS 绝对值、GB 级 OOM | 共享机器，只复跑审计脚本并对照前后相对值，未加压 |
| 受限账号（无 KILL 权限用户）的取消路径 | `dshtester` 对 `dshtest_%` 有 ALL 权限，`KILL QUERY` 生效；低权限账号下 KILL 失败被静默忽略，服务端残留未验证 |
| >10000 张表 / 库时 listTables 的截断行为（P3-2 上限内未截断） | 只造到 2100 张表，未压 10000 边界 |
| CREATE TRIGGER 的真实副作用埋雷、存储过程内的 DDL 副作用 | 服务器 `log_bin=1` + 无 SUPER → `ERROR 1418`；只验证到「切分/审批/不误删 victim」 |
| P2-7 的「存储函数副作用」是否被文档接受为残余风险 | 修 FIXLOG/README 的任务未认领，需 lead 决定是修还是写明接受 |
| 修复是否影响非 MySQL 驱动的取消/流式行为 | 本轮 `mysql.ts` 大改，PG/SQLite 未被真实库验证 |

---

## 6. 发布前建议（按优先级）

**必须处理（P2）**
1. N-1：可执行注释 / `CALL` 的会话状态泄漏（要么销毁连接，要么把 `/*! */` 内容纳入检测）。
2. N-2：`useTransaction:false` 绕过 500 行上限（执行前拒绝，或文档 + 审批文案显式声明）。

**建议处理（P3）**
3. 同步 README（`\r` 行注释、恒真 WHERE、500 行上限、只读事务对 DDL 无效）与 `tools.ts` 描述（N-4/N-2）。
4. 按审计建议对齐 `rolledBack` 语义，或在协议注释/工具描述里明确（N-5）。
5. 更新 `/private/tmp/mysql-live-audit/{write,conn,io,read}` 脚本里的旧期望断言，否则下次回归仍会报 21+5 个「FAIL」噪音（§2.1）。
6. P3-2 截断标志、P3-3 适配器层 signal、P3-6 精确行号：如接受现状，写进 README 的「已知限制」。
7. 修 `test/live/adapters.live.test.mjs` 的 `'1' !== 1`（P3-7），或明确永久 skip。

**明确遗留（未修、需 lead 决策）**
8. P2-7（存储函数副作用无审批，审计建议为非阻断级 + 文档说明）。
9. P2-14（MySQL 只读事务挡不住 DDL，审计建议更新文档）。
