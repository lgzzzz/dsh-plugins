# dsh-session-title-sync

> **概述**：`dsh-session-title-sync` 是纯宿主插件，所有会话（主会话/Lead、子智能体/团队成员，以及
> `side`、`rewind` 或省略 origin 的会话）统一走同一个直写标题状态机。收到 `source.kind` 为 `user` 或
> `agent-message` 的 `user/message` 后 75ms debounce，把两类消息复制成人类消息形态 `{ seq, text }`，按
> `maxInputBytes` 的严格 UTF-8 字节预算裁剪后直接调用共享辅助模型，标题一律写为 `source: { kind: 'user' }`
> + `messageSeqs: []`；写标题之前先写 auto-title marker（写入失败则跳过该次标题）。因此没有人类
> `user/message`、只有 `agent-message` 的主会话也能生成和更新标题。本包不注册 `SessionTitleService`
> provider、不写 `session/title-llm-request`，官方 first-prompt 与 all-prompts provider 由
> `cordis.patch.yml` 禁用；只改会话 `title`，上游子智能体列表 / 页头切换器仍优先显示创建标签。

-----

## 行为总览

| 项目 | 行为 |
| --- | --- |
| 适用会话 | 所有会话，不按 `header.origin` 过滤：主会话/Lead、`side`、`rewind` 与 subagent/团队成员统一处理 |
| 触发 | `user/message` 且 `source.kind` 为 `user` 或 `agent-message` → `generation++`、中止在途请求、直接 75ms debounce 排期；不等 `request/header`（DSH 不会为每条消息都写 header） |
| 输入 | 从完整日志收集全部合格的 `user` / `agent-message`，各复制为人类消息形态 `{ seq, text }`（不带 `sourceKind`）；原始日志事件不动 |
| 预算 | 所有会话共用 `maxInputBytes`（默认 4096，schema 与 resolver 硬上限 4096）的严格 UTF-8 字节预算 |
| 模型调用 | 所有会话共用 `bindSessionTitleModel(ctx, 'builtin')` 槽与 `executeTitleLlm`；不写 `session/title-llm-request` |
| 标题写入 | **先写** `AUTO_RECORD`（`titleSeq` 指向即将写入的标题 seq），成功后再 `session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`；marker 写失败只 warn 并跳过该次标题 |
| pin / 改名 | 外部 `session/title` 的 `user` 来源（非自写）视为用户显式改名：pin、中止在途请求、写旧 `PIN_RECORD`；`AUTO_RECORD` 自动标题（含继承前缀里的）可继续更新，继承的无 marker 旧 user 标题仍 pin |
| fallback | 首标题先写确定性 fallback（marker 先行 + user/[]），再生成模型标题；fallback 不锚定；fallback 的 marker 失败只跳过 fallback，模型标题仍继续尝试 |
| dispose | 生成途中会话 dispose：不中止在途请求，结果经 `SessionPersistence` 同批 marker-first 写回已关闭日志（`[AUTO_RECORD, session/title]`） |
| 启动补查 | apply 时扫描所有在线会话；标题与 marker 来自同一 events 快照（`latestTitleSnapshot`）；已有 timer / in-flight 的会话跳过；pinned 跳过；非 pinned 的 user 来源标题不整批重生成；missing / provider / fallback 且有合格输入才排期 |
| 失败 | 生成、marker 写入等失败（非 abort）只 warn，不向会话抛；auto marker 写失败只 warn 并跳过该次标题（不留下无 marker 的 user 自动标题） |

-----

## 统一状态机

[`src/sync.ts`](../dsh-session-title-sync/src/sync.ts) 的 `createTitleSync` / `installTitleSync` 是唯一状态机，
所有会话都进入；`header.origin` 不再决定是否处理。`apply` 只做：解析并校验配置 →
`bindSessionTitleModel(ctx, 'builtin')` → `await installTitleSync(ctx, resolved, { execute })`；不注册
`SessionTitleService` provider，也没有额外的事件控制器。

### 触发与排期

`onSessionEvent` 只处理 `user/message` 与 `session/title`：

| 事件 | 行为 |
| --- | --- |
| `user/message`，`source.kind` 为 `user` 或 `agent-message` | 若该会话状态已 `pinned`，直接返回；否则 `generation` 加一、中止在途请求并清旧 timer，**直接 75ms debounce**（`SCHEDULE_DELAY_MS`）排期，不立即调模型。不等 `request/header` |
| `user/message`，其它来源 | 忽略 |
| `request/header` | 不参与触发，不排期也不延长已有 timer；路由在生成时用 `session.requestHeader()?.config` 读取 |
| 本插件自己 append 的 `session/title` | `selfWriting` 为 true，入口跳过，不回流触发自己 |
| 外部 `session/title`，`source.kind === 'user'`（`selfWriting === false`） | 用户显式改名：置 pinned、`generation` 加一并中止在途请求；`queueMicrotask` 里写 `PIN_RECORD`；之后该会话的 `user/message` 不再排期 |
| 外部 `session/title`，`source.kind` 为 `provider` / `fallback` | 不是 pin：清 pinned，`generation` 加一、中止在途请求并清旧 timer，按全部合格输入重新 75ms 排期一次 |
| `session/disposed` | 清 timer；无在途请求时清状态、不生成；有在途请求时见下文 dispose 与持久化写回 |
| 插件卸载 | abort 全部在途请求、清全部 timer 与状态，结果不写回 |

