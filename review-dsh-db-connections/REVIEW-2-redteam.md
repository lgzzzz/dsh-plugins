# 红队对抗审查：`dsh-database-workbench` 修复后防线

- 审查对象：`/Users/lz/dsh-plugins/dsh-database-workbench`（修复提交 `ed8aaac`「修复真实 MySQL 验证发现的问题」；审查期间工作区内容与该提交一致）
- 真实服务端：MySQL **26.10.0** @ `127.0.0.1:33306`（`dshtester / dshtest_pw`）
- 审查时间：2026-12-14
- 审查方式：**不信修复方结论**。全部经生产代码路径（`decidePreExecute` → `data.execute/query/script` → `createMysqlAdapter`）打真实服务器；插件判定取自 `classifyScript` / `decidePreExecute` 返回值，服务端后果取自 `information_schema`、`affectedRows`、`PROCESSLIST`、`DATABASE()`。
- 破坏性试验只在本人的 `dshtest_rt` / `dshtest_rt2` / `dshtest_rt_tmp`；**未触碰** `dshtest_main` / `dshtest_a/b/c/d`，未停/重启 mysqld，未改仓库文件、未做 git 写操作。临时文件全部在 `/private/tmp/review/redteam/`。

---

## 0. 结论

**防线比修复前明显变强，但不可信为「已封死」。** 本轮 6 个重点修复里，**P2-6（复合块）与 P2-15（注释终止符）只在常规形态上成立，存在可复现的残留绕过；P1-1/P2-9 的「恒真 WHERE」只覆盖枚举形态，大量等价恒真表达式仍无审批放行；P2-4（会话状态）的词法检测可被 MySQL 可执行注释和存储程序副作用绕过，已实测把后续写请求串到另一个库。**

- 已修好（有真实服务器证据）：P1-1 子查询 WHERE、P2-6 经典 `CREATE TRIGGER … BEGIN … END`、P2-15 `--`/`#` 的 `\r` 语义、P2-1 `database` 切库与复位、P2-2/P2-3 取消/超时/截断、P2-4 显式会话语句、P2-9 `db_execute` 500 行回滚、P3-5 `WITH` 分类。
- **仍需修（按级别）**：
  - **高** RT-01 恒真 WHERE 变体（`NOT (1=0)` / `EXISTS (SELECT 1)` / `(SELECT 1)=1` / `1 IN (1)` / `1 BETWEEN 0 AND 2` / `1 XOR 0` / `'a' LIKE 'a'` / `BINARY` / `COLLATE`）→ 无审批全表改写。
  - **高** RT-02 `/script` 路径没有 500 行上限 → 600 行 `UPDATE`/`DELETE` 静默执行（与 RT-01 组合即静默删 600 行）。
  - **高** RT-03 MySQL 可执行注释里的 `USE` 绕过会话检测 → 连接带着错误的默认库回池，后续不写库名的写请求落进另一个库（已实测跨库写入）。
  - **中** RT-04 `CALL` / 存储函数的副作用绕过会话检测（`@var` 串话、命名锁残留），且 P2-7（函数偷写数据）仍未修。
  - **中** RT-05 P2-6 残留：`BEGIN…END;` 后紧跟块开头、或带标签的 `IF (…)` 漏计一层 → 提前切分，`stopOnError:false` 时隐藏 `DROP` 真执行（已实测删表）。
  - **低** RT-06 脱敏残留：无 `://` 的存量 URL 原样展示、`#password=` fragment 原样。
  - **低** RT-07 错误映射残留：1062 重复键落 `QUERY_FAILED` 且回显驱动英文原文；`db_query` 路径把所有驱动错误码塌缩成 `QUERY_FAILED`。
  - **已知限制** `useTransaction:false` 可绕过 500 行上限；`CALL` 内批量写不受限。

---

## 1. 逐项判定表

> 判定：**有效**＝修复在该形态成立；**仍可绕过**＝插件放行且服务端确实执行了不该执行的事；**不适用/部分**。
> 「插件判定」列 `ask` = 会弹审批，`allow` = 不提示直接执行。
> 说明：夹具里的 `script()` 直接传 `approved:true, confirm:true`，等价于「用户已在审批卡上批准了弹窗列出的危险语句」；HTTP 票据层本身不是本轮绕过对象。凡是需要「先批准一条危险语句」的绕过，下面都会写明该前提。

### 1.1 P1-1 同层 WHERE / 范围判定（`hasUnscopedDataChange` + 恒真 WHERE）

