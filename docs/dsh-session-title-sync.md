# dsh-session-title-sync

> **概述**：`dsh-session-title-sync` 是纯宿主插件，用一个包同时维护主会话与子智能体会话的标题。
> 主会话走官方 `SessionTitleService` 的 provider 契约：从完整日志收集 `user` 与 `agent-message`
> 两类输入，按 `maxInputBytes` 的 UTF-8 字节预算严格裁剪，由共享辅助模型生成，结果交给服务校验并写成
> `provider` 来源的 `session/title`。`header.origin === 'subagent'` 的会话走直写状态机：输入同样双来源，
> 但写入 v4 要求的 `user` 来源 + 空 `messageSeqs`，并用 pin marker 与继承前缀区分用户改名。两条路径
> 共用输入收集、`fitInput` 预算与模型执行器，都不写 `session/title-llm-request`；本包替代官方
> `session-title-llm`（first-prompt）与 `optional-session-title-all-prompts`，安装时需停用旧的两个标题
> 插件。只改会话 `title`，上游子智能体列表 / 页头切换器仍优先显示创建标签。

-----

## 两条路径

| 会话 | 标题路径 | 触发 | 最终 `session/title` |
| --- | --- | --- | --- |
| 主会话（非 subagent，含 Lead 与团队成员） | 官方 `SessionTitleService` + 本包注册的 provider（`id: dsh-session-title-sync`，`automatic: 'all-prompts'`） | 官方在每条 `source.kind === 'user'` 的 `user/message` 后排期，等 `request/header` / `llm/stream` replay 再调 provider；`agent-message` 由刷新桥收到后直接 75ms 调公开的 `sessionTitle.refresh()`，不等 `request/header` | `{ kind: 'provider', provider: 'dsh-session-title-sync', model }`（服务校验后写入） |
| 子智能体（`header.origin === 'subagent'`，含普通、fork 与团队成员） | 本包直写状态机，不经过 provider 生成 | `user/message` 的 `user` / `agent-message` 检查通过后直接 75ms debounce，不等 `request/header` | `{ kind: 'user' }` + `messageSeqs: []` |

两条路径共享：

- [`src/input.ts`](../dsh-session-title-sync/src/input.ts) 的 `collectTitleMessages`：只收
  `user/message` 且 `source.kind` 为 `user` / `agent-message` 的消息，按 seq 升序并保持旧包清洗规则。
- [`src/prompt.ts`](../dsh-session-title-sync/src/prompt.ts) 的 `systemPrompt` / `buildInput` / 严格
  `fitInput` / `parseTitle`。
- [`src/title-llm.ts`](../dsh-session-title-sync/src/title-llm.ts) 的 `executeTitleLlm`：共用
  `bindSessionTitleModel(ctx, 'builtin')` 取到的 `session-title` 辅助模型槽，直接调用辅助模型，
  **不写 `session/title-llm-request`**。

-----

## 根因

官方 `SessionTitleService` 的标题输入只认 `user/message` 且 `source.kind === 'user'` 的消息。于是：

- 子智能体收到的是父智能体转述的 `agent-message`，没有 human `user/message`；v4 又要求 user 来源的
  `session/title` 必须 `messageSeqs: []`。它不能像主会话那样把输入 seq 交给 provider 校验，只能由插件
  直接写标题。
- 主会话里团队成员 / 其它 agent 的 `agent-message` 不会进入 `request.messages`，只认人类消息触发的
  all-prompts provider 看不到它们；如果每次把全部人类消息交给官方 all-prompts，长会话还会在
  `maxInputBytes` 处持续超限。

本包的 provider 从完整日志取输入，并在本包内按字节预算裁剪，因此主会话的 `user` 与 `agent-message`
都参与标题；子会话则由直写状态机用同一份输入、预算和模型执行器维护。

-----

## 主会话：官方 provider 契约

### 装配

[`index.ts`](../dsh-session-title-sync/index.ts) 的 `apply` 按顺序完成：解析并校验配置 →
`bindSessionTitleModel(ctx, 'builtin')` 绑定共享 `session-title` 辅助模型槽 → 注册主会话 provider →
安装主会话刷新桥 → `await installTitleSync(...)` 安装子智能体直写控制器并做启动补查。先装刷新桥可保证
启动补查 await 期间不漏掉主会话事件。直写控制器与刷新桥各自用 `ctx.effect` 随插件卸载清理；注册
provider 之后装配抛错时，catch 先 dispose 刷新桥、再 `await disposeProvider()` 注销 provider 并抛出。

### Provider 生成

[`src/provider.ts`](../dsh-session-title-sync/src/provider.ts) 注册的 provider `id` 为
`dsh-session-title-sync`、`automatic` 为 `all-prompts`。`generate(request)`：

1. `request.messages` 为空时直接抛错，不调模型：官方 `validateResult` 要求非空 `messageSeqs`，没有人类
   输入时无从校验。
2. `request.session` 是 subagent 时**不调模型**，也不读日志。`request.currentTitle` 存在就原样返回它的
   标题 + `request.messages` 的全部 seq；否则用 `request.messages[0].text` 调
   `fallbackSessionTitle(..., fallbackMaxWords, fallbackMaxBytes)`，返回确定性 fallback + 全部 seq；
   fallback 为空则抛错。真正标题由直写控制器生成，这里只避免官方服务报错和重复模型调用。
