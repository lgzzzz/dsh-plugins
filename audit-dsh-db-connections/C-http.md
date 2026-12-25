# 审计 C：Web/HTTP 写通道与审批绕过

- 审计对象：`/Users/lz/dsh-plugins/dsh-database-workbench`（DSH 数据库客户端插件）
- 审计范围：`src/host/http.ts`、`src/host/data.ts`、`data-sql.ts` / `data-nosql.ts` 的 HTTP 入口、`src/protocol.ts`、`src/client/api.ts`、`index.ts` 的 `webServer` 注册、`test/http-tools.test.mjs` / `test/http-approval-fixes.test.mjs`
- 审计方式：只读代码审计 + 用导出的纯函数 `createApiHandler` 构造真实服务（真实 `node:sqlite` 驱动）在 `/private/tmp/audit-c/` 下做 PoC；未对任何用户已保存连接或真实数据库执行写操作，未启动新服务器，未修改本机 dsh 配置。
- PoC：`/private/tmp/audit-c/poc.mjs`（主流程，31/31 断言通过）、`/private/tmp/audit-c/attach.mjs`（ATTACH 写外部文件）
- 历史修复检索：`REVIEW.md` 第 118 行 #23、`FIXLOG.md` P1-23（“危险确认只是客户端布尔：设计性接受”）、P0-4（仅修工具通道的 `allowWrites` 自提权）、P1-27 / P1-30（客户端两阶段确认与 `replaceOne` 确认）。本报告的 C-1/C-2/C-4/C-5/C-6 均为上述修复未覆盖的新面，或指出“设计性接受”的前提不成立。

> 结论先行：**数据层对 `allowWrites` 的检查是完整的（矩阵里没有任何数据写端点漏检），但 HTTP 通道没有任何用户审批；而 `allowWrites` 这个唯一的硬门槛，又被同一个 HTTP 通道上的 `/action` 无审批打开。危险操作的 `confirm` 全部由请求体自证。因此“模型/本机脚本不能绕过审批”在当前实现下不成立。**

---

## C-1 [P0] HTTP 写通道完全不经过用户审批：同一本机进程两步即可 DROP 任意已保存连接的表

- 位置：`src/host/http.ts:339-360`（`/action`）、`src/host/http.ts:451-464`（`/script`）、`index.ts:94-98`（审批只挂在 `tools/pre-execute`）、`src/host/approval.ts:119-195`（只认 5 个工具名）
- 触发路径：本机同用户进程 / 具备 bash 能力的模型 → 带会话 cookie `POST /db-connections-api/action`（打开写开关）→ `POST /db-connections-api/script`（`confirm:true` 执行 DROP）
- 问题：
  1. 插件的两处“用户确认”只有：连接级 `allowWrites` 开关、`tools/pre-execute` 审批。后者只监听模型发起的 `db_*` 工具调用；HTTP 端点由宿主 `webServer` 直接分发到 `createApiHandler`，**从不触发 `tools/pre-execute`**。
  2. `/action` 的 `update` 直接调用 `connections.update(body.id, body.patch)`，`patch.allowWrites` 不受任何确认约束（`src/host/connections.ts:271-310`）。工具侧 P0-4 的修复（`src/host/approval.ts:139-145`）对 HTTP 完全无效。
  3. 认证边界是“同源浏览器会话”，由宿主 `webServer` 前缀默认 `required` 保证（`dsh-host-webserver` 的 `WebRoute.auth` 默认 required）。但浏览器会话 cookie 的签名密钥持久化在 `$DSH_HOME/.credentials.yaml`（`~/.dsh/.credentials.yaml`，实测权限 `-rw------- lz:staff`），任何以该用户身份运行的进程都能读取并自签合法 cookie；DSH 自带的 `dsh-web-ui-access` 技能即把“脚本生成 cookie 访问本机 Web UI”作为受支持能力。`SameSite=Strict` / `HttpOnly` 只能防浏览器跨站，防不了同用户进程。
  4. 认证之后没有任何“人类在场”的证明：`/action` 改配置、`/script` 执行危险 SQL 都不需要用户点击。
