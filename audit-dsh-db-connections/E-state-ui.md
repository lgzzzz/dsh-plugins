# 审计 E：本地配置持久化与客户端 UI 的误操作面

- 审计对象：`/Users/lz/dsh-plugins/dsh-database-workbench`
- 范围：宿主 `src/host/store.ts`、`paths.ts`、`connections.ts`、`model.ts`、`history.ts`、`sqlite-create.ts`、`drivers/endpoint.ts`；客户端 `src/client/*`（重点 `DataView.tsx`、`SqlView.tsx`、`RedisView.tsx`、`MongoView.tsx`、`ConnectionForm.tsx`、`Sidebar.tsx`、`Panel.tsx`、`DataGrid.tsx`、`ui.tsx`、`HistoryView.tsx`、`api.ts`）
- 目标：判断「本地状态是否会整份损坏/丢失」与「用户在界面上手滑或误解会不会删库」
- 隔离方式：全部 PoC 使用 `/private/tmp` 下的临时目录与临时 `HOME`，**没有读写用户真实的 `~/.dsh`，没有对任何真实数据库执行任何写操作**；客户端为 `.tsx`，采用源码静态审查 + 关键表达式拷贝到 `/private/tmp/audit-e/` 验证
- 基线：`node --test test/*.test.mjs` = **135/135 pass**（修改前基线，说明下述问题不在现有回归覆盖内）
- PoC 目录：`/private/tmp/audit-e/`
  - `poc1-store.mjs` 版本不匹配 / 脏记录 / 0 字节文件
  - `poc2-concurrent.mjs` 两个 store 实例并发写
  - `poc3-redact.mjs` 历史脱敏样本矩阵
  - `poc4-sqlite-create.mjs` 建库是否覆盖 / 权限 / 目录创建
  - `poc5-history.mjs` 历史去抖与截断
  - `poc6-pk.mjs` 客户端主键识别（拷贝 `DataView.tsx:187-190` 表达式）
  - `poc7-perm.mjs` 连接文件与留档文件权限、明文密码
- 严重度口径：P0 阻断/安全逃逸；P1 应修（数据错误或核心能力失效）；P2 值得修；P3 打磨/残余风险

---

## E-1 [P1] 两个宿主实例并发写连接文件时后写者整份覆盖，被覆盖的那次写入没有任何留档

- 位置：`src/host/store.ts:184-197`（`update()` 只把写盘排到**本实例**的 promise 队列）、`src/host/store.ts:82-100`（`writeAtomic` 是「同目录 tmp + rename 整份替换」）、`src/host/store.ts:141-164`（内存状态只在首次 `load()` 读一次，之后不再看磁盘）
- 触发路径：配置文件（两个 `dsh` 宿主进程 / 升级重启期间旧进程仍存活 / 用户同时开了两个 dsh 实例，各自加载本插件）
- 问题：四条保证（原子写、损坏留档、串行写）都只在**单个进程内**成立。串行队列是模块内变量，rename 是整份替换，且第二次写入前不会重新读盘。于是进程 A 先写、进程 B 后写时，B 用自己启动时的旧快照把 A 的新增整份盖掉。
- 后果：**不可逆且静默**。被覆盖的连接配置不在任何 `.corrupt-*` 留档里（文件本身是合法 JSON，不触发留档），也没有日志。前置条件只是「两个进程几乎先后各写一次」；同一进程内的多个浏览器标签共享同一个队列，不受影响。同一根因还覆盖另一种场景：用户在 dsh 运行期间手工编辑/恢复 `connections.json`，下一次任意写操作（改个备注都算）会把它整份盖回去。
- 证据：**已验证**。`poc2-concurrent.mjs` 两个 `createJsonStore` 各自 `load()`（都读到空）后各写一条，磁盘最终只剩 `["B 新建"]`，A 的连接消失且无报错。FIXLOG 的「P3：并发 update 不丢更新」（`test/connections-store-fixes.test.mjs:620`）只测了同一实例，未覆盖跨实例。
- 修复建议：跨进程互斥（`state/db-connections/connections.lock` + `O_EXCL`，或 `rename` 前比对 `mtime`/内容摘要，发现磁盘已变就重读后重放本次 mutate）；每次 `update()` 写前重新 `readFile` 并校验版本与 `updatedAt`；或在 `rename` 时用「写前快照副本」保留上一版（类似 `.bak`），把被覆盖的内容变成可恢复的。

## E-2 [P1] MySQL / PostgreSQL 的行内编辑被误判成「该表没有主键」，界面谎报只读