3. 其余会话用 `await request.session.readEvents()` 取完整日志，再以共享 collector 收集全部合格
   `user` / `agent-message` 消息（按 seq 升序，含 fork / seeded 历史）；读完后调用
   `request.signal.throwIfAborted()`。`request.messages` 只有人类 `user` 消息，**不拿它的文本当输入**，
   只用于第 6 步筛 `messageSeqs`；`agent-message` 只可能来自完整日志。生产代码不调用已弃用的
   `snapshotEvents()`。
4. 锚点仅当 `request.currentTitle?.source.kind === 'provider'`：此时 `systemPrompt` 追加
   「主题未变就原样保留」的稳定性段落，输入用 `{ currentTitle, messages }` 对象 framing；`fallback`
   与 `user` 来源不锚定，输入是 `messages` 数组。
5. `fitInput` 按 `config.maxInputBytes` 严格裁剪：从最新消息往前累加，再加一条更旧消息就超预算时
   立即停止，得到最长可容纳后缀；最新一条单独仍超长时对它做 UTF-8 安全截断并置 `truncated: true`。
6. `messageSeqs` 只取初始 `fitted.messages` 中 `sourceKind === 'user'` 且 seq 存在于
   `request.messages` 的消息，按顺序去重。若一个都没有（窗口只剩 `agent-message` 或全量
   `fitInput` 为空），用 `request.messages` 最后一条人类消息单独重新 `fitInput`（同一锚点、允许
   截断），并把 `fitted`、输入与 prepared 全部切换为这条人类输入，`messageSeqs = [该 human seq]`；
   单独仍放不下（或截断后无有效文本）则抛错跳过，不调模型也不写标题。`agent-message` 不会进入
   `messageSeqs`，也不会引用未实际进入模型输入的人类 seq。
7. `systemPrompt` 的 omitted 实参等于 `fitted.messages.length < messages.length || fitted.truncated`
   （丢旧或 UTF-8 截断都算省略；`messages` 为完整日志收集结果）。随后共用 `executeTitleLlm` 调模型，
   `parseTitle` 按 `maxTitleBytes` 得到标题，返回 `{ title, messageSeqs, model: response.model }`；
   最终 `session/title` 由官方服务规范化、校验并写入（`source.kind === 'provider'`、provider 为本包），
   本包不直接 append。

### agent-message 刷新桥

[`src/main-refresh.ts`](../dsh-session-title-sync/src/main-refresh.ts) 只处理非 subagent 会话，监听
`session/event` 与 `session/disposed`（subagent 一律忽略）：

| 事件 | 行为 |
| --- | --- |
| `user/message`，`source.kind === 'agent-message'` | 记录 `lastAgentSeq = event.seq`，清旧 timer 并**直接 75ms debounce**（`MAIN_REFRESH_DELAY_MS`）排期；不等 `request/header`（DSH 不会为每条消息都写 header）。若已有 refresh 在途，保留 `rerun` 意图 |
| `user/message`，`source.kind === 'user'` 且经共享 `cleanMessageContent` + `normalizeSessionTitle` 非空 | 清 pending / timer / rerun；人类消息由官方 service 自动排期处理 |
| `user/message`，`source.kind === 'user'` 但清洗后为空（空文本、纯空白、纯图片、不可见字符、纯引导块） | 不清 pending / timer / rerun，避免丢失 agent-message 刷新意图 |
| `user/message`，其它来源 | 忽略 |
| `request/header` 且 pending | 兼容保留的可选二次触发：清 pending 并在 75ms 后排期。直接排期路径下 pending 恒为 false，通常无操作，不重复或延后已有 timer |
| `session/title`，`source.kind === 'user'` | 用户显式改名 pin：清 pending / timer / rerun |
| `session/title`，其它来源 | 不特殊处理，**不用标题 `event.seq` 判断覆盖**：标题可能在读取日志快照后、消息提交前生成，更大的 eventSeq 不证明包含它；宁可偶尔多一次 refresh |
| `session/disposed` / 插件卸载 | 清该会话状态与 timer（卸载清全部） |

timer 到点时若已卸载、会话非 live、subagent，或当前标题 `source.kind === 'user'`（pin），跳过；若该
会话已有 refresh 在途，只置 `rerun = true`；否则调用公开的 `ctx.sessionTitle.refresh(session)`。
**每会话至多一个 refresh 在途**：refresh settle（成功或失败）后，仅当 `rerun` 为真、`lastAgentSeq`
相比本次 refresh 启动时增长、会话仍 live 且未 pin，才串行开始下一次 refresh；否则停止。没有新
agent-message 时不会因 refresh 无结果而无限重跑。

`refresh` 的 rejection 或同步抛错：`AbortError`，或消息匹配 `superseded` / `disposed` / `state changed`
（大小写不敏感，含 `session title generation state changed`）等明确正常取消时静默；其它错误（包括
普通 `aborted` / `cancelled`）只 warn，不传给会话；控制器 dispose 后一律静默。`refresh` / `getTitle` /
`isLive` / `warn` / `setTimeout` / `clearTimeout` / `delayMs` 都可由测试注入。

-----

## 子智能体：直写状态机