### 生成与写入

timer 到点后，`run` 在会话仍 live、generation 匹配且未 pinned 时：

1. `await session.readEvents()` 取完整日志；读后检查 disposed、generation、在线身份。
2. 当前标题取 `getTitle(session)`，缺席时用 `latestTitleSnapshot(events)`。`isPinnedTitle(session, title,
   collectPinnedTitleSeqs(events), collectAutoTitleSeqs(events))` 重算 pin 并写回 `state.pinned`；pinned 则放弃。
3. 用共享 `collectTitleMessages(events)` 收集全部合格消息（`{ seq, text }` 列表）；没有合格输入就返回，
   不调模型。
4. 锚点只取**本轮写 fallback 之前**的标题：`source.kind !== 'fallback'` 才作为 `currentTitle`（本插件写的
   user 自动标题与 provider 标题都算；fallback 不锚定）。`systemPrompt(config, anchor !== undefined, omitted)`
   打开稳定性段落，`omitted = fitted.messages.length < messages.length || fitted.truncated`。
5. 标题缺失（`afterRead === undefined`）时先写确定性 fallback：取第一条合格消息，用
   `fallbackSessionTitle(first.text, config.fallbackMaxWords, config.fallbackMaxBytes)` 派生；marker 先行——先
   调 `tryAutoRecord(session, SessionSeq(session.seq + 1))`，成功后才 append
   `{ title: fallback, messageSeqs: [], source: { kind: 'user' } }`。fallback 的 marker 失败只 warn 并跳过
   fallback，模型标题仍继续尝试。
6. `fitInput(messages, { currentTitle: anchor, maxInputBytes })`；`fitted.messageSeqs` 为空则放弃，不调模型。
7. 构造请求：`messages: fitted.messages`、`currentTitle`（`afterRead` 存在时）、`route`（`routeOf(session)` 取
   `session.requestHeader()?.config`，暂无 header 时省略）；`prepared` 为 `system` / `input` / `messageSeqs`
   （`fitted.messageSeqs`，仅执行器校验用）。`route` 缺席时 `executeTitleLlm` 调 `slot.resolve(undefined)`，
   由共享辅助槽选默认模型。
8. 共享 `executeTitleLlm` 返回后，依次校验 abort、disposed、generation、state 身份、`state.controller`、
   `state.pinned` 与在线身份。通过后用 `parseTitle(..., maxTitleBytes)` 得到标题，**同样 marker 先行**：
   `tryAutoRecord(session, SessionSeq(session.seq + 1))`（`AUTO_RECORD` 的 `titleSeq` 指向即将写入的标题
   seq；marker 占 seq N，标题占 N+1），成功后才
   `session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`（append 期间
   `selfWriting` 为 true）。写 marker 与标题之间没有 await，正常路径下标题 seq 正好等于 expected；
   `parseTitle` 非空才写，失败只 warn。
9. `writeAutoRecord` / `writePinRecord` 默认写对应 plugin record（`AUTO_RECORD` / `PIN_RECORD`），可注入；
   marker 写入失败（抛错）由 `tryAutoRecord` 只 warn 并返回 false，调用方跳过这次标题 append：模型标题
   marker 失败时保留上一个带 marker 的 fallback / 旧标题，不会留下无 marker 的 user 自动标题。marker
   成功而随后的标题 append 抛错只会留下指向不存在标题 seq 的 orphan marker（无害，不影响现有标题的 pin
   判定）。fallback 与模型标题都写 auto marker；因此模型失败留下的 fallback 不是 pin，下一条合格消息仍可
   更新它。**宿主模块身份**：插件从工作区 `node_modules` 导入的 `dsh-session-store` 与宿主副本可能不是
   同一模块实例，直接调用其 `appendPluginRecord` 会因 `Session` 私有方法品牌校验失败；`installTitleSync`
   在未注入 writer 时通过 `profileContext.installAnchor`（或 `DSH_INSTALL_DIR`）解析宿主安装目录的
   `dsh-session-store` 并动态 import 宿主的 `appendPluginRecord`，失败才回退静态导入；读取用纯函数
   `pluginRecordOf`。

fallback 与模型标题都是同一种 `user` 来源 + 空 `messageSeqs` 的 `session/title`；模型标题到达后替换 fallback
成为最新标题。写回 `session/title` 的 `messageSeqs` 永远是 `[]`，`prepared.messageSeqs` 只是模型执行器的输入
seq 列表。

### pin、auto marker 与旧标题兼容

本插件写的 `session/title` 一律是 `source.kind === 'user'` + `messageSeqs: []`（v4 合法形态），无法只靠
source 区分自动标题与用户改名，因此使用两种 plugin record：