- 后果：**可以造成不可逆数据库修改**。前置条件仅为：(a) 目标连接已保存（无需知道其密码）；(b) 调用方以同一 OS 用户身份运行并能拿到/自签会话 cookie。两步请求即可从“只读连接”变成“执行 DROP / TRUNCATE / 批量 DELETE”。如果连接本来就开着 `allowWrites`（GUI 写操作的常见状态），只需一步 `/script`。
- 证据（已验证，`poc.mjs` 步骤 1→2→4）：
  ```js
  // 1) allowWrites=false 时确实被数据层挡住
  POST /script {connectionId, sql:"DROP TABLE users", confirm:true}
  → 403 {"error":{"code":"WRITES_DISABLED"}}

  // 2) /action 无确认打开写开关（响应里 allowWrites 已为 true）
  POST /action {action:"update", id:connId, patch:{allowWrites:true}}
  → 200 {"ok":true,"connection":{...,"allowWrites":true}}

  // 3) 立刻执行 DROP，confirm 由请求体自己给
  POST /script {connectionId, sql:"DROP TABLE users", confirm:true}
  → 200 {"ok":true,"statements":[{"statementClass":"dangerous","sql":"DROP TABLE users"}]}
  // sqlite_master 中 users 已消失
  ```
  审批监听器（`index.ts:94-98`）只对工具调用生效：
  ```ts
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decidePreExecute(exec as PreToolExec, connections)
    ...
  ```
  而 `decidePreExecute` 的分支只覆盖 `db_connection_create/update/delete`、`db_execute`、`db_mongo_write`、`db_redis_command`（`approval.ts:123-192`）。同用户进程还可直接读取 `$DSH_HOME/state/db-connections/connections.json`（0600、密码明文）或用 GUI 的 `/action` 流程，因此这条审批边界本身不具备 OS 级隔离强度——它防的是“模型误操作”，而本报告证明模型可以合法绕开它。
- 修复建议：
  1. **把 `allowWrites` 变更移出 `/action` 的通用 update**：只允许一个专用端点，且要求服务端可验证的用户确认（见下条的一次性令牌），或干脆只允许浏览器 UI 内的显式对话框 + 重新输入连接名。
  2. HTTP 写端点接入与 `tools/pre-execute` 同源的审批服务（宿主若没有可用于 HTTP 的审批通道，就实现服务端一次性确认令牌：`dryRun` 返回 `confirmToken = HMAC(action+params+expiry)`，执行时必须回传，令牌单次有效、与参数哈希绑定、TTL ≤ 60s，且**不能由请求体自行构造**）。
  3. 对“已保存连接”增加按连接的 HTTP 写授权（默认关闭），把“GUI 写”与“任意同源调用写”区分开。

---

## C-2 [P0] 危险操作确认是请求体布尔值，服务端没有真实确认；FIXLOG P1-23 的“设计性接受”前提不成立

- 位置：`src/host/data-shared.ts:227-230`、`src/host/data-sql.ts:580-586`、`src/host/data-nosql.ts:300-306`、`src/host/data-nosql.ts:392-399`、`src/host/http.ts:451-461`、`src/client/api.ts:299`
- 触发路径：任何能打 HTTP 的调用方（本机进程、脚本、模型），直接把 `confirm: true` 写进 JSON body
- 问题：服务端唯一的“二次确认”是 `requireDangerousApproval(approved, confirm, ...)`：
  ```ts
  export function requireDangerousApproval(approved: boolean, confirm: boolean, message: string): void {
    if (approved || confirm) return
    throw new DbError('APPROVAL_REQUIRED', ...)
  }
  ```
  `approved` 仅由工具层硬编码 `approved: true` 传入（`tools.ts:459/489/583`）；HTTP 路由只透传 `body.confirm`（`http.ts:460`），不注入、也不可能注入用户意愿。因此 `confirm:true` 等价于“调用方自称已确认”。GUI 客户端甚至把 `confirm:true` 写死：`sqliteCreate: (path) => request(..., { body: { path, confirm: true } })`（`client/api.ts:299`），证明该字段不是人类交互的产物。
- 后果：**DROP / TRUNCATE / FLUSHALL / deleteMany({}) 等不可逆操作只需 allowWrites + 一个自填布尔**。与 C-1 组合时零用户确认。`FIXLOG.md` §4.2 的接受理由是“宿主已拒绝异源 Origin，cookie 为 HttpOnly+SameSite=Strict，跨站 CSRF 不成立；残余风险是同源脚本——与直接操纵 UI 等价”。该推理漏掉了：同源脚本并不需要浏览器，任何同用户进程都能自签 cookie（C-1），所以残余风险不是“等价于操纵 UI”，而是“完全没有人类参与”。同时 P1-23 只覆盖了 `requireDangerousApproval`，没有覆盖 `/action` 的 `allowWrites` 提权。
- 证据（已验证，`poc.mjs` 步骤 4 与步骤 3b）：
  ```text
  POST /script {sql:"DROP TABLE users"}                 → 403 APPROVAL_REQUIRED（confirm 缺失时确实拦）
  POST /script {sql:"DROP TABLE users", confirm:true}   → 200，表被删除
  POST /script {sql:"DELETE FROM no_such_table"}        → 200 {"ok":true,"results":[{"ok":false,...}]}
  ```
  单测本身也在固化这一语义：`test/http-approval-fixes.test.mjs:542-548` 断言“带 `confirm:true` → 200”，即测试认可调用方自证。