[`src/sync.ts`](../dsh-session-title-sync/src/sync.ts) 与 [`src/persist.ts`](../dsh-session-title-sync/src/persist.ts)
只处理 `header.origin === 'subagent'` 的在线会话；根、`side`、`rewind` 与其它 origin 不动。

| 时机 | 行为 |
| --- | --- |
| `user/message`，`source.kind` 为 `user` 或 `agent-message` | 该会话已 pinned 时直接返回；否则清 pending、`generation` 加一、中止在途请求并清旧 timer，**直接 75ms debounce**（`SCHEDULE_DELAY_MS`）排期，不等 `request/header`；不立即调模型 |
| `request/header` 且 pending | 兼容保留的可选二次触发：清 pending；pinned 时不排期，否则 75ms 后生成一次。直接排期路径下 pending 恒为 false，通常无操作 |
| 外部 `session/title`，`source.kind === 'user'`（`selfWriting === false`） | 当作用户显式改名：置 pinned、清 pending、`generation` 加一并中止在途；`queueMicrotask` 里写 pin marker |
| 外部 `session/title`，`source.kind` 为 `provider` / `fallback`（非本包与旧 sync provider id） | 不是 pin：清 pinned，`generation` 加一、中止在途并清旧 timer，按全部合格输入重新 75ms 排期一次 |
| 外部 `session/title`，来源为 `provider` 且 `provider` 为 `dsh-session-title-sync` 或旧 `dsh-subagent-title-sync` | **完全忽略**：不排期、不改 pending / timer / pinned（真实标题由直写控制器生成） |
| 本插件自己 append 的 `session/title` | `selfWriting` 为 true，入口跳过，不回流触发自己 |
| `session/disposed`，无在途请求 | 清 pending、timer 与该会话状态，不生成也不持久化 |
| `session/disposed`，有在途请求 | 不 abort，置 `state.disposed` 让请求跑完，随后写回持久化日志（见下） |
| 插件卸载 | abort 全部在途请求、清全部 timer 与状态，abort 的结果不写回 |

### pin 与用户改名

最新 `session/title` 是 `source.kind === 'user'` 时，只有下面两种情况算 pin：

- `eventSeq < session.inheritedEventCount`：fork 继承前缀里的标题；
- 事件日志里有 `plugin:dsh-subagent-title-sync/title-pin` 插件记录，`{ titleSeq }` 等于该标题的
  `eventSeq`。

其它 user 来源是本包（或旧包）写的自动标题，可以继续更新；因此 pin 判定不能只看 source。判断由
`isPinnedTitle(session, title, collectPinnedTitleSeqs(events))` 从日志重算；`getTitle` 缺席时用
`latestTitleSnapshot(events)` 折最新标题快照。`collectPinnedTitleSeqs` 只接受 `titleSeq` 为安全整数的
pin marker 记录。

运行中收到外部写入的 user 来源 `session/title` 时：置 `pinned`、清 pending、`generation` 加一并中止
在途；在 `queueMicrotask` 里用 `appendPluginRecord(session, PIN_RECORD, { titleSeq: event.seq })` 写
pin marker（`session/event` 的派发窗口内不能再 append），写失败只 warn；之后 `user/message` 不再排期。
每次生成前在 `readEvents()` 后重算 pin；模型返回后再复查 `generation`、state 身份、`state.pinned` 与
在线身份。

pin marker 的字符串固定为 `plugin:dsh-subagent-title-sync/title-pin`（类型登记在 `PluginRecordMap`，
读取用 `pluginRecordOf`），保留旧包记法以兼容已经写入日志的旧记录。子智能体会话在上游没有改名 UI，
pin 主要来自 API 改名（如 `sessionTitle.rename`）与 seeded fork 继承的标题。

### 首标题、锚点与生成

每轮先 `readEvents()` 并按日志重算 pin；pinned 则放弃。输入是全部合格 `user/message`（含 fork / seeded
历史），按 seq 升序；没有合格输入就不调模型。锚点是本轮写 fallback **之前**的最新标题（`getTitle`，
缺席时用 `latestTitleSnapshot`）：`source.kind !== 'fallback'` 就作为 `currentTitle`，并用
`systemPrompt(config, anchor !== undefined, omitted)` 打开稳定性段落。`fallback` 来源不锚定；本轮刚写的
fallback 不在写入前快照里，自然也不锚。`provider` 来源与 user 来源的自动标题（非 pin）都可以当锚点。直写路径的
`omitted` 传 `fitted.messages.length < messages.length || fitted.truncated`（丢旧或 UTF-8 截断都算省略）。

会话还没有任何标题时，先写确定性 fallback：取第一条合格消息，用
`fallbackSessionTitle(..., fallbackMaxWords, fallbackMaxBytes)` 派生，写
`{ title: fallback, messageSeqs: [], source: { kind: 'user' } }`；模型结果到达后追加新标题替换它。
随后 `fitInput(messages, { currentTitle: anchor, maxInputBytes })`，`fitted.messageSeqs` 为空则放弃；
否则用共享 `executeTitleLlm` 生成。路由由 `routeOf(session)` 取 `session.requestHeader()?.config` 放进
`request.route`；暂无 header 时省略 `route`，`slot.resolve(undefined)` 仍合法，由共享辅助槽选默认
模型，不影响标题生成。返回后 `parseTitle(..., maxTitleBytes)`，非空才
`session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`。append 期间
`selfWriting` 为 true，不把自己的标题当外部改名回触发。

