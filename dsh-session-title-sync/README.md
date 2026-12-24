# dsh-session-title-sync

**纯宿主插件**：用一个包统一维护主会话与子智能体会话的标题。主会话注册
`all-prompts` 标题 provider，输入从完整日志收集；子智能体会话沿用直写状态机。
两种会话都把 `user` 与 `agent-message` 当作标题输入，共用同一份构建输入 / 字节预算 /
辅助模型调用实现。本包替代官方的 `session-title-llm`（first-prompt）与
`optional-session-title-all-prompts`，不注册客户端 UI，也不修改官方源码。

## 行为总览

| 会话 | 标题路径 | 触发 | 最终 `session/title` 来源 |
| --- | --- | --- | --- |
| 主会话（非 subagent，含 Lead 与团队成员） | 官方 `SessionTitleService` + 本插件注册的 provider（`id: dsh-session-title-sync`, `automatic: 'all-prompts'`） | 官方在每条 `source.kind === 'user'` 的 `user/message` 后排期，等 `request/header` / `llm/stream` replay 才调用 provider；`agent-message` 由本包刷新桥在收到消息后直接 75ms 调公开的 `sessionTitle.refresh()`，**不等 `request/header`**（DSH 不会为每条消息都写 header） | `{ kind: 'provider', provider: 'dsh-session-title-sync', model }`（service 校验后写入） |
| 子智能体（`header.origin === 'subagent'`，含普通、fork 与团队成员） | 本包直写状态机（不经过 provider 生成标题） | `user/message` 的 `user` / `agent-message` 检查通过后直接 75ms debounce，**不等 `request/header`** | `{ kind: 'user' }` + `messageSeqs: []`（v4 校验要求的形态） |

两条路径共享：

- `src/input.ts` 的 `collectTitleMessages`：只收 `user/message` 且 `source.kind` 为
  `user` / `agent-message` 的消息，按 seq 升序；清洗规则保持旧包行为（去掉
  `agent-message` 的 `Agent <name> sent a message:` 前缀、去掉结果投递引导块、非 text
  块不进入文本、空白/控制字符过滤）。
- `src/prompt.ts` 的 `systemPrompt` / `buildInput` / 严格 `fitInput` / `parseTitle`。
- `src/title-llm.ts` 的 `executeTitleLlm`：共用同一个 `bindSessionTitleModel(ctx, 'builtin')`
  槽，直接调用辅助模型，**不写 `session/title-llm-request`**。

## 主会话标题

### Provider 生成

`index.ts` 的 `apply` 按顺序完成：解析配置 → `bindSessionTitleModel(ctx, 'builtin')` →
注册主会话 provider → 安装主会话 `agent-message` 刷新桥 → `await installTitleSync(...)`
安装子智能体直写控制器并做启动补查。先装刷新桥可保证启动补查 await 期间不漏掉主会话
的 `agent-message` / `request/header`；装配失败时 catch 会 dispose 已安装的刷新桥与
provider。三个控制器都通过 `ctx.effect` / 返回的 disposer 随插件卸载清理。

主会话 provider 的 `generate(request)`：

1. 若 `request.session` 是 subagent：**不调模型**。若 `request.currentTitle` 存在，原样
   返回其标题 + `request.messages` 的全部 seq；否则用
   `fallbackSessionTitle(request.messages[0].text, fallbackMaxWords, fallbackMaxBytes)`
   返回确定性 fallback + `request.messages` 的全部 seq。`request.messages` 为空时抛错。
   真正标题仍由直写控制器生成，这里只避免官方 service 报错和重复模型调用。
2. 否则用 `await request.session.readEvents()` 取完整日志，再用共享 collector 收集全部合格消息，
   按 seq 升序。`request.messages` 由官方 service 提供，**只有人类 `user` 消息**，所以
   不拿它的文本当输入；`agent-message` 只可能来自完整日志。生产代码不调用已弃用的
   `snapshotEvents()`（测试 helper 仍保留兼容形态）。
3. 只有 `request.currentTitle?.source.kind === 'provider'` 时才把当前标题作为锚点
   （`systemPrompt` 的稳定性段落 + `{ currentTitle, messages }` 对象 framing）。
   `fallback` / `user` 来源不锚定。
4. `fitInput` 用 `config.maxInputBytes` 严格裁剪；`systemPrompt` 的 omitted 实参等于
   `fitted.messages.length < messages.length || fitted.truncated`（丢旧或 UTF-8 截断都算省略）。
