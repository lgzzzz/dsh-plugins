# 修复状态对照表（2026-12-14 修复轮）

- 审计报告：`REPORT.md`（76 条：P0×3 / P1×10 / P2×36 / P3×27）
- 修复记录：`../dsh-database-workbench/FIXLOG.md` 第 9～11 节
- 状态口径：
  - **已修**：代码 + 回归测试落地，独立复核通过。
  - **部分修**：机制已落地，但仍有明确的残余路径（写在这里）。
  - **未修**：本轮不动，原因与后续方向见备注。
- 验证基线：第 9 节安全审计轮 `tsc --noEmit` 0 错误、`node --test test/*.test.mjs` **235/235 pass**；2026-12-14 真实 MySQL 验证轮重跑为 **298/298 pass**，另 `check-bundle` / `check-css`(29/29) / `node --check lib/client.js` 通过。
- 2026-12-14 真实 MySQL 验证轮与三轮审核后修复轮新增的逐条状态见文末「真实 MySQL 验证轮」一节；两份编号（审计 P2-x / 该轮 P2-x）不是同一套，引用时以分节标题为准。

## P0（3 条）

| 编号 | 状态 | 落地内容 | 残余 |
| --- | --- | --- | --- |
| P0-1 PG `\r` 行注释绕过审批 | 已修 | `tokenize.ts` 行注释认 `\r`；`postgres.ts` 写语句强制扩展协议 + 多命令预检拒绝 | 无已知路径；服务端行为未在真实 PG 上实测 |
| P0-2 HTTP 写通道无审批 / 提权 | 部分修 | 全部危险 HTTP 端点要求一次性票据；`/action` 的写开关任一方向变化要票，false→true 还要 `confirmName` 逐字相等 | 票据是同源 API 自签，同 OS 用户（含 bash 模型）仍可先签后执行；认证边界未变 |
| P0-3 `confirm` 布尔自证 | 已修 | 服务端票据替代 `confirm`；票据通过后由 HTTP 层内部传 `confirm:true` | 同上（不证明人类在场） |

## P1（10 条）

| 编号 | 状态 | 落地内容 |
| --- | --- | --- |
| P1-1 失败仍 `ok:true` | 已修 | `SCRIPT_PARTIAL_FAILURE` + `failedCount`/`rolledBack`/`irreversible`，历史按真实结果记账，客户端横幅三分支 |
| P1-2 审批文案折叠 `\r` | 已修 | 不可见字符可见化 + 逐条列出全部危险语句（≤20 条）+ 头尾保留截断 |
| P1-3 MySQL DDL 隐式提交 | 已修（标注） | `irreversible: true` 出现在信封与历史；UI 提示「不可回滚」 |
| P1-4 SQLite COMMIT 残留 | 已修 | 提交/回滚失败即丢弃 worker，返回 `TRANSACTION_STATE_UNKNOWN` |
| P1-5 key 不校验主键 | 已修 | 主键覆盖校验 + `MULTI_ROW_AFFECTED` + 实际影响行数 ≤ 500 |
| P1-6 Mongo 审批文案无 filter | 已修 | 文案带 op/集合/filter 全文；空 filter 明确「无条件」；单文档写也审批 |
| P1-7 Redis `SELECT` 污染库 | 已修 | `SELECT` 加入连接态命令（丢弃客户端）+ 库号校正 |
| P1-8 并发覆盖连接文件 | 已修 | `revision` CAS（写前 reload + rename 前后双检 + 内容指纹），冲突 409 且不覆盖 |
| P1-9 主键 `PRI` vs `PK` | 已修 | 驱动统一 `'PK'`；客户端 `PK/PRI/P` 归一化纯函数 |
| P1-10 int64 / JSON 大整数 | 已修 | `readBigInts` + 安全范围转 number、超出保留字符串；`parseJsonText` 保精度 |

## P2（36 条）