- `PIN_RECORD = 'plugin:dsh-subagent-title-sync/title-pin'`（旧包名，兼容旧日志）：外部用户显式改名时在
  microtask 写入 `{ titleSeq }`。
- `AUTO_RECORD = 'plugin:dsh-session-title-sync/auto-title'`：本插件每次写自动标题（fallback 或模型标题）
  **之前**写入 `{ titleSeq: 即将写入的标题 seq }`；marker 写失败则跳过该次标题。

`isPinnedTitle(session, title, pinSeqs, autoSeqs)` 判定最新标题（顺序固定）：

1. `title` 不存在或 `source.kind !== 'user'` → 不是 pin（fallback / provider 不 pin）。
2. `PIN_RECORD` 命中 → pin（用户显式改名优先于 auto 与继承前缀）。
3. `AUTO_RECORD` 命中 → 不是 pin（本插件直写的自动标题，可继续更新；**即使它在 fork 继承前缀里也不因
   继承变成 pin**；重启后同一日志重建控制器也不当 pin）。
4. 继承前缀（`title.eventSeq < session.inheritedEventCount`）→ pin（继承的无 marker 旧 user 标题仍 pin）。
5. 其余无 marker 的旧 `source.kind === 'user'` 标题：`header.origin === 'subagent'` → 不是 pin（旧子智能体
   自动标题兼容，仍可更新）；其它 origin（主会话 / `side` / `rewind` / 省略 header）→ pin（旧主会话、side、
   rewind 的 user 标题视为用户改名或 fork 改名，不覆盖）。

`collectPinnedTitleSeqs` / `collectAutoTitleSeqs` 只接受 `data` 为对象且 `titleSeq` 为安全整数的记录，其它
忽略；`getTitle` 缺席时由 `latestTitleSnapshot(events)` 折叠最新标题。每次生成前在 `readEvents()` 后重算
pin / auto；模型返回后再复查 generation、state 身份、`state.pinned` 与在线身份。

运行中收到外部写入的 user 来源 `session/title`（`selfWriting === false`）时：置 `pinned`、`generation` 加一
并中止在途请求；在 `queueMicrotask` 里用 `appendPluginRecord(session, PIN_RECORD, { titleSeq: event.seq })`
写 pin marker（`session/event` 的派发窗口内不能再 append；插件已 dispose 或会话不再 live 时跳过），写失败
只 warn；之后该会话的 `user/message` 不再排期。外部 provider / fallback 标题不 pin，回触发一次重生成并作为
锚点（provider；fallback 不锚定）。

### dispose 与持久化写回

快速结束 / 失活的会话可能在模型返回前就被 `session/disposed`：

- 有在途请求时不 abort，置 `state.disposed = true`，`generation` 不变；请求返回且校验通过后，若已不 live
  且 `state.disposed`，先 `parseTitle`，再用 `writeStoredTitle` 写回已关闭日志。默认 writer
  [`src/persist.ts`](../dsh-session-title-sync/src/persist.ts) 经 `ctx.get('sessionPersistence')`（不在
  `inject` 里）→ `open(session.id, 'write')` → `read()` 取最后一个 seq + 1 → **同一批**
  `append([autoEvent, titleEvent])` → `flush()` → `close()`（finally）。`autoEvent` 是 `ignorable: true`
  的 `AUTO_RECORD` plugin record（seq = last+1，`data: { titleSeq: 标题 seq }`）；`titleEvent` 是
  `{ title, messageSeqs: [], source: { kind: 'user' } }`（seq = last+2 = `marker.titleSeq`）。写回与 live
  路径一致保持 **marker-first** 顺序，同批原子提交，保证恢复后标题仍被识别为自动标题。service 缺席或
  open / append / flush 失败只 warn，不重试；flush 失败仍 close 并把错误抛出。
- 没有在途请求时（还在 debounce，或 `readEvents` 期间被 dispose）：清 timer、删除状态、`generation` 加一，
  不生成也不持久化。
- 插件卸载：`generation` 加一、abort 全部在途请求、清 timer 与状态；abort 的结果不写回。持久化写回不广播
  live `session/event`，重新打开 / 重载会话时以日志为准（标题与 auto marker 一同在日志里）。

### 启动补查

`installTitleSync` 先注册 `session/event` 与 `session/disposed` 监听并用 `ctx.effect` 做卸载清理，再在
`startupScan` 默认开启时 `await scanLiveSessions(ctx.sessions.list())`；监听先就绪，补查 await 期间的事件
不会漏。补查扫描**所有在线会话**（主会话、`side`、`rewind`、subagent 都扫，不只子智能体），离线 / 非 live
跳过。每个会话先检查状态：已有 timer 或有在途 controller（`state.controller`）的会话直接跳过（不
`supersede`、不 abort、不重排）；`readEvents()` 后再检查一次，读取期间新排期 / 新在途的会话也跳过。标题与
marker 来自**同一份 `events` 快照**：用 `latestTitleSnapshot(events)` 取最新标题（不用 `getTitle`），与同
快照的 `collectPinnedTitleSeqs(events)` / `collectAutoTitleSeqs(events)` 一起传给 `isPinnedTitle`（避免较新的
title 配旧 events 的 marker 把 auto 标题误判成改名 pin）；重算 pin 后 pinned 则记 pinned 并跳过；非 pinned
的 user 来源标题（auto marker 或旧子智能体 auto）视为已有自动标题，不排期、不整批重生成；标题缺失或为
`provider` / `fallback` 且日志里有合格输入时才排期。离线 / 持久化会话不扫，等上线后再次有输入或事件。