- 位置：`src/client/DataView.tsx:187-190`（`primaryKey` 只认 `column.key === 'PK'`）、`src/client/DataView.tsx:196`（`editable` 依赖它）、`src/client/locale.ts:232`（徽标文案「该表没有主键，不能行内编辑」）；驱动侧：`src/host/drivers/mysql.ts:497`（直接把 `COLUMN_KEY` 原样放进 `key`，主键为 `PRI`）、`src/host/drivers/postgres.ts:179`（`CASE … 'PRI'`）、`src/host/drivers/sqlite.ts:643`（`'PK'`）、服务端口径 `src/host/data-sql.ts:421-427`（正则 `/^(pri|pk|p)$/i`）、`src/host/tools.ts:381`（同一处 `=== 'PK'`，模型拿到的 schemaContext 也不标 PK）
- 触发路径：GUI（数据标签页）→ 任何 MySQL / PostgreSQL 表；模型工具（`schemaContext` 不带主键标记）
- 问题：只有 SQLite 驱动返回 `PK`，MySQL 与 PG 都返回 `PRI`；客户端与服务端口径不一致。MySQL/PG 下 `primaryKey` 恒为空 → `editable=false` → 工具栏显示「该表没有主键，不能行内编辑」，插入/删除/导入按钮整体消失，单元格不可编辑。
- 后果：核心编辑能力对两类主力数据库**完全不可用**，且提示把原因错误地归到「表没主键」上，用户会去改表结构（加主键/删重建），或转而用 SQL 编辑器手写没有 WHERE 的 `UPDATE/DELETE`——后者才是真正的不可逆风险。不可逆性：UI 本身不会破坏数据（属于「安全地坏掉」），但误导成本高。
- 证据：**已验证**。`poc6-pk.mjs` 用 `test/data-fixes.test.mjs:86`、`postgres.ts` 的真实形状喂入：MySQL `UI 认定=[] / 服务端=["id"]`，PG `UI 认定=[] / 服务端=["tenant","id"]`，SQLite 一致。现有 R1-25/32 的修复（按主键快照、dryRun 预览）都依赖 `primaryKey`，所以这条是修复引入的回归，且客户端没有组件测试（`test/client-fixes.test.mjs` 只测 `api.ts`/`format.ts`/`export-formats.ts`）所以 135/135 全绿也抓不到。
- 修复建议：把主键判定收敛成一个共享纯函数（建议 `/^(pri|pk|p)$/i`，或双方都输出 `PK`），客户端与服务端/工具共用；`key` 只用于展示时保留原文。补一条纯函数单测 + 一条「describe 形状 → editable」用例。

## E-3 [P1] 脚本失败并整体回滚后，结果表仍把前面语句显示成「影响 N 行」，历史也记成功

- 位置：`src/host/data-sql.ts:591-609`（`runStatements` 后**无条件** `addHistory(..., ok: true)`）、`src/host/data-sql.ts:84-88`（返回载荷没有「已回滚」字段）、`src/client/SqlView.tsx:184-199`（逐条渲染 `affectedRows`/`rowCount`）、`src/client/SqlView.tsx:148-150`（只 toast 第一条错误）；回滚证据：`src/host/drivers/sqlite.ts:547`、`src/host/drivers/postgres.ts:756`、`src/host/drivers/mysql.ts:361`（任一语句失败即 `rollback`）
- 触发路径：GUI（SQL 标签页 →「执行脚本」，默认勾选「事务包裹」）
- 问题：事务模式下只要有一条失败，驱动会把**整段**回滚；但服务端返回的结果数组里前面几条仍是 `ok:true` + `affectedRows`，客户端原样渲染成「影响 3 行」，只额外弹一条错误 toast；同时这条历史被记成 `ok:true`（历史页显示绿色对勾）。UI 与历史都无法表达「这些行没有提交」。
- 后果：用户会认为「前 3 行已写入、只有第 4 条失败」，于是手工补执行第 4 条（重复写入已被回滚的数据），或据此向他人汇报「已提交一部分」。属于「UI 显示的不是真实数据库状态」，虽然数据库本身没坏，但会诱发后续错误写入。前置条件：脚本 ≥2 条语句且其中一条失败（很常见，例如建表后插数据、权限不足等）。
- 证据：**已验证（静态 + 驱动源码）**。未用真实库复现（本机没有运行中的 PG/MySQL），但三驱动 rollback 分支与 `ok:true` 无条件写入是确定的；`test` 里没有「脚本部分失败」的服务端用例。
- 修复建议：`runScript` 在「useTransaction && 有失败」时返回 `rolledBack: true`（或把 `results` 里被回滚的项标成 `rolledBack`），`addHistory` 的 `ok` 按「是否存在失败语句」写；`SqlView` 在结果区显示醒目的「事务已回滚，未写入任何行」横幅，并让历史里的失败脚本显示红色。

## E-4 [P2] 配置解析失败或版本不匹配时整份留档并空状态启动，界面没有任何提示，也没有恢复入口

- 位置：`src/host/store.ts:151-163`（`JSON.parse` / 非对象 / `version !== version` 一律 `throw` → `quarantine` + `state = empty`）、`src/host/store.ts:122-139`（留档为 `<file>.corrupt-<时间戳>-<随机>.json`）、`src/host/connections.ts:84-105`（只有 `connections` 不是数组才抛错；版本由 store 把关）、`index.ts:56-60`（告警只进 `ctx.logger.warn`）、`src/client/Sidebar.tsx:279-283` / `src/client/Panel.tsx:508-513`（空列表 =「还没有连接」）
- 触发路径：配置文件（升级/降级导致 `STATE_VERSION` 变化、磁盘损坏、手工编辑出错、E-10 的 0 字节文件）
- 问题：任何「整份不可解析」都被当成文件损坏：原地改名为留档、内存从空文档开始。留档之外**没有任何回显通道**——`/state` 不返回「已留档」标志，UI 只显示空态「还没有连接」，用户第一反应是「我的连接怎么全没了」，而旧数据其实躺在 `~/.dsh/state/db-connections/connections.corrupt-*.json`（0600，含明文密码，见 E-13/E-20）。
- 后果：单看不可逆性——**配置在应用内整份消失，但磁盘上留有完整备份，可手工恢复**；真正的损失是用户不知道备份在哪，往往重新录入（新文件生成后旧留档更容易被遗忘/清理）。前置条件：文件损坏或版本不一致。
- 证据：**已验证**。`poc1-store.mjs` A 段：合法文件 + `version+1` → `connections.length = 0`，目录里只剩留档文件；C 段：0 字节文件同样留档+空启动（留档内容 0B）。`test/store.test.mjs` 只断言「留档存在 + 空启动」，没有断言用户可见提示。
- 修复建议：`load()` 把「已留档 + 留档路径 + 原因」作为状态暴露给 `/state`，Panel 顶部显示可关闭的错误横幅（「配置无法解析，旧文件已备份为 …，点此查看恢复说明」），并提供「导入/恢复留档」按钮；版本不匹配时先尝试按旧版本字段宽松迁移而不是直接放弃。