### dispose 与持久化写回

快速结束的子智能体可能在模型返回前就被 `session/disposed`（subagent activation 结算时关闭会话）：

- 有在途请求时不 abort，置 `state.disposed = true`，`generation` 不变；请求返回后若已不 live 且
  `state.disposed`，先 `parseTitle`，再用 `writeStoredTitle` 写回已关闭日志。默认 writer
  [`src/persist.ts`](../dsh-session-title-sync/src/persist.ts) 经 `ctx.get('sessionPersistence')`（不在
  `inject` 里）→ `open(session.id, 'write')` → `read()` 取下一个 seq → 追加同形状的 `session/title`
  → `flush()` → `close()`（finally）。service 缺席或 open / append / flush 失败只 warn，不重试。
- 没有在途请求时（还在 debounce，或 `readEvents` 期间被 dispose）：清 pending、timer 与状态，不生成，
  也不持久化。
- 写回不会广播 live `session/event`；重新打开 / 重载会话时以日志为准。插件卸载时 abort 在途请求，
  abort 的结果不写回。

### 启动补查

`apply` 默认调用 `scanLiveSessions(ctx.sessions.list())`（测试可传 `startupScan: false`）：只扫在线子
会话，读日志重算 pin 与标题。pinned 跳过；最新标题是非 pinned 的 user 来源（本包或旧包此前写的自动
标题）视为已有自动标题，不排期（避免重载 / HMR 全量重生成）；标题缺失，或为 `provider` / `fallback`
且日志里有合格输入时才排期。已经有排期 timer 的会话不重复排期（只保留一个 75ms timer）；离线 /
持久化的会话不扫，等它上线后再次有输入或事件。

### 并发与失败

每个会话有一份状态（`generation` / `pending` / `pinned` / `disposed` / `controller` / `timer` /
`selfWriting`；直接排期路径下 `pending` 恒为 false）。新输入、用户 pin、外部 provider/fallback 标题
都 `generation++` 并中止旧请求；同一会话同一时刻至多一个在途生成。生成前后校验 generation、state
身份、`state.controller`、`state.pinned` 与在线身份，过期结果不写。非 abort 的失败（模型错误、解析
失败——包括 finish `error` / `aborted`、读日志失败、持久化写回失败等）只 `ctx.logger.warn`，不抛给
会话，旧标题保留；abort 静默。

-----

## 输入、预算与模型调用

### 输入收集与清洗

[`src/input.ts`](../dsh-session-title-sync/src/input.ts) 只收 `user/message` 且 `source.kind` 为 `user`
或 `agent-message` 的消息（`agent-instructions`、`runtime-context`、`skill-catalog`、`time-context` 等
忽略），按 seq 升序；fork / seeded 历史也在 `readEvents()` 的日志里，一并计入（生产代码不调用已弃用的
`snapshotEvents()`）。清洗规则：

- 去掉 `agent-message` 的第一个 `Agent <name> sent a message: ` 前缀 text 块，以及以
  `Your final answer is delivered automatically if your parent is still online.` 开头的引导块；
- 其余 text 块按 `\n` 连接并 trim，非 text 块不进入文本；
- 清洗后经 `normalizeSessionTitle` 为空（空白 / 控制字符）的消息跳过。

产物 `TitleInputMessage` 为 `{ seq, text, sourceKind }` 并整体进入 JSON framing；`sourceKind` 是主会话
provider 计算合法 `messageSeqs` 的依据。

### 严格字节预算

[`fitInput`](../dsh-session-title-sync/src/prompt.ts) 按最终 JSON framing 的 UTF-8 字节数计预算：
framing 有锚点时是 `{ currentTitle, messages }`，否则是 `messages` 数组，`currentTitle`、JSON 结构与
消息字段都计入。它**从最新消息往前累加**，直到再加一条更旧消息就超预算时立即停止，因此只处理预算内
的尾部并得到最长可容纳后缀（不会对长历史做全量后缀重算），也不会跳过超预算消息再补回更旧的首条。
`FittedInput` 带 `truncated: boolean`：正常丢旧返回 `false`；最新一条单独仍超长时对它做 UTF-8 安全
截断（不切开代理对 / 多字节字符）并返回 `true`；空文本 framing 都放不下、或截断后规范化文本为空时
返回空结果且 `truncated: false`，调用方据此跳过模型调用。**不存在放宽上限或保留超预算原文的路径。**

`maxInputBytes` 默认 4096，Config schema（1–4096）与 [`resolveTitleSyncConfig`](../dsh-session-title-sync/src/config.ts)
（检查 `<= 4096`）都限制硬上限。主会话 provider 只使用配置的 `maxInputBytes` 作为最终输入上限，不修改
配置、不为单条超长消息临时放宽执行器上限；子会话直写同样调用 `fitInput`。provider 与子智能体直写都用
`fitted.messages.length < messages.length || fitted.truncated` 计算 omitted 并传给 `systemPrompt`（provider
的 `messages` 是完整日志收集结果，子会话直写是全部合格输入）。

### 提示词、解析与执行