- 修复建议：把 `confirm` 从“布尔”改为服务端签发的一次性令牌（绑定连接、操作类型、SQL 哈希、过期时间），令牌只能通过用户交互路径获得；或者对 HTTP 危险操作要求连接级“允许危险操作”开关，且该开关只能由 UI 显式打开（不能被 `/action` 修改）。在令牌落地前，至少对 `/script` 的 `dangerous` 语句强制要求 `dryRun` 先返回 `confirmToken`。

---

## C-3 [P1] 批量 DELETE / UPDATE 只需 allowWrites，不需要任何 confirm；`key` 可用非唯一列，影响行数不受 500 上限约束

- 位置：`src/host/data-sql.ts:577-586`（只有 `dangerous` 才要求确认）、`src/host/data-sql.ts:890-932`（`deleteRow`）、`src/host/http.ts:411-432`
- 触发路径：`POST /script {sql:"DELETE FROM t"}` 或 `POST /rows/delete {table, keys:[...500]}`；可循环调用直到全表清空
- 问题：
  1. SQL 分类器把 `INSERT` / `UPDATE` / `DELETE` 等 DML 归为 `write`，`DANGEROUS_KEYWORDS` 才是 `DROP` / `TRUNCATE` 等（`sql/safety.ts:47-95`），而 `runScript` 只对 `dangerous` 调 `requireDangerousApproval`。`DELETE FROM t`（无 WHERE）不是 dangerous。
  2. `/rows/delete` 的 `keys` 上限是“500 个 key 谓词”，不是 500 行；`buildDelete`（`sql/pagination.ts:147-165`）只把 key 对象的列拼成 `WHERE c = ?`，**不校验这些列是不是主键**。因此传一个非唯一列（如 `keys:[{grp:"same"}]`）一次就能删掉所有匹配行，且可以循环。`/rows/update` 同理，`buildUpdate`（`pagination.ts:117-145`）只拒绝空 key，不拒绝非唯一列。
  3. `deleteRow` 根本不读 `input.confirm`（`http.ts:421` 传了，但 `data-sql.ts:890-932` 没有用）；`updateRow` 也不读 `confirm`。
- 后果：**可不可逆地批量修改/清空整表**，且不需要任何确认；只需 `allowWrites=true`。这是“GUI 正常功能”被 HTTP 放大后的必然结果，但在“审批”语义下属于绕开：工具路径的 `db_execute` 对 `DELETE` 也只做 `requireWrites`、不弹审批（`approval.ts:149-158`），HTTP 只是复制了这个弱点并去掉了唯一的用户交互（GUI 的确认框与主键快照）。对 `/rows/update`，`affectedRows` 只是事后结果，服务端没有“影响行数超阈值就要求确认”的判断。
- 证据（已验证，`poc.mjs` 步骤 3、5 与 `/private/tmp/audit-c/bulk.mjs`）：
  ```text
  POST /script   {sql:"DELETE FROM users"}                        → 200，0 行剩余
  POST /rows/delete {table:"bulk", keys:[500 个主键]}              → 200 {"affectedRows":500}

  // 非唯一 key：一条请求影响 3 行，不受“500 个 key”上限约束
  POST /rows/update {table:"t", key:{grp:"same"}, changes:{val:99}} → 200 {"affectedRows":3}
  POST /rows/delete {table:"t", keys:[{grp:"same"}]}               → 200 {"affectedRows":3}
  ```
- 修复建议：`DELETE`/`UPDATE` 无 `WHERE`、影响行数超过阈值（如 100）、或 `/rows/delete` 批量 > N 时，升级为 `dangerous` 并走 C-2 的服务端确认；至少让 `/rows/delete` 读取并验证 `confirm`（与服务端令牌绑定）。

---

## C-4 [P1] `/script` 可用 SQLite `ATTACH` 写任意本机路径的 sqlite 文件，绕过 `/sqlite/create` 的目录限制

- 位置：`src/host/sql/safety.ts:66-96`（`ATTACH` 属 dangerous）、`src/host/data-sql.ts:580-586`、`src/host/sqlite-create.ts:82-95`（目录黑名单只保护 `/sqlite/create`）
- 触发路径：`POST /script {sql:"ATTACH DATABASE '/任意/可写/路径.db' AS side; CREATE TABLE side.t(...); INSERT ...", confirm:true}`
- 问题：`/sqlite/create` 精心限制了 `~/.ssh`、`~/.aws`、`~/.dsh`、`/etc` 等目录，但同一进程里的 SQL 执行器允许 `ATTACH DATABASE` 指向任意绝对路径；`ATTACH` 被分类为 `dangerous`，于是只需请求体里的 `confirm:true`。这不是“连接自己的库文件”，而是**在该连接之外新建/打开并写入另一个文件**；如果目标是已存在的 sqlite 文件（其它应用、DSH 自身的状态库等），可以直接改表。
- 后果：**任意可写路径上的 sqlite 文件可被创建或修改**（不能写入任意字节，但可建表/插数据/覆盖已有 sqlite 内容）。前置条件：连接 `allowWrites=true` + 一句 `confirm:true`。这使 `/sqlite/create` 的目录黑名单形同虚设。
- 证据（已验证，`attach.mjs`）：
  ```text
  POST /script {sql:"ATTACH DATABASE '/private/tmp/audit-c/attach/outside.db' AS side;
                    CREATE TABLE side.planted (x TEXT);
                    INSERT INTO side.planted VALUES ('pwn');", confirm:true}
  → 200 {"ok":true,"results":[{"ok":true},{"ok":true},{"ok":true}]}
  outside.db exists: true   // 连接配置的库文件是 app.db，写入发生在 app.db 之外
  ```