## E-5 [P2] 执行脚本的确认框不显示「事务包裹 / 遇错停止」的实际取值，失败会半提交时用户无从判断

- 位置：`src/client/SqlView.tsx:131-133`（`setConfirm` 里塞了 `useTransaction/stopOnError`，但 `ScriptConfirm` 的这两个字段**从未渲染**）、`src/client/SqlView.tsx:115-143`（真正执行时读的是当前 state 而不是确认快照）、`src/client/SqlView.tsx:279-302`（弹窗正文只有语句列表 + `confirmDangerHint`）
- 触发路径：GUI（SQL 标签页 → 取消勾选「事务包裹」→ 执行脚本）
- 问题：确认弹窗只展示语句，不展示「会用事务 / 不会用事务」「遇错是否停止」；而关闭事务后任一语句失败会**保留前面已提交的语句**（`drivers/*` 的 `failed=false` 路径），此时结果表与 toast 都不会告诉用户「已经部分提交」。确认弹窗无法让用户判断「这次会不会半提交」。
- 后果：一旦用户在之前的会话里为了别的目的关掉了「事务包裹」，之后每次执行脚本的确认框都不会提示这一点（它从来不显示该信息）；失败时数据处于半提交状态，UI 只提示第一条错误。前置条件：关闭事务 + 脚本中途失败。
- 证据：**已验证（静态）**。`:132` 存了 `useTransaction, stopOnError`，全文件没有读取 `confirm.useTransaction` 的地方；弹窗 JSX 中没有这两个词条。未做浏览器实测。
- 修复建议：确认弹窗正文加一行「事务：开/关；遇错：停止/继续」，事务关闭时用 warn 色提示「失败时前面语句不会回滚」；执行时使用确认时刻的快照而不是实时 state。

## E-6 [P2] 批量删除的确认只有一句数量：没有表名、没有主键样本，也没说明「全选」只覆盖当前页

- 位置：`src/client/DataView.tsx:821-833`（`message={t('confirmDeleteRows', { count: selected.size })}`）、`src/client/locale.ts:224`（「确认删除选中的 {count} 行？」）、`src/client/DataGrid.tsx:133-139`（全选 = `rows.every` → 仅当前页 `rows`，文案里没有表名占位符）
- 触发路径：GUI（数据标签页 → 勾选/全选 →「删除选中行」→ 确认）
- 问题：确认文案只有数量，三点缺失：① 不显示表名（多标签打开同构表时无法核对）；② 不显示任何将被删除的主键值（无法判断删的是哪批数据）；③ 「全选」复选框只选当前页已加载行，文案也没说「仅当前页 / 当前筛选结果」。而响应里的实际删除数也没有被使用（见 E-16）。
- 后果：不可逆（单条 `DELETE` 无撤销、无软删）。真实误删场景不是「全表被删」（分页机制反而限制了范围），而是「以为是筛选结果的一部分，其实删的是另一页同位置的行」「在 A 表标签里确认，实际作用于 B 表」。前置条件：`editable` 为真（当前只可能是 SQLite，见 E-2）。
- 证据：**已验证（静态）**。`buildDelete` 的 WHERE 是完整主键（`src/host/sql/pagination.ts:147-162`），所以删除范围本身正确；问题在文案不含可核对信息。未做浏览器实测。
- 修复建议：确认正文改成「表 `schema.table`：将按主键删除 N 行（当前第 P 页，共 M 行已加载；筛选：…）」，并列出前 5 个主键（`describeKey` 已有）；「全选」checkbox 旁标注「仅本页」。高风险场景可要求输入表名片段（服务端已有 `confirmName` 这类模式可复用）。

## E-7 [P2] 删除连接的文案在安抚用户，实际会永久丢掉保存的密码和该连接的全部历史

- 位置：`src/client/locale.ts:69`（`deleteHint`：「删除后只移除本机保存的配置，不会删除数据库中的数据。」）、`src/client/Panel.tsx:563-586`（确认正文 = `deleteHint` + 连接名，无 endpoint、无密码/历史提示）、`src/host/connections.ts:350-374`（删除后 `history.clearConnection`）、`src/client/Sidebar.tsx:344-346`（行内 hover 才出现的垃圾桶图标，紧邻「编辑」图标）
- 触发路径：GUI（侧栏连接行 → 垃圾桶图标 → 确认）
- 问题：文案只强调「不会删数据库」，没有说明两件不可逆的事：① 保存的密码（含 URL 里的凭据）**不会回显、删掉即无法找回**，需要重新向 DBA 索要；② 该连接的查询历史被立即清空。确认正文里连 endpoint 都没有，同名/近名连接无法区分。侧栏入口是 hover 才显示的单图标按钮，与「编辑」相邻，属于容易点错的位置。
- 后果：**不可逆的凭据与审计线索丢失**；数据库数据确实不受影响。可恢复程度：只能重建配置并重新输入密码，历史无法恢复。
- 证据：**已验证（静态）**。`connections.remove` 调 `history.clearConnection`（`:369`）与 `pool.invalidate`；`toView` 永不回显 password（`model.ts:547-575`），所以删除后无法找回。HTTP 路径的 `confirmName` 是 UI 自动填的（`Panel.tsx:576`），不构成人工二次核对。
- 修复建议：确认正文改为「将删除连接『name』（endpoint），并清空它的 N 条查询历史；已保存的密码会永久丢失，需要重新输入」，红色列出不可逆项；删除后提供 5 秒 undo（暂存记录到内存，或者把删除做成把记录移到 `deleted/` 而非直接抹掉）。