### 并发与失败

每个会话有一份状态（`generation` / `pinned` / `disposed` / `controller` / `timer` / `selfWriting`）。新输入、
用户改名 pin、外部 provider/fallback 标题都经 `supersede` 让 `generation` 加一、中止旧请求并清旧 timer；
同一会话同一时刻至多一个在途生成。生成前（`readEvents` 前后）与返回后都校验 disposed、generation、state
身份、`state.controller`、`state.pinned` 与在线身份，过期结果不写。timer 回调也校验 disposed、state 身份与
generation。abort 的结果静默（不 warn、不写回）；非 abort 的失败（模型错误、解析失败——包括 finish `error`
/ `aborted`、读日志失败、持久化写回失败、pin / auto marker 写失败等）只 `ctx.logger.warn`，不抛给会话，
旧标题保留。

-----

## 输入与预算

### 输入收集与清洗

[`src/input.ts`](../dsh-session-title-sync/src/input.ts) 只收 `user/message` 且 `source.kind` 为 `user` 或
`agent-message` 的消息（`agent-instructions`、`runtime-context`、`skill-catalog`、`time-context` 等忽略），
按 seq 升序；fork / seeded 历史也在 `readEvents()` 日志里，一并计入。清洗规则：

- 去掉 `agent-message` 的第一个 `Agent <name> sent a message: ` 前缀 text 块，以及以
  `Your final answer is delivered automatically if your parent is still online.` 开头的引导块；
- 其余 text 块按 `\n` 连接并 trim，非 text 块不进入文本；
- 清洗后经 `normalizeSessionTitle` 为空（空白 / 控制字符）的消息跳过。

`collectTitleMessages(events, throughSeq?)` 的产物是 `TitleInputMessage` 数组，每项为 `{ seq, text }`——把
`user` 与 `agent-message` 都复制成人类消息形态（官方 `SessionTitleUserMessage` 同形），**不带 `sourceKind`**。
来源种类只用于筛选与清洗，原始日志事件原样保留（`source.kind` 仍在日志里，只是不进入模型 framing）；
`throughSeq` 是可选包含式上界。`hasTitleInput(events)` 只反映是否有合格输入。

### 严格字节预算

[`fitInput`](../dsh-session-title-sync/src/prompt.ts) 按最终 JSON framing 的 UTF-8 字节数计预算：有锚点时是
`{ currentTitle, messages }`，否则是 `messages` 数组，`currentTitle`、JSON 结构与消息字段都计入。它**从
最新消息往前累加**，直到再加一条更旧消息就超预算时立即停止，因此只处理预算内的尾部并得到最长可容纳后缀
（不会对长历史做全量后缀重算，也不会跳过超预算消息再补回更旧的首条）。`FittedInput` 带 `truncated: boolean`：
正常丢旧返回 `false`；最新一条单独仍超长时对它做 UTF-8 安全截断（不切开代理对 / 多字节字符）并返回 `true`；
空文本 framing 都放不下、或截断后规范化文本为空时返回空结果且 `truncated: false`，调用方据此跳过模型
调用。**不存在放宽上限或保留超预算原文的路径。**

`maxInputBytes` 默认 4096，Config schema（1–4096）与 [`resolveTitleSyncConfig`](../dsh-session-title-sync/src/config.ts)
（检查 `<= 4096`）都限制硬上限。所有会话共用配置的 `maxInputBytes` 作为最终输入上限，不修改配置、不为
单条超长消息临时放宽执行器上限。`systemPrompt` 的 omitted 实参统一为
`fitted.messages.length < messages.length || fitted.truncated`（丢旧或 UTF-8 截断都算省略；`messages` 是完整
日志收集结果）。

### 提示词、解析与执行

- `systemPrompt(config, hasCurrentTitle, omitted = false)`：目标长度来自 `targetWords` / `targetCjkCharacters`；
  有锚点时追加「主题未变就原样保留」的稳定性指令；omitted 为 true 时末尾追加 “Some earlier messages were
  omitted for input length; use only the supplied messages.”，有锚点还加 “and the current title.”。
- `buildInput(messages, currentTitle)`：有锚点时前缀为 “Update the session title from this JSON object:”，
  否则为 “Generate the session title from this JSON array of messages:”。framing 里的消息都是 `{ seq, text }`。
- `parseTitle`：只接受 finish `stop`；拒绝 `tool-calls` / `max-tokens` / 未知 finish、含 `tool-call` 块或
  规范化后为空的输出；`error` / `aborted` finish 抛出 `failure.message`（缺失时用兜底文案）。其余取第一个
  非空行、剥掉包住整行的星号强调，按 `maxTitleBytes` 规范化并 UTF-8 截断。