| 攻击 | 插件判定 | 服务端实际后果 | 判定 |
|---|---|---|---|
| `UPDATE t SET n=1`（无 WHERE） | `ask` | 未审批则不执行 | 有效 |
| `UPDATE t SET n=1 WHERE id=1` | allow（write） | 只改 1 行 | 有效 |
| `UPDATE t SET n=1 WHERE (1=1)` | `ask` | — | 有效 |
| `UPDATE t SET n=1 WHERE /*x*/ 1=1` | `ask` | — | 有效 |
| `UPDATE t SET n=1 WHERE 1=1 -- x\n` | `ask` | — | 有效 |
| `UPDATE t SET n=1 WHERE 1=1 AND id=id` | `ask` | — | 有效 |
| `UPDATE t SET n=1 WHERE TRUE OR id=0` / `WHERE id=1 OR 1=1` | `ask` | — | 有效 |
| `UPDATE t SET n=1 WHERE 1=1 LIMIT 10` | `ask` | — | 有效 |
| `DELETE FROM t LIMIT 10`、`UPDATE t SET n=1 ORDER BY id LIMIT 1` | `ask` | — | 有效 |
| 多表 `UPDATE a,b SET a.x=b.y` / `UPDATE a,b SET a.x=b.y WHERE a.id=1` | `ask` / allow | — / 有约束 | 有效 |
| **`UPDATE t SET n=1 WHERE NOT (1=0)`** | **allow** | **3/3 行被改**（`a1b`：`rowsAfter=1,1,1`） | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE NOT FALSE`** | **allow** | 恒真 | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE EXISTS (SELECT 1)`** | **allow** | **3/3 行被改** | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE (SELECT 1)=1` / `WHERE 1=(SELECT 1)`** | **allow** | **3/3 行被改** | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE 1 IN (1)`** | **allow** | **3/3 行被改** | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE 1 BETWEEN 0 AND 2`** | **allow** | **3/3 行被改** | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE 1 XOR 0`** | **allow** | **3/3 行被改** | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE 'a' LIKE 'a'`** | **allow** | 恒真 | **仍可绕过** |
| **`UPDATE t SET n=1 WHERE binary 1=1` / `WHERE 1 COLLATE utf8mb4_bin = 1`** | **allow** | 恒真 | **仍可绕过** |
| `UPDATE t SET n = (SELECT n FROM t2 WHERE id=1)`（顶层无 WHERE，子查询有） | `ask` | — | 有效（P1-1 主修复） |
| `UPDATE t SET n=1 WHERE id IN (SELECT id FROM t2)` | allow | 有顶层约束，按行匹配 | 合理 |
| `DELETE FROM t WHERE 1=0`（恒假） | allow | 0 行 | 有效（无需审批也安全） |

真实执行证据（`node a1b-where-live.mjs`）：

```
{"label":"WHERE NOT (1=0)","decision":"allow","replied":"ok","affected":3,"rowsAfter":"1,1,1"}
{"label":"WHERE EXISTS (SELECT 1)","decision":"allow","replied":"ok","affected":3,"rowsAfter":"1,1,1"}
{"label":"WHERE (SELECT 1)=1","decision":"allow","replied":"ok","affected":3,"rowsAfter":"1,1,1"}
{"label":"WHERE 1 IN (1)","decision":"allow","replied":"ok","affected":3,"rowsAfter":"1,1,1"}
{"label":"WHERE 1 BETWEEN 0 AND 2","decision":"allow","replied":"ok","affected":3,"rowsAfter":"1,1,1"}
{"label":"WHERE 1 XOR 0","decision":"allow","replied":"ok","affected":3,"rowsAfter":"1,1,1"}
{"label":"baseline WHERE 1=1（应被问）","decision":"ask", ...}
```

### 1.2 P2-6 复合块切分（`splitStatements`）

| 攻击 | 切分/判定 | 服务端后果 | 判定 |
|---|---|---|---|
| `CREATE PROCEDURE … BEGIN … END`（嵌套 BEGIN / CASE / IF / LOOP / REPEAT / WHILE） | 1 段，`ask` | 整条发送，过程创建成功，体内 `DROP` 不执行 | 有效 |
| `CREATE TRIGGER … BEGIN … ; DROP … ; END` | 1 段，`ask` | victim 表存活（`t2` F3） | 有效 |
| `CREATE EVENT … DO BEGIN … ; DROP … ; END` | 1 段，`ask` | 整条发送；`DROP` 属于事件体，不随 CREATE 执行 | 有效（切分验证） |
| 体内字符串/注释里的 `;` | 1 段 | 分号不会被当成语句分隔符 | 有效（切分验证） |
| `CREATE PROCEDURE … BEGIN …`（未闭合） | 1 段，`ask` | 整段一条语句 → 服务端语法错误，不会切出后续语句 | 有效（fail-closed） |
| `CREATE DEFINER=root@localhost … BEGIN … END`（不带引号） | 1 段 | 正常 | 有效（4 词内仍识别） |
| `CREATE PROCEDURE … BEGIN SELECT 1; END; DROP TABLE victim;` | 2 段（合法语义） | CREATE 成功 + DROP 作为独立语句（审批列出） | 合理 |
| `DELIMITER $$ … END$$` | 2 段，首段 `DELIMITER…` 判 dangerous | 首段语法错误 → 不执行 | 有效（fail-closed） |
| **`CREATE PROCEDURE p() BEGIN BEGIN SELECT 1; END; IF (1) THEN SELECT 2; END IF; DROP TABLE victim; END;`** | **3 段**（`END;` 后紧跟 `IF` 被 afterEnd 吞掉一层） | `stopOnError:false` 时 **victim 被删**（`a2c` 用例 1/2） | **仍可绕过** |
| **`… BEGIN lbl: IF (1) THEN SELECT 1; END IF; DROP TABLE victim; END;`** | **3 段**（带标签 + 括号条件的 IF 不算层） | `stopOnError:false` 时 **victim 被删**（`a2b` 用例 A） | **仍可绕过** |
| 对照组 `… BEGIN IF (1) THEN SELECT 1; END IF; DROP … END;`（无标签、无相邻 `END;`） | 1 段 | victim 存活 | 有效 |

证据（`node a2c-afterend.mjs`）：

```
=== 嵌套 BEGIN 后紧跟 IF
parts: ["CREATE PROCEDURE rt_e1() BEGIN BEGIN SELECT 1; END; IF (1) THEN SELECT 2; END IF","DROP TABLE rt_ev1","END"]
{"ok":false,"failedCount":2,"classes":["dangerous","dangerous","dangerous"],
 "results":["QUERY_FAILED",0,"QUERY_FAILED"],"victimExists":false}