## E-8 [P2] 历史脱敏漏掉 Mongo JSON 里的 pwd/password 字段与连接串里的 userinfo 密码

- 位置：`src/host/history.ts:82-128`（SQL 规则全是关键字形态：`IDENTIFIED BY`/`PASSWORD(...)`/`SET PASSWORD` 等）、`:131-142`（Redis 规则同理）、`:157-169`（`kind === 'mongo'` 直接走 SQL 规则，没有 JSON 键规则）、`src/host/data-nosql.ts:284`（Mongo 读操作把 `JSON.stringify(operation)` **整份**写进历史，含 `filter`）
- 触发路径：GUI / 模型工具（`db_mongo_query` 的 filter 里带 `{"password": "..."}`；SQL 里粘贴 `scheme://user:pass@host` 形式的连接串）
- 问题：规则只认「密码关键字 + 字面量」，不认 ① JSON 键 `password`/`pwd`/`pass`；② URL userinfo。`db_mongo_query` 以 `filter: {"password":"hunter2"}` 查询时，整份操作对象进 `history.json`（0600）并被 `db_query_history` 原样返回给模型。FIXLOG §6.2 只记录了「注释里的密码」这一个边界，这两个没有记录。
- 后果：凭据以明文落到 `history.json` 并进入模型上下文（敏感面与 REVIEW #22 同级），且历史在「删除连接」之前一直存在。不可逆性：一旦落盘并被读回，密码已经扩散（日志/会话记录），无法收回。前置条件：用户或模型按密码字段查询（或粘贴连接串执行）。
- 证据：**已验证**。`poc3-redact.mjs`：`db.createUser({user:"app", pwd:"hunter2"})`、`db.changeUserPassword("app","hunter2")`、`{"updateUser":"app","pwd":"hunter2"}`、`SELECT 'mysql://root:hunter2@db.example.com/app'` 全部原样输出；`AUTH/HELLO/CONFIG SET requirepass/ACL SETUSER/MIGRATE … AUTH` 与 `ALTER USER … IDENTIFIED BY`/`SET PASSWORD`/`IDENTIFIED … AS`/`ALTER ROLE … PASSWORD` 均正确打码（13/17 通过）。
- 修复建议：为 `kind==='mongo'` 增加 JSON 键规则（`"pwd"\s*:\s*"…"`、`"password"`、`"pass"`、`"secret"`、`"token"`，大小写不敏感，保留键名）；SQL 侧补 `[a-z][a-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@` 的 userinfo 打码；`data-nosql.ts:284` 写历史前对 operation 做结构化脱敏（只脱敏值，保留查询形状）。

## E-9 [P2] 历史文本被截断到 8192 字符且无任何标记，从历史「恢复成 SQL 标签」再执行会执行半截脚本

- 位置：`src/host/history.ts:196`、`:305`（写入与读回都 `.slice(0, LIMITS.historyTextChars)` = 8192）、`src/protocol.ts:337`、`src/client/HistoryView.tsx:62-73`（`openEntry` 把 `entry.text` 直接塞进 `initialSql`）、`src/client/SqlView.tsx:35`（编辑器初始值）、`:115-143`（执行脚本）
- 触发路径：GUI（历史页 → 点一条长 SQL → 新标签 → 执行）
- 问题：截断点可能在语句中间（字符串字面量、`BEGIN…COMMIT` 之间、多语句之间的任意位置），历史页没有「已截断」角标，`title` 也只给截断后的文本；`openEntry` 恢复成可执行标签后按 Enter/点执行不会提示「这不是原文」。
- 后果：执行被截断的脚本可能产生意料外的语句（例如截断在 `INSERT … VALUES ('aaa` 处直接语法错误，或截断掉 `WHERE` 后半段导致影响面变化），且用户在编辑器里看到的就是那段文本，很难意识到它不完整。前置条件：单条 SQL > 8192 字符（大 INSERT / 存储过程常见）且用户从历史恢复执行。
- 证据：**已验证**。`poc5-history.mjs`：9037 字符的 INSERT → 落盘 8192 字符，尾部停在 `'aaaa…`（`"...aaaaaaaaaaaaaaaaaaaaaaaa"`），无标记字段。
- 修复建议：新增 `truncated?: boolean`（或保留 `textLength`），历史页显示「已截断」徽标；恢复成标签时在编辑器首行插入 `-- 历史记录已截断，请勿直接执行`（注释不影响语法），或干脆禁止对截断条目「执行」；更好的做法是把完整 SQL 落旁路文件、历史只存摘要。

## E-10 [P2] 原子写没有 fsync：断电/崩溃可能留下 0 字节配置，直接触发 E-4 的整份留档

- 位置：`src/host/store.ts:83-100`（`writeFile` + `rename`，没有 `fsync` 文件、也没有 fsync 目录）、`:151-163`（读到 0 字节即 JSON 解析失败 → 留档 + 空状态）
- 触发路径：配置文件（硬断电、强制 kill、文件系统崩溃、磁盘满/写入中断）
- 问题：`tmp+rename` 保证「读者不会看到半截 JSON」，但不保证「崩溃后看到的是新内容」。文件名先落盘、数据块后落盘的顺序没有屏障，崩溃后可能得到 0 字节或部分内容的 `connections.json`；此时插件把整份配置当损坏留档，从空状态启动。
- 后果：与 E-4 相同（应用内整份丢失，留档可手工恢复），但触发条件更「无辜」——用户没做错任何事，一次断电即可。0 字节的留档等于没有备份内容。
- 证据：**部分已验证**。`poc1-store.mjs` C 段用 0 字节文件模拟崩溃后的落盘结果，确实触发留档+空启动，且留档内容为 0B；`writeAtomic` 中没有 `fsync`/`fdatasync` 调用（已验证-静态）。真实的断电时序未实测。
- 修复建议：写临时文件后 `fsync` 文件句柄、`rename` 后再 `fsync` 目录（Node 可用 `fs.promises.open` + `handle.sync()`，目录 fsync 在 macOS 上可降级为尽力而为）；同时保留上一版 `.bak`（rename 前 copy），让「0 字节新文件」永远不至于成为唯一份。