5. 共享 `executeTitleLlm` 调用模型，`parseTitle` 按 `maxTitleBytes` 得到标题；返回
   `{ title, messageSeqs, model: response.model }`。最终 `session/title` 由官方 service
   规范化、校验并写入（`source.kind === 'provider'`），本插件不自己 append。
6. `messageSeqs` 只取 `fitted.messages` 中 `sourceKind === 'user'` 且 seq 存在于
   `request.messages` 的 seq（按顺序去重）。若当前窗口没有任何可引用的合法 human
   （只剩 `agent-message` 或全量 `fitInput` 为空），则用 `request.messages` 最后一条
   人类消息单独重新 `fitInput`（同一锚点，允许截断），并把 `fitted` / input / prepared
   全部切换为这条人类输入，`messageSeqs = [该 human seq]`；若单独仍放不下（或截断后无
   有效文本）则抛错跳过，不调模型、不写标题。`request.messages` 为空直接抛错；不会再
   引用未实际进入模型输入的人类 seq。

### agent-message 刷新桥

`src/main-refresh.ts` 是独立控制器：

- 只处理非 subagent 会话；subagent 直接忽略。
- `user/message`：`source.kind === 'agent-message'` → 记录 `lastAgentSeq = event.seq`、
  `pending = false`、清旧 timer 并**直接 75ms schedule**（`MAIN_REFRESH_DELAY_MS`），不等
  后续 `request/header`；若已有 refresh 在途，保留 `rerun` 意图。`source.kind === 'user'`
  仅当该消息经共享 `cleanMessageContent` + `normalizeSessionTitle` 后仍非空（确实是合格
  标题输入）时才清 pending/timer/rerun（人类消息由官方自动排期处理）。空文本、纯空白、
  纯图片、不可见字符或纯结果投递引导块不清，避免丢失 agent-message 的刷新意图；其它来源忽略。
- `request/header` 只是可选二次触发：直接 schedule 后 `pending` 恒为 `false`，通常无操作，
  不会重复或延后已有 timer。
- `session/title` 的 `user` 来源（用户显式改名 pin）清 pending/timer/rerun；其它来源不特殊
  处理。**不用标题 `event.seq` 判断某条 agent-message 是否已被覆盖**：标题可能在读取日志
  快照后、该消息提交前生成，更大的 eventSeq 不证明标题包含它；宁可偶尔多一次 refresh。
- timer 到点时：已卸载、会话非 live、subagent、当前标题 `source.kind === 'user'`（pin）→
  跳过；若该会话已有 refresh 在途 → 只记 `rerun = true`；否则启动公开的
  `ctx.sessionTitle.refresh(session)`。
- **每会话至多一个 refresh 在途**。refresh settle（成功或失败）后，仅当 `rerun` 为真、
  `lastAgentSeq` 相比本次 refresh 启动时增长、会话仍 live 且未 pin，才串行开始下一次
  refresh；否则停止。没有新 agent-message 时不会因 refresh 无结果而无限重跑。
- refresh rejection：`AbortError` 或明确的正常取消消息（`superseded` / `disposed` /
  `state changed`，含 `session title generation state changed`）不 warn；非预期错误（包括
  普通 provider 的 `aborted` 消息）只 warn，不传给会话；控制器 dispose 后一律静默。
  `refresh` 的同步抛错同样按上述规则处理。
- `session/disposed` 清状态；卸载清全部 timer 与状态。

依赖 `refresh` / `getTitle` / `isLive` / `warn` / `setTimeout` / `clearTimeout` / `delayMs`
都可以由测试注入。

## 子智能体标题

`src/sync.ts` 与 `src/persist.ts` 从旧 subagent 包迁移，状态机语义保持：

- 只处理 `header.origin === 'subagent'` 的在线会话。
- `user/message`（`user` 或 `agent-message`）检查通过后 → generation++、abort 在途请求、
  `pending = false`，并**直接 75ms debounce 排期**，不等 `request/header`（DSH 不会为每条
  消息都写 header；多轮消息可能一直没有新的 header）。`request/header` 只是可选二次触发：
  直接排期后 pending 恒为 false，通常无操作，不会重复排期或残留 pending。
- 生成时路由用 `routeOf(session)` 读 `session.requestHeader()`；暂时没有 header 时
  `request.route` 省略，`executeTitleLlm` 继续调 `slot.resolve(undefined)`，由共享辅助槽
  选默认模型（合法），不影响标题生成。