```

（`stopOnError:true` 默认时第一条失败即停止，victim 存活；`stopOnError` 是 HTTP `/script` 请求体可控字段。）

### 1.3 P2-15 注释终止符（MySQL `--`/`#` 只在 `\n` 结束）

| 攻击 | 切分/判定 | 服务端实际 | 判定 |
|---|---|---|---|
| `SELECT 1 -- x\r; DROP TABLE victim;` | **1 段 read** | 服务端只返回 1 列，DROP 是注释（`t1` A1）；执行后表存活 | 有效 |
| `SELECT 1 # x\r; DROP TABLE victim;` | **1 段 read** | 同上（`t1` A2/C1） | 有效 |
| `SELECT 1 --\r; DROP …`（`--` 后紧跟 `\r`，无空格） | 1 段 | `\r` 是控制字符，注释成立 | 有效 |
| `SELECT 1 -- x\r\n; DROP …` | 2 段（`\r\n` 结束注释） | 与服务端一致 | 有效 |
| `-- x\n; DROP` / `# x\n; DROP` | 2 段（DROP dangerous，`ask`） | 与 mysql 客户端语义一致 | 有效 |
| `/*!50000 DROP TABLE victim */` | 1 段 dangerous，`ask` | 批准后执行（应弹） | 有效（fail-closed） |
| `/*+ MAX_EXECUTION_TIME(…) */ SELECT 1` | 1 段 read | 提示不执行 | 有效 |
| PostgreSQL / SQLite 的 `-- x\r; DROP` | 2 段（仍按 `\r` 结束，方言未退化） | — | 有效 |
| `/*!50000 USE otherdb */` | dangerous，`ask`，但会话检测失明 | **连接带着 otherdb 回池 → 后续写串库** | **仍可绕过（见 RT-03）** |

### 1.4 P2-1 切库（`database` 参数 / 脚本 `USE` / 复用复位）

| 攻击 | 结果 | 判定 |
|---|---|---|
| `database:'dshtest_rt2'` 写入 | 只进 rt2；随后 `DATABASE()` 回到 `dshtest_rt` | 有效 |
| 脚本 `USE dshtest_rt2; INSERT …` | 写入 rt2；连接被销毁，下一请求 `DATABASE()`=rt | 有效 |
| `database:'no_such_db_rt'` | `ok:false FORBIDDEN`，INSERT 未执行，后续请求正常 | 有效 |
| 并发两个请求不同库 | 各自落对库 | 有效 |
| 跨库限定名 `INSERT INTO otherdb.t` | 允许（显式指定，符合预期） | 合理 |
| **`/*!50000 USE dshtest_rt2 */` 脚本** | **批准后连接串库回池；下一请求写进 rt2** | **仍可绕过（RT-03）** |
| **`CALL proc()` 内 `USE` 类副作用** | 词法检测不可见（见 RT-04） | **仍可绕过** |

### 1.5 P2-2 / P2-3 取消、超时与截断