## E-11 [P3] 历史写盘去抖 + 卸载时 `void flush()`：最后一批历史可能丢失

- 位置：`src/host/history.ts:235-272`（200ms 去抖，`writePending` 失败后只置 `dirty` 不重新排程）、`index.ts:89-92`（`ctx.effect` 清理函数里 `void history.flush()`，不 await 也不阻塞进程退出）、`src/host/limits.ts:25`
- 触发路径：配置文件（插件禁用/卸载、进程退出、崩溃）
- 问题：`add()` 只更新内存并排一个 200ms 定时器；进程在窗口内退出就丢最后一批。禁用/卸载时的 `flush()` 返回的 promise 没人等，宿主可能立刻结束；失败后 `dirty=true` 但不再安排重试，要等下一次 `add()`。
- 后果：丢失最近 ≤200ms 的查询历史（审计线索），不影响配置与数据库。可逆性：不可恢复，但内容价值低。
- 证据：**已验证**。`poc5-history.mjs`：`add()` 后立即读文件 → 「文件还不存在」，等待 300ms 后才出现；`index.ts:91` 的 `void` 是静态证据。
- 修复建议：`flush()` 在清理函数里返回 promise 并让宿主等待（`ctx.effect` 支持 async cleanup 时需要宿主配合，至少改为同步 `fs.writeFileSync` 兜底）；`writePending` 失败时重新 `schedule()` 并退避重试。

## E-12 [P3] `sanitize` 静默丢弃单条脏记录；超 200 条截断后下一次写盘即永久删除

- 位置：`src/host/connections.ts:84-105`（非对象、缺 `id` 的记录 `continue`，**不 report**；超 `LIMITS.maxConnections=200` 才 report 且不写回原文件）、`src/host/store.ts:184-197`（下一次任意 `update()` 用内存快照整份写盘）
- 触发路径：配置文件（手工编辑、半损坏、未来字段迁移；或连接数 >200）
- 问题：单条脏记录被无声跳过，日志里什么都没有；只要发生一次任意写（改备注、加连接、删连接），内存里已被截断的集合就覆盖原文件，被丢的记录**永久消失**。超限场景虽然打了一条 report，但同样在下一次写盘时变成永久截断，且 report 只进日志。
- 后果：连接记录静默丢失（密码与备注随之丢失），不可逆（无留档，因为不是「整份损坏」）。前置条件：文件里存在不合法记录或 >200 条。
- 证据：**已验证**。`poc1-store.mjs` B 段：4 条记录中含 2 条脏记录 → 保留 2 条、`reports: []`；随后一次 `update` 后磁盘只剩 2 条。FIXLOG 的「P3：超过 200 条连接截断启动而不是留档」明确接受截断，但没有考虑「下一次写盘即永久丢」。
- 修复建议：丢每条记录时都 `report`（含索引与 id），并在 UI 显示「N 条连接记录无法解析，已跳过」；截断/跳过的场景改为「不写回原文件」或写回前先留档 `.dropped-<时间戳>.json`。

## E-13 [P3] SQLite 的「已存在库」路径完全不受限；相对路径按宿主 cwd 解析；相对 `DSH_HOME` 会把含明文密码的状态落进工作区

- 位置：`src/host/model.ts:225-230`（`~` 展开 + 相对路径按 `process.cwd()` 解析）、`src/host/model.ts:283-289`（SQLite `host` 只校验长度 4096，不校验目录）、`src/host/sqlite-create.ts:97-137`（**只有创建**走敏感目录黑名单 + `wx` + 0600）、`src/host/paths.ts:31-35`（`DSH_HOME` 直接 `resolve()`，相对值按 cwd）
- 触发路径：GUI（连接表单填任意路径）/ 模型工具（`db_connection_create` 的 `host`）
- 问题：① 创建新库有黑名单，但**打开已存在文件没有任何限制**：可以连接到任意 SQLite 文件（其它插件状态、应用数据），一旦开启 `allowWrites`，UI 的删行/导入会直接作用于它；② 相对路径以宿主进程 cwd 为基准，换个目录启动 dsh 指向的是另一个库（创建/更新时会被规范成绝对路径，但手工写入的存量记录不会）；③ `DSH_HOME` 若写成相对路径（如 `./.dsh`），`connections.json`（明文密码，0600）会落在工作区里，容易被 `git add`/`git clean` 带走。
- 后果：可读取任意本地 SQLite 库、在任意可写目录建空文件（已有限制）；误连生产库后删行是不可逆的。属于「工具本来的能力」但缺少范围提示，且 REVIEW #24 修复只覆盖创建侧。
- 证据：**部分已验证**。`poc4-sqlite-create.mjs`：已存在文件被拒（`wx`，内容仍为 `IMPORTANT DATA`，实测安全）、新库 0600、深层不存在的目录会被 `mkdir -p` 一次性创建（目录 0755）；`paths.ts` 的 `resolveDshHome({DSH_HOME:'relative/home'})` → `/private/tmp/audit-e/relative/home`（cwd 拼接，实测）。「已有库路径不受限」为静态证据（`model.ts` 无目录校验）。
- 修复建议：连接已有的 SQLite 文件时，若不在「用户显式加入的允许目录」内，保存/连接前给一次红色确认（展示绝对路径与文件大小/最近修改时间）；相对路径在 `normalizeComplete` 中直接报错，要求绝对路径；`DSH_HOME` 为相对值时打印告警并在 README 注明风险。