- 修复建议：SQLite 方言下禁用 `ATTACH`/`DETACH`（或在驱动层拒绝），或者在执行前要求目标是连接 `host` 的同一路径；若产品需要 attach，必须纳入与 `/sqlite/create` 相同的目录白/黑名单校验。

---

## C-5 [P1] `/action` 可挂载任意本机 sqlite 文件并读取（`allowWrites=false` 也能读）

- 位置：`src/host/http.ts:339-360`、`src/host/connections.ts:251-268`、`src/host/model.ts:284`（`resolveSqlitePath` 无目录限制）、`src/host/drivers/sqlite.ts:316`（`readOnly = allowWrites !== true`）
- 触发路径：`POST /action {action:"create", profile:{type:"sqlite", host:"/任意/路径.db"}}` → `GET /tables?connectionId=...` / `POST /query`
- 问题：创建 SQLite 连接时只做 `~` 展开和绝对路径化（`model.ts:225-230`），没有 `/sqlite/create` 的敏感目录黑名单，也不要求文件属于当前用户或 DSH 工作区。`allowWrites=false` 只是以只读方式打开文件，读取完全正常。`/query` 对 SQLite 只做语句分类，`SELECT` 可读任意表。
- 后果：**任意本机用户可读的 sqlite 文件可通过 HTTP 读取内容**（例如其它应用的数据库、DSH 自身状态库若为 sqlite）。若再 `/action update allowWrites:true` + `/script`，则可写该文件。前置条件：知道路径 + 会话 cookie；无需数据库凭据。这属于“本地数据外泄/篡改”原语，且完全不受 `/sqlite/create` 路径策略约束。
- 证据（已验证，`poc.mjs` 步骤 10）：自建 `victim.db` 中写入 `victim-secret-42`，
  ```text
  POST /action {action:"create", profile:{name:"victim",type:"sqlite",host:"/private/tmp/audit-c/run/victim.db",allowWrites:false}}
  → 200
  GET  /tables?connectionId=...   → [{"name":"other","kind":"table"}]
  POST /query {sql:"SELECT secret FROM other"} → 200 [["victim-secret-42"]]
  POST /action {action:"update",...allowWrites:true} → 200
  POST /script {sql:"CREATE TABLE written (x)", confirm:true} → 200
  ```
- 修复建议：对 `type=sqlite` 的 `host` 复用 `sqlite-create.ts` 的目录校验（至少禁止 `~/.ssh`、`~/.aws`、`~/.dsh`、`~/.gnupg`、`~/.kube`、`/etc`、`/usr` 等），并把“读取任意路径”限定在用户显式选择文件后的单次授权；`/action` 的 `create/update` 也应纳入审批。

---

## C-6 [P1] `/script` 支持 `useTransaction:false` + `stopOnError:false`：部分提交、断开不回滚，且失败仍返回 200 `ok:true`

- 位置：`src/host/http.ts:451-464`（透传 `useTransaction` / `stopOnError`）、`src/host/data-sql.ts:589-602`（`runStatements`）、`src/host/drivers/sqlite.ts:496-560`、`src/host/drivers/mysql.ts:303-321`
- 触发路径：`POST /script {sql:"...; ...; ...", useTransaction:false, stopOnError:false, confirm:true}`；或客户端断连/请求被取消
- 问题：
  1. HTTP 允许显式关闭事务；`stopOnError:false` 会在失败后继续执行后续语句。SQLite 每条语句 autocommit，MySQL 在 `useTransaction:false` 时是隐式提交，失败语句之后的写仍然落地。
  2. 客户端断开时，HTTP 层通过 `AbortSignal` 让驱动丢弃连接（`sqlite.ts:507-510`、`mysql.ts:313-315`）；在事务内会回滚，但 `useTransaction:false` 时**已提交的语句不会撤销**。
  3. `runScript` 不检查 `results[].ok`，只要执行流程走完就返回 `ok:true`；因此“整条 SQL 语法错误”也表现为 HTTP 200 + `ok:true`，失败只藏在 `results[]` 里。这会让自动化调用方误判成功、并可能重试。