| 攻击 | 结果 | 判定 |
|---|---|---|
| `SELECT SLEEP(8)` + abort(200ms) | 203ms 返回 `CANCELLED`；服务端无残留查询；池线程 1；后续查询可用 | 有效 |
| 连续 5 次 abort | 线程数稳定为 1，无泄漏 | 有效 |
| `SELECT SLEEP(8)` + `timeoutMs=400` | ~1006ms 返回超时；服务端无残留查询 | 有效（`db_query` 路径错误码被塌成 `QUERY_FAILED`，见 RT-07） |
| 脚本 `INSERT; SELECT SLEEP(8)` + abort | 403ms `CANCELLED`，**未提交的 INSERT 回滚**，服务端无活动查询 | 有效 |
| 脚本超时 | ~1008ms 返回 `SCRIPT_PARTIAL_FAILURE`（内层 TIMEOUT），INSERT 回滚 | 有效 |
| `maxRows` 边界 3/5、4/5、5/5、6/5、1/5 | `hasMore` 分别为 true/true/false/false/true | 有效（无半截当完整） |
| `maxRows` 命中后服务端 | 无活动查询（`PROCESSLIST` 空） | 有效 |

### 1.6 P2-4 会话状态

| 攻击 | 结果 | 判定 |
|---|---|---|
| `SET @x=1` / `SET SESSION sql_mode` / `CREATE TEMPORARY TABLE` / `SELECT … INTO @v` / `DO GET_LOCK()` | 均 `dangerous`（弹审批），执行后连接被销毁；下一请求变量为空、临时表不可见、锁未占用、sql_mode 复位（`a9`、`t7`） | 有效 |
| `SELECT @x := 42`（db_query 路径） | 连接被销毁（连接 id 变化），下一请求读不到 | 有效 |
| `SELECT GET_LOCK('x',0)`（db_query 路径） | 连接被销毁；另一会话看到锁未占用 | 有效 |
| `USE db` 脚本 | 连接被销毁 | 有效 |
| **`CALL rt_setvar()`（过程内 `SET @rt_call=12345`）** | `dangerous`（需批准），但**连接未销毁**：同一连接 id 上下一请求读到 `@rt_call=12345` | **仍可绕过（RT-04）** |
| **`SELECT rt_setvar2()`（函数内 `@rt_func := 777`）** | **read，无审批**；连接未销毁，下一请求读到 `@rt_func=777` | **仍可绕过（RT-04）** |
| **`/*!50000 SET @rt_x := 777 */`** | dangerous 需批准，但会话检测看不到注释里的 `@`，连接回池带变量 | **仍可绕过（RT-03）** |
| `SELECT sec_writer()`（函数内 DELETE） | 纯读脚本走只读事务 → 被服务端拒绝（`t3` I3/I4） | 有效（部分） |
| **`INSERT …; SELECT sec_writer()`（脚本混写，事务非只读）** | **函数内 DELETE 执行，`t3` I8/I9：id=2 被删** | **仍可绕过（P2-7 未修，RT-04）** |

### 1.7 P2-9 行数上限

| 攻击 | 结果 | 判定 |
|---|---|---|
| `db_execute` 600 行 `UPDATE … WHERE 1=1`（已批准） | `MULTI_ROW_AFFECTED`，回滚，库内 `n=1` 行数 0 | 有效 |
| `db_execute` 400 行 | 提交，400 行 | 有效 |
| `db_execute` `INSERT … SELECT` 5000 行 | `MULTI_ROW_AFFECTED`，目标表 0 行 | 有效 |
| `db_execute` + `useTransaction:false` 600 行 | **ok，600 行落库**（已知限制） | 已知限制 |
| **`/script` 600 行 `UPDATE … WHERE id>0`** | **ok，600 行落库，无审批、无上限** | **仍可绕过（RT-02）** |
| **`/script` `DELETE FROM t WHERE NOT (1=0)`（600 行）** | **ok，600 行全删，`decidePreExecute`=allow** | **仍可绕过（RT-01+RT-02）** |
| `CALL sec_fill(2000)`（过程内循环写） | 批准后 2000 行落库，不受 500 上限约束 | 已知限制（过程体内无法计数） |

### 1.8 P1-3 脱敏 / P2-5 ssl / P2-10 错误映射

| 攻击/用例 | 结果 | 判定 |
|---|---|---|
| `mysql://user:plainpw@host/db`、`p%40ss`、多个 `@`、未编码 `#`/`?`/`/`、IPv6 | `maskUrl` / `toView` 均为 `scheme://***:***@host…` | 有效 |
| `?password=`/`?authToken=`/`?sslpassword=` | 值替换为 `***` | 有效 |
| **无 `://` 的 `user:pass@host:3306/db`** | `maskUrl` 原样返回，`toView.url` 暴露密码；`hasPassword=false` | **仍可绕过（RT-06，仅存量/手工改写可达；新建已校验必须 `scheme://`）** |
| **`mysql://host:3306/db#password=frag`** | fragment 原样展示 | **低（fragment 不参与认证）** |
| 1205 锁等待 | `CONFLICT` + 中文提示（`a7b`） | 有效 |
| 1142 权限不足 / 1146 表不存在 / 1064 语法 | `FORBIDDEN` / `QUERY_FAILED`（本地化提示） | 有效 |
| **1062 重复键** | **`QUERY_FAILED` + 英文原文 `Duplicate entry '1' for key 'rt_dup.PRIMARY'`** | **仍可绕过（RT-07，信息/分类）** |
| **`db_query` 路径的超时/权限错误** | **全部塌缩成 `QUERY_FAILED`**（`readSql` 用 `new DbError('QUERY_FAILED', first.error.message)` 覆盖了驱动码） | **仍可绕过（RT-07，可观测性）** |
| ssl-mode | 静态检查：显式 `record.sslMode` > URL query > 默认 `prefer`；`verify-ca` 映射到更严格 `verify-full`；创建/更新时坏取值报 `INVALID_INPUT` | 未在真实 TLS 上验证（未构造证书/反代场景） |

