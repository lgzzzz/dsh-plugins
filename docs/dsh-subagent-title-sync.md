# dsh-subagent-title-sync

> **概述**：`dsh-subagent-title-sync` 是纯宿主插件，让 `header.origin === 'subagent'` 的子智能体
> 会话也有随对话更新的标题。官方「随对话更新的标题」只把 `user/message` 且
> `source.kind === 'user'` 的输入当标题输入，子智能体收到的是 `agent-message` 转述，所以没有标题、
> 也不会更新。本插件监听子会话的 `user/message` / `request/header` / `session/title`，用
> `auxiliary-model-session-title` 的模型与推理等级生成，并直接写 `session/title`。DSH 会话 v4 要求
> 标题的 `messageSeqs` 只引用 human 消息，因此本插件写入的所有标题都是 `messageSeqs: []` +
> `source.kind: 'user'`（不写 `session/title-llm-request`），并用插件记录 pin marker 区分自动标题与
> 用户改名。子会话若在标题模型返回前就被 `session/disposed`，在途请求也不中止：完成后经
> `SessionPersistence` 写回已关闭日志。**它只改 title 投影**：上游子智能体列表、页头切换器与右侧
> 会话标签优先显示创建描述 `entry.label`，这些地方的字面不变。

-----

## 根因

`SessionTitleService` 的自动标题只接受一种输入：`user/message` 且
`event.data.source.kind === 'user'`（`sessionTitleUserMessageOf` 只认这一条）。`titleInput` 投影、
all-prompts provider 的 `messages` 都由它派生；`first-prompt` 路径还额外跳过
`session.header.origin === 'subagent'` 的会话。

子智能体会话（`header.origin === 'subagent'`，包括普通 `subagent`、`subagent_fork` 与复用 subagent
的 Agent Teams 成员）收到的是父智能体转述的 `user/message`，`source.kind` 是 `agent-message`。
于是 `titleInput` 里没有内容，官方 all-prompts provider 看不到任何 `messages`，不会排期；子会话
要么没有标题，要么不随对话更新。

本插件不替换、也不改官方服务：它不占用 `sessionTitle.register` 的 provider 槽（该服务同一时间只
接受一个 provider；官方已注册的 all-prompts 或 first-prompt provider 对其它会话照常运行），而是在
`session/event` 上自行判断触发，用共享的 `session-title` 辅助模型槽生成，再直接
`session.append('session/title', …)`。

-----

## 会话 v4 的格式约束

DSH 0.4 的会话 v4 格式对标题事件有两条硬约束：

- `session/title` 的 `messageSeqs` 为空 **当且仅当** `source.kind === 'user'`；`messageSeqs` 非空时，
  每条 seq 都必须指向更早的、`source.kind === 'user'` 的 human `user/message`。
- `session/title-llm-request` 也要求 `messageSeqs` 非空，并且引用上述 human `user/message`。

子智能体会话收到的是 `agent-message`，没有 human `user/message`。因此本插件：

- 所有 `session/title`（首标题 fallback 与模型结果）都写成
  `{ title, messageSeqs: [], source: { kind: 'user' } }`；不能写 `provider` / `fallback` 来源，也不能把
  输入 seq 放进 `messageSeqs`；