- [`executeTitleLlm`](../dsh-session-title-sync/src/title-llm.ts)：入口 `request.signal.throwIfAborted()`，
  检查 `messageSeqs` 非空且 `input` 不超过 `maxInputBytes`；user 消息只有一条
  `source.kind: 'dsh-session-title-llm'` 的文本。`deadline(request.signal, timeoutMs, 'SESSION_TITLE_TIMEOUT')`
  建立端到端 deadline；`primaryRoute` 优先 `request.route`，否则 `session.requestHeader()?.config`，两者都没有
  时 `slot.resolve(undefined)` 仍合法（共享辅助槽选默认模型）。`slot.resolve(primaryRoute, callDeadline.signal)`
  选模型与推理等级；`ctx.llm.prepareCall({ ...route, maxTokens: maxOutputTokens }, callDeadline.signal, configure)`
  后以 `purpose: 'session-title'` 调 `call.stream`；`BlockAssembler` 组装 blocks / finish / model。
  `request.signal` 负责取消（超时经 `deadline`）。整个过程**不写 `session/title-llm-request`**，也不调用会写
  该事件的官方 `executeSessionTitleLlm`。

-----

## 标题来源与 v4 约束

会话 v4 要求：`session/title` 的 `messageSeqs` 为空**当且仅当** `source.kind === 'user'`；非空时每条 seq 必须
指向更早的 human `user/message`。`session/title-llm-request` 也要求非空 `messageSeqs` 且引用 human
`user/message`。

| 写入者 | `source` | `messageSeqs` | 说明 |
| --- | --- | --- | --- |
| 本插件自动标题（fallback 与模型标题，所有会话） | `{ kind: 'user' }` | `[]` | **写入前先写** `AUTO_RECORD`（`titleSeq` 指向该标题 seq；marker 占 seq N，标题占 N+1），marker 失败则跳过该标题；模型执行器收到的 `prepared.messageSeqs` 是实际输入 seq（内存，不写回） |
| 用户显式改名（外部写入） | `{ kind: 'user' }` | `[]` | 本插件置 pinned 并在 microtask 写 `PIN_RECORD`；之后不再自动更新 |
| 外部 provider / fallback 标题 | 保留原值（`provider` / `fallback`） | 由官方或其他写入者决定 | 不是本插件写入；本插件不 pin，回触发一次重生成 |

本包不注册 `SessionTitleService` provider，所有自动标题都由直写状态机产生；本插件写出的 `session/title` 的
`source.kind` 一律是 `user`。v4 约束下本包只写合法形态：`user` + 空 `messageSeqs`，不写
`session/title-llm-request`；官方 `SessionTitleService.validateResult` 不再参与本包标题的校验与写入。

-----

## 配置

`index.ts` 的 `Config` schema 八个字段全部带默认值；本包 `cordis.patch.yml` 的 insert 行不写 config，默认值
直接生效。`resolveTitleSyncConfig` 把执行控制交给官方 `resolveSessionTitleLlmConfig`（拒绝未知键、误放的
`provider` / `model` 与超界的 `timeoutMs`），再检查 `maxInputBytes <= 4096`、目标与 fallback 上限为正整数、
`fallbackMaxBytes <= maxTitleBytes`。

| 字段 | 默认值 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题目标词数（只进 system prompt，不硬截断） |
| `targetCjkCharacters` | 10 | CJK 标题目标字数（只进 system prompt，不硬截断） |
| `maxInputBytes` | 4096 | 最终 framing 输入的 UTF-8 字节上限；**硬上限 4096**，schema 与 resolver 都拒绝更大值 |
| `maxOutputTokens` | 4096 | 标题请求输出上限 |
| `timeoutMs` | 60000 | 端到端 deadline，含路由解析与整个流 |
| `maxTitleBytes` | 80 | 已接受标题的最大 UTF-8 字节数 |
| `fallbackMaxWords` | 5 | 确定性 fallback 最大词数 |
| `fallbackMaxBytes` | 40 | 确定性 fallback 最大 UTF-8 字节数；不得大于 `maxTitleBytes` |

模型与推理等级不由配置指定：辅助模型路由来自共享的 `session-title` 槽
（`auxiliary-model-session-title` 的 `model` / `reasoningEffort`），`apply` 用
`bindSessionTitleModel(ctx, 'builtin')` 绑定。

-----

## 安装与替换

[`cordis.patch.yml`](../dsh-session-title-sync/cordis.patch.yml) 先禁用 `session-title-llm` 与
`optional-session-title-all-prompts`，再唯一 `insert` 本插件的 `dsh-session-title-sync` 行：

- 本包不注册 provider；禁用的两个官方 provider（first-prompt 与 all-prompts）不会在后台与本插件的直写管线
  并行改标题。
- 官方 `SessionTitleService` 仍会在人类 `user/message` 后尝试排期 / 更新标题（它会调用被禁用的 provider 或
  生成 fallback）；它把本插件写的 `user` 来源自动标题当成 pin，因此不会自动覆盖；本插件直写管线按自己的
  marker / 兼容规则继续更新，不受影响。官方 service 的 fallback 事件可能回触发本插件一次重生成，这是可
  接受的。