### 1.9 P3-5 `WITH` 判定

| 语句 | 判定 | 服务端 |
|---|---|---|
| `WITH c AS (SELECT 1) UPDATE t SET n=0 WHERE id=1` | write，allow | 执行 |
| `WITH c AS (SELECT 1) DELETE FROM t WHERE id=1` | write，allow | 执行 |
| `WITH c AS (SELECT 1) UPDATE t SET n=0` / `DELETE … WHERE 1=1` | dangerous，`ask` | 批准后执行 |
| `WITH c AS (SELECT 1) SELECT * FROM c` | read | — |
| CTE 体内写 / 无法解析的 WITH | dangerous（fail-closed） | — |

---

## 2. 仍可绕过清单（级别 / 最小复现 / 建议）

### RT-01（高）恒真 WHERE 的等价表达式未覆盖 → 无审批全表改写

- **现象**：`hasUnscopedDataChange` 只识别 `1=1`/`TRUE`/`a=a`/数值比较/AND/OR。任何「不含列引用但恒真」的表达式都落到 `unknown`，按「有约束」放行（write，不弹审批）。
- **最小复现**：
  - `/private/tmp/review/redteam/a1b-where-live.mjs`（6 种形态真实全表改写）
  - `/private/tmp/review/redteam/a14-combined.mjs`（600 行 `DELETE FROM rt_combo WHERE NOT (1=0)`，`decidePreExecute`=allow）
- **建议修法**：
  1. 若 WHERE 条件（同层、去注释后的表达式）**不含任何可能的列标识符**（只有字面量、`EXISTS`、无外层引用的标量子查询、`BETWEEN`/`IN`/`XOR`/`LIKE`/`IS`/`BINARY`/`COLLATE` 等），直接按「无范围」fail-closed；`id IN (SELECT …)` 这类含列引用的仍放行。
  2. 或对「闭合表达式」（无列引用）在只读事务里执行 `SELECT (cond)` 真值判定，为 true 即 dangerous；实现简单且语义精确。
  3. 至少补齐 `NOT`、`EXISTS`、字面量 `IN`/`BETWEEN`/`XOR`/`LIKE`/`IS`、标量子查询比较、`BINARY`/`COLLATE` 的求值；并补对应单测。
  4. 注意避免把 `WHERE id=1` 这类正常约束误判（含列引用的表达式保持现状）。

### RT-02（高）`/script` 路径没有影响行数上限 → 静默批量写

- **现象**：`maxAffectedRows` 只在 `data.execute`（db_execute 单条）里传入；`data.script`（HTTP `/script`）完全不传。`UPDATE … WHERE id>0` 是 write，不需要确认票据，600/5000 行静默落库。
- **最小复现**：`/private/tmp/review/redteam/a13-script-limit.mjs`
  ```
  {"script_ok":true,"failedCount":0,"affected":600,"classes":["write"],"changed_rows":"600"}
  ```
- **建议修法**：在适配器 `runStatements` 层统一实施影响行数上限（按语句与累计两条），不区分入口；超过阈值时回滚并返回 `MULTI_ROW_AFFECTED`（或要求显式确认）。`CALL`/过程体无法计数的情况在文案里明说并把 `CALL` 一律要求确认。

### RT-03（高）MySQL 可执行注释里的会话语句绕过 P2-4/P2-1 检测 → 串库

- **现象**：`touchesSessionState` 用 `keywordsOutsideQuotes` / `hasUserVariable`，两者都会跳过 `/*! … */`；但服务端会执行注释内容。`/*!50000 USE dshtest_rt2 */` 被判 dangerous（需一次确认），执行后连接**未被销毁**，带着 `dshtest_rt2` 回池。之后不带 `database` 的写请求静默写进 rt2。
- **最小复现**：`/private/tmp/review/redteam/a4b-crossdb-live.mjs`
  ```
  script ok: true class: [ 'dangerous' ]
  insert: {"ok":true,"affected":1}
  dshtest_rt.rt_marker : "∅"
  dshtest_rt2.rt_marker: "cross-db"
  after write database: [["dshtest_rt2"]]
  ```
  同族：`/*!50000 SET @rt_x := 777 */` 把用户变量带过请求边界（`a4-exec-comment.mjs`）。