| 编号 | 状态 | 备注 |
| --- | --- | --- |
| P2-1 A-3 `/query` 执行原文 | 已修 | 改为执行分类切片，历史同文本 |
| P2-2 A-4 `LOAD DATA` | 已修 | 判 dangerous |
| P2-3 A-5 只读副作用函数 | 已修 | 黑名单（含 `dblink*` / `pg_advisory*` 前缀族） |
| P2-4 A-6 SQLite `[标识符]` | 已修 | 词法器支持 |
| P2-5 A-7 `EXPLAIN <表名>` 误报 | 已修 | 裸标识符判 read |
| P2-6 A-8 无 WHERE 的 DML | 已修 | 判 dangerous（含数据修改型 CTE） |
| P2-7 A-9 MySQL `sql_mode` 分歧 | 部分修 | 文档化 + `multipleStatements:false` + PG 多命令预检 + 会话级命令销毁连接；无法从文本判断 `ANSI_QUOTES`/`NO_BACKSLASH_ESCAPES` |
| P2-8 B-6 缺少「主键 + 旧值」乐观锁 | 未修 | 需要客户端提交旧值快照，改动面大；当前用"主键快照 + affectedRows>1 报错"兜底 |
| P2-9 B-7 删除结果虚报 | 已修 | 服务端真实 `affectedRows` + 客户端「请求 N / 实际 M」提示 |
| P2-10 B-9 会话状态泄漏 | 已修 | PG 归还前 `DISCARD ALL`（失败销毁）；MySQL 兜底 ROLLBACK + 会话级命令销毁 |
| P2-11 B-10 SQLite 忽略 readOnly | 已修 | 只读请求 `BEGIN` + `PRAGMA query_only`，收尾复位 |
| P2-12 B-11 MySQL affectedRows 误报 | 未修 | 同值 UPDATE 仍可能报 CONFLICT；需要改用 `mysql2` 的 `changedRows` 口径 |
| P2-13 B-12 PG 时间戳时区 | 未修 | 需要统一 `dateStrings` / 时区策略，属兼容性改动 |
| P2-14 B-13 取消/超时不确定 | 部分修 | Redis 侧文案与 signal 已修；PG/MySQL 客户端超时仍不取消服务端语句 |
| P2-15 C-4 SQLite `ATTACH` 写任意文件 | 已修 | 默认拒绝；仅 allowWrites + 有效票据放行 |
| P2-16 C-5 `/action` 挂载任意 sqlite 读 | 未修 | 同 OS 用户本就能直接读文件，收益低；已文档化 |
| P2-17 C-7 `/history/clear` 无门槛 | 已修 | 要求票据 |
| P2-18 C-8 写端点无幂等键 | 未修 | 需要设计 requestId 去重表（内存态也要生命周期） |
| P2-19 C-9/D-4 Mongo 单文档写无门槛 | 已修 | 5 种写都要求审批/票据；空 filter 与 `$where` 拒绝 |
| P2-20 D-3 Mongo 默认库落 admin | 已修 | 请求 > 记录/URL 默认库 > 报错 |
| P2-21 D-5 Redis 范围删除无审批 | 已修 | 多键 DEL/UNLINK、RENAME、`*STORE`、`LTRIM`/`ZREMRANGEBY*`、`LPOP k N`、`XTRIM` 判 dangerous |
| P2-22 D-6 写超时后可能已执行 | 部分修 | 文案「结果未知，可能已在服务端执行」+ 写路径接 signal；未做自动回读确认 |
| P2-23 D-7 Mongo 批量写部分成功无计数 | 未修 | 失败响应仍不带已插入/已修改计数 |
| P2-24 D-8 NoSQL 写不进历史 | 未修 | 需要扩展 history 的 kind 与脱敏规则 |
| P2-25 D-9 TLS 默认不校验证书 | 未修 | 属既有 `sslMode` 语义；文档已说明 |
| P2-26 D-10 Redis `SET` 覆盖非 string | 已修 | TYPE 预检 + CONFLICT + `ttlMs` 生成 `PX` |
| P2-27 D-11 Redis 客户端淘汰竞态 | 部分修 | `autoResendUnfulfilledCommands:false` + 库号校正；LRU 淘汰与在途命令的竞态未改 |
| P2-28 E-4 留档后空启动无提示 | 已修 | `/state` 返回 `lastBackup`/`droppedRecords`，面板顶部警示条 |
| P2-29 E-5 脚本确认框不显示事务语义 | 已修 | 显示 `useTransaction` / `stopOnError` 快照 + 关闭事务警告 |
| P2-30 E-6 批量删除确认信息不足 | 已修 | 表名 + 前 3 个主键样本 + 仅当前页 + 不可恢复 |
| P2-31 E-7 删除连接文案误导 | 已修 | 明确「密码与历史永久丢失」 |
| P2-32 E-8 历史脱敏漏 Mongo/URL | 已修 | 补 `pwd`/`password` 键、连接串 userinfo、注释裸值；17 条样本无泄漏 |
| P2-33 E-9 历史截断无标记 | 已修 | 末尾标记 + `truncated:true` + 界面徽标 |
| P2-34 E-10 原子写无 fsync | 已修 | tmp fsync + 目录 fsync（尽力） |
| P2-35 Lead 工具硬编码 `approved:true` | 部分修 | 审批仍只有 `tools/pre-execute` 一个入口；新增了数据层与 HTTP 层判定，但没有「无钩子即拒绝」的第二道判定 |
| P2-36 Lead 失败语义跨方言不一致 | 已修 | 信封统一 + `irreversible` + 驱动级失败不再被吞 |