- 后果：**不可逆的部分写入**；断连后服务端仍可能把已执行语句留在库里；调用方无法从顶层信封判断失败。`/script` 是唯一允许 `useTransaction:false` 的端点（`/rows/*`、`/import` 固定事务）。
- 证据（已验证，`poc.mjs` 步骤 7、13、3b）：
  ```text
  POST /script {sql:"CREATE TABLE partial...; INSERT 1; INSERT 到不存在表; INSERT 3;", useTransaction:false, stopOnError:false, confirm:true}
  → 200，results = [ok, ok, 失败, ok]，partial 表最终为 [[1],[3]]（无整体回滚）

  // 断开（30ms 后 abort）后：事务内 cancel_tx 不存在（回滚）；useTransaction:false 的 cancel_nt 存在且含已写入行
  // 失败语句：POST /script {sql:"DELETE FROM no_such_table"} → 200 {"ok":true,"results":[{"ok":false,...}]}
  ```
- 修复建议：HTTP 端点禁用 `useTransaction:false` / `stopOnError:false`（至少对含写语句的脚本强制事务）；`runScript` 在有失败语句时返回 `ok:false`（顶层错误码 `QUERY_FAILED` 或新增 `SCRIPT_PARTIAL`），避免 200 掩盖失败；断连时对非事务脚本也无法回滚，应在 UI/协议层明确“不可取消已提交的写”。

---

## C-7 [P2] `/history/clear` 无任何门槛，可清空审计历史

- 位置：`src/host/http.ts:535-539`、`src/host/history.ts:274-283`
- 触发路径：`POST /db-connections-api/history/clear {}`
- 问题：不检查 `allowWrites`、不要求 `confirm`、不要求审批；`clear(undefined)` 直接清空全部历史并立即落盘。
- 后果：攻击者/模型在 DROP/批量删除后可以清掉 `history.json`，销毁“谁在什么时候跑了什么 SQL”的唯一本地记录；与 C-1 组合时不可追溯。不是数据库写操作，但直接削弱事后取证。
- 证据（已验证，`poc.mjs` 步骤 8）：`POST /history/clear {}` → 200，`entries` 为空；历史文件已重写。
- 修复建议：清空历史至少要求 `confirmName` 或与服务端确认令牌绑定；考虑保留“清空动作”本身作为不可删除的审计事件（或写系统日志）。

---

## C-8 [P2] 写端点没有幂等键，失败/断连后的重试会重复执行写

- 位置：`src/client/api.ts:164-205`（无 request id、无重试策略）、`src/host/http.ts:411-449`（`/rows/insert`、`/import` 无去重）
- 触发路径：调用方在超时/断连后重发同一请求；或同一脚本被连续提交两次
- 问题：HTTP 层对写请求没有幂等键（请求体里没有 requestId，服务端也不记录“最近执行”）；`/rows/insert` 和 `/import` 是纯追加，重发即重复插入。客户端自身没有自动重试（缓解了一点），但任何脚本/集成层在“请求断开”后按常规做法重试就会造成重复数据。结合 C-6，断开时可能“已提交但响应丢失”，调用方无法安全判断是否该重试。
- 后果：重复插入/重复导入（数据错误，通常可修复，但大表导入会放大）；不是直接不可逆删除，故定 P2。
- 证据（未实测，代码审计）：协议与 `api.ts` 无幂等字段；`data-sql.ts:934-1005` 的导入与 `:813-846` 的插入均无去重逻辑。
- 修复建议：为写请求引入 `requestId`（由客户端生成、服务端在连接维度做短期去重窗口）；或让写响应携带 `txId`，重试时用 `txId` 查询结果。

---

## C-9 [P2] MongoDB 的 `replaceOne` / `deleteOne` / `updateOne` 没有服务端确认（UI 修复不覆盖 HTTP）

- 位置：`src/host/data-nosql.ts:294-321`（只对 `deleteMany`/`updateMany` 要求确认）、`src/host/drivers/mongodb.ts:412`（`filter` 缺省为 `{}`）、`src/client/MongoView.tsx`（P1-30 只在客户端确认）
- 触发路径：`POST /mongo/write {operation:{op:"replaceOne", collection:"users"}}`（无 filter → 匹配第一条即整文档覆盖）；`deleteOne` 无 filter → 删第一条；`updateOne` 无 filter
- 问题：服务端确认只覆盖 `deleteMany`/`updateMany`；`replaceOne` 是整文档覆盖、不可逆，但服务端不要求 `confirm`（`FIXLOG.md` P1-30 的修复是客户端弹窗，HTTP 直接绕过）。`filter` 缺省为 `{}`，`deleteOne`/`replaceOne` 会命中任意首条文档。
- 后果：可不可逆地覆盖/删除单条文档，且无服务端确认；批量删除仍需 `confirm:true`（自证，见 C-2）。影响面小于 C-3，但同样是确认缺口。
- 证据（未实测，代码审计；无 Mongo 实例，未启动）：
  ```ts
  // data-nosql.ts:300
  if (operation.op === 'deleteMany' || operation.op === 'updateMany') {
    requireDangerousApproval(readBoolean(input.approved,false), readBoolean(input.confirm,false), ...)
  }
  // drivers/mongodb.ts:412
  const filter = options.filter === undefined ? {} : ejson.deserialize(options.filter)
  ```