- 生成前读日志重算 pin：`source.kind === 'user'` 且（标题 eventSeq 在 fork 继承前缀里，
  或存在引用该 seq 的 pin marker）视为 pin，不覆盖。用户显式改名（外部 `user` 来源
  `session/title`）会 pin、abort 在途请求，并通过 microtask 写 pin marker。
- **本插件 provider id（`dsh-session-title-sync`）以及旧 `dsh-subagent-title-sync`
  provider id 写出的 `provider` 来源标题被直写控制器完全忽略**：不排期、不改
  pending/timer/pinned。其它 provider/fallback 标题仍按旧逻辑回触发。
- fallback：首标题先写确定性 fallback（`source.kind === 'user'`, `messageSeqs: []`），
  再生成模型标题；fallback 本身不锚定。
- 生成结果直接 `append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`；
  v4 校验要求 `session/title` 的 `messageSeqs` 恰好对 user 来源为空。pin 判定不靠
  source，而靠继承前缀和 pin marker。
- 会话在请求途中被 dispose：不 abort 在途请求，结果通过 `SessionPersistence` 的写句柄
  追加到已关闭日志（`src/persist.ts`）；插件卸载则 abort 在途、清空状态，不持久化。
- 启动补查（`installTitleSync` 的 startupScan）：对在线子会话读日志重算 pin / 标题，
  按需排期；不重复排期已有 timer 的会话。
- 失败（非 abort）只 warn，不向会话抛。
- pin marker 字符串固定为 `plugin:dsh-subagent-title-sync/title-pin`，兼容旧日志。

## 输入与预算

- `TitleInputMessage` 为 `{ seq, text, sourceKind: 'user' | 'agent-message' }`，并进入
  JSON framing；`sourceKind` 是主会话 provider 计算合法 `messageSeqs` 的依据。
- `fitInput` 是严格实现：按最终 JSON framing 的 UTF-8 字节数计预算
  （`currentTitle` 也计入）。它**从最新消息往前累加**，直到再加一条更旧消息就超预算时
  立即停止，因此只处理预算内的尾部并得到最长可容纳后缀（不会对长历史做全量后缀重算）。
  结果带 `truncated: boolean`：正常丢旧返回 `false`；最新一条单独仍超长时对它做
  UTF-8 安全截断（不切开代理对/多字节字符）并返回 `true`；空文本 framing 都放不下时
  返回空结果且 `truncated: false`。不存在放宽上限或保留超预算原文的路径。
- 提示词与输入文案统一用 `messages`，包括
  “Some earlier messages were omitted for input length…” 的 omitted 提示；provider 与子
  智能体直写都用 `fitted.messages.length < messages.length || fitted.truncated` 传 omitted。
- 主会话 provider 只使用 `maxInputBytes` 作为最终输入上限，不修改配置、不为单条
  超长消息临时放宽执行器上限。

## 标题来源与 `session/title-llm-request`

| 路径 | `session/title.source` | `messageSeqs` | 说明 |
| --- | --- | --- | --- |
| 主会话 provider | `provider`（`provider: 'dsh-session-title-sync'`, 可选 `model`） | 合法且实际进入模型输入的人类 `user/message` seqs，非空、有序、去重 | 官方 `SessionTitleService.validateResult` 只接受 `request.messages` 内的 seq |
| 子智能体直写 | `user` | `[]` | v4 强制 user 来源的 `session/title` messageSeqs 为空；pin 由继承前缀 / marker 判定 |
| 用户显式改名 | `user` | `[]` | 主会话由官方 service 置 pin；子会话由直写控制器置 pin 并写 marker |
| 官方/本包 fallback | `fallback` 或 `user`（子会话首标题） | 官方 fallback 为用户消息 seqs；子会话直写 fallback 为空 | 不作为 provider 锚点 |

- 主会话 provider 与子智能体直写都调用 `executeTitleLlm`，**不写、也不调用会写
  `session/title-llm-request` 的官方 `executeSessionTitleLlm`**；官方 service 接受
  provider 结果时只写 `session/title`（provider 来源）。子会话直写的 `session/title`
  同样不写该请求事件。
- `executeTitleLlm` 路由优先用 provider 调用传入的 `request.route`（官方调度路由），
  否则退回 `session.requestHeader()?.config`；两者都没有时 `slot.resolve(undefined)`
  仍合法，由共享辅助槽选默认路由。
- `parseTitle` 统一使用：拒绝 `tool-calls` / `max-tokens` / 含 tool-call 块 / 空输出；
  `error` / `aborted` finish 透传 failure message；取首个非空行、剥整行星号、按
  `maxTitleBytes` UTF-8 规范化截断。