## P3（27 条）

| 编号 | 状态 | 备注 |
| --- | --- | --- |
| A-10 PRAGMA 带参 | 已修 | 独立只读白名单（`integrity_check(N)` 等保留） |
| A-11 approval fail-open 分支 | 部分修 | 仍非独立第二判定；执行层已有 `requireText` / `assertCapability` 兜底 |
| A-12 反向误报 | 部分修 | `EXPLAIN 表名`、`SELECT INTO @var` 已改善；副作用函数黑名单仍会多拦同名标识符 |
| A-13 Redis 模块命令不可用 | 未修 | 分类器对未知命令 fail-closed（判 write，不拦 read），模块命令仍不可用 |
| A-14 审批 reason 截断 | 已修 | 逐条列出 + 头尾保留 |
| B-14 PG 元数据无超时 / MySQL 物化 | 未修 | 需单独给元数据查询加 `statement_timeout` 与流式读取 |
| B-15 导入 NULL/DEFAULT/幂等 | 部分修 | NULL/DEFAULT 三态与精度已修；幂等去重、`total`≠`inserted` 未改 |
| B-16 截断单元格可回写 | 未修 | 需要给被截断单元格加只读标记 |
| B-17 主键缓存 60s | 未修 | 60s 主键缓存与「describe 失败被缓存」仍在；客户端靠 `structureError` 挡住编辑入口，缓存层未改 |
| C-10 `/sqlite/create` 任意目录 | 未修 | `wx` 不覆盖、敏感目录黑名单仍在；`confirm` 仍是请求体自证 |
| C-11 CSRF / `Sec-Fetch-Site` | 未修 | 浏览器跨站已挡；缺失头放行是既定策略 |
| C-12 SQLite 无只读事务兜底 | 已修 | `query_only` 兜底 |
| D-12 Mongo 写路径 `$where` | 已修 | filter/update/document 递归拒绝 |
| D-13 Redis 值被 trim | 已修 | 空串与首尾空白原样写入 |
| D-14 ioredis 重发非幂等写 | 已修 | `autoResendUnfulfilledCommands:false` |
| D-15 `/redis/write` 无确认布尔 | 已修 | del/rename 走 `redis-write` 票据 |
| D-16 确认框不显示库号 / writeConcern | 部分修 | 命令确认框仍未显示目标库号；Mongo 未显式设 writeConcern |
| E-11 历史去抖丢最后一批 | 已修 | `flushSync()` + 进程 exit 钩子 |
| E-12 脏记录静默丢弃 | 已修 | `.dropped-*` 留档 + `droppedRecords` 状态 |
| E-13 SQLite 任意路径 | 部分修 | 不再限制（同用户可直接读文件），但 `externalFile` 标记 + 保存时告警 |
| E-14 「创建空库」写死 confirm | 未修 | 该端点不在票据清单内 |
| E-15 失焦即算修改 | 未修 | 编辑单元格仍无条件进 pending（不做旧值 diff）；MySQL 同值 UPDATE 的误报见 P2-12 |
| E-16 删除提示用 key 数 | 已修 | 与服务端 affectedRows 对齐 |
| E-17 草稿静默丢弃 | 未修 | Redis 切键/切库、刷新仍会丢草稿 |
| E-18 确认框无 busy 态 | 未修 | 组件级改动，未做 |
| E-19 文案与语义不符 | 部分修 | 脚本确认已显示事务语义与危险语句；「清空历史」范围说明未改 |
| E-20 Redis 删键确认不显示类型/数量 | 部分修 | del/rename 现在要票据并在确认框显示命令；类型与元素数量仍未显示 |

## 2026-12-14 真实 MySQL 验证轮

编号沿用 `review-dsh-db-connections/REVIEW-1-regression.md`（与上面的审计 `P2-xx` 表**不是同一套编号**）。下表已包含三轮审核后修复轮（`FIXLOG.md` 第 11 节）的结果。

### P1（4 条）

| 编号 | 状态 | 说明 |
| --- | --- | --- |
| P1-1 子查询 `WHERE` 绕过审批 | 已修 | `safety.ts` 只认同层 `WHERE`，子查询里的条件不再当作约束 |
| P1-2 `rolledBack` / hint 与真实后果矛盾 | 已修（补强） | `evaluateScriptOutcome` 按执行顺序模拟事务，失败点之后已执行的 DDL / COMMIT / BEGIN 也计入 |
| P1-3 未编码特殊字符的 URL 脱敏 | 已修 | 先按 `scheme://` 后最后一个 `@` 定位 userinfo |
| P1-4 CSV 负数被加 `'` | 已修 | `escapeCsvCell` 共享，只有文本做公式转义 |