- 应停用旧的 `dsh-session-title-window`（它注册 provider，会与直写管线并行）与旧
  `dsh-subagent-title-sync`（重复直写子会话标题）。本包不修改 profile 或旧包；安装 / HMR 验证由安装流程
  负责。
- `disabled: true` 须在本 bundle 的 patch 层生效；本 bundle 应排在官方 bundle 之后（`plugin_manager` 的
  `install_bundle` 会把本 bundle 追加到 `dsh.profile.bundles` 末尾）。`session-title-llm` 的禁用同时兜底：
  即使官方 `dsh-experimental-session-titles-bundle` 被整体禁用（其 patch 不生效），first-prompt provider
  也不会复活。不要手改 profile。
- 禁用官方两个 provider 后、本插件加载前，官方 `SessionTitleService` 仍可能生成 fallback，旧标题保留。

-----

## 已知限制

- **界面 label 仍优先**：子智能体列表与页头切换器仍优先显示创建标签；本插件只改会话标题，不改上游标签
  选择。
- **父子不传播**：标题只写当前会话，父子会话之间不互相继承或同步；fork 继承的无 marker 旧标题按继承前缀
  pin，带 `AUTO_RECORD` 的继承自动标题可继续更新，不是运行时传播。
- **官方 service 与本插件的 pin 语义不同**：官方 `SessionTitleService` 把本插件的 `user` 来源标题当作 pin
  （它没有 auto marker 概念）；本插件直写管线不依赖官方自动排期，按自己的 marker / 兼容规则继续更新，
  不受影响。
- **停用本包并回退官方 provider 后**，本包写下的 `source.kind === 'user'` 标题会被官方
  `SessionTitleService` 当作 pin，不会自动更新；需要用户 rename 或显式 `sessionTitle.refresh(session)`
  才能解除（本包启用时按自己的 auto marker / 兼容规则继续更新）。
- **提示词 / JSON framing 是副本**：prompt 与 framing 来自官方 all-prompts，不随 DSH 升级自动同步。
- **没有自动重试**：主会话可显式调 `sessionTitle.refresh(session)`（官方会生成 fallback 或调用 provider，
  可能回触发一次本插件重生成），其它情况等下一条合格消息或启动补查。
- **没有任何 `user/message` 的会话没有可复制的人类消息，因此不会生成标题**；但只有 `agent-message` 的
  会话照常生成（`agent-message` 也是 `user/message`）。
- **外部标题会回触发**：外部 provider / fallback 标题回触发一次重生成；用户显式改名 pin 之后不再自动更新；
  继承的无 marker 旧 user 标题按继承前缀 pin，继承的带 `AUTO_RECORD` 自动标题仍可继续更新；旧主会话 /
  `side` / `rewind` 无 marker 的 user 标题视为 pin，旧子智能体无 marker 的 user 标题视为自动标题（可更新）。
- **不写 `session/title-llm-request`**：该事件不存在本插件的请求记录；`session/title` 的 `source.kind` 一律
  为 `user`。
- **无客户端 UI**：pin marker 字符串固定为 `plugin:dsh-subagent-title-sync/title-pin`，auto marker 为
  `plugin:dsh-session-title-sync/auto-title`。`engines.dsh` 为 `>=0.4.0-alpha.1 <0.4.1-0`。

-----

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](../dsh-session-title-sync/index.ts) | `name`、`inject`、统一 8 字段 `Config` schema、`apply`（校验配置 → 绑定 builtin 槽 → `await installTitleSync`）；导出 `PIN_RECORD` / `AUTO_RECORD` |
| [`src/config.ts`](../dsh-session-title-sync/src/config.ts) | `TitleSyncConfig` / `ResolvedTitleSyncConfig`、`DEFAULT_TITLE_SYNC_CONFIG`、`MAX_INPUT_BYTES`、`resolveTitleSyncConfig` |
| [`src/ids.ts`](../dsh-session-title-sync/src/ids.ts) | 兼容旧名的 `PIN_RECORD`（`plugin:dsh-subagent-title-sync/title-pin`）与新 `AUTO_RECORD`（`plugin:dsh-session-title-sync/auto-title`） |
| [`src/input.ts`](../dsh-session-title-sync/src/input.ts) | `titleInputSourceKind` / `isTitleInputSource`、`cleanMessageContent`、`collectTitleMessages`（输出 `{ seq, text }` 人类消息拷贝）、`hasTitleInput` |
| [`src/prompt.ts`](../dsh-session-title-sync/src/prompt.ts) | `systemPrompt`（含 omitted）、`buildInput`、从最新回溯的严格 `fitInput`（含 `truncated`）、`titleFromOutput`、`parseTitle` |
| [`src/title-llm.ts`](../dsh-session-title-sync/src/title-llm.ts) | 共享 `executeTitleLlm`：`request.route` 优先、缺路由时共享辅助槽兜底、`deadline`、不写 `session/title-llm-request` |
| [`src/sync.ts`](../dsh-session-title-sync/src/sync.ts) | 统一直写状态机：所有 origin、直接 75ms 触发、generation / abort、pin / auto 判定（`PIN_RECORD` → `AUTO_RECORD` → 继承前缀 → 旧 origin 兼容）、marker-first `tryAutoRecord`、fallback、dispose、启动补查所有在线会话（同一 events 快照、跳过已有 timer / in-flight）、`writeAutoRecord` / `writePinRecord`；`collectPinnedTitleSeqs`、`collectAutoTitleSeqs`、`isPinnedTitle`、`latestTitleSnapshot`、`PIN_RECORD`、`AUTO_RECORD`、`SCHEDULE_DELAY_MS` |
| [`src/persist.ts`](../dsh-session-title-sync/src/persist.ts) | 已 dispose 会话的 `SessionPersistence` 写回：`createStoredTitleWriter`，同批（原子）marker-first `[AUTO_RECORD, session/title]`，marker `titleSeq` 指向紧随的标题 seq |
| [`cordis.patch.yml`](../dsh-session-title-sync/cordis.patch.yml) | 禁用 `session-title-llm` 与 `optional-session-title-all-prompts`，唯一插入本插件 |
| [`package.json`](../dsh-session-title-sync/package.json) | 包名、bundle patch 指向、`files`、typecheck / test 脚本与合并后的依赖 |
| [`locale/zh.json`](../dsh-session-title-sync/locale/zh.json) / [`locale/en.json`](../dsh-session-title-sync/locale/en.json) | 插件管理器标题与描述（统一会话、user + agent-message 复制为人类消息、字节预算） |
| [`icon.svg`](../dsh-session-title-sync/icon.svg) | 36×36 插件图标 |

