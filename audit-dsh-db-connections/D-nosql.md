# 审计 D：MongoDB / Redis 写路径的高危操作

- 审计对象：`/Users/lz/dsh-plugins/dsh-database-workbench`
- 范围：`src/host/data-nosql.ts`、`src/host/drivers/mongodb.ts`、`src/host/drivers/redis.ts`、`src/host/redis/commands.ts`，以及 `src/host/approval.ts`、`src/host/tools.ts`、`src/host/http.ts`、客户端 `MongoView.tsx` / `RedisView.tsx` 中与写路径相关的部分
- 目标：判断 NoSQL 侧是否可能因为**一次错误操作 / 错误分类 / 错误默认值**造成不可逆数据丢失
- 环境：本机**没有**运行中的 MongoDB / Redis（与 REVIEW.md 的前提一致）。分类、参数归一化用纯函数直接跑；驱动行为用假驱动 + 阅读 `ioredis` / `mongodb` 源码与官方文档确认。所有结论都标注了「已验证 / 未实测」
- PoC：`/private/tmp/poc-d1.mjs`（分类表）、`poc-d2.mjs`（SELECT 污染）、`poc-d3.mjs`（Mongo 空 filter / 审批文案 / replaceOne / insertMany 部分成功）、`poc-d4.mjs`（Mongo 默认库 admin）、`poc-d5.mjs`（多行命令与写超时）。**没有对任何真实库执行命令**

---

## D-1 [P1] Mongo 批量写的审批文案不含 `filter`：空 filter 与定向 filter 的确认文字完全相同

- 位置：`src/host/approval.ts:161-168`（审批文案只拼 `op` + `collection`）、`src/host/data-nosql.ts:300-306`（服务层只看 op 名）、`src/host/drivers/mongodb.ts:412`（`filter === undefined` 时一律当 `{}`）
- 触发路径：`db_mongo_write`（模型）→ `tools/pre-execute` 审批；HTTP `/mongo/write` 同源
- 问题：`deleteMany` / `updateMany` 的审批 reason 是
  `连接「prod-mongo」要执行批量文档操作：deleteMany users`，
  **完全看不到 filter**。而 `readMongoWriteOperation` 允许省略 `filter`，`mongodb.ts:412` 把它归一化成 `{}`，于是「删 status=inactive」和「清空整个集合」在审批卡上长得一模一样。用户批准的是「批量文档操作」，不是「清空集合」。
- 后果：不可逆。一次「看起来有范围」的批准实际可以清空集合；且 Mongo 写没有任何历史/回滚（见 D-8）。模型只要漏写 `filter`（或提交 `filter: {}`）就命中。
- 证据：**已验证**。
  - `poc-d3.mjs`：`decidePreExecute({op:'deleteMany',collection:'users'})` 与 `{..., filter:{status:'inactive'}}` 的 `reason` 完全相同（`true`）；服务层 `readMongoWriteOperation` 接受无 filter；真实 `createMongoAdapter` 收到 `collection.deleteMany({}, {maxTimeMS:30000})`，返回 `deleted: 4207`。
  - 现有回归只断言「文案不泄漏密码」（`test/http-approval-fixes.test.mjs:303-310`），没有断言文案包含 filter。
- 修复建议：审批 reason 里必须带 `filter`（并标明 `filter 为空 = 匹配全部文档`）与目标 `database.collection`；服务层对 `deleteMany`/`updateMany` 的空 filter 额外要求一次**显式**确认（例如 `confirmEmptyFilter: true`），不能和带 filter 的批量写共用同一枚布尔。可参考 SQL 侧 `DELETE FROM t`（无 WHERE）会被展示完整 SQL 的做法。

## D-2 [P1] `SELECT` 不在「连接态命令」集合里：命令台切库后共享客户端被污染，后续读写与 `FLUSHDB` 都作用在错误的库

- 位置：`src/host/redis/commands.ts:125-142`（`CONNECTION_STATE_COMMANDS` 无 `SELECT`）、`src/host/redis/commands.ts:95`（`SELECT` 判 dangerous）、`src/host/drivers/redis.ts:633-636`（只有 `isConnectionStateCommand` 命中才丢弃客户端）、`src/host/drivers/redis.ts:312-320`（按库号缓存客户端）
- 触发路径：`db_redis_command`（模型 / GUI 命令台）先执行 `SELECT n`，之后任意 `db_redis_get` / `db_redis_scan` / `db_redis_command` / `db_redis_write` 都复用同一个客户端
- 问题：`SELECT 3` 执行后客户端停在库 3，但 `clients` 缓存仍把它登记为「库 0 的客户端」，代码没有任何重新 `SELECT` 的兜底（`connectClient` 只在 URL 显式写库号时补一次 `select`，`redis.ts:273-284`）。之后：
  - `db_redis_scan(database:'0')` 列出的是库 3 的键；
  - `db_redis_get(database:'0')` 读库 3 的值；
  - `db_redis_write(database:'0', op:'del')` **删库 3 的键**；
  - 更糟的是 `FLUSHDB`：用户以为在库 0 上刷，实际刷的是 SELECT 之后的库。
  
  ioredis 会把 `call('SELECT', n)` 同步进 `condition.select`（`node_modules/ioredis/built/Redis.js:548-566`），所以**重连后仍然是库 3**，污染不是暂时的。