- `systemPrompt(config, hasCurrentTitle, omitted)`：目标长度来自 `targetWords` /
  `targetCjkCharacters`；有锚点时追加「主题未变就原样保留」的稳定性指令；omitted 为 true 时末尾追加
  “Some earlier messages were omitted for input length; use only the supplied messages.”，有锚点还加
  “and the current title.”。provider 与子会话直写都在丢旧或 UTF-8 截断时传 omitted（`fitted.messages.length
  < messages.length || fitted.truncated`）。
- `buildInput(messages, currentTitle)`：有锚点时前缀为 “Update the session title from this JSON
  object:”，否则为 “Generate the session title from this JSON array of messages:”。
- `parseTitle`：只接受 finish `stop`；拒绝 `tool-calls` / `max-tokens` / 未知 finish、含 `tool-call` 块
  或规范化后为空的输出；`error` / `aborted` finish 抛出 `failure.message`（缺失时用兜底文案）。其余
  取第一个非空行、剥掉包住整行的星号强调，按 `maxTitleBytes` 规范化并 UTF-8 截断。
- [`executeTitleLlm`](../dsh-session-title-sync/src/title-llm.ts)：`request.signal.throwIfAborted()`，
  检查 `messageSeqs` 非空且 `input` 不超过 `maxInputBytes`；路由优先用 provider 调用传入的
  `request.route`，否则退回 `session.requestHeader()?.config`；两者都没有时 `slot.resolve(undefined)`，
  由共享辅助槽选默认模型。`deadline(request.signal, timeoutMs, 'SESSION_TITLE_TIMEOUT')` 建立端到端
  deadline，`slot.resolve(primaryRoute, callDeadline.signal)` 选辅助模型与推理等级；
  `ctx.llm.prepareCall({ ...route, maxTokens: maxOutputTokens }, callDeadline.signal, configure)` 后以
  `purpose: 'session-title'` 调 `call.stream`；user 消息只有一条
  `source.kind: 'dsh-session-title-llm'` 的文本；`BlockAssembler` 组装 blocks / finish / model。
  `request.signal` 负责取消。整个过程**不写 `session/title-llm-request`**。

-----

## 标题来源与 v4 约束

会话 v4 要求：`session/title` 的 `messageSeqs` 为空**当且仅当** `source.kind === 'user'`；非空时每条
seq 必须指向更早的 human `user/message`。`session/title-llm-request` 也要求非空 `messageSeqs` 且引用
human `user/message`。

| 写入者 | `source` | `messageSeqs` |
| --- | --- | --- |
| 主会话 provider | `provider: 'dsh-session-title-sync'`（含 `model`） | 实际进入模型输入、且在 `request.messages` 内的人类 `user/message` seq；非空、有序、去重（窗口无可引用人类时单独重 fit 最后一条人类，仍放不下则跳过） |
| 子智能体直写（模型标题与首标题 fallback） | `user` | `[]` |
| 用户显式改名 | `user` | `[]`（主会话由官方服务处理；子会话由直写控制器 pin 并写 marker） |

主会话的 `provider` 标题由官方 `SessionTitleService.validateResult` 校验 seq 后写入；子会话直写写
`user` 来源 + 空 `messageSeqs`，pin 由继承前缀 / marker 判定，不靠 source。两条路径都调用
`executeTitleLlm`，不调用会写 `session/title-llm-request` 的官方 `executeSessionTitleLlm`。

### 旧数据兼容

- pin marker 字符串保持 `plugin:dsh-subagent-title-sync/title-pin`，旧日志里的 marker 记录仍被
  `collectPinnedTitleSeqs` 识别。
- 旧包写下的 user 自动标题没有 marker，不算 pin，可以被更新；启动补查把它们当作已有自动标题，不
  重新生成。
- 旧 `dsh-session-title-window` 写下的 `provider` 来源标题在主会话仍可作为锚点（主会话锚点只要求
  provider 来源）；子会话直写忽略本插件 `dsh-session-title-sync` 与旧 `dsh-subagent-title-sync` 两个
  provider id 的 `provider` 来源标题，其它 provider 标题按外部标题回触发。