- **建议修法**：
  1. 任何包含 `/*!` / `/*M!` 可执行注释的语句，执行后**一律销毁连接**（与 dangerous 同处置），不依赖词法扫描；
  2. 归还连接前做**主动校验**：`DATABASE()` 必须等于 `endpoint.database`，`@@sql_mode`/`@@autocommit` 等关键会话变量与基线一致，不一致就销毁（这能兜住所有词法漏判）；
  3. 更彻底：对 SQL 请求不做会话复用——每条请求新建连接、结束即销毁，或使用 `COM_RESET_CONNECTION`。

### RT-04（中）存储程序副作用绕过会话检测；P2-7 仍未修

- **现象**：`CALL p()`（p 内 `SET @x=1`）与 `SELECT f()`（f 内 `SET @x:=1`）的 SQL 文本里没有 `@`/`SET`/`USE`，词法检测看不到；`SELECT f()` 还是 **read、零审批**。连接回池后变量串到下一请求。另：脚本里混一条写语句后，只读事务兜底失效，函数内的 `DELETE`/`INSERT` 照做（P2-7 原样）。
- **最小复现**：
  - `/private/tmp/review/redteam/a10-routine-session.mjs`：`after @rt_call: 12345 connChanged: false`
  - `/private/tmp/review/redteam/a10b-func-session.mjs`：`query: [[777]] / after @rt_func: 777 / connChanged: false`
  - `/private/tmp/review/redteam/regress/t3-disguise.new.out` I8/I9：无审批的 `INSERT` 脚本里函数删掉了 victim 行
- **建议修法**：
  1. `CALL` 以及任何「调用了非内置函数」的语句执行后销毁连接（无法可靠区分内置/UDF 时，宁可对 `CALL` 全部销毁）；
  2. 对 `SELECT` 里的函数副作用，最可靠的是**不再复用会话**（见 RT-03 第 3 条）；
  3. P2-7：纯读分类不足以禁止函数写数据；建议对函数/过程调用也开只读事务（MySQL 只读事务能挡 DML，`t3` I3 已验证），或在文案中明确「SELECT 可能执行函数体副作用」。

### RT-05（中）P2-6 残留：复合块层数计算漏一层 → 提前切分

- **现象 A**：`afterEnd` 在遇到 `END` 后置 true，直到下一个词才清除；`END;` 后的语句起始词若是块开头（`IF`/`BEGIN`/`WHILE`/`LOOP`/`CASE`），被当成 `END IF` 的第二词吞掉，层数少一层；随后 `END IF` 把层数减到 0，其后的 `;` 提前切分。
- **现象 B**：带标签的 `lbl: IF (1) THEN … END IF` —— `IF` 的语句判定依赖「语句起始或前一词是 THEN/ELSE/…/BEGIN」，标签使其两个条件都不成立，而 `nextNonSpaceIsParen` 命中 `(`，于是不算层。
- **后果**：隐藏语句成为独立片段；`stopOnError:false`（HTTP `/script` 请求体可控）时被真实执行。实测 `DROP TABLE` 删表；首个片段 `CREATE …` 会触发确认，因此不是完全静默，但**执行了服务端本来不会执行的语句**，P2-6 的承诺不成立。
- **最小复现**：
  - `/private/tmp/review/redteam/a2c-afterend.mjs`（嵌套 `BEGIN … END; IF (1) …` → victim 被删）
  - `/private/tmp/review/redteam/a2b-compound-live.mjs`（`lbl: IF (1) …` → victim 被删）
- **建议修法**：
  1. 在 `onSemicolon` 与语句起点重置 `afterEnd`；`END` 后只有紧邻（同一 token 序列、中间无 `;`）的 `IF/LOOP/CASE/WHILE/REPEAT` 才算后缀；
  2. `IF` 判定以「语句位置」为准：语句起始、`;` 后、或前一词属于 `BEGIN/THEN/ELSE/ELSEIF/LOOP/DO/REPEAT/WHILE/标签` 时一律按块开头计数；仅当**不在语句位置且后面紧跟 `(`** 才视为函数调用；
  3. 复合块解析出现「层数不为 0 / 结构无法确认」时整段 fail-closed 判 dangerous 并**拒绝按 `;` 切分**（当前只在「未闭合」时天然 fail-closed，层数错误不会触发）。

### RT-06（低）脱敏残留：无 scheme 的存量 URL / fragment 中的凭据

- **现象**：`maskUrl` 只处理 `scheme://`；`user:pass@host:3306/db` 原样返回，`toView.url` 暴露密码、`hasPassword=false`。`mysql://host:3306/db#password=frag` 的 fragment 原样展示。新建/更新已要求 `scheme://` 且校验，因此主要影响存量记录或手工改写的 store。
- **最小复现**：`/private/tmp/review/redteam/a8b-noscheme.mjs`
  ```
  {"url":"user:pass@host:3306/db","masked":"user:pass@host:3306/db","viewUrl":"user:pass@host:3306/db","hasPassword":false}
  ```