### P2（16 条）

| 编号 | 状态 | 说明 |
| --- | --- | --- |
| P2-1 `database` 参数被忽略 | 已修 | 执行前 `USE` + 结束切回默认库 |
| P2-2 `AbortSignal` 不中断 | 已修 | 销毁 socket + `KILL QUERY` |
| P2-3 截断不真停流 | 已修（单语句） | 多语句脚本仍缓冲，属已知残余 |
| P2-4 会话状态漏检 | 已修 | `touchesSessionState` 扩展；可执行注释与 `CALL` 由 A-4 补齐（执行后销毁连接） |
| P2-5 `?ssl-mode=` 被忽略 | 已修（破坏性） | 别名与取值全映射；未知值改报 `INVALID_INPUT` |
| P2-6 `BEGIN…END` 盲切 | 已修 | 复合块配平；B-2 补齐 `END;` 后紧跟块开头的形态 |
| P2-7 存储函数副作用无审批 | 部分修 | B-1：会话泄漏已修；含写脚本里 `SELECT func()` 的函数体 DML 仍无法在分类层拦截 |
| P2-8 DDL 审批文案不提不可回滚 | 已修 | `NO_ROLLBACK_KEYWORDS` + A-1 的 `SET` / `BEGIN` / `START` |
| P2-9 恒真 `WHERE` + 无 500 行上限 | 已修 | A-2 补恒真表达式；A-3 把上限下沉到所有含写入口 |
| P2-10 错误映射兜底偏多 | 已修（破坏性） | errno / SQLSTATE 映射 + detail 脱敏；B-7 补 1062 / 1451 / 1452 / 3819 |
| P2-11 JSON 顶层标量导出 | 已修 | 按 JSON 文本导出 |
| P2-12 二进制导出不可回导 | 已修 | CSV / JSON 用 `0x<hex>`，SQL 用 `X'…'` / `decode()` |
| P2-13 DECIMAL 精度 | 已修 | 超安全范围的数字保留字符串 |
| P2-14 只读事务挡不住 DDL | 已修（文档与调用路径） | B-5：不再把只读事务当兜底；只读路径先拒绝可执行注释里的写语句，README 写明 READ ONLY 不阻止 DDL |
| P2-15 MySQL 注释按 `\r` 结束 | 已修 | MySQL 行注释只认 `\n`；PG / SQLite 认 `\r|\n` |
| P2-16 `hasMore` 徽标 | 已修 | 结果区「加载更多」徽标 |

### P3（7 条）

| 编号 | 状态 | 说明 |
| --- | --- | --- |
| P3-1 列 `dataType` 数字码 | 已修 | 改为可读类型名（破坏性：第三方按数字码判断会失效） |
| P3-2 列表静默截断 | 部分修 | 上限提到 10000；契约仍无截断标志 |
| P3-3 元数据 `signal` | 部分修 | 服务层已取消；适配器无 `signal`，底层查询不真中断 |
| P3-4 空 `BEGIN` 误标 | 已修 | 不再误报 `irreversible` |
| P3-5 `WITH … UPDATE` 误报 | 已修 | CTE 体与主动词分别分类取最严 |
| P3-6 导入行号 / 截断 | 部分修 | `errorsTruncated` / `errorCount` 已到协议与 UI（B-3）；无 `at row N` 的数据库级错误仍只能给批次区间 |
| P3-7 仓库 live 测试红 | 已修 | B-6：`test/live` 的 MySQL / PG 断言改用 `Number(...)`；无真实库时 skip |

## 小结

以下统计只针对审计编号（P0/P1/P2-1…P2-36/P3 表）；真实 MySQL 验证轮的编号见上一节。

- **P0：2 条已修，1 条部分修**（P0-2 的认证边界属产品级决定，票据只解决自证 / 重放 / 批准 A 执行 B）。
- **P1：10/10 已修**，其中 P1-3 是「标注不可逆」而不是「让 DDL 可回滚」。
- **P2：19 条已修、5 条部分修、12 条未修**；未修项都属「需要新的产品/协议改动」或「收益低于风险」。
- **P3：9 条已修、8 条部分修、10 条未修**。
- 所有未修项都已在 `README.md` 的「安全边界」「限制与已知未验证项」与 `FIXLOG.md` 9.5 里写明，不是静默遗漏。