- 本包不读取旧包的配置。安装本包时应停用旧的两个插件（见[安装与替换](#安装与替换)）。

-----

## 配置

`index.ts` 的 `Config` schema 八个字段全部带默认值；本包 `cordis.patch.yml` 的 insert 行不写 config，
默认值直接生效。`resolveTitleSyncConfig` 把执行控制交给官方 `resolveSessionTitleLlmConfig`（拒绝未知
键、误放的 `provider` / `model` 与超界的 `timeoutMs`），再检查 `maxInputBytes <= 4096`、目标与 fallback 上限
为正整数、`fallbackMaxBytes <= maxTitleBytes`。

| 字段 | 默认值 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题目标词数（只进 system prompt，不硬截断） |
| `targetCjkCharacters` | 10 | CJK 标题目标字数（只进 system prompt，不硬截断） |
| `maxInputBytes` | 4096 | 最终 framing 输入的 UTF-8 字节上限；**硬上限 4096**，schema 与 resolver 都拒绝更大值 |
| `maxOutputTokens` | 4096 | 标题请求输出上限（推理 token 也计入） |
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

- `SessionTitleService.register` 同一时间只接受一个非 closing 的 provider。同时启用本包与旧
  `dsh-session-title-window` 会因 provider 冲突失败；同时启用旧 `dsh-subagent-title-sync` 会重复直写
  子会话标题。安装本包前应停用两个旧包。
- 禁用 `session-title-llm` 是兜底：即使官方 `dsh-experimental-session-titles-bundle` 被整体禁用（其
  patch 不生效），first-prompt provider 也不会复活抢占唯一的 provider 槽。
- `disabled: true` 要在本 bundle 的 patch 层生效；本 bundle 应排在官方 bundle 之后（`plugin_manager`
  的 `install_bundle` 会把本 bundle 追加到 `dsh.profile.bundles` 末尾）。本包不修改 profile 或旧包。
- 禁用两个官方 provider 后、本插件加载前，标题服务仍可短暂工作（无 provider）：官方 fallback 仍会
  生成，旧标题保留。

-----

## 已知限制

- **没有人类 `user/message` 的非 subagent 会话不会生成标题**：官方 `SessionTitleService` 的 title
  input projection 只看 `source.kind === 'user'`；即使刷新桥对纯 `agent-message` 调 `refresh()`，
  `titleInput.lastSeq` 为 `null` 时官方不会调用 provider（也没有 fallback 输入）。纯 agent-message 的
  Lead 会话至少要有一条 human `user/message`，后续 agent-message 才通过刷新桥更新。
- **界面 label 仍优先**：子智能体列表与页头切换器仍优先显示创建标签（与旧包一致）；本插件只改会话
  标题，浏览器标签页等读 `title` 投影的地方才会跟着变。
- **父子不传播**：标题只写当前会话，父子会话之间不互相继承或同步；fork 的继承标题通过继承前缀 pin
  判定，不是运行时传播。
- **提示词 / 解析规则是副本**：prompt 与 JSON framing 来自官方 all-prompts，不随 DSH 升级自动同步。
- **没有自动重试**：主会话可显式调 `sessionTitle.refresh(session)`，子会话等下一批输入或启动补查。
  主会话 `request.messages` 为空直接抛错跳过；否则若窗口没有可引用的人类 seq，会用最后一条人类消息
  单独重 `fitInput`（同一锚点、允许截断），仍放不下（或截断后无有效文本）才跳过，不写标题。
- **长输入损失早期主题**：超过 `maxInputBytes` 时只保留从最新往前累加得到的最长可容纳后缀（较早
  消息被丢弃；最新一条单独超长时会被 UTF-8 截断）；有 `currentTitle` 锚定时靠模型按稳定性指令保留，
  非确定性。
- **subagent 上的 live human `user/message`**：官方 all-prompts 也可能调度到本包 provider，此时
  provider 只返回现有标题或 fallback（不调模型）；真正标题仍由直写控制器在 75ms 直接排期后生成，
  直写控制器忽略本包与旧 `dsh-subagent-title-sync` provider id 的 provider 标题。
- **dispose 后写回不广播**：经 `SessionPersistence` 写入的标题不会触发 live `session/event` / `title`
  投影更新；打开 / 重载该会话时以日志为准，打开前列表缓存可能仍是旧标题。
- 本包没有客户端半部与 UI；pin / 用户显式改名沿用旧行为。`engines.dsh` 为
  `>=0.4.0-alpha.1 <0.4.1-0`。

-----

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](../dsh-session-title-sync/index.ts) | `name`、`inject`、统一 8 字段 `Config` schema、`apply` 装配（校验 → 绑定 builtin 槽 → 注册 provider → 先装刷新桥 → 再 await 直写控制器启动补查；失败清理刷新桥/provider） |
| [`src/config.ts`](../dsh-session-title-sync/src/config.ts) | `TitleSyncConfig` / `ResolvedTitleSyncConfig`、`DEFAULT_TITLE_SYNC_CONFIG`、`MAX_INPUT_BYTES`、`resolveTitleSyncConfig` |
| [`src/ids.ts`](../dsh-session-title-sync/src/ids.ts) | 共享 `PROVIDER_ID`（`dsh-session-title-sync`）、`LEGACY_SYNC_PROVIDER_ID`（`dsh-subagent-title-sync`）与兼容的 `PIN_RECORD`（旧包名 pin marker） |
| [`src/input.ts`](../dsh-session-title-sync/src/input.ts) | `isSubagent`、`titleInputSourceKind` / `isTitleInputSource`、`cleanMessageContent`、`collectTitleMessages`（含 `sourceKind`） |
| [`src/prompt.ts`](../dsh-session-title-sync/src/prompt.ts) | `systemPrompt`（含 omitted）、`buildInput`、从最新回溯的严格 `fitInput`（含 `truncated`）、`titleFromOutput`、`parseTitle` |
| [`src/title-llm.ts`](../dsh-session-title-sync/src/title-llm.ts) | 共享 `executeTitleLlm`：`request.route` 优先、缺路由时共享辅助槽兜底、`deadline`、不写 `session/title-llm-request` |
| [`src/provider.ts`](../dsh-session-title-sync/src/provider.ts) | 主会话 all-prompts provider：`readEvents` 完整日志收集（读后 abort 检查）、预算裁剪、provider-only 锚点、引用实际使用 human 的 `messageSeqs`（否则单独重构最后 human 输入）、subagent 不调模型特判、`registerMainTitleProvider` |
| [`src/sync.ts`](../dsh-session-title-sync/src/sync.ts) | 子智能体直写状态机：直接 75ms 触发 / 可选 `request/header` 兼容 / generation 与 abort / pin 判定 / pin marker / fallback / dispose / 启动补查 / 忽略本包与旧 sync provider 标题 / 丢旧与 `truncated` omitted；`collectPinnedTitleSeqs`、`isPinnedTitle`、`latestTitleSnapshot`、`PIN_RECORD`、`SCHEDULE_DELAY_MS`、`writeStoredTitle` |
| [`src/main-refresh.ts`](../dsh-session-title-sync/src/main-refresh.ts) | 主会话 `agent-message` 刷新桥：收到即 75ms、有效 human 取消、无效 human 保留、user pin 跳过、不按标题 seq 判覆盖、refresh 单在途串行/rerun、正常取消静默、公开 `refresh()`、清理 |
| [`src/persist.ts`](../dsh-session-title-sync/src/persist.ts) | 已 dispose 子会话标题的 `SessionPersistence` 写回：`createStoredTitleWriter` |
| [`cordis.patch.yml`](../dsh-session-title-sync/cordis.patch.yml) | 禁用 `session-title-llm` 与 `optional-session-title-all-prompts`，唯一插入本插件 |
| [`package.json`](../dsh-session-title-sync/package.json) | 包名、bundle patch 指向、`files`、typecheck / test 脚本与合并后的依赖 |
| [`locale/zh.json`](../dsh-session-title-sync/locale/zh.json) / [`locale/en.json`](../dsh-session-title-sync/locale/en.json) | 插件管理器标题与描述（主 / 子会话、双来源、字节预算） |
| [`icon.svg`](../dsh-session-title-sync/icon.svg) | 36×36 插件图标 |