## E-14 [P3] 「创建空库」在 API 层写死 `confirm: true`，UI 没有二次确认

- 位置：`src/client/api.ts:299`（`sqliteCreate` 固定 `body: { path, confirm: true }`）、`src/client/ConnectionForm.tsx:278-296`（点按钮直接调）、`src/host/sqlite-create.ts:103-105`（服务端确实要求 `confirm === true`）
- 触发路径：GUI（连接表单 → 填路径 →「创建空库」）
- 问题：服务端的「显式确认」被客户端常量满足，用户点一下就创建文件（以及不存在的父目录）。不会覆盖已有文件（`wx`，已实测），所以破坏面仅限「在意外位置创建空文件/目录树」。
- 后果：误触可产生垃圾文件/目录（例如把路径误放进项目目录并建出一串目录），不可逆但影响很小。前置条件：点错按钮或路径写错。
- 证据：**已验证（静态 + 实测不覆盖）**。`poc4` 的 confirm=false 用例被服务端拒绝，证明服务端门禁有效，只是客户端绕过了人工确认。
- 修复建议：与 Project 其它危险动作一致，先用 `ConfirmDialog` 展示规范化后的绝对路径再发请求；`api.sqliteCreate` 的 `confirm` 改由调用方传入。

## E-15 [P3] 单元格失焦即计入待保存（值没变也算）；MySQL 同值 UPDATE 可能返回 affectedRows=0 而误报「记录可能已被删除」

- 位置：`src/client/DataGrid.tsx:100-131`（`commit` 在 `onBlur` 触发，未比较新旧值）、`:257`（`onBlur={commit}`）、`src/host/data-sql.ts:881-883`（`affectedRows === 0` → `CONFLICT`「记录可能已被修改或删除」）
- 触发路径：GUI（点进单元格 → 直接点别处/切标签）
- 问题：点一下单元格再离开就会产生一条「未保存修改」，工具栏出现「保存修改」，`dirty` 为真、关闭标签会弹「未保存」确认——用户以为改了什么。真正保存时发出的是同值 `UPDATE`；MySQL 服务器默认返回的 `affected_rows` 是**变更行数**（未设 `CLIENT_FOUND_ROWS` 时为 0），于是服务端抛 `CONFLICT`，界面提示「记录可能已被修改或删除」。
- 后果：不破坏数据，但会让人误以为并发冲突而刷新/重试，制造困惑；脏标记也会误导关闭标签时的确认。前置条件：MySQL + 同值更新（`CLIENT_FOUND_ROWS` 是否由 mysql2 设置**未实测**，若默认设置则不触发）。
- 证据：**部分已验证**。`commit` 无变更判断是静态确定；MySQL `affected_rows` 语义与 mysql2 客户端 flags 未在本机实测（本机无 MySQL），故标为未实测。`CONFLICT` 分支是已验证静态。
- 修复建议：`commit` 先比较「编辑后的值」与当前值，相同则直接退出（不写 `changes`）；服务端 `updateRow` 把 `affectedRows === 0` 与 `matched === 0` 区分开（PG/MySQL 可查 `ROW_COUNT()` 或使用 `SELECT … FOR UPDATE` 预检查）。

## E-16 [P3] 删除行的成功提示用「请求的 key 数量」而不是实际 affectedRows；Mongo 覆盖写用 matched

- 位置：`src/client/DataView.tsx:378`（`onToast('ok', t('rowsAffected', { count: keys.length }))`，`api.deleteRow` 的 `affectedRows` 被丢弃）、`src/host/data-sql.ts:925-928`（返回 `affectedRows`）、`src/client/MongoView.tsx:311`（`count: response.matched`）
- 触发路径：GUI（批量删行 / Mongo 覆盖写）
- 问题：若某些主键在确认与提交之间已被其它客户端删除，实际删除数 < 请求数，提示仍然显示全部数量；Mongo `replaceOne` 的 `matched=0` 也显示成「影响 0 行」但流程照常关闭并刷新。
- 后果：提示与实际不符（低危），可能掩盖并发删除/连接打错库这类线索。
- 证据：**已验证（静态）**。
- 修复建议：使用响应里的 `affectedRows`/`deleted`；数量不符时提示「请求 N 行，实际影响 M 行」。

## E-17 [P3] 草稿会被静默丢弃：Redis 切键/切库丢掉未保存字符串；页面刷新/面板卸载丢掉 SQL 与行编辑

- 位置：`src/client/RedisView.tsx:299-315`（`selectKey` 直接重置 `stringDraft` 等，无脏检查）、`:318-331`（`changeDatabase` 同样）、`src/client/Panel.tsx:63`（tabs 是组件内 state，页面刷新/面板卸载即全丢，没有 `beforeunload`）
- 触发路径：GUI（Redis 编辑值后点另一个键；SQL 写了草稿后刷新页面/关闭 DSH 页面）
- 问题：`DataView` 的未保存行修改有 `guardPending`，SQL 有 dirty 关闭确认（标签内切换是安全的，`Panel.tsx:514-525` 让所有标签保持挂载）；但 Redis 的输入框草稿、以及「浏览器刷新 / 面板被卸载」这条路径没有任何保护（插件组件不注册 `beforeunload`）。
- 后果：丢失的是本地草稿（不涉及数据库写入），不可恢复。属于「误操作面」的体验缺失。
- 证据：**已验证（静态）**。
- 修复建议：Redis 值/字段输入同样接 `onDirtyChange`，切键/切库前走 `ConfirmDialog`；`Panel` 注册 `beforeunload`（有 dirty 标签时 `preventDefault`）。

## E-18 [P3] 删除确认框没有 busy 态，重复点击会重复提交；错误 toast 6 秒后自动消失