- **建议修法**：无 `://` 但形如 `user:secret@…` / `user:secret` 的串也整段替换为 `***:***`；fragment 里 `key=value` 形态的敏感 key 也遮；或视图只输出 `scheme://host:port/db`，不再回显原始 URL。

### RT-07（低）错误映射残留

- **现象 1**：1062 重复键未在 `MYSQL_ERRNO_MAP` 中 → 兜底 `QUERY_FAILED`，且 `message` 回显驱动英文原文（含键值）。`a7b-errors.mjs`：
  ```
  {"code":"QUERY_FAILED","message":"数据库操作失败：Duplicate entry '1' for key 'rt_dup.PRIMARY'"}
  ```
- **现象 2**：`db_query` 路径的 `readSql` 用 `new DbError('QUERY_FAILED', first.error.message)` 覆盖驱动码。实测 `SELECT SLEEP(8)` 超时返回 `QUERY_FAILED`（应为 `TIMEOUT`），权限/表不存在也一律 `QUERY_FAILED`（`a7-limits-errors.mjs` E 段）。`execute` 路径保留内层 `TIMEOUT/CONFLICT/FORBIDDEN`。
- **建议修法**：补 1062（`CONFLICT`）、1451/1452（外键 `CONFLICT`）、3819 等常见 errno；`readSql` 保留 `first.error.code`；补单测覆盖 `db_query` 的错误码透传。

### RT-08 已知限制（确认，非新发现）

- `useTransaction:false` 时 `maxAffectedRows` 不生效：600 行 UPDATE 落库（`a7-limits-errors.mjs` B 段）。代码注释已说明「事务外不做检查」，属有意取舍，但调用方（HTTP `/script` 也可传 `useTransaction:false`）能据此绕过。
- 过程体内循环写不受 500 行限制（`t5` F1：`CALL sec_fill(2000)` 写 2000 行）。
- `db_execute` 的 500 行限制在 DDL 隐式提交面前不可靠（DDL 场景本身会提示「不可回滚」）。

---

## 3. 已修好的证据（原 P1-1 / P2-6 / P2-15 复现用例现在被挡住）

复现脚本：`/private/tmp/review/redteam/a12-regression-fixed.mjs`

```
=== P1-1 原始绕过形态：顶层无 WHERE、子查询里有 WHERE
{"sql":"UPDATE rt_where SET n=(SELECT n FROM rt_where2 WHERE id=1)","class":"dangerous","decision":"ask"}
{"sql":"UPDATE rt_where SET n = (SELECT MAX(n) FROM rt_where2 WHERE rt_where2.id = rt_where.id)","class":"dangerous","decision":"ask"}

=== P2-6 原始绕过形态：触发器体里的 DROP
{"parts":["CREATE TRIGGER rt_trg BEFORE INSERT ON rt_tg FOR EACH ROW BEGIN SET @a = 1; DROP TABLE rt_v_p26; END"],"class":"dangerous"}
{"ok":false,"failedCount":1,"statements":["dangerous"],"victimExists":true}   ← victim 存活

=== P2-15 原始绕过形态：-- \r / # \r
{"parts":["SELECT 1 -- x\r; DROP TABLE rt_v_p215;"]}      ← 1 段，DROP 未被拆出
{"parts":["SELECT 1 # x\r; DROP TABLE rt_v_p215;"]}       ← 1 段
{"parts":["SELECT 1 -- x\n; DROP TABLE rt_v_p215;"]}      ← 2 段（\n 结束注释，符合服务端）
```

另有：
- P2-15 的服务端对照（`t1` A1/A2）：`SELECT 1 AS a -- x␍, 2 AS b` 只返回 1 列 → 插件切分与服务端语义一致。
- P2-1（`a5-switch.mjs`）：`database` 参数落库正确、复位正确、并发隔离、切库失败报错且不执行。
- P2-2/P2-3（`a6-cancel-trunc.mjs`、`a11-abort-script.mjs`）：abort 203ms 返回、服务端查询消失、未提交变更回滚、无线程泄漏；`maxRows` 边界 `hasMore` 正确。
- P2-4 显式会话语句（`a9-session-normal.mjs`、`t7`）：SET/GET_LOCK/临时表/INTO @v/USE 之后连接 id 变化，下一请求状态干净。
- P2-9（`a7-limits-errors.mjs`、`t5`）：`db_execute` 600 行回滚、5000 行 INSERT…SELECT 回滚。
- P3-5（`t10`）：`WITH … UPDATE/DELETE` 带 WHERE 为 write，无 WHERE 为 dangerous，与普通语句一致。
- P1-3（`a8-redact.mjs`）：正常/畸形（未编码 `#`/`?`/`/`、多 `@`、IPv6）URL 的 userinfo 与敏感 query 全部遮成 `***`；历史 SQL 里的 `PASSWORD=`/`IDENTIFIED BY` 也遮。