- 不写 `session/title-llm-request`，也不调用会写它的官方 `executeSessionTitleLlm`（改走
  `src/title-llm.ts` 的 `executeTitleLlm`，见[模型调用](#模型调用)）。

`SessionTitleService` 把 `source.kind === 'user'` 当作用户显式改名（pin）：本插件写下第一条标题后，
官方自动标题不再为它排期，标题完全由本插件更新。于是「插件自动标题」与「用户改名」都是 user
来源，pin 只能用其它依据判断，见 [pin 与用户改名](#pin-与用户改名)。

> 本文说的「fallback 标题」是用官方 `fallbackSessionTitle` 派生的确定性首标题，不是
> `source.kind === 'fallback'`；它的 `source` 同样是 `{ kind: 'user' }`。

-----

## 触发

只处理 `session.header.origin === 'subagent'` 的在线会话；根会话、`side`、`rewind` 与其它 origin
完全不动。只监听下面的事件，assistant / tool 步骤不触发。

| 时机 | 行为 |
| --- | --- |
| `user/message`，`source.kind` 为 `agent-message` 或 `user` | 该会话已 pin 时直接返回；否则把该会话标为 pending、`generation` 加一、中止在途请求与旧定时器，**不立即调用模型**，等该会话的 `request/header`（与官方同因：要拿到主模型路由） |
| `request/header` 且该会话 pending | 清 pending；pin 时不排期，否则 75 ms 的 debounce 后启动一次生成（合并同一批事件） |
| 外部 `session/title`，`source.kind === 'user'`（`selfWriting === false`） | 当作显式改名：`state.pinned = true`、清 pending、`generation` 加一并中止在途请求；`queueMicrotask` 写 pin marker `plugin:dsh-subagent-title-sync/title-pin`（`{ titleSeq: event.seq }`），见下 |
| 外部 `session/title`，`source.kind` 为 `provider` 或 `fallback` | 不是 pin：清 `state.pinned`；还在等 `request/header`（pending）时留给它排期，否则按**全部**合格输入再排期一次 |
| 本插件自己 append 的 `session/title` | `selfWriting` 为 true，事件入口直接跳过，不回触发自己 |
| 插件 `apply` | 对 `ctx.sessions.list()` 中在线的子会话补查：pinned 跳过；非 pinned 的 user 来源标题视为已有自动标题，不排期（避免重载 / HMR 全量重生成）；标题缺失、或为 `provider` / `fallback` 且有合格输入 → 排期。不扫描离线 / 持久化的会话 |
| `session/disposed`，无在途请求 | 清 pending、定时器与该会话状态（`generation` 加一后删除）；`readEvents` 期间 dispose 的请求返回后因 state 校验作废，不生成 |
| `session/disposed`，有在途请求 | 不 abort，置 `state.disposed = true` 让请求跑完；返回后若会话已不 live → 经 `SessionPersistence` 写回标题（见下节） |
| 插件卸载 | 中止全部在途请求、清全部定时器与状态；abort 的结果不写回 |

### pin 与用户改名

最新 `session/title` 是 `source.kind === 'user'` 时，只有下面两种情况算 pin：

- `eventSeq < session.inheritedEventCount`：fork 继承前缀里的标题（seeded fork 继承的 user 标题按
  pin 处理）；
- 事件日志里有 `plugin:dsh-subagent-title-sync/title-pin` 插件记录，`{ titleSeq }` 等于该标题的
  `eventSeq`。

其它 user 来源就是本插件写的自动标题，可以随输入继续更新。判断由
`isPinnedTitle(session, title, collectPinnedTitleSeqs(events))` 从事件日志重算；`getTitle` 缺失时用
`latestTitleSnapshot(events)` 折出最新标题快照。

运行中收到外部写入的 user 来源 `session/title`（`selfWriting === false`）时，本插件把它当用户显式
改名：

1. `state.pinned = true`，清 pending，`generation` 加一并中止在途请求；
2. 在 `queueMicrotask` 里用 `appendPluginRecord(session, PIN_RECORD, { titleSeq: event.seq })` 写一条
   `ignorable` 的插件记录，持久化 pin；写失败只 warn；
3. 之后 `user/message` 不再排期。生成前后还会重查 pin。

pin marker 的类型 `plugin:dsh-subagent-title-sync/title-pin` 登记在 `PluginRecordMap`，载荷
`{ titleSeq }`；读取用 `pluginRecordOf`。子智能体会话在上游没有改名 UI，pin 主要来自 API 改名
（如 `sessionTitle.rename`）与 seeded fork 继承的标题。

-----

## 输入与生成

输入是 `session.readEvents()` 里**全部**合格的 `user/message`（不是只看最近一条），按 seq 升序；
fork / seeded 继承的历史也计入。

| 步骤 | 规则 |
| --- | --- |
| 合格消息 | `user/message`，`source.kind` 为 `agent-message` 或 `user`。`agent-instructions`、`runtime-context`、`skill-catalog`、`time-context` 等其它来源忽略；清洗并规范化后为空的消息跳过 |
| 清洗 | 去掉 `agent-message` 的**第一个** `Agent <name> sent a message: ` 前缀文本块，以及以 `Your final answer is delivered automatically if your parent is still online.` 开头的引导块；其余文本块以 `\n` 连接并 trim |
| 预算 | 与官方 all-prompts 相同的 JSON framing：有锚点时是 `{ currentTitle, messages }`，否则是 `messages` 数组。超过 `maxInputBytes` 时从最旧消息开始丢并重算；只剩最新一条仍超长就按 UTF-8 边界安全截断它的文本。`messageSeqs` 只包含实际纳入的消息（内存中的 prepared，不写日志） |
| 锚定 | 写 fallback **之前**的 `afterRead` 若存在且 `source.kind !== 'fallback'`，就把它作为 `currentTitle` 放进 JSON，并追加官方 all-prompts 的「主题未变就原样保留」稳定性指令。`provider` 来源和本插件先前写的 user 自动标题都算锚点；`fallback` 来源不锚，本轮刚写的 fallback 也不锚 |
| 解析 | 取模型输出第一个非空行，剥掉包住整行的星号强调；只接受 finish `stop`。`tool-calls` / `max-tokens` / `error` / `aborted`、含 tool-call 块或输出为空都算失败 |
| 写入 | `normalizeSessionTitle(title, maxTitleBytes)` 后非空才 `session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`。本插件不写 `provider` / `fallback` 来源的标题，也不写 `session/title-llm-request`；标题事件里没有 provider / model 字段 |

首次生成时若该会话还没有任何标题，先写一条确定性 fallback：用第一条合格消息、按
`fallbackMaxWords` / `fallbackMaxBytes` 调官方 `fallbackSessionTitle` 派生，事件形状同样是
`messageSeqs: []`、`source: { kind: 'user' }`。模型结果到达后替换它。

### 模型调用

生成不再走官方 `executeSessionTitleLlm`（它会写 `session/title-llm-request`，v4 下不合法）。
`src/title-llm.ts` 的 `executeTitleLlm` 直接使用辅助模型：

1. `bindSessionTitleModel(ctx, 'builtin')` 取共享的 `session-title` 辅助模型槽，配置在
   `auxiliary-model-session-title`（`config.model` / `config.reasoningEffort`）；
2. `slot.resolve(primaryRoute, signal)`：`primaryRoute` 取 `session.requestHeader()?.config` 的
   `provider` / `model`，没有记录就传 undefined；
3. `ctx.llm.prepareCall({ ...route, maxTokens: config.maxOutputTokens }, signal, configure)`，再以
   `purpose: 'session-title'` 调 `call.stream({ ...call.config, messages, system, sessionId, signal })`；
   system 是本包的标题提示词，messages 只有一条 `source.kind: 'dsh-session-title-llm'` 的 user 消息；
4. 用 `BlockAssembler` 组装成 `{ blocks, finish, model }` 交回 `parseTitle`。

`deadline(request.signal, config.timeoutMs, 'SESSION_TITLE_TIMEOUT')` 负责端到端超时，`request.signal`
负责取消（新输入、用户 pin、插件卸载；`session/disposed` 对在途请求特殊，见下节）。`maxInputBytes` 与
「`prepared.messageSeqs` 至少一条」在调用前校验。整个过程不写 `session/title-llm-request`。

-----

## dispose 竞态与持久化写回

快速结束的子智能体可能在 `turn/end` 后马上被 `session/disposed`（subagent activation 结算时会
dispose 会话），而标题模型还没返回。此时若 abort 在途请求，会话就只剩 fallback。本插件的处理：

- `session/disposed` 时没有在途请求（还在 debounce，或 `readEvents` 期间就被 dispose）：照旧清
  pending、定时器与该会话状态，不生成。
- `session/disposed` 时有在途请求（`state.controller` 存在）：不 abort，置 `state.disposed = true`，
  让请求跑完；`generation` 不变。
- 请求返回后：会话仍 live（`ctx.sessions.get(session.id) === session`）→ 照常
  `session.append('session/title', …)`；会话已不 live 且 `state.disposed` → `parseTitle` 后用
  `writeStoredTitle(session, title)` 写回持久化日志，然后清掉状态。
- 插件卸载（`dispose()`）不同：仍然 abort 全部在途请求、清定时器与状态，abort 的结果不写。

默认的 `writeStoredTitle` 是 `src/persist.ts` 的 `createStoredTitleWriter(ctx)`：`ctx.get('sessionPersistence')`
（不在 `inject` 里）→ `open(session.id, 'write')` → `read()` 取下一个 seq → 追加一条合法
`session/title`（形状仍是 `messageSeqs: []`、`source: { kind: 'user' }`）→ `flush()` → `close()`（finally）。
`sessionPersistence` 缺席、open / append / flush 失败都只 warn，不重试。`createTitleSync` 的 options 与
`installTitleSync` 的 deps 都新增 `writeStoredTitle`（测试可注入）；`stateOf` 多一个 `disposed`。

-----

## 并发、失败与清理

- 每个会话有一份状态 `{ generation, pending, pinned, disposed, controller, timer }`。新输入、用户 pin
  都 `generation++` 并中止旧请求；dispose 的差异见上节。过期结果写不进去。
- 每个会话同一时刻至多一个在途生成。排期前有 75 ms 的 debounce（`SCHEDULE_DELAY_MS`），合并
  同一批事件。
- 校验点：`readEvents` 后按日志重算 pin（`isPinnedTitle` + `collectPinnedTitleSeqs`）；模型返回后
  重查 generation 未变、`state.controller === controller`、`state.pinned` 仍为 false；模型调用期间
  dispose 的会话（`!isLive` 且 `state.disposed`）改走持久化写回，其它失活情况丢弃。
- 非 abort 的失败（模型错误、解析失败——包括 finish `error` / `aborted`、读日志失败、持久化写回
  失败等）只 `ctx.logger.warn`，不抛给会话，旧标题保留；`request.signal` 的 abort 静默。
- 插件自己写的 `session/title` 在 append 期间不回流触发自己（`selfWriting`），避免循环；pin marker
  写失败只 warn。
- `session/disposed` 的清理与插件卸载的语义见上节；`readEvents` 期间 dispose 不生成。

-----

## 配置

`index.ts` 的 `Config` schema 所有字段都有默认值；`apply` 用 `resolveTitleSyncConfig` 校验：各值
为正整数、`fallbackMaxBytes <= maxTitleBytes`，执行限制（`maxInputBytes` / `maxOutputTokens` /
`timeoutMs`）交给官方 `resolveSessionTitleLlmConfig`。

| 配置项 | 默认 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题的目标词数（只进系统提示词，不硬截断） |
| `targetCjkCharacters` | 10 | CJK 标题的目标字符数（同上） |
| `maxInputBytes` | 4096 | JSON framing 后输入文本的 UTF-8 字节上限；超出时丢最旧消息、必要时截断最新一条 |
| `maxOutputTokens` | 4096 | 标题请求的输出 token 上限，独立于对话请求 |
| `timeoutMs` | 60000 | 一次标题请求的端到端超时 |
| `maxTitleBytes` | 80 | 接受标题的 UTF-8 字节上限（`normalizeSessionTitle`） |
| `fallbackMaxWords` | 5 | 首标题 fallback 的最大词数 |
| `fallbackMaxBytes` | 40 | 首标题 fallback 的最大 UTF-8 字节数；不得大于 `maxTitleBytes` |

-----

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](../dsh-subagent-title-sync/index.ts) | 宿主入口与装配：`name`、`inject=['sessions','llm','sessionTitle']`、`Config` schema、`apply`（校验 → 绑定辅助模型槽 → `installTitleSync`）；再导出 `PIN_RECORD` |
| [`src/config.ts`](../dsh-subagent-title-sync/src/config.ts) | 配置类型、`DEFAULT_TITLE_SYNC_CONFIG` 与 `resolveTitleSyncConfig` 校验 |
| [`src/input.ts`](../dsh-subagent-title-sync/src/input.ts) | 作用域与输入：`isSubagent`、`isTitleInputSource`、`collectTitleMessages`、`cleanMessageContent` |
| [`src/prompt.ts`](../dsh-subagent-title-sync/src/prompt.ts) | 与官方 all-prompts 对齐的 `systemPrompt`、`buildInput`、`fitInput` 预算裁剪、`parseTitle`（含 `error` / `aborted` finish 的拒绝） |
| [`src/title-llm.ts`](../dsh-subagent-title-sync/src/title-llm.ts) | 直接调用辅助模型：`slot.resolve` → `ctx.llm.prepareCall` → `BlockAssembler`；`deadline` 超时 / abort；不写 `session/title-llm-request`；`SESSION_TITLE_TIMEOUT_CODE` |
| [`src/sync.ts`](../dsh-subagent-title-sync/src/sync.ts) | 状态机：事件触发 / debounce / generation 与 abort / pin 判定 / pin marker / fallback / apply 补查 / dispose 竞态 / 卸载清理；`collectPinnedTitleSeqs`、`isPinnedTitle`、`latestTitleSnapshot`、`PIN_RECORD`、`SCHEDULE_DELAY_MS`、`writeStoredTitle` |
| [`src/persist.ts`](../dsh-subagent-title-sync/src/persist.ts) | 已 dispose 会话的标题写回：`createStoredTitleWriter` → `ctx.get('sessionPersistence').open(session.id, 'write')` → `read()` 下一 seq → `append(session/title)` → `flush()` → `close()`（finally）；`StoredTitleWriter` 类型 |
| [`cordis.patch.yml`](../dsh-subagent-title-sync/cordis.patch.yml) | 挂载行（`insert`） |
| [`package.json`](../dsh-subagent-title-sync/package.json) | 包元数据、`exports`、`dsh.bundle.patch`、`typecheck` / `test` 脚本；依赖含 `dsh-session-store` / `dsh-timeout` / `dsh-session-persistence` |
| [`locale/zh.json`](../dsh-subagent-title-sync/locale/zh.json) / [`locale/en.json`](../dsh-subagent-title-sync/locale/en.json) | 插件管理器的名称与描述（没有 `meta.detail`，详情回落 README） |
| [`icon.svg`](../dsh-subagent-title-sync/icon.svg) | 插件图标 |

`test/run-all.mjs` 跑 7 个 `*.test.mjs`：input（来源过滤 / 清洗）、prompt（提示词 / 预算 / 标题解析，
含 `error` / `aborted`）、sync（触发 / 取代 / pin / 回触发 / 清理 / dispose 后写回）、config（默认值与
校验）、install（apply 装配 / 在线补查 / 卸载）、title-llm（`executeTitleLlm` 的假模型调用、不写
事件）、persist（`createStoredTitleWriter` 的 open / read / seq / append / flush / close 与失败路径）。
测试通过 `createTitleSync` 注入 `execute` / `getTitle` / 定时器、`writePinRecord` 与
`writeStoredTitle`，不调用真实模型。

-----

## 上游契约

| 上游 API / 事实 | 本插件怎么用 | 失效时 |
| --- | --- | --- |
| 会话 v4：`session/title` 的 `messageSeqs` 为空 **当且仅当** `source.kind === 'user'`，非空 seq 必须引用更早的 human `user/message` | 所有标题写成 `{ messageSeqs: [], source: { kind: 'user' } }`，不写 provider / fallback 来源 | 事件被 v4 校验拒绝，标题写不进会话 |
| 会话 v4：`session/title-llm-request` 要求 `messageSeqs` 非空且引用 human `user/message` | 不调用写该事件的 `executeSessionTitleLlm`，改走 `src/title-llm.ts` | 写出校验失败的事件 |
| `SessionTitleService` 把 `source.kind === 'user'` 当用户改名（pin），自动生成不再排期 | 本插件的自动标题也以 user 写；官方因此不再改子会话标题 | 官方自动标题可能与本插件抢写 |
| `session/event` 的 `user/message` / `request/header` / `session/title` 与 `session/disposed` | 触发、去重与清理 | 子会话没有标题，或收不到更新 |
| `SessionHeader.origin === 'subagent'` | 只处理子智能体会话 | 子会话被静默跳过 |
| `session.readEvents()`、`session.append()` | 读全部输入、写 `session/title` | 读不到输入 / 写不进标题 |
| `ctx.get('sessionPersistence')`、`SessionPersistence.open(id, 'write')`、`SessionHandle.read()` / `append()` / `flush()` / `close()`（`@deepseek-ai/dsh-session-persistence`） | 已 dispose 会话的标题写回：取下一个 seq、追加 `session/title`、flush；不在 `inject` 里 | 快速子会话只剩 fallback；模型标题写不回持久化日志 |
| `session.inheritedEventCount` | `eventSeq < inheritedEventCount` 的 user 标题按 pin | seeded fork 继承的标题会被覆盖 |
| `ctx.sessionTitle.get(session)` 的 `SessionTitleSnapshot`（`title` / `source` / `messageSeqs` / `eventSeq` / `updatedAt`，`titleSnapshot` 投影） | pin 判断、`currentTitle` 锚定、避免重复写入 | pin / 锚定判据失效：可能覆盖用户改名或重复生成 |
| `title` 投影（`string \| null`，latest `session/title` 胜出） | 浏览器标签页等读 `title` 的界面显示新标题 | 上游消费 `title` 的界面不跟着变 |
| `appendPluginRecord` / `pluginRecordOf` / `PluginRecordMap` 与 `ignorable` 插件记录（`@deepseek-ai/dsh-session-store`） | 持久化 pin：`plugin:dsh-subagent-title-sync/title-pin` `{ titleSeq }` | 运行中改名在重载后失去 pin（继承前缀仍按 `inheritedEventCount` 判断） |
| `session.requestHeader()?.config`（`provider` / `model`） | `slot.resolve` 的主路由；请求里也带 `route` | 标题槽退用自己的默认路由 |
| `bindSessionTitleModel(ctx, 'builtin')`（`@deepseek-ai/dsh-session-title-llm`） | 共享 `session-title` 辅助模型槽 | 取不到槽，生成失败 |
| `AuxiliarySlot.resolve`（`@deepseek-ai/dsh-auxiliary-model`） | 选标题模型路由与推理等级 | 生成不了标题 |
| `ctx.llm.prepareCall` → `call.stream`、`createUserMessage`、`BlockAssembler`（`@deepseek-ai/dsh-llm`） | 直接执行标题请求与流组装；`purpose: 'session-title'` | 生成不了标题 |
| `deadline(signal, timeoutMs, 'SESSION_TITLE_TIMEOUT')`（`@deepseek-ai/dsh-timeout`） | 标题请求端到端超时 / 取消 | 请求超时不再受限 |
| `auxiliary-model-session-title` 的 `config.model` / `config.reasoningEffort` | 标题模型与推理等级 | 标题走默认辅助模型 / 最低推理等级 |
| `fallbackSessionTitle` / `normalizeSessionTitle` / `truncateTitleUtf8` / `SessionTitleProviderId`（`@deepseek-ai/dsh-session-title`） | fallback、规范化、UTF-8 安全截断、类型（`OUR_PROVIDER_ID` 兼容保留，不再用于标题来源） | fallback / 标题规范化与截断失效 |
| `source.kind` 的 `user` / `provider` / `fallback` | pin、锚定、回触发的判据 | pin / 锚定 / 回触发判定错误 |
| 官方 all-prompts 的 system prompt、JSON framing 与标题解析规则（`@deepseek-ai/dsh-session-title-all-prompts-llm`） | `src/prompt.ts` 文本对齐（不是运行时 import） | 上游改 prompt 时本包不自动跟随 |
| `@deepseek-ai/dsh-llm/message` 的 `extractTextContent` | 从 content 块取文本、清洗 | 输入为空或混入非文本块 |
| `resolveSessionTitleLlmConfig` / `SessionTitleLlmConfig`（`@deepseek-ai/dsh-session-title-llm`） | 配置校验（执行字段、timeout 上限） | 配置约束失效 |

-----

## 验证

```sh
pnpm --filter dsh-subagent-title-sync typecheck
pnpm --filter dsh-subagent-title-sync test
```

手工验收（`auxiliary-model-session-title` 配好标题模型）：

1. 装好并启用本插件，让一个 `subagent` 做任务（同样可试 `subagent_fork` / Agent Teams 成员）：
   它的首个 `request/header` 之后，日志先出现 `source.kind: 'user'`、`messageSeqs: []` 的 fallback
   标题，模型返回后再出现形状相同的标题（标题文字不同）。浏览器标签页等读 `title` 的地方显示新标题；
   日志里没有本插件写的 `provider` 来源标题，也没有本插件写的 `session/title-llm-request`。
2. 继续给子智能体发消息（父智能体转述）：新输入被纳入，标题随话题更新；只改 `title` 投影，子智能体
   列表 / 页头切换器 / 右侧会话标签的创建标签不变。
3. 经 API 改名子智能体会话（如 `sessionTitle.rename`）：运行时写入的 user 来源 `session/title` 被当
   显式改名，插件写出 `plugin:dsh-subagent-title-sync/title-pin` 记录（`{ titleSeq }`）；之后新的
   agent 消息不再覆盖，标题停留在用户标题。
4. 让一个 seeded fork 子会话继承 user 标题（`eventSeq < inheritedEventCount`）：按 pin 处理，不自动
   更新。
5. 重载 / HMR 后 `apply` 扫到非 pinned 的 user 来源自动标题时不重新生成；缺失 / provider / fallback
   标题且有输入的在线子会话才排期。
6. 把标题模型配错或关掉，再让子智能体收到新输入：Host 日志有一条
   `[dsh-subagent-title-sync] … title sync generation failed: …` 的 warn，旧标题（或 fallback 标题）
   保留，回合不受影响。
7. 根会话的标题行为不变（官方 provider 的标题照旧）。
8. 快速子智能体：标题请求未返回就 `session/disposed` → 插件不 abort；模型返回后持久化日志里出现该
   标题（`source.kind: 'user'`、`messageSeqs: []`），重新打开 / 重载会话可见；期间不广播 live
   `session/event`。

-----

## 已知边界

- **只改 title**：上游子智能体列表、页头切换器与右侧会话标签优先显示创建描述 `entry.label`，不读
  `title`；这些地方的字面不变。浏览器标签页等读 `title` 投影的地方会跟着变。
- **标题都带 `source.kind: 'user'`**：v4 下没有 human `user/message` 可引用，只能写 `messageSeqs: []`
  的 user 标题；不写 `session/title-llm-request`，标题事件也没有 provider / model 字段，无法按来源
  区分本插件与用户改名——区分靠继承前缀和 pin marker。
- **只覆盖 `origin === 'subagent'`**：根会话、`side`、`rewind` 不走本插件，根会话的官方标题行为原样。
- **pin**：经 API 的显式改名（运行时外部 user `session/title`）会写 pin marker 并永久停止自动更新；
  seeded fork 继承的 user 标题按 pin 处理。子智能体会话在上游没有改名 UI；pin marker 写失败只 warn，
  重载后可能失去这个 pin（继承标题仍按 `inheritedEventCount`）。pin marker 是 `ignorable` 插件记录，
  跟着 fork / resume 走。
- **只在有合格输入时工作**：只监听 `user/message` / `request/header` / `session/title`，assistant /
  tool 步骤不触发；没有 `agent-message` 或 `user` 输入的会话不生成标题。
- **apply 补查只扫在线会话**：插件启用（或重载）时扫描 `ctx.sessions.list()`；非 pinned 的 user 来源
  标题视为已有自动标题，不排期（防 HMR 全量重生成）；离线持久化的子会话不扫，要等它上线后再次有输入
  / 标题事件。
- **长输入损失早期主题**：超过 `maxInputBytes` 时从最旧消息开始丢，可能丢掉早期主题；有
  `currentTitle` 锚定（provider 或本插件先前写的 user 自动标题；`fallback` 不算）时会要求模型「主题
  未变就原样保留」，但这只是缓解。
- **模型不可用**：辅助模型未配置 / 失败 / 超时（含 finish `error` / `aborted`）只 warn，不抛给会话；
  旧标题保留，首标题 fallback 可能留在那里。
- **dispose 后写回不广播**：`session/disposed` 之后经 `SessionPersistence` 写入的标题不会触发 live
  `session/event` / `title` 投影更新；打开 / 重载该会话时以日志为准，打开前列表缓存可能仍是旧标题。
  插件卸载时在途请求被 abort，不写回。
- **提示词是副本**：prompt / 解析规则来自官方 all-prompts，不随 DSH 升级自动同步。
- **不提供 UI**：没有客户端半部，也没有配置 UI；配置写在插件行的 `config` 上。

## 相关

- [dsh-subagent-approval：子智能体审批](../dsh-subagent-approval/README.md)
- [dsh-subagent-parent-nav：子智能体上级导航](dsh-subagent-parent-nav.md)
- [插件挂载、卸载与生效](plugin-mounting.md)