## 配置

`Config` schema 的八个字段全部带默认值（`cordis.patch.yml` 可省略 config）：

| 字段 | 默认值 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题目标词数（只进 system prompt） |
| `targetCjkCharacters` | 10 | CJK 标题目标字数（只进 system prompt） |
| `maxInputBytes` | 4096 | 最终 framing 输入的 UTF-8 字节上限；**schema 与 resolver 都限制 1..4096** |
| `maxOutputTokens` | 4096 | 标题请求输出上限 |
| `timeoutMs` | 60000 | 端到端 deadline，含路由解析与整个流 |
| `maxTitleBytes` | 80 | 已接受标题的最大 UTF-8 字节数 |
| `fallbackMaxWords` | 5 | 确定性 fallback 最大词数 |
| `fallbackMaxBytes` | 40 | 确定性 fallback 最大字节数；resolver 检查 `fallbackMaxBytes <= maxTitleBytes` |

`resolveTitleSyncConfig` 把执行控制交给官方 `resolveSessionTitleLlmConfig`（拒绝未知键、
误放的 `provider`/`model` 与超界 timeout），再检查 `maxInputBytes <= 4096`、目标与
fallback 为正整数、fallback 字节不超过 `maxTitleBytes`。不要在 config 里写
`provider` / `model`；辅助模型路由来自共享 `builtin` 会话标题槽（`auxiliary-model-session-title`）。

## 安装与替换关系

`cordis.patch.yml` 先禁用 `session-title-llm` 与 `optional-session-title-all-prompts`，
再唯一 `insert` 本插件的 `dsh-session-title-sync` 行：

- `SessionTitleService.register` 只允许一个 provider；同时启用本包与旧
  `dsh-session-title-window` 会因 provider 冲突失败，同时启用旧
  `dsh-subagent-title-sync` 会重复直写子会话标题。安装本包时应停用两个旧包。
- 本包 patch 显式禁用 `session-title-llm` 兜底：即使官方
  `dsh-experimental-session-titles-bundle` 被整体禁用（其 patch 不生效），first-prompt
  provider 也不会复活抢占唯一 provider 槽。
- `disabled: true` 必须在本 bundle 的 patch 层生效；本 bundle 应排在官方 bundle 之后
  （`plugin_manager` 的 `install_bundle` 会把本 bundle 追加到 `dsh.profile.bundles` 末尾）。
  本包不修改 profile 或旧包；安装 / HMR 验证由安装流程负责。
- 禁用官方两个 provider 后、本插件加载前，标题服务仍可短暂工作（无 provider）：fallback
  仍会生成，旧标题保留。

## 已知限制

- **没有人类 `user/message` 的非 subagent 会话不会生成标题**：官方
  `SessionTitleService` 的 title input projection 只看 `source.kind === 'user'`；即使
  本包刷新桥对纯 `agent-message` 调 `refresh()`，`titleInput.lastSeq` 为 `null` 时官方
  不会调用 provider（也没有 fallback 输入）。纯 agent-message 的 Lead 会话需要至少一条
  human `user/message` 才能有标题；后续 agent-message 才通过刷新桥更新。
- **界面 label 仍优先**：子智能体列表与页头切换器仍优先显示创建标签（与旧 subagent
  包一致）；本插件只改会话标题，不改上游标签选择。
- **父子不传播**：标题只写当前会话，父子会话之间不互相继承或同步；fork 的继承标题
  通过继承前缀 pin 判定，不是运行时传播。
- 提示词 / JSON framing 是官方 all-prompts 的副本，不随 DSH 升级自动同步。
- 没有自动重试：主会话可显式调 `sessionTitle.refresh(session)`，子会话等下一批输入或
  启动补查。
- 主会话 provider 的 `request.messages` 为空时直接抛错跳过（不写标题）；否则若当前窗口
  没有可引用的人类 seq，会把 `request.messages` 最后一条人类消息单独重新 `fitInput`，
  仍放不下（或截断后无有效文本）才跳过。
- subagent 若收到 live human `user/message`，官方 all-prompts 也可能调度到本包 provider；
  此时 provider 只返回现有标题或 fallback（不调模型），真正标题仍由 75ms 后的直写控制器
  生成。直写控制器对本包 provider id 与旧 `dsh-subagent-title-sync` provider id 的
  provider 标题完全忽略。
- 本包没有客户端半部与 UI；pin / 用户显式改名沿用旧行为，子会话的 pin marker 字符串保持
  `plugin:dsh-subagent-title-sync/title-pin`。