-----

## 上游契约

| 上游 API / 事实 | 本插件怎么用 | 失效时 |
| --- | --- | --- |
| 会话 v4：`session/title` 的 `messageSeqs` 为空当且仅当 `source.kind === 'user'`；非空 seq 必须引用更早的 human `user/message` | 主会话由服务写 `provider` + 合法 human seq；子会话直写写 `user` + `[]` | 事件被 v4 校验拒绝，标题写不进会话 |
| 会话 v4：`session/title-llm-request` 要求非空 `messageSeqs` 且引用 human `user/message` | 不调用写该事件的 `executeSessionTitleLlm`，改走 `src/title-llm.ts` | 写出校验失败的事件 |
| `SessionTitleService.register` 只接受一个非 closing 的 provider；`automatic: 'all-prompts'`；`request.messages` 只含 `source.kind === 'user'` 的合规 `user/message`；官方对 human 消息等 `request/header` / `llm/stream` replay 才调用 provider，DSH 不会为每条消息都写 header | 注册主会话 provider；完整日志另取 `agent-message`；agent-message 由刷新桥在消息后直接 75ms 调 `refresh`，子会话直写也直接 75ms 排期，不等 `request/header` | provider 冲突 / 主会话看不到 agent-message / 等待 header 会丢或延迟更新 |
| `SessionTitleService.validateResult` 对 `messageSeqs` 的「非空、唯一、递增、来自请求」校验 | 只返回实际进入模型输入且位于 `request.messages` 内的人类 seq；窗口没有合法人类时单独重 `fitInput` 最后一条人类，仍放不下则跳过 | 返回的 seq 会被拒绝 / 引用未实际使用的 seq |
| `SessionTitleService` 的 `currentTitle`、`source.kind`（`provider` / `user` / `fallback`）与 user pin；公开 `refresh(session)` | 主会话 provider 锚点只看 provider，子会话直写锚点取非 `fallback` 的当前标题；刷新桥在 user pin 时跳过且不用 `event.seq` 判覆盖；agent-message 时直接 75ms 调 `refresh` | 锚定 / pin / 刷新判定失效 |
| `session.readEvents()`、`session.append()`、`session.requestHeader()?.config` | 主会话 provider 用 `readEvents` 收集完整日志输入并在读后 `throwIfAborted`；子会话读日志与写标题；`routeOf` 读 header 路由，缺 header 时省略 `route` 由辅助槽 `resolve(undefined)` 兜底 | 看不到输入 / 写不进标题 / 路由缺失 |
| `SessionHeader.origin === 'subagent'`、`session.inheritedEventCount` | 只让 subagent 走直写；继承前缀里的 user 标题按 pin | 子会话被跳过 / 继承标题被覆盖 |
| `appendPluginRecord` / `pluginRecordOf` / `PluginRecordMap` 与 `ignorable` 插件记录（`@deepseek-ai/dsh-session-store`） | 持久化 pin：`plugin:dsh-subagent-title-sync/title-pin` `{ titleSeq }` | 运行中改名在重载后失去 pin |
| `ctx.get('sessionPersistence')`、`SessionPersistence.open(id, 'write')`、`SessionHandle.read()` / `append()` / `flush()` / `close()`（`@deepseek-ai/dsh-session-persistence`） | 已 dispose 会话的标题写回：取下一个 seq、追加 `session/title`、flush | 快速子会话只剩 fallback；模型标题写不回日志 |
| `bindSessionTitleModel(ctx, 'builtin')`、`AuxiliarySlot.resolve`、`resolveSessionTitleLlmConfig`（`@deepseek-ai/dsh-session-title-llm` / `dsh-auxiliary-model`） | 共享 `session-title` 槽、选模型路由与推理等级（缺 header 路由时 `resolve(undefined)` 合法）、配置校验 | 取不到槽或配置约束失效 |
| `ctx.llm.prepareCall` → `call.stream`、`createUserMessage`、`BlockAssembler`、`purpose: 'session-title'`（`@deepseek-ai/dsh-llm`） | 直接执行标题请求与流组装 | 生成不了标题 |
| `deadline(signal, timeoutMs, 'SESSION_TITLE_TIMEOUT')`（`@deepseek-ai/dsh-timeout`） | 标题请求端到端超时 / 取消 | 请求超时不再受限 |
| `fallbackSessionTitle` / `normalizeSessionTitle` / `truncateTitleUtf8` / `SessionTitleProviderId`（`@deepseek-ai/dsh-session-title`） | fallback、规范化、UTF-8 安全截断、provider id | fallback / 标题规范化与截断失效 |
| 官方 all-prompts 的 system prompt、JSON framing 与标题解析规则；`extractTextContent` | `src/prompt.ts` 文本对齐（不是运行时 import）；输入清洗 | 上游改 prompt 时本包不自动跟随 |