- 位置：`src/client/ui.tsx:326-331`（`ConfirmDialog` 的按钮不接收 `loading/disabled`）、`src/client/DataView.tsx:356-386`（`onConfirm` 后弹窗在成功前一直开着，按钮可再点）、`src/client/Panel.tsx:76-84`（error toast 6s 自动关闭）、`src/client/MongoView.tsx:570-582`（覆盖写确认同样无 busy）
- 触发路径：GUI（连点两次「删除」/「保存」）
- 问题：确认框在请求进行中不禁用按钮，快速双击会发两次请求。行删除按主键幂等（第二次影响 0 行）、Mongo 覆盖幂等，危害有限，但导入/脚本类动作若共用该模式就会重复写入（脚本弹窗有 `loading={running}`，是安全的）。
- 后果：低危（重复请求、重复 toast）；错误 toast 消失后只留下不刷新的表格，用户可能以为操作没发生而重试。
- 证据：**已验证（静态）**。
- 修复建议：给 `ConfirmDialog` 增加 `busy` 参数（透传 `loading` + 禁用两个按钮）；删除/覆盖这类失败时把错误保留在页面内联横幅而不是仅 toast。

## E-19 [P3] 两处文案与语义不符：纯读脚本也提示「会修改数据或结构」；「清空历史」未说明范围是全部连接

- 位置：`src/client/locale.ts:137`（`confirmDangerHint`）、`src/client/SqlView.tsx:297`（不论脚本分类都显示该文案）、`src/client/HistoryView.tsx:146-157`（`message: '清空历史?'`，实际 `api.clearHistory()` 清全部）、`src/client/locale.ts:139-141`
- 触发路径：GUI（SQL「执行脚本」确认框；历史页「清空历史」）
- 问题：确认框对纯 SELECT 脚本也自称「会修改数据或结构」，危险动作的文案因此失去区分度（用户对确认框的信任被稀释）；「清空历史」按实现清的是所有连接的历史，文案没写范围，也没有条数。
- 后果：文案误导，不直接造成数据损失。
- 证据：**已验证（静态）**。
- 修复建议：按 `dangerous/hasWrite` 选文案（纯读用「将以只读事务执行 N 条语句」）；清空历史文案写明「清空全部连接共 N 条历史，不可恢复」。

## E-20 [P3] Redis 键删除的确认只显示键名，不显示类型与元素数量（与 D-5/D-16 互补）

- 位置：`src/client/RedisView.tsx:573-588`（`message = t('confirmDeleteKey', { key })`）、`src/client/locale.ts:225`
- 触发路径：GUI（Redis 键详情 →「删除键」）
- 问题：同一个「删除键」按钮，删一个 2 字节的 string 和删一个 10 万字段的 hash 在确认框里长得一样；键类型、`TTL`、元素数都在界面上有（`value.type`/`value.length`/`ttlMs`）却没进确认文案。
- 后果：不可逆的整键删除，用户缺少判断依据。前置条件：误点删除键（有确认，风险已被显著降低）。
- 证据：**已验证（静态）**。
- 修复建议：确认文案带上 `type`、元素数、TTL：「删除 hash 键 `user:1`（12,431 个字段，剩余 TTL 3h）？不可恢复」。

---

## 已核查、未发现问题的项（避免误报）

1. **确认弹窗的键盘默认值是安全的**：`ConfirmDialog` 通过 `Modal` 渲染，`ui.tsx:236-247` 把焦点给 `focusableElements(root)[0]`，DOM 顺序上第一个可聚焦元素是右上角关闭按钮（`ui.tsx:294-296`），因此**默认聚焦是「关闭/取消」而不是「确认」**；`Escape` 关闭（`ui.tsx:263-267`）、点击遮罩关闭（`:251-253`）、`Enter` 只激活当前聚焦按钮——**不会** Enter 直接确认；Tab 循环有焦点陷阱（`:268-289`）。这一项比「默认聚焦确认按钮」的实现安全。
2. **重试不会重复提交写操作**：`ErrorBanner.onRetry` 的调用点全部是只读函数——`DataView.tsx:684`（重载 describe）、`:700`（`load()`）、`MongoView.tsx:477`（`runQuery`）、`RedisView.tsx:972/1014`（SCAN / 读值）、`Sidebar.tsx:155/226/360`（重载树）、`Panel.tsx:434`（`loadState`）、`HistoryView.tsx:138`（重读历史）；`SqlView` 的错误横幅根本没有重试按钮。未发现任何重试落到写接口。
3. **面板挂载/切换/刷新不触发写**：各视图的 mount effect 只调 `state`/`databases`/`tables`/`rows`/`find`/`scan`；没有 `setInterval` 自动刷新；`Panel.refresh` 只清树缓存 + `loadState()`。
4. **单元格编辑不直连数据库**：编辑只进 `changes`（按主键快照），保存要经过「dryRun 预览（含 SQL + 参数）→ 确认 → 逐行提交」，成功关闭、失败保留并列出主键+错误（`DataView.tsx:285-354`、`:766-799`）。`buildUpdate/buildDelete` 的 WHERE 使用完整主键（`sql/pagination.ts:117-162`），没有「空 key = 全表」的窗口。
5. **本地文件权限与原子性（单进程内）成立**：目录 0700、文件 0600、tmp + `rename`、损坏先留档、留档名带随机后缀（`store.ts:72-139`）。`poc7-perm.mjs`：目录 `700`、文件 `600`，明文密码确实在文件里（0600）；留档文件同样 `600` 且保留明文。
6. **SQLite 建库不覆盖已有文件**：`sqlite-create.ts:112` 用 `open(target,'wx',0o600)`，`poc4` 实测已有文件内容原样保留、新库为 `0600`、敏感目录按展开路径+真实祖先判断。
7. **删除连接有服务端名字校验**：`connections.remove` 要求 `confirmName` 完全一致（`connections.ts:353-361`），模型工具必须知道名字才能删；UI 是程序自动填充（不构成人工核对，见 E-7）。
8. **密码不回显、URL 脱敏**：`toView` 永不返回 password，`maskUrl` 对 userinfo 与敏感 query 打码（`model.ts:462-511`、`:547-575`）；URL 编辑态只读、提交前拒绝 `***:***`（`ConnectionForm.tsx:225-237`）。
9. **历史脱敏对关键字形态有效**：`poc3-redact.mjs` 中 `ALTER USER … IDENTIFIED BY`、`SET PASSWORD`、`IDENTIFIED … AS`、`ALTER ROLE … PASSWORD`、`AUTH`、`HELLO … AUTH`、`CONFIG SET requirepass`、`ACL SETUSER >pass`、`MIGRATE … AUTH` 全部正确打码（13/17）。