- 后果：不可逆且完全静默（GUI 顶部仍显示库 0）。最容易踩的路径是「用户在命令台用 SELECT 切库看数据 → 回到界面按库 0 操作 → FLUSHDB / DEL 打错库」。
- 证据：**已验证**。`poc-d2.mjs`：`SELECT 3` 后同一客户端 `disconnected=false`、`currentDb=3`；随后 `scan({database:'0'})` 返回 `key-in-db-3`，`get({database:'0'})` 返回 `value-from-db-3`，`write(del)` 作用在库 3；`classify(['SELECT','3'])='dangerous'` 但 `isConnectionStateCommand=false`。
- 修复建议：把 `SELECT` 加进 `CONNECTION_STATE_COMMANDS`（与 `MULTI/EXEC/AUTH/HELLO` 同级），执行后立即 `dropClient`；或者在 `getClient` 取出缓存客户端时校验 `client.condition.select === database`，不一致就 `select(database)` 纠正。另建议在命令台禁用 `SELECT`（库选择已经在 UI 上），或把 `SELECT` 只当「本次连接内临时」并在返回前复位。

## D-3 [P2] Mongo 写省略 `database` 时落到 `admin`，而不是 URL / 连接里的默认库

- 位置：`src/host/data-nosql.ts:307`（`optionalText(input.database) ?? record.database ?? 'admin'`）、`src/host/drivers/mongodb.ts:283`（`databaseOf` 优先用显式传入的值，而 data 层已经塞了 `admin`）、`src/host/tools.ts:477`（工具描述写「省略用连接默认库」）
- 触发路径：`db_mongo_write` / `db_mongo_query` / `db_query`（Mongo）省略 `database`；HTTP `/mongo/write` 省略 `database`
- 问题：连接的库写在 URL 里（`mongodb://host/app`）时，`record.database` 是 `undefined`，`resolveNetworkEndpoint` 能正确解析出 `app`（`endpoint.ts:94`），但 data 层不看 URL，直接回落 `'admin'`，并把它当**显式库**传给适配器，覆盖了适配器自己的默认值。结果是**工具文档承诺的目标库与实际目标库不一致**。
- 后果：`deleteMany users`（省略 database）实际是 `admin.users`，返回 `deleted: 0` 且 `ok: true`——用户以为清理了 `app.users`；`insertOne` 则会在 `admin` 里平白创建集合；如果 admin 库里恰有同名集合，就是删错库。不会立刻报错，所以很难被发现。**不可逆（删除方向）**。
- 证据：**已验证**。`poc-d4.mjs`：URL `/app` → `resolveNetworkEndpoint().database === 'app'`，`record.database === undefined`，省略 `database` 的 `deleteMany` 实际 namespace 为 `admin.users`。
- 修复建议：data 层默认值改成 `record.database ?? endpoint.database ?? 'admin'`（与 `mongodb.ts:283` 一致），或干脆不传 `database`、让适配器决定；工具描述同步；跨库写要求显式 `database`。

## D-4 [P2] 单文档写没有审批且 `filter` 可省略：`deleteOne` 删任意一篇、`replaceOne` 可用空文档清空字段

- 位置：`src/host/data-nosql.ts:300-306`（只有 `deleteMany`/`updateMany` 需要确认）、`src/host/data-nosql.ts:223`（`filter` 可选）、`src/host/drivers/mongodb.ts:456-474`（`replaceOne` 用 `document ?? update`；`deleteOne` 直接用 filter）
- 触发路径：`db_mongo_write`（模型）/ HTTP `/mongo/write`；GUI 的 `MongoView` 都带 `{_id}`，正常不受影响
- 问题：
  1. `deleteOne` / `updateOne` / `replaceOne` 省略 `filter` 时等价于 `{}`，命中「任意一篇」，且**不需要任何确认**；
  2. `replaceOne` 的替换文档可以是 `{}`，MongoDB 会保留 `_id`、丢掉其余全部字段；服务层不校验「替换文档至少有一个字段」，也不需要确认。