-----

## 验证

在仓库根目录用已 hoist 的依赖运行：

```sh
./node_modules/.bin/tsc -p dsh-session-title-sync/tsconfig.json --noEmit
node dsh-session-title-sync/test/run-all.mjs
```

`test/run-all.mjs` 逐个文件跑 `test/` 下 12 个 `*.test.mjs`，共 143 个用例，每个文件用独立 node 进程；
`apply` 接线测试依托 `--experimental-test-module-mocks`。测试通过依赖注入隔离真实模型：`createTitleSync`
注入 `execute` / `getTitle` / 定时器 / `writePinRecord` / `writeStoredTitle`，
`createMainTitleProvider` 注入 `execute`，`createMainTitleRefresh` 注入 `refresh` 与定时器。

覆盖范围：旧 sync 状态机（直接 75ms 触发、完全不喂 `request/header` 的回归、abort / generation、
pin / 继承 pin、fallback、dispose 写回、启动补查、忽略本包与旧 `dsh-subagent-title-sync` provider
标题、丢旧与 UTF-8 截断 omitted、失败只 warn）与输入清洗；统一配置默认值及 `maxInputBytes` 1..4096；
严格 `fitInput` 的从最新回溯 / 3000 条长历史只处理预算内尾部 / 丢旧 / UTF-8 截断 / `truncated` / 空
framing；主会话 provider 的 `readEvents` 日志输入与读后 abort、`messageSeqs` 只引用实际进入模型输入
的人类 seq 及最后人类单独重 fit、provider-only 锚点、预算与丢旧/截断 omitted、subagent 不调模型、空
`request.messages` 与最后人类仍放不下抛错；主会话刷新桥的 agent-message 后直接 75ms（含完全不喂
`request/header` 回归）、有效 human 取消 timer、无效 human 保留 timer、user pin 跳过、非 user 标题不按
`event.seq` 跳过（含旧标题晚提交的竞态回归）、每会话单在途 refresh 串行/rerun、正常取消
（`AbortError` / `superseded` / `disposed` / `state changed`）不 warn、普通 `aborted`/`cancelled` 与非
预期错误 warn、disposed / 卸载清理与卸载后静默；共享 `executeTitleLlm` 的路由优先/缺路由兜底、流组装、
拒绝路径与不写 `session/title-llm-request`；以及 `cordis.patch.yml` / `package.json` 的静态形状与 apply
启动顺序（先刷新桥、再 await 直写启动补查）。

手工验收（先配好 `auxiliary-model-session-title`）：

1. 安装后 `plugin_manager` 列出本插件 active，`session-title-llm` 与
   `optional-session-title-all-prompts` 均 disabled。
2. 主会话发一条人类消息：出现 `session/title` 且 `source.kind: 'provider'`、`source.provider:
   'dsh-session-title-sync'`；再由其它 agent 发 `agent-message`，约 75ms 后标题更新（不等
   `request/header`）。纯 `agent-message` 且从未有过人类消息的 Lead 会话没有标题（见已知限制）。日志
   里没有本插件写的 `session/title-llm-request`。
3. 让子智能体做任务：首标题先出现 `source.kind: 'user'` + `messageSeqs: []` 的 fallback，随后出现
   模型标题；经 API 改名后出现 pin marker 且后续输入不再覆盖；快速 `session/disposed` 的会话重载后
   能看到写完的标题。
4. 关闭 / 配错标题模型再给子智能体新输入：Host 日志只有 warn（`[dsh-session-title-sync] … title sync
   generation failed: …`），旧标题或 fallback 保留，回合不受影响。
5. 重载 / HMR 后，已有非 pinned user 自动标题的在线子会话不重新生成。

-----

## 相关

- [dsh-session-title-sync README](../dsh-session-title-sync/README.md)：安装、行为总览与完整配置
- [dsh-subagent-parent-nav：子智能体上级导航](dsh-subagent-parent-nav.md)
- [插件挂载、卸载与生效](plugin-mounting.md)