- 修复建议：把 `replaceOne` 纳入 `requireDangerousApproval`；`deleteOne`/`updateOne`/`replaceOne` 在 `filter` 缺失或为空对象时要求服务端确认；客户端的弹窗不能替代服务端校验。

---

## C-10 [P3] `/sqlite/create` 可在任意非黑名单目录建目录 + 新建空库；不能覆盖已有文件

- 位置：`src/host/http.ts:541-546`、`src/host/sqlite-create.ts:97-137`
- 触发路径：`POST /sqlite/create {path:"/任意/非敏感/路径.db", confirm:true}`
- 问题：路径限制是**黑名单**（`~/.ssh`、`~/.aws`、`~/.dsh`、`~/.gnupg`、`~/.kube`、`/etc`、`/usr`、`/System`、`/bin`、`/sbin`、`/boot`、`/dev`、`/proc`、`/sys`），`~/.config`、`~/Library`、`~/.npm`、任意项目目录都允许；`mkdir(dirname, {recursive:true})` 会顺带创建目录；`confirm` 由调用方自填。好消息：`open(target,'wx')` 保证**不覆盖已有文件**，敏感目录也做了 realpath 解析防符号链接绕过。
- 后果：可在任意用户可写目录“种植”空 sqlite 文件/目录（内容不可控，只是 sqlite 空库头），可能干扰依赖文件存在性的程序；不能覆盖用户已有数据文件。影响有限，定 P3。
- 证据（已验证，`poc.mjs` 步骤 9）：
  ```text
  已存在 db → {"error":{"message":"文件已存在，不会覆盖"}}
  /private/tmp/audit-c/run/fresh.db → 200（新建成功）
  /Users/lz/.ssh/audit-c-poc.db → 400 不允许在敏感目录「~/.ssh」下创建（文件未产生）
  缺 confirm → CONFIRM_MISMATCH
  ```
- 修复建议：改为白名单（限定 DSH 工作区或用户通过原生文件选择器选定的目录）；把 `confirm` 纳入 C-2 的服务端令牌；必要时禁止 `recursive` 创建多级目录。

---

## C-11 [P3] CSRF / `Sec-Fetch-Site` 评估：浏览器跨站已挡住，缺失头一律放行；同源 XSS 等同全权

- 位置：`src/host/http.ts:227-239`、宿主 `dsh-client-connection/src/api-request-trust.ts:112-166`、`dsh-host-authentication-token/src/browser-auth.ts:254`
- 触发路径：跨站表单/`fetch`；缺失 `Origin`/`Sec-Fetch-Site` 的非浏览器客户端
- 问题与判定：
  1. 插件自身只做“`Sec-Fetch-Site` 存在且不是 `same-origin`/`none` → 403”；**缺失头不拒绝**（为 CLI/测试保留）。`same-site` 也被拒（比宿主更严）。
  2. 宿主 `webserver/authorize` 先过 `isTrustedApiRequest`：Host 必须是 loopback / bind 地址 / `trustedHosts`；显式 `Sec-Fetch-Site: cross-site` 拒绝；带 `Origin` 时必须与 Host 同 authority；cookie 为 `HttpOnly; SameSite=Strict`。
  3. 因此**跨站表单 POST 不成立**（浏览器会带 `cross-site`，两层都拒；即使不带也会被 Host/Origin 围栏挡住）。认证失败响应是纯文本 `unauthorized` / `forbidden`（宿主 `dsh-host-webserver/src/index.ts:635-641`），不泄露信息。
  4. 残余风险：缺失头的“非浏览器客户端”只靠认证；而同源 XSS 或同用户进程可直接用 cookie（C-1），此时 `confirm` 由脚本自填。结论：CSRF 不是主要问题，**“认证 = 本机同用户”才是**。
- 证据（代码审计；宿主侧结合 `REVIEW.md` 第 170 行的既有实测“无 cookie 401；异源 Origin 403”）：`poc.mjs` 未打真实 GUI（避免触碰真实状态），`Sec-Fetch-Site` 行为由 `test/http-approval-fixes.test.mjs:458-473` 覆盖（`cross-site`/`same-site` → 403，缺失 → 200）。
- 修复建议：无需为 CSRF 增加复杂度；若要收紧，可对写端点要求 `Origin` 必须存在（同源），但这会挡住 CLI——真正的修复仍是 C-1/C-2 的服务端确认令牌。