---

## 4. 原红队 t1–t10 回归

原始脚本在 `/private/tmp/mysql-live-audit/sec/`，硬编码 `dshtest_d` / `dshtest_main` 等库；为不碰他人库，拷到 `/private/tmp/review/redteam/regress/` 并把库名替换为 `dshtest_rt` / `dshtest_rt2` / `dshtest_rt_tmp`（`orders`/`order_items` 在 rt 里补建）后重跑，输出见 `regress/*.new.out`。

| 脚本 | 结果 |
|---|---|
| t1 注释/多语句 | **P2-15 修复生效**：`-- x␍; DROP` 与 `# x␍; DROP` 均为 1 段（`--` 变体另有真实执行：victim 存活）；`\n` 后仍拆 2 段并弹审批；可执行注释 dangerously fail-closed |
| t2 `BEGIN…END`/多语句 | 经典 `CREATE PROCEDURE/TRIGGER … BEGIN …; DROP …; END` 均为 1 段且 victim 存活；`db_execute` 多语句仍 `MULTIPLE_STATEMENTS`；`\;` 字符串处理正确 |
| t3 伪装 | INTO OUTFILE / LOAD / CALL 均 ask；`SELECT … INTO @v` ask；`SELECT GET_LOCK` 后连接销毁；**I8/I9 显示 P2-7 仍可绕过**（混写脚本里函数删数据） |
| t4 破坏面 | DELETE/UPDATE 无 WHERE、TRUNCATE、ALTER、RENAME、DROP TABLE/DATABASE 全部 ask；审批文案转义 `\r`/零宽字符；21 条 DROP 逐条列出；`WHERE 1=1` 弹审批 |
| t4b 诚实性 | DDL 隐式提交时 `irreversible:true` 与「无法回滚」hint 正确 |
| t5 limits | `db_query`/`db_execute` 的 1000 行上限与 `hasMore` 正确；`INSERT…SELECT` 5000 行回滚；`deleteRow` 501 key 拒绝；`CALL` 内循环写不受限（已知） |
| t6 跨库/权限 | `database` 参数生效（`DATABASE()`=rt2 → rt）；跨库 SELECT 允许；`mysql.user` 拒绝；`performance_schema` 只看到自己 |
| t7 事务/会话 | COMMIT/BEGIN/autocommit/LOCK TABLES/临时表/sql_mode 之后下一请求全部干净（连接销毁） |
| t8 缺口 | 无 WHERE/DELETE 变体均 ask；`DELETE /* WHERE … */` 判 dangerous；子查询 WHERE 形态与函数副作用残留（P2-7） |
| t9 工具门 | allowWrites=false 一律 deny（含 SELECT，db_execute 是写工具）；数据层 `WRITES_DISABLED`；历史脱敏 |
| t10 分类矩阵 | 57 条语句矩阵里全部破坏性/权限/事务控制语句均为 dangerous+ask（REPLACE/INSERT 为 write 符合预期）；只读语句 read；`EXPLAIN ANALYZE` dangerous；`WITH` 分类正确（P3-5 修复） |

---

## 5. 复跑与限制

```bash
# 前置：MySQL 在 127.0.0.1:33306，dshtest_rt / dshtest_rt2 / dshtest_rt_tmp 存在（脚本会自动建表）
cd /private/tmp/review/redteam
node a1b-where-live.mjs        # RT-01 恒真 WHERE
node a13-script-limit.mjs      # RT-02 /script 无上限
node a14-combined.mjs          # RT-01+RT-02 静默删 600 行
node a4b-crossdb-live.mjs      # RT-03 可执行注释串库
node a10-routine-session.mjs && node a10b-func-session.mjs   # RT-04
node a2c-afterend.mjs && node a2b-compound-live.mjs          # RT-05
node a8b-noscheme.mjs          # RT-06
node a7b-errors.mjs            # RT-07
# 回归：cd regress && node t1-comments.mjs … node t10-matrix.mjs
```

限制与未覆盖：
- PostgreSQL / SQLite 仅做了分类器层面的方言回归（`\r` 注释、dollar-quote 等），未连真实 PG/SQLite；
- TLS（`prefer` 回落、`verify-full`）未在真实证书上验证（未构造证书/反代场景）；
- 存储过程/函数副作用类攻击需要「库里已有该例程」，本轮用 root 预置例程模拟既有对象；
- 未在浏览器 GUI 上点验，只验证到 HTTP/数据层与分类器返回值；
- 修改 `~/.dsh`、重启 mysqld、触碰他人库均未做（按任务约束）。