- 后果：整篇文档字段不可逆丢失；一次错误的 `deleteOne` 随机删掉一条业务数据，且没有历史记录（D-8）。与 REVIEW #30 / FIXLOG P1-30 的关系：**那次修复只改了客户端**（`MongoView` 覆盖写前弹字段差异确认，`MongoView.tsx:301-320`），**服务端/工具/HTTP 路径仍无门槛**，属于修复不完整。反例：模型直接调 `db_mongo_write({op:'replaceOne', collection:'users', filter:{_id:'u1'}, document:{}})`，服务层直接执行（`poc-d3.mjs` 第 3 段：`{"ok":true,"matched":1,...}`，驱动收到 `replaceOne(..., {})`）。
- 证据：**已验证**（`poc-d3.mjs`）。
- 修复建议：`deleteOne`/`updateOne`/`replaceOne` 要求 `filter` 必填且至少一个非 `$` 条件；`replaceOne` 的空文档、以及「只保留 `_id`」的替换要求显式确认；服务层至少对 `replaceOne` 也走一次 `requireDangerousApproval`（客户端确认不能替代服务端）。

## D-5 [P2] Redis 危险名单只覆盖固定命令：多键 `DEL`/`UNLINK`、`RENAME` 覆盖目标、`*STORE`、`LTRIM`/`ZREMRANGEBY*` 只需「允许写」，无审批

- 位置：`src/host/redis/commands.ts:16-70`（读白名单）、`73-119`（dangerous 集合）、`224-241`（其余一律 `write`）、`src/host/data-nosql.ts:391-399`（只有 dangerous 才 `requireDangerousApproval`）
- 触发路径：`db_redis_command`（模型 / GUI 命令台）
- 问题：分类是「危险白名单 + 读白名单 + 其余 write」，fail-closed 保证了**写权限**，但**破坏面**没有分级。以下命令都只判 `write`，只有连接开启 `allowWrites` 即可执行、**没有审批卡**：
  - `DEL a b c …` / `UNLINK a b c …`：键数量没有上限（工具 `command` 上限 10000 字符，可容纳数百个键）；
  - `RENAME src dest`：dest 已存在时被静默覆盖（源键也消失），一次调用丢两份数据；
  - `SINTERSTORE/SUNIONSTORE/SDIFFSTORE dest …`、`ZUNIONSTORE/ZINTERSTORE dest`：dest 被整体替换；
  - `LTRIM key 0 0`、`ZREMRANGEBYRANK key 0 -1`、`LPOP key 100000`、`XTRIM key MAXLEN 0`：一次清空一个集合的全部成员；
  - `MSET k1 v1 k2 v2 …`：批量覆盖已有键。
- 后果：不可逆。尤其 `RENAME` 是 GUI 内置操作（`RedisView.tsx:553-568`），确认框只显示 `RENAME old new`，不提示目标键已存在。
- 证据：**已验证（分类）**。`poc-d1.mjs` 表格：`DEL a b c`→`write`、`UNLINK`→`write`、`RENAME`→`write`、`SINTERSTORE`→`write`、`LTRIM`→`write`、`ZREMRANGEBYRANK`→`write`，全部 `stateCommand=false`；`FLUSHALL/EVAL/CONFIG/…` 才 `dangerous`。
- 修复建议：把这些「范围型删除 / 目标覆盖」命令加进 dangerous（或按参数判定：`DEL` 键数 > 1、`*STORE` 有 dest、`RENAME` 的目标存在时升级），审批文案里带出完整命令与参数；`/redis/write` 的 `rename` 在执行前检查 `EXISTS newKey` 并二次确认。

## D-6 [P2] Redis 写超时/取消后命令可能已在服务端执行，界面却报 `TIMEOUT`；写路径根本不接取消信号

- 位置：`src/host/drivers/redis.ts:392-432`（`raceCommand` 超时只 `dropClient` + `reject`）、`redis.ts:639-651`（`write` 传 `undefined` 给 `executeTokens`）、`redis.ts:616-637`（`command` 有 signal，但写命令同样先发出再竞速）
- 触发路径：GUI 结构化写 / `db_redis_command` / HTTP `/redis/write`、`/redis/command`（客户端断开时 HTTP 取消）
- 问题：插件把「超时」当作「没执行」，但实际上命令已经写进 socket，Redis 可能已经执行完（例如 `DEL`、`RENAME`、`EVAL`）。插件返回失败、断开连接，没有回读确认，也没有提示「可能已生效」。`keyspace.write` 更是连 `signal` 都没接（`data-nosql.ts:460-467` 不传 signal），HTTP 取消对它完全无效。
- 后果：用户看到失败后重试，非幂等命令（`LPUSH`、`INCR`、`EVAL` 里的副作用）执行两次；`DEL` 方向则是「报失败但其实删了」，用户误以为数据还在。不可逆。
- 证据：**已验证（适配器逻辑 + 假驱动）**。`poc-d5.mjs`：`write({op:'del', timeoutMs:50})` 返回 `{ok:false, code:'TIMEOUT'}`，250ms 后假驱动记录 `keyDeleted=true`（插件已 `disconnect` 但仍不等待/不回读）。服务端“已执行”是假驱动模拟，但插件侧「超时即返回、不回读、不告知」是确定性代码路径。
- 修复建议：写命令超时后不要只报 `TIMEOUT`，要回读关键状态（`EXISTS` / `TYPE` / `GET`）并明确告知「结果未知，可能已生效」；把 `signal` 透传到 `keyspace.write`；对非幂等命令在超时后给出显式警告。