---

## C-12 [P3] SQLite 的 `/script` 没有数据库级只读事务兜底（PG/MySQL 有）

- 位置：`src/host/data-sql.ts:600`（`readOnly: !hasWrite`）、`src/host/drivers/postgres.ts:710-712`（`BEGIN READ ONLY`）、`src/host/drivers/mysql.ts:303-320`（`START TRANSACTION READ ONLY`）、`src/host/drivers/sqlite.ts:496-548`（读写都 `BEGIN IMMEDIATE`，忽略 `readOnly`）
- 触发路径：`/query`（单条只读）或 `/script`（全部判为 read 的脚本）跑在 SQLite 连接上
- 问题：PG/MySQL 在只读路径开数据库级只读事务，即使分类器漏判也会被数据库拒绝；SQLite 驱动只把 `readOnly` 用在“打开文件”的 `allowWrites=false` 场景，`runStatements` 的 `readOnly` 参数被忽略，唯一防线是语句分类器。SQLite 全靠分类器，历史上有过切分器绕过（P0-7，已修）。
- 后果：若未来出现新的分类绕过，SQLite 上没有第二道防线；当前分类器未发现可用绕过（本报告未新增绕过），故 P3。
- 证据（未实测绕过；代码审计）：`sqlite.ts` 的 `begin` 固定为 `BEGIN IMMEDIATE`（`sqlite-worker.mjs:170-174`）。
- 修复建议：SQLite 对 `readOnly:true` 使用 `BEGIN` + `PRAGMA query_only=ON`（或 `sqlite3_db_config` 等价物），执行后恢复；把该兜底做成驱动契约的一部分。

---

## 结论

### 1. HTTP 通道相对工具通道的防护缺口

| 防护层 | 工具通道（`db_*`） | HTTP 通道 |
|---|---|---|
| 连接级 `allowWrites` | 有（`approval.ts` 提前拒绝 + 数据层 `requireWrites`） | 有（数据层 `requireWrites`，无漏检端点） |
| 危险操作二次确认 | `tools/pre-execute` → `ask`（用户批准后 `approved:true`） | 只有请求体 `confirm:true`，服务端无从验证 |
| 提权（打开 `allowWrites`） | `ask` 审批（P0-4） | `/action update` 直接成功，**无审批** |
| 连接配置删除 | `db_connection_delete` → `ask` | `/action delete` 仅要求 `confirmName` 精确匹配，无审批 |
| 审计历史清空 | 无对应工具（只能读） | `/history/clear` 无门槛 |
| 数据库级只读兜底 | `/query` 及只读脚本：PG/MySQL 只读事务 | 同；SQLite 无（C-12） |
| 确认令牌/防重放 | 宿主的 `ask` 一次性决定 | 无（C-2、C-8） |

关键事实：**不存在“漏检 `allowWrites` 的写端点”**。`/action`、`/history/clear`、`/sqlite/create` 不是数据库写；所有数据库数据写（`/rows/*`、`/import`、`/script` 含写、`/mongo/write`、`/redis/command` 非读、`/redis/write`）都在数据层调用 `requireWrites`。但 `allowWrites` 是“配置态”而非“用户在场证明”，并且同一 HTTP 通道能无审批改它（C-1）——所以“allowWrites 守住了写”只在“调用方已经拿到会话、且目标连接恰好是只读”时成立，而 `/action` 一步就能解除这个前提。

### 2. 端点能力矩阵