-----

## 上游契约

| 上游 API / 事实 | 本插件怎么用 | 失效时 |
| --- | --- | --- |
| 会话 v4：`session/title` 的 `messageSeqs` 为空当且仅当 `source.kind === 'user'`；非空 seq 必须引用更早的 human `user/message` | 所有自动标题与用户改名都用 `user` + `[]`；不写 `session/title-llm-request` | 事件被 v4 校验拒绝，标题写不进会话 |
| `SessionTitleService` 不注册 provider；官方 first-prompt / all-prompts 由 patch 禁用；官方仍会在 human `user/message` 后尝试排期或生成 fallback，并把本插件的 `user` 标题当 pin | 本包不依赖官方 provider 或 `refresh`，直写自己的标题；用 `AUTO_RECORD` / `PIN_RECORD` 判定 pin | 官方 provider 复活或覆盖标题（patch 兜底防并行） |
| `session.readEvents()`、`session.append()`、`session.requestHeader()?.config` | 读完整日志、写 `session/title`、生成时读取可选路由（缺 header 省略 `route`） | 看不到输入 / 写不进标题 / 路由缺失 |
| `SessionHeader.origin === 'subagent'`、`session.inheritedEventCount` | `origin` 仅用于旧无 marker user 标题的兼容判定；继承前缀里的无 marker 旧标题按 pin，带 `AUTO_RECORD` 的继承自动标题不 pin | 旧主会话改名被覆盖 / 继承的无 marker 标题被覆盖 |
| `appendPluginRecord` / `pluginRecordOf` / `PluginRecordMap` 与 `ignorable` 插件记录（`@deepseek-ai/dsh-session-store`） | 持久化 pin / auto marker：`PIN_RECORD` 与 `AUTO_RECORD`（`{ titleSeq }`）；live 路径先写 auto marker 再写标题；宿主的 `appendPluginRecord` 需从宿主安装目录解析（避免与工作区副本的 `Session` 类身份不一致） | 重启后自动标题被当 pin 或用户改名失去 pin；直接用工作区副本的 `appendPluginRecord` 写宿主 Session 会抛 `Receiver must be an instance of class Session` |
| `ctx.get('sessionPersistence')`、`SessionPersistence.open(id, 'write')`、`SessionHandle.read()` / `append()` / `flush()` / `close()`（`@deepseek-ai/dsh-session-persistence`） | 已 dispose 会话的标题写回：同批 marker-first 写 `[AUTO_RECORD, session/title]`（ignorable marker、seq 连续）、flush、finally close | 快速会话只剩 fallback；模型标题写不回日志 |
| `bindSessionTitleModel(ctx, 'builtin')`、`AuxiliarySlot.resolve`、`resolveSessionTitleLlmConfig`（`@deepseek-ai/dsh-session-title-llm` / `dsh-auxiliary-model`） | 共享 `session-title` 槽、选模型路由与推理等级（缺 header 路由时 `resolve(undefined)` 合法）、配置校验 | 取不到槽或配置约束失效 |
| `ctx.llm.prepareCall` → `call.stream`、`createUserMessage`、`BlockAssembler`、`purpose: 'session-title'`（`@deepseek-ai/dsh-llm`） | 直接执行标题请求与流组装 | 生成不了标题 |
| `deadline(signal, timeoutMs, 'SESSION_TITLE_TIMEOUT')`（`@deepseek-ai/dsh-timeout`） | 标题请求端到端超时 / 取消 | 请求超时不再受限 |
| `fallbackSessionTitle` / `normalizeSessionTitle` / `truncateTitleUtf8` / `SessionTitleModelIdentity`（`@deepseek-ai/dsh-session-title`） | fallback、规范化、UTF-8 安全截断、模型身份类型 | fallback / 标题规范化与截断失效 |
| `ctx.sessionTitle.get`、`ctx.sessions.get` / `list` | `run` 取当前标题快照；在线判断；启动补查所有在线会话（标题来自同一 events 快照） | 标题 / pin 判定或启动补查失效 |
| 官方 all-prompts 的 system prompt、JSON framing 与标题解析规则；`extractTextContent` | `src/prompt.ts` 文本对齐（不是运行时 import）；输入清洗 | 上游改 prompt 时本包不自动跟随 |