- `engines.dsh`: `>=0.4.0-alpha.1 <0.4.1-0`（与 `dsh-session-title` /
  `dsh-session-title-llm` 0.4.0-alpha.1 对齐）。

## 验证

在仓库根目录用已 hoist 的依赖运行：

```sh
./node_modules/.bin/tsc -p dsh-session-title-sync/tsconfig.json --noEmit
node dsh-session-title-sync/test/run-all.mjs
```

测试覆盖：旧 sync 的状态机（触发、75ms debounce、abort/generation、pin/继承 pin、
fallback、dispose 持久化写回、启动补查、失败只 warn）与输入清洗；统一配置默认值及
`maxInputBytes` 1..4096；严格 `fitInput` 的从最新回溯 / 3000 条长历史只处理预算内尾部 /
丢旧 / UTF-8 截断 / `truncated` / 空 framing；主会话 provider 的 `readEvents` 日志输入、
`messageSeqs` 引用实际使用的人类 seq 及单独回退、provider-only 锚点、预算与 omitted、
subagent 不调模型、空 `request.messages` 抛错；主会话刷新桥的 agent-message 后直接 75ms
（含完全不喂 request/header 的回归）、有效 human 取消 timer、无效 human 保留 timer、user pin
跳过、非 user 标题不按 event.seq 跳过、refresh 串行与 rerun、正常取消不 warn、disposed/卸载
清理；子会话完全不喂 request/header 也 75ms 生成；以及 `cordis.patch.yml` / `package.json`
的静态形状与 apply 启动顺序。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](index.ts) | `name`、`inject`、统一 8 字段 `Config` schema、`apply` 装配（绑定 builtin 槽 → 注册 provider → 先装刷新桥 → 再 await 直写控制器启动补查；失败清理 bridge/provider） |
| [`src/config.ts`](src/config.ts) | `TitleSyncConfig` / `ResolvedTitleSyncConfig`、`DEFAULT_TITLE_SYNC_CONFIG`、`MAX_INPUT_BYTES`、`resolveTitleSyncConfig` |
| [`src/ids.ts`](src/ids.ts) | 共享 `PROVIDER_ID`（`dsh-session-title-sync`）、`LEGACY_SYNC_PROVIDER_ID`（`dsh-subagent-title-sync`）与兼容的 `PIN_RECORD`（旧包名 pin marker） |
| [`src/input.ts`](src/input.ts) | `isSubagent`、`titleInputSourceKind` / `isTitleInputSource`、`cleanMessageContent`、`collectTitleMessages`（含 `sourceKind`） |
| [`src/prompt.ts`](src/prompt.ts) | `systemPrompt`（含 omitted）、`buildInput`、从最新回溯的严格 `fitInput`（含 `truncated`）、`titleFromOutput`、`parseTitle` |
| [`src/title-llm.ts`](src/title-llm.ts) | 共享 `executeTitleLlm`：`request.route` 优先、共享辅助槽、不写 `session/title-llm-request` |
| [`src/provider.ts`](src/provider.ts) | 主会话 all-prompts provider：`readEvents` 完整日志收集、预算裁剪、provider-only 锚点、引用实际使用 human 的 `messageSeqs`（否则单独重构最后 human 输入）、subagent 不调模型的特判、`registerMainTitleProvider` |
| [`src/sync.ts`](src/sync.ts) | 子智能体直写状态机（触发、debounce、generation/abort、pin、fallback、dispose、启动补查、忽略本包与旧 sync provider 标题、`truncated`/丢旧 omitted） |
| [`src/main-refresh.ts`](src/main-refresh.ts) | 主会话 `agent-message` 刷新桥（收到即 75ms、有效 human 取消、无效 human 保留、user pin 跳过、不按标题 seq 判覆盖、refresh 串行/rerun、正常取消静默、公开 `refresh()`） |
| [`src/persist.ts`](src/persist.ts) | 已 dispose 子会话标题的 `SessionPersistence` 写回 |
| [`cordis.patch.yml`](cordis.patch.yml) | 禁用 `session-title-llm` 与 `optional-session-title-all-prompts`，唯一插入本插件 |
| [`package.json`](package.json) | 包名、bundle patch 指向、files、typecheck/test 脚本与合并后的依赖 |
| [`locale/zh.json`](locale/zh.json) / [`locale/en.json`](locale/en.json) | 插件管理器标题与描述（主/子会话、双来源、字节预算） |
| [`icon.svg`](icon.svg) | 36×36 插件图标 |