| 端点 | 方法 | 能力 | 检查 `allowWrites` | 服务端 `confirm` | 只读兜底 | 用户审批 | 备注 |
|---|---|---|---|---|---|---|---|
| `/action` | POST | create / update / delete / duplicate 连接配置（含 `allowWrites`） | — | 仅 delete 要求 `confirmName` 精确匹配 | — | **无** | 可无确认打开写开关（C-1） |
| `/test` | POST | 建立外部连接、使用已存密码 | — | 无 | — | 无 | 改 endpoint 会清旧密码（`connections.ts:286-293`） |
| `/describe` | POST | 读结构 | — | 无 | — | 无 | 只读 |
| `/query` | POST | 单条只读 SQL / Mongo 读 | — | 无 | SQL：分类器 + PG `BEGIN READ ONLY` / MySQL `START TRANSACTION READ ONLY`；Mongo：op+阶段+操作符白名单；SQLite：仅分类器 | 无 | 实测 `DELETE`/`ATTACH` → 403 |
| `/rows` | POST | 分页读 | — | 无 | 查询由 `quoteIdentifier` 构造 | 无 | 表/列/过滤均转义（`identifiers.ts:26-45`） |
| `/rows/insert` | POST | INSERT | 是（`data-sql.ts:817`） | 无 | 事务 | 无 | 重试会重复插入（C-8） |
| `/rows/update` | POST | UPDATE，`key` 可为任意列 | 是（`:852`） | 无 | 事务；`affectedRows=0` 报 CONFLICT | 无 | 非唯一列可批量更新（实测 3 行），无行数上限（C-3） |
| `/rows/delete` | POST | DELETE，500 个 key/次 | 是（`:894`） | **无**（`confirm` 未被读取） | 事务 | 无 | key 可为非唯一列，一次可删远超 500 行（C-3） |
| `/import` | POST | 批量 INSERT（CSV/JSON，≤5 万行） | 是（`:938`） | 无 | 事务（失败整批回滚） | 无 | 不写文件，只写表 |
| `/script` | POST | 任意多条 SQL | 含写时是（`:579`） | 仅 dangerous 语句要 `confirm`（自填） | 全读时 PG/MySQL 只读事务；SQLite 无 | **无** | `useTransaction:false`、`stopOnError:false`、`ATTACH`（C-4/C-6） |
| `/mongo/query` | POST | Mongo 读 | — | 无 | op 白名单 + `$out/$merge/$function/...` 拒绝 | 无 | 只读 |
| `/mongo/write` | POST | insert/update/replace/delete | 是（`:298`） | 仅 `deleteMany`/`updateMany`（自填） | — | 无 | `replaceOne`/`deleteOne`/`updateOne` 无确认（C-9） |
| `/redis/value` | POST | 读 key | — | 无 | — | 无 | 只读 |
| `/redis/command` | POST | 任意 Redis 命令 | 非只读时是（`:392`） | dangerous（含 FLUSHALL/FLUSHDB）要 `confirm`（自填） | 只读命令白名单 | 无 | FLUSHALL = allowWrites + 自填 confirm |
| `/redis/write` | POST | 结构化写（含 `del`/`rename`） | 是（`:431`） | 无 | op 白名单 | 无 | 单 key，不是批量 |
| `/history/clear` | POST | 清空查询历史 | — | 无 | — | **无** | 销毁审计（C-7） |
| `/sqlite/create` | POST | 新建空 sqlite 文件 | — | `confirm===true`（自填）+ 目录黑名单 | `wx` 不覆盖 | 无 | 任意非敏感目录，仅空库（C-10） |
| GET `/state` `/databases` `/schemas` `/tables` `/history` `/redis/keys` | GET | 读 | — | 无 | — | 无 | 视图脱敏（无密码，`toView`） |

补充：**未发现密码/DSN 回显**——失败信封的 `detail` 只来自驱动异常（`errors.ts:126-185`），连接视图删除 `password`、URL userinfo 用 `***` 掩码（`model.ts:547-574`），历史文本先脱敏再落盘（`history.ts:302-308`）。认证/peer 失败是纯文本 401/403，不含内部信息。

### 3. 修复优先级

1. **P0（立刻）**
   - 把 `/action` 的 `allowWrites` 变更加入服务端审批/一次性确认令牌；不允许“改配置”与“写数据”共用一条无审批通道。
   - 用服务端一次性确认令牌替换 `confirm` 布尔（绑定连接 + 操作 + SQL 哈希 + 过期时间，只能由用户交互路径获得）；令牌落地前，HTTP 写端点默认拒绝 `dangerous` 操作。
   - 明确文档：审批边界不是 OS 隔离；“同用户进程 + 会话 cookie”被视为可信是当前威胁模型，如需更强保证必须引入服务端用户在场证明。
2. **P1（本迭代）**
   - `DELETE`/`UPDATE` 无 `WHERE`、`/rows/delete` 批量、`replaceOne`/`deleteOne` 无 filter：统一升级为需服务端确认。
   - HTTP 禁用 `useTransaction:false`/`stopOnError:false`；`/script` 有失败语句时返回非 2xx；断开后的非事务写明确标注不可回滚。
   - SQLite `ATTACH` 禁用或路径校验；`type=sqlite` 连接的 `host` 复用敏感目录黑名单。
3. **P2（下迭代）**
   - `/history/clear` 加确认；写请求引入 `requestId` 幂等；Mongo 单文档写确认。
4. **P3（择机）**
   - `/sqlite/create` 改目录白名单；SQLite 只读事务兜底；补 HTTP 写端点的 CSRF/令牌回归测试。

> 测试缺口提示：`test/http-approval-fixes.test.mjs:515-549` 把“请求体 `confirm:true` → 200”当作正确行为固化；`test/http-tools.test.mjs` 的 data 是假实现，未覆盖 `/action → allowWrites → /script` 的真实链路。建议新增端到端用例：真实 sqlite + `/action` 提权 + `/script DROP`，并断言“无用户令牌时拒绝”。