## 与 REVIEW.md / FIXLOG.md / D-nosql.md 的关系（已修项复核）

- **P1-25 / P1-32（行编辑按主键快照、dryRun 显示参数、成功后关闭）**：实现确实按主键快照与参数预览，但主键来源被改成客户端 `column.key === 'PK'`（`DataView.tsx:187-190`），与服务端 `/^(pri|pk|p)$/i` 分叉，导致 MySQL/PG 整体不可编辑（E-2）。属于**修复引入的新回归**，且没有组件测试兜住（`test/client-fixes.test.mjs` 只覆盖纯模块）。
- **P1-22（历史脱敏）**：SQL/Redis 关键字形态已修且有效；`FIXLOG §6.2` 已记录「注释正文里的密码」这一边界（`poc3` 复现仍在），本报告补充两个未记录的缺口：Mongo JSON 键与连接串 userinfo（E-8）。
- **P1-24（SQLite 任意路径 / 0644）**：创建侧的 `wx` + 0600 + 敏感目录黑名单已实测有效；**打开已存在库的路径仍不受限**，属未修完的部分（E-13）。
- **存储「损坏先留档」**：行为正确，但「整份留档 + 空启动」在 UI 完全没有回显，且无 fsync、无跨进程锁（E-4/E-1/E-10）。FIXLOG 的「并发 update 不丢更新」只覆盖单实例（`test/connections-store-fixes.test.mjs:620`）。
- **与 D-nosql.md 去重**：Redis 写命令面过宽、`RENAME` 覆盖、命令台 `DEL` 无审批、确认框不显示库号属于 D-5/D-16 的范围，本报告不重复；E-20 只补充「结构化删键确认不显示类型/数量」，E-3 补充「SQL 脚本历史被记成功」这一 D-8（NoSQL 写不进历史）之外的相邻事实。

## 结论

### 最容易被误触导致不可逆后果的 3 个交互

1. **数据标签页「全选 → 删除选中行」**（`DataView.tsx:821-833` + `DataGrid.tsx:133-139`）。全选只覆盖当前页，确认框却只有一个数字：没有表名、没有主键样本、不说明范围，也不提示不可恢复。多标签打开同构表、或翻页后残留选择认知时，删错批次是最现实的不可逆路径。
2. **侧栏连接行的垃圾桶图标 →「删除连接」**（`Sidebar.tsx:344-346` + `Panel.tsx:563-586`）。hover 才出现的单图标、紧邻编辑按钮；确认文案还主动安抚「不会删除数据库中的数据」，却不说已保存的密码与全部查询历史会永久丢失、无法找回。一次点错就需要重新向 DBA 要密码。
3. **SQL 编辑器「执行脚本」**（`SqlView.tsx:253` + `:279-302`）。破坏面最大的入口（`DROP TABLE`/`DELETE` 全在这里），但确认框只列语句，不显示事务开关与回滚语义；失败后结果区还会把已回滚的语句显示成「影响 N 行」、历史记成绿色成功（E-3/E-5）。误触概率低于前两条，但**一次误判的代价最高**，而且它会主动引导用户二次写入。

补充：确认弹窗本身「默认聚焦取消、Enter 不确认、Esc 取消」是安全的，所以以上三条的共同问题是**确认信息不足**，而不是「没有确认」。

### 「本地状态」是否会整份丢失

**会，但通常留有原件；真正的风险是「应用内整份消失 + 用户不知道去哪恢复」。**

- 触发链条：① 版本不匹配 / JSON 损坏 / 断电后的 0 字节文件 → `store.readOnce` 判定不可解析 → 整份改名为 `connections.corrupt-<时间戳>-<随机>.json`，内存从空文档启动（E-4/E-10，`poc1` 已实测）。此时磁盘上仍有完整明文（含密码）备份，**可手工恢复**，但 UI 只显示「还没有连接」，无横幅、无入口。
- ② 跨进程并发写 → 后写者用旧快照整份覆盖，**没有任何留档**（E-1，`poc2` 已实测）。这是本报告里唯一「真正意义上不可逆」的本地状态丢失路径，前置条件是需要两个宿主实例先后各写一次。
- ③ 单条脏记录被 `sanitize` 静默丢弃、或 >200 条被截断后下一次写盘（E-12，`poc1` 已实测）：丢掉的是**部分**连接，且无留档。
- 权限与凭据本身是合格的：目录 0700、文件 0600、密码明文落盘但仅本人可读（`poc7` 实测）；留档文件也是 0600，但会一直累积明文密码，没有清理机制。

因此判断是：**「整份丢失」目前依靠「留档 + 手工恢复」兜底，属于可恢复级别，不是物理删除；但 UI 缺乏任何告知与恢复入口，且跨进程覆盖会绕过留档——这一条应当优先修。**