## D-7 [P2] Mongo 批量写部分成功不回滚，失败响应还丢掉了「已插入/已修改」计数

- 位置：`src/host/drivers/mongodb.ts:421-443`（`insertMany` ordered 默认 true，遇错即停）、`444-455`（`updateMany`）、`468-474`（`deleteMany`）、`478-481`（catch 里只 `wrapDriverError`，丢弃 `WriteError.insertedCount` / `result`）
- 触发路径：`db_mongo_write`（`insertMany` / `updateMany` / `deleteMany`）、HTTP `/mongo/write`
- 问题：MongoDB 批量写不是事务（README:127 已承认），但插件至少应该把「部分成功」告诉调用方：
  - `insertMany` 在第 k 篇因重复键失败时，前 k-1 篇已经落库；返回的却是通用 `QUERY_FAILED`，没有 `inserted` 计数（`poc-d3.mjs` 第 4 段）；
  - `updateMany`/`deleteMany` 在 `maxTimeMS` 到点时可能已经改了/删了一部分，返回 `TIMEOUT`，同样没有计数。
- 后果：调用方按「完全失败」重试 → 重复插入；或按「完全成功」认为剩下的数据已删，实际没删完。都是不可逆的数据状态偏差。
- 证据：**已验证（假驱动；真实驱动的分片计数语义未实测）**。`poc-d3.mjs` 第 4 段返回 `{"ok":false,"error":{"code":"QUERY_FAILED",...}}`，没有任何「已插入 1 条」的信息。
- 修复建议：捕获 `MongoBulkWriteError`，把 `insertedCount` / `writeErrors` 放进 `FailureError.detail` 并作为结构化字段返回；工具描述明确「批量写可能部分生效，重试前先核对」；对 `insertMany` 建议默认 `ordered:false` 并在响应里列出失败下标（或相反，明确 ordered 语义）。

## D-8 [P2] Mongo 写操作与 Redis 结构化写不进查询历史：破坏性操作没有审计线索

- 位置：`src/host/data-nosql.ts:294-321`（Mongo `write` 无 `addHistory`）、`data-nosql.ts:427-472`（Redis `write` 无 `addHistory`）；对比 `data-nosql.ts:284-287`（Mongo query 有）、`409-421`（Redis command 有）
- 触发路径：GUI 的 `/mongo/write`、`/redis/write`；工具的 `db_mongo_write`
- 问题：只有 Mongo 查询、Redis 命令台会写历史；真正删数据的 `deleteMany`、`replaceOne`、Redis `del`/`rename`/`set` 都不进 `history.json`，`db_query_history` 也查不到。
- 后果：出了事故无法还原「谁在什么时候删了哪个集合 / 哪个键」；README:12/51 的「批量删 / 改需审批」只覆盖了审批，没有覆盖审计。属于恢复能力缺失（放大前面几项的不可逆性）。
- 证据：**已验证（代码路径 + `grep addHistory`）**；`data-sql.ts:603/703` 对 SQL 写有历史，NoSQL 写没有。
- 修复建议：Mongo 写、Redis 结构化写都调用 `addHistory`（记录 op、database、collection/key、filter 摘要、affected 数、成功/失败），敏感值走 `redactHistoryText`。

## D-9 [P2] 默认 TLS 语义是「加密但不校验证书」，prefer 还会回落明文：凭据可被中间人截获

- 位置：`src/host/drivers/mongodb.ts:126-148`（`prefer`/`require` 设 `tlsAllowInvalidCertificates=true`；`prefer` 有明文回落 `151-165`）、`src/host/drivers/redis.ts:224-227`（`rejectUnauthorized = sslMode === 'verify-full'`）、`src/host/drivers/redis.ts:343-363`（prefer 回落明文）、`src/host/drivers/endpoint.ts:106`（默认 `prefer`）
- 触发路径：连接配置默认值 / URL 未显式声明 `sslmode`
- 问题：四档 `sslMode` 里只有 `verify-full` 校验证书链 + 主机名；默认的 `prefer` 是「先 TLS（不校验证书），失败就明文重连」。Redis 明文回落时 `AUTH` 密码、Mongo 明文回落时 SCRAM 凭据都会走明文（SCRAM 不直接暴露密码，但可被离线爆破；Redis AUTH 是明文密码）。
- 后果：MITM 可冒充服务器（任意证书都接受）或降级到明文，读写的数据也被篡改。**不是"一次操作丢数据"**，但属于写路径的完整性问题，且默认档位就是弱的。
- 证据：**未实测（无真实实例）**；代码路径明确，`drivers-fixes.test.mjs:974-1008` 还把这个语义当预期行为固定下来了。
- 修复建议：默认档改 `verify-full`（至少把 `require` 改成校验链）；`prefer` 的明文回落只允许在「首次连接探测」时发生，且回落前清空凭据并提示用户；把「不校验证书」从 `require` 里拿掉，单独开一档 `require-insecure`。