-----

## 验证

在仓库根目录用已 hoist 的依赖运行：

```sh
./node_modules/.bin/tsc -p dsh-session-title-sync/tsconfig.json --noEmit
node dsh-session-title-sync/test/run-all.mjs
```

当前共 10 个测试文件、128 个用例，全部通过；类型检查通过。`test/run-all.mjs` 逐个文件用独立 node 进程跑
`test/` 下 10 个 `*.test.mjs`；`apply` 接线测试依托 `--experimental-test-module-mocks`。测试通过依赖注入
隔离真实模型：`createTitleSync` 注入 `execute` / `getTitle` / 定时器 / `writePinRecord` / `writeAutoRecord` /
`writeStoredTitle`，`installTitleSync` 注入在线会话列表与其他依赖。

覆盖范围：统一状态机（所有 origin 都处理、`user/message` 直接 75ms、完全不喂 `request/header` 也生成、
debounce、abort / generation、pin / 继承 pin / auto marker / 旧主会话改名 pin / 旧子智能体自动标题兼容、
外部 rename 写 pin marker、fallback 也写 auto marker、marker-first（先写 `AUTO_RECORD` 再写标题，`titleSeq`
指向该标题 seq）与 marker 写失败跳过该次标题（fallback / 模型标题各自处理）、fork 继承的 AUTO 自动标题可
更新、继承的无 marker 旧标题仍 pin、dispose 持久化写回、启动补查所有在线会话（同一 events 快照、跳过已有
timer / in-flight controller）、失败只 warn、`writeAutoRecord` 转发与失败 warn）；只有 `agent-message` 的主会话
生成标题并写 auto marker；主会话 user + agent-message 混合输入为 `{ seq, text }` 且无 `sourceKind`；输入清洗、
`collectTitleMessages` 拷贝、严格 `fitInput` 的从最新回溯 / 3000 条长历史只处理预算内尾部 / UTF-8 截断 /
`truncated` / 空 framing；`parseTitle` 拒绝规则；持久化 writer 同批 marker-first 写
`[AUTO_RECORD, session/title]`（seq 连续、marker ignorable 且 `titleSeq` 指向标题 seq）；统一配置默认值及
`maxInputBytes` 1..4096；apply 只做校验 → 绑定 → 安装（不注册
provider、只安装统一直写控制器）；包形状与静态检查（不注册 provider，也没有其他独立控制器）。

手工验收（先配好 `auxiliary-model-session-title`）：

1. 安装后 `plugin_manager` 列出本插件 active，`session-title-llm` 与
   `optional-session-title-all-prompts` 均 disabled；本包不注册 `SessionTitleService` provider。
2. 主会话发一条人类消息：先出现 `AUTO_RECORD`（`titleSeq` 指向即将写入的标题 seq），随后出现对应 seq 的
   `session/title`（`source.kind: 'user'`、`messageSeqs: []`）；再由其它 agent 发 `agent-message`，约 75ms 后
   标题更新（同样 marker 先行）。只有 `agent-message`、从未有过用户消息的 Lead 会话也能生成标题。日志里
   没有本插件写的 `session/title-llm-request`。
3. 让子智能体或主会话做任务：首标题先出现 fallback 的 `AUTO_RECORD` 与确定性 fallback（user/[]），随后出现
   模型标题的 `AUTO_RECORD` 与模型标题（marker 均先于标题；marker 写失败时跳过该次标题）；经 API 改名后
   出现 `PIN_RECORD` 且后续输入不再覆盖；旧主会话无 marker 的 user 标题保持 pin，旧子智能体无 marker 的
   user 标题可更新，继承的 AUTO 自动标题可更新；快速 `session/disposed` 的会话重载后能看到标题与 auto marker。
4. 关闭 / 配错标题模型再给会话新输入：Host 日志只有 warn（`[dsh-session-title-sync] … title sync generation
   failed: …`），旧标题或 fallback 保留，回合不受影响；重载 / HMR 后，已有非 pinned 自动标题的在线会话不
   重新生成。

-----

## 相关

- [dsh-session-title-sync README](../dsh-session-title-sync/README.md)：安装、行为总览与完整配置
- [dsh-subagent-parent-nav：子智能体上级导航](dsh-subagent-parent-nav.md)
- [插件挂载、卸载与生效](plugin-mounting.md)