## D-10 [P2] Redis 结构化 `set` 无视键的现有类型：`SET` 会把 hash / list / zset 整体覆盖；`ttlMs` 对 `set` 被静默忽略

- 位置：`src/host/redis/commands.ts:269-270`（`set` 只生成 `SET key value`，无 `NX`/类型检查）、`data-nosql.ts:454`（`ttlMs` 收进 options）、`data-nosql.ts:457`（`buildRedisWriteCommand` 对 `set` 不使用 ttlMs）
- 触发路径：HTTP `/redis/write`（`op:'set'`+`ttlMs`）；模型不直接持有 Redis 写工具，但可经命令台 `SET`；GUI 只在 `type === 'string'` 时显示字符串编辑器（`RedisView.tsx:670`），所以 GUI 本体风险低
- 问题：
  1. `op:'set'` 不做 `TYPE` 预检；对已存在的 hash/list/zset 键执行 `SET` 会整体替换，旧值不可恢复。GUI 有确认框，但 HTTP 调用方（同源脚本）没有任何提示；
  2. `ttlMs` 传了也不会进命令——调用方以为写了一个会过期的键，实际永久存在（错误默认值 → 数据面/合规面问题，不是丢数据，但会误导）。
- 后果：不可逆覆盖（第 1 点）；第 2 点是「静默违背参数」。
- 证据：**已验证**（`buildRedisWriteCommand({op:'set', key:'h', value:'v', ttlMs:1000})` → `['SET','h','v']`；`poc-d1.mjs` 同源函数）。类型覆盖为 Redis 语义事实，**未对真实键实测**。
- 修复建议：`set` 前 `TYPE` 检查，非 `string`/`none` 时要求显式 `overwrite:true`；`ttlMs` 要么生成 `SET key value PX ttl`，要么在 `set` 时直接拒绝而不是忽略。

## D-11 [P2→P3] Redis 结构化写/命令台与 LRU 客户端淘汰、连接态断连并发时会互相踩踏

- 位置：`src/host/drivers/redis.ts:45-49`（最多 4 个客户端）、`297-310`（LRU 直接 `disconnect` 最旧的）、`633-636`（连接态命令在 finally 里丢弃客户端）、`392-432`（超时也 `dropClient`）
- 触发路径：同一连接上并发操作 ≥5 个不同库号；或命令台执行 `SELECT`/`AUTH`/`MULTI` 与另一个写请求并发
- 问题：`evictClients` / `dropClient` 不检查「这个客户端上是否还有在途命令」，直接 `disconnect`。并发场景下 A 请求的写命令会被 B 请求触发的淘汰/断连打断；更隐蔽的是 `MULTI` 与写命令并发时，写命令被塞进别人的事务里返回 `QUEUED`，而插件把 `QUEUED` 当成功返回（`redis.ts:645-647` 只把数字当计数，其它一律 `affected: 0` 但 `ok:true`）。
- 后果：写命令「报成功但没执行」（`QUEUED`），或报失败但结果未知；数据库号 ≥5 时尤其容易触发。不可逆性中等（可能导致用户误以为已删/已写）。
- 证据：**未实测**（并发时序依赖真实时序）；代码路径明确。`drivers-fixes.test.mjs:1015-1027` 只测了串行的连接态断连。
- 修复建议：维护每个客户端的在途计数，淘汰/丢弃时等待或标记；对 `QUEUED` 回复单独识别并返回错误；命令台默认禁止事务类命令（`MULTI/EXEC/WATCH`）。

## D-12 [P3] Mongo 写路径不拒绝 `$where`：读路径禁止的服务端 JS 在写 filter 里仍可用

- 位置：`src/host/data-nosql.ts:92-127`（`MONGO_FORBIDDEN_OPERATORS` 只在 `readMongoOperation:199` 调用）、`204-233`（写操作校验完全不扫描操作符）
- 触发路径：`db_mongo_write`（`deleteOne`/`updateOne` 等，无需审批）、HTTP `/mongo/write`
- 问题：`deleteOne({$where:'…'})`、`updateOne({$where:'…'}, …)` 会被原样下发（`mongodb.ts:412` 只做 EJSON 反序列化）。`$where` 在服务端执行 JS，可用于拖慢/耗尽 Mongo（例如 `sleep` + 全表扫描），也可能与其他服务端 JS 机制组合。读路径（`find/aggregate`）已经拦截，写路径没有，属于防护不一致。
- 后果：不是直接删数据，但可以在无审批的单文档写路径上触发服务端 JS；P3。
- 证据：**已验证（代码路径 + 纯函数）**：`readMongoWriteOperation({op:'deleteOne',collection:'c',filter:{$where:'x'}})` 通过（未抛出）；`readMongoOperation` 同样输入会抛 `UNSUPPORTED_OPERATION`。真实 Mongo 上 `$where` 可用性**未实测**。
- 修复建议：写路径也调用 `rejectMongoDangerousOperators`（或至少拒绝 `$where` / `$function` / `$accumulator` / `$expr` 中的函数调用）；与读路径共用同一份黑名单。

## D-13 [P3] Redis 结构化写的值被 `trim()`：首尾空白/换行被静默丢弃，且无法写入空串

- 位置：`src/host/data-shared.ts:168-175`（`optionalText` 统一 `trim`）、`data-nosql.ts:442`（value 走 `optionalText`）、`commands.ts:258-263`（空串被当作缺参）
- 触发路径：GUI 编辑 string 值 / HTTP `/redis/write`（`op:'set'`、`hashSet` 等）
- 问题：`SET key "  padded  "`、含首尾换行的 JSON 文本会被改写；把 string 清空（保存空值）会直接报「缺少 value」，用户只能删键重建。都不是「丢大量数据」，但会静默改写数据。
- 后果：数据被无声篡改（不是不可逆的大规模丢失）；P3。
- 证据：**已验证**（`optionalText('  a  ')` → `'a'`；`buildRedisWriteCommand({op:'set',key:'k',value:''})` 抛 `INVALID_INPUT`）。
- 修复建议：`value` 用不 trim 的读取器（只在「是否为 undefined」上判断），空串保留；命令台 `SET k ""` 已经能表达空串，结构化写入应对齐。

## D-14 [P3] ioredis 默认 `autoResendUnfulfilledCommands: true` + 插件自带重连：非幂等写可能被重发

- 位置：`src/host/drivers/redis.ts:235-248`（未设置 `autoResendUnfulfilledCommands`，`retryStrategy` 允许 2 次重连，`maxRetriesPerRequest: 1`）；`node_modules/ioredis/built/redis/RedisOptions.js:49`（默认 true）、`event_handler.js:423-436`（重连后重发 `prevCommandQueue`）
- 触发路径：任何 Redis 写 / 命令，网络在「命令已发出、回复未到」时断开
- 问题：ioredis 会把「已写出但未收到回复」的命令在重连后重发。`DEL`/`SET` 幂等无害，但 `LPUSH`、`INCR`、`XADD`、`EVAL` 里的副作用会执行两次。
- 后果：数据重复/顺序错乱，不可逆；概率低但确实存在。P3。
- 证据：**未实测（无真实 Redis 实例；依据 ioredis 选项默认值与源码 + 官方 README）**。
- 修复建议：创建客户端时显式 `autoResendUnfulfilledCommands: false`（让失败暴露而不是猜测），或在写路径文档里声明该语义；对非幂等命令不做自动重试。

## D-15 [P3] 「危险确认」在 HTTP 路径仍只是调用方自填的布尔，且 `/redis/write` 连这个布尔都没有

- 位置：`src/host/data-shared.ts:227-230`（`approved || confirm` 任一为真即放行）、`src/host/tools.ts:483-491` 与 `577-585`（工具里硬编码 `approved: true`）、`src/host/http.ts:478-486`（`/mongo/write` 只透传 `confirm`）、`http.ts:502-510`（`/redis/command` 只透传 `confirm`）、`http.ts:514-528`（`/redis/write` **不接受也不检查任何 confirm**）
- 触发路径：HTTP；以及任何绕过 `tools/pre-execute` 的调用面
- 问题：REVIEW #23 / FIXLOG §4.2 已把这条列为「设计性接受」，本报告不重复主张它可被跨站利用（宿主已校验同源 + cookie）。但仍有两点值得记录：
  1. `requireDangerousApproval` 是 `approved || confirm`，语义是「一个 flag 即可」，与 `data-shared.ts` 注释和工具描述里「双重确认」的印象不一致；
  2. `/redis/write` 的 `del` / `rename` 连这个布尔都不需要——任何同源调用直接删键。
- 后果：与 §4.2 相同的残余风险；P3。
- 证据：**已验证**（`poc-d3.mjs` 第 5 段：只有 `approved:true` 就执行 `deleteMany`；`http.ts:514-528` 没有任何 `confirm`）。
- 修复建议：至少把 `||` 改成 `&&`（或直接删掉服务层这条已失效的检查，避免造成"有双重确认"的错觉）；`/redis/write` 对 `del`/`rename` 补 `confirm`。

## D-16 [P3] Redis 命令确认框不显示目标库号；Mongo 未显式设置 writeConcern

- 位置：`src/client/RedisView.tsx:1131-1151`（确认框只有命令文本 + 分类；不显示 `database`）、`src/host/drivers/mongodb.ts:248-252`（`MongoClient` 选项只有超时和池大小）
- 触发路径：GUI 命令台确认 `FLUSHDB` / `FLUSHALL` / `SELECT`；Mongo 写
- 问题：
  1. `FLUSHDB` 的确认框不写「库 3」。叠加 D-2 时，用户无法从确认框判断到底刷的是哪个库；即使没有 D-2，多标签/多库场景也容易看错；
  2. Mongo 驱动未设置 `writeConcern`：MongoDB 5.0+ 的隐式默认是 `w:majority`（有仲裁者的特殊部署除外，见[官方文档](https://www.mongodb.com/docs/manual/reference/write-concern/)），所以现代部署是安全的；但更老的服务器或服务端 `setDefaultRWConcern` 配了 `w:1` 时，主节点崩溃可能丢已确认写。属于「durability 取决于环境」，P3。
- 后果：前者会让人删错库（放大 D-2），后者是极端故障下的写入丢失。
- 证据：**未实测**（无真实实例）；`poc-d1.mjs`/`poc-d2.mjs` 证明库号在确认文案里不存在；文档依据见上方链接。
- 修复建议：确认框补目标库号与 `DBSIZE` 影响面；Mongo 显式 `writeConcern: { w: 'majority' }`（或至少在连接表单里可配）。

---

## 已核查、未发现问题的项（避免误报）

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 命令串「展示第一条、执行另一条」 | **不存在**。分类与执行都用同一份 `parseCommandLine` token，`runRedisTokens` 用 `client.call(...tokens)`，不是原串 | `redis.ts:159-163`、`616-637`；`poc-d5.mjs` 显示 `GET k\nFLUSHALL` 变成**一条** `GET k FLUSHALL`（Redis 会报错），不会被拆成两条 |
| 未知 Redis 命令默认放行 | **不存在**。未知命令一律 `write`，需要 `allowWrites`；写开关默认关闭 | `commands.ts:224-241`、`data-nosql.ts:392` |
| 读白名单里有写命令 | **未发现**。逐条核对 `READ_COMMANDS`（GET/KEYS/SCAN/OBJECT/SORT/DUMP/…）都是只读；`SORT … STORE` 单独判 dangerous | `commands.ts:16-70`、`231-236`；`poc-d1.mjs` |
| Mongo 读路径写集合 / 服务端 JS | **已修复**。`$out/$merge/$function/$accumulator/$where/$documents` 在读操作任意层被拒 | `data-nosql.ts:92-159`、`199` |
| Mongo 集合名 / 库名注入命令（`$cmd`、`dropDatabase`） | **未发现可利用路径**。`db.collection(name)` 只拼 namespace，没有字符串拼命令；含 `$`/空名的 namespace 由服务端拒绝（未实测）。`system.*` 只能靠服务端权限兜底，建议额外维护保留名前缀黑名单 | `mongodb.ts:286-296`；**未实测** |
| Redis 库号越界静默截断（REVIEW #14） | **已修复**。0–15 校验（记录字段、per-request、URL 路径与 `?db=`） | `redis.ts:68-101`、`data-nosql.ts:335` |
| 空串参数解析（REVIEW #16） | **已修复**（`SET k ""` 保留 3 个 token）；但结构化写的 value 仍被 trim（见 D-13） | `commands.ts:152-211`、`drivers-fixes.test.mjs:1031-1039` |
| Redis 命令台写死 `confirm:true`（REVIEW #27） | **已修复**（两阶段确认）；但未覆盖 D-5 的多键删除命令与 D-2 的 SELECT 副作用 | `RedisView.tsx:596-621`、`1131-1151` |
| 列表行删除删光同值元素（REVIEW #28） | **已修复**（`LREM count 1`） | `commands.ts:283-289`、`RedisView.tsx:449-457` |
| Mongo `replaceOne` 无确认（REVIEW #30） | **客户端已修复，服务端未修复**（见 D-4） | `MongoView.tsx:301-320` vs `data-nosql.ts:300-306` |

---

## 结论

### NoSQL 侧最危险的 3 条路径

1. **Mongo `deleteMany` / `updateMany` 的空 filter（D-1）**：`filter` 省略即 `{}`，审批卡只写 `deleteMany 集合名`，与「按条件批量删」的文案一模一样。用户点一次「批准」就可能清空整个集合，且没有事务、没有历史（D-8）、没有回收站。**这是最接近「一次误操作 = 不可逆全量丢失」的路径**，修复成本也最低（审批文案带 filter + 空 filter 强制二次确认）。
2. **Redis `SELECT` 污染共享客户端（D-2）**：命令台里合法的 `SELECT 3` 之后，代码仍把该客户端当「库 0」用，直到进程重启或该客户端被淘汰/断连（ioredis 重连后仍会恢复库 3）；后续 `FLUSHDB`、`DEL`、`SCAN` 全部打到库 3。用户看到的是「库 0」的界面，删的是另一个库的数据。**静默、持续、可一次刷掉整库**。
3. **Redis 范围型删除命令没有审批（D-5）+ 写超时仍可能执行（D-6）**：`DEL k1 … k500`、`RENAME a b`（覆盖 b）、`SINTERSTORE dest …`（覆盖 dest）、`LTRIM`/`ZREMRANGEBYRANK` 只需打开写开关即可执行；而 `TIMEOUT` 时命令可能已经生效。两者叠加的典型事故是「脚本批量清 key，超时报错，运维重跑」。

（其次值得先修：D-3 Mongo 默认库变 `admin`、D-4 单文档写无门槛、D-7 部分成功不可见。）

### Redis 命令分类（关键命令 → 分类 → 是否审批）

实测来源：`poc-d1.mjs`（`classifyRedisCommand` + `isConnectionStateCommand` 直接调用，**已验证**）。「审批」指 `requireDangerousApproval` / `tools/pre-execute` 会弹确认卡；`read` 类不需要 `allowWrites`；`write` 类需要 `allowWrites` 但不弹审批。

| 命令 | 分类 | 是否审批 | 备注 |
| --- | --- | --- | --- |
| `GET` / `MGET` / `KEYS` / `SCAN` / `INFO` / `TYPE` / `TTL` | read | 否 | `KEYS *` 可在大库上阻塞，属性能风险而非数据风险 |
| `OBJECT …` / `SORT key`（无 STORE）/ `SORT_RO` | read | 否 | |
| `SET` / `MSET` / `HSET` / `HDEL` / `LPUSH` / `LSET` / `LREM` / `SADD` / `SREM` / `ZADD` / `ZREM` / `PEXPIRE` / `PERSIST` | write | 否 | 覆盖已有键时无额外提示 |
| `DEL` / `UNLINK`（**多键**） | write | **否** | **D-5**：键数无上限 |
| `RENAME`（目标键被覆盖） | write | **否** | **D-5**：GUI 确认框不提示目标已存在 |
| `SINTERSTORE` / `SUNIONSTORE` / `SDIFFSTORE` / `Z*STORE` | write | **否** | **D-5**：dest 被整体替换 |
| `LTRIM` / `ZREMRANGEBYRANK` / `ZREMRANGEBYSCORE` / `LPOP k N` / `XTRIM` | write | **否** | **D-5**：可清空整个集合 |
| `COPY`（无 REPLACE） | write | 否 | 目标已存在时报错，不会覆盖 |
| `SORT key … STORE dest` | dangerous | 是 | 参数里出现 `STORE` 即升级 |
| `FLUSHALL` / `FLUSHDB` | dangerous | 是 | 确认框不显示库号（D-16） |
| `EVAL` / `EVALSHA` / `EVAL_RO` / `EVALSHA_RO` / `FCALL` / `SCRIPT` / `FUNCTION` | dangerous | 是 | 前缀兜底 |
| `CONFIG` / `DEBUG` / `SHUTDOWN` / `MODULE` / `ACL` / `CLIENT` / `MONITOR` | dangerous | 是 | `CLIENT KILL ALL` 也需审批 |
| `MIGRATE` / `RESTORE` / `REPLICAOF` / `SLAVEOF` / `SWAPDB` / `CLUSTER …` | dangerous | 是 | |
| `SELECT` | dangerous | 是 | **但执行后不丢弃客户端 → D-2** |
| `MULTI` / `EXEC` / `DISCARD` / `WATCH` / `UNWATCH` / `SUBSCRIBE` / `AUTH` / `HELLO` / `RESET` / `SLOWLOG` | dangerous | 是 | 且在 `finally` 里丢弃客户端（`redis.ts:633-636`） |
| 其余未列命令（如 `BITFIELD`、`GETDEL`、`XADD`） | write（fail-closed） | 否 | 未知命令不会落 read |

### 与 REVIEW.md / FIXLOG.md 的关系

- 本报告没有重复已修项；D-4、D-15 明确指出：#30（Mongo `replaceOne` 确认）只修了客户端，#23（危险确认是客户端布尔）是 FIXLOG §4.2 的**设计性接受**，本报告只补充「`/redis/write` 连布尔都没有」与「`||` 语义」两个事实，并把它们降级为 P3 残余风险。
- D-2 是 REVIEW #14（库号校验）修复后的遗漏：库号校验只解决了「越界被截断」，没解决「`SELECT` 改共享连接的库」。
- D-5 是「Redis 分类 fail-closed」被 REVIEW 列为优点的另一面：fail-closed 保证不了「破坏面分级」，写权限一开就同时获得了所有范围删除能力。
