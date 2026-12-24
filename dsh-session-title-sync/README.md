# dsh-session-title-sync

**纯宿主插件**：所有会话（主会话/Lead、子智能体/团队成员，以及 `root` / `side` /
`rewind` / 任意 `header.origin`）统一走同一个**直写标题状态机**。收到合格 `user/message`
后 75ms debounce 生成标题：把 `source.kind` 为 `user` 或 `agent-message` 的消息各复制
一份，统一为人类消息形态 `{ seq, text }` 交给字节预算与共享辅助模型；标题一律直接写
`{ title, messageSeqs: [], source: { kind: 'user' } }`（v4 合法），写标题**之前**先写
auto-title marker（写入失败则跳过该标题）。
因此完全没有人类消息、只有 `agent-message` 的主会话也能生成和更新标题。

本包**不注册** `SessionTitleService` provider，也不写 `session/title-llm-request`；
`cordis.patch.yml` 禁用官方两个 provider，避免它们与本插件直写管线并行改标题。

## 行为总览

| 项目 | 行为 |
| --- | --- |
| 适用会话 | 所有会话，不按 `origin` 过滤（主会话/Lead、`side`、`rewind`、subagent/团队成员统一处理） |
| 触发 | `user/message` 且 `source.kind` 为 `user` 或 `agent-message` → `generation++`、abort 在途请求、直接 75ms debounce 排期；**不等 `request/header`**（DSH 不会为每条消息都写 header） |
| 输入 | 收集日志里全部合格的 `user` / `agent-message`，各复制为人类消息形态 `{ seq, text }`（官方 `SessionTitleUserMessage` 同形，**不再带 `sourceKind`**）；原始日志事件不动 |
| 预算 | 所有会话共用 `maxInputBytes`（默认 4096，schema 与 resolver 硬上限 4096）的严格 UTF-8 字节预算 |
| 模型调用 | 所有会话共用 `bindSessionTitleModel(ctx, 'builtin')` 槽与 `executeTitleLlm`；不写 `session/title-llm-request` |
| 标题写入 | **先写** `AUTO_RECORD`（`titleSeq = 即将写入的标题 seq`），成功后再 `session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`；marker 写失败则跳过该标题 |
| pin / 改名 | 外部 `session/title` 的 `user` 来源（非自写）视为用户显式改名：pin、abort、写旧 `PIN_RECORD`；继承前缀与 `PIN_RECORD` 继续有效 |
| fallback | 首标题先写确定性 fallback（marker 先行 + user/[]），再生成模型标题；fallback 不锚定；fallback 的 marker 失败只跳过 fallback，模型标题仍会继续尝试 |
| dispose | 生成途中会话 dispose：不 abort，结果经 `SessionPersistence` 写回已关闭日志（marker-first：同批 `[AUTO_RECORD, session/title]`） |
| 启动补查 | apply 时扫描所有在线会话；标题与 marker 来自同一 events 快照（`latestTitleSnapshot`）；已有 timer 或 in-flight controller 的会话跳过；pinned 跳过；非 pinned 的 user 来源标题不整批重生成；missing/provider/fallback 且有合格输入才排期 |
| 失败 | 生成等失败（非 abort）只 warn，不向会话抛；auto marker 写入失败只 warn 并跳过该次标题（不写无 marker 的 user 自动标题） |

## 触发与生成

`src/sync.ts` 的 `createTitleSync` / `installTitleSync` 是唯一状态机，所有会话都进入：

1. **事件入口**：`onSessionEvent` 不再检查 `origin`。`user/message` 通过来源检查
   （`user` / `agent-message`）且当前未 pinned 时：`generation++`、abort 在途标题请求、
   `supersede` 清旧 timer，并直接按 75ms（`SCHEDULE_DELAY_MS`）排期。`request/header`
   不参与触发（不依赖每条消息都有 header）。
2. **生成**：到点后 `readEvents()` 取完整日志；重新计算 pin / auto marker（见下节）。
   若 pinned 则放弃。否则 `collectTitleMessages(events)` 收集全部合格消息，
   `fitInput` 按 `maxInputBytes` 严格裁剪；`systemPrompt` 的 omitted 为
   `fitted.messages.length < messages.length || fitted.truncated`。
3. **模型**：路由优先 `session.requestHeader()?.config`（`routeOf(session)`），没有 header
   时 `request.route` 省略，`executeTitleLlm` 调 `slot.resolve(undefined)`，由共享辅助槽
   选默认模型；两者都合法。请求消息由 `{ seq, text }` 的拷贝组成，模型看到的只是
   “人类消息”列表（JSON framing 为数组或 `{currentTitle, messages}`，不再有来源种类字段）。
4. **首标题 fallback**：`afterRead === undefined` 且没有标题时，计算
   `fallbackSessionTitle(first.text, fallbackMaxWords, fallbackMaxBytes)`；marker 先行：
   `expected = SessionSeq(session.seq + 1)`（marker 会占用 `session.seq`，标题是下一条），
   先 `writeAutoRecord(session, expected)`。marker 成功后才 append fallback（user/[]）；
   marker 失败只 warn、跳过 fallback，模型标题仍继续尝试（见第 5 步）。
5. **模型标题**：`parseTitle` 按 `maxTitleBytes` 规范化；同样 marker 先行：
   `expected = SessionSeq(session.seq + 1)`，先 `writeAutoRecord(session, expected)`，
   成功后才 `session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })`。
   写 marker 与标题之间没有 await，正常路径下标题 seq 正好等于 expected；marker 失败只
   warn 并跳过这次标题，保留上一次有 marker 的 fallback / 旧标题，绝不留下无 marker 的
   user 来源自动标题。marker 成功而随后标题 append 抛错只留下指向不存在 seq 的 orphan
   marker，不影响现有标题的 pin 判定，可接受。
6. **锚点**：只有本轮写 fallback 之前的标题才作为 `currentTitle` 锚点（user 自动标题也算，
   非仅 provider）；fallback 不锚定；外部 provider/fallback 标题回触发一次重生成。
7. **取代 / 清理**：新输入、用户改名 pin、dispose 通过 generation / abort 丢弃过期结果；
   失败（非 abort）只 warn；插件卸载 abort 全部在途并清 timer/state。

## 输入与预算

- `TitleInputMessage` 为 `{ seq, text }`，即**复制后统一为人类消息形态**的消息；不再有
  `sourceKind` 字段。`request.messages` 与 JSON framing 里都只有 `{seq, text}`。
- `collectTitleMessages` 只收 `user/message` 且 `source.kind` 为 `user` / `agent-message`；
  清洗规则：去掉 `agent-message` 的 `Agent <name> sent a message:` 前缀、去掉结果投递引导
  块、非 text 块不进入文本、空白/控制字符过滤、按 seq 升序、fork/seeded 历史也计入。
  其它来源（agent-instructions、runtime-context、skill-catalog、time-context…）忽略。
  原始事件不改：`source.kind` 仍在日志里，只是不传给模型。
- `fitInput` 按最终 JSON framing 的 UTF-8 字节数计预算（`currentTitle` 也计入），从最新
  往前累加直到再加一条就超预算，返回最长可容纳后缀；只剩最新一条仍超长时做 UTF-8 安全
  截断（不切开代理对/多字节字符）；空文本 framing 放不下时返回空结果。结果带
  `truncated`：正常丢旧 `false`，仅最新一条截断 `true`，空结果 `false`。不存在放宽上限
  或保留超预算原文的路径。
- 提示词与输入文案统一用 `messages`，省略提示为
  “Some earlier messages were omitted for input length…”。

## Pin、auto marker 与旧标题兼容

本插件写的 `session/title` 都是 `source.kind === 'user'`（v4 强制 messageSeqs 为空），
无法靠 source 判断它是自动标题还是用户改名；因此用两种 plugin record：

- `PIN_RECORD = 'plugin:dsh-subagent-title-sync/title-pin'`（旧包名，兼容旧日志）：
  外部用户显式改名时通过 microtask 写入 `{ titleSeq }`。
- `AUTO_RECORD = 'plugin:dsh-session-title-sync/auto-title'`：本插件每次写自动标题
  （fallback 或模型标题）**之前**写入 `{ titleSeq: 即将写入的标题 seq }`。

`isPinnedTitle(session, title, pinSeqs, autoSeqs)` 判定最新标题是否被 pin：

1. `title === undefined` 或 `source.kind !== 'user'` → `false`（fallback/provider 不 pin）。
2. `PIN_RECORD` 命中 → `true`（用户显式改名 pin；优先于 auto 与继承前缀）。
3. `AUTO_RECORD` 命中 → `false`（本插件自动标题，可继续更新，**即使它在 fork 继承前缀
   里也不因继承而变成 pin**；重启后同日志重建也不当 pin）。
4. 继承前缀（`title.eventSeq < session.inheritedEventCount`）→ `true`（继承的无 marker
   旧 user 标题仍 pin）。
5. 其余无 marker 的旧 `source.kind === 'user'` 标题：
   - `header.origin === 'subagent'` → `false`（旧子智能体自动标题兼容，仍可更新）；
   - 其它 origin（主会话 / `side` / `rewind` / 省略）→ `true`：旧主会话/side/rewind 的
     user 来源标题只能是用户改名或 fork 改名，视为 pin，不覆盖。

外部 `session/title` 事件（非自写 `selfWriting`）的 `source.kind === 'user'` 仍视为
用户显式改名：pin 住、`supersede` 中止在途、写 `PIN_RECORD`；之后该会话的 `user/message`
不再排期。外部 provider/fallback 标题不 pin，回触发一次重生成并作为锚点。本插件不再
“忽略某 provider id 的标题”（本包不注册 provider）。

`writeAutoRecord` / `writePinRecord` 默认写对应的 plugin record（`AUTO_RECORD` / `PIN_RECORD`），可注入
以便测试；本插件在 append 标题之前调用 `writeAutoRecord`，写入失败（抛错）只 warn 并跳过该次标题。
**宿主模块身份**：插件从工作区 `node_modules` 导入的 `@deepseek-ai/dsh-session-store` 与宿主进程的
副本未必是同一模块实例，直接用它的 `appendPluginRecord(session, …)` 会因 `Session` 私有方法品牌校验
抛 `Receiver must be an instance of class Session`。`installTitleSync` 因此在未注入 writer 时用
`profileContext.installAnchor`（或 `DSH_INSTALL_DIR`）解析宿主安装目录的 `dsh-session-store` 并动态
import，取宿主的 `appendPluginRecord`；解析失败才回退静态导入（测试的假 Session 走注入 writer）。
读取用的 `pluginRecordOf` 是纯函数，不存在该问题。
`scanLiveSessions` 与 `run` 的 pin 判定都会把日志里的 `collectAutoTitleSeqs(events)` 传给
`isPinnedTitle`。

## 持久化写回（生成途中 dispose）

会话在请求途中被 `session/disposed`：不 abort 在途请求；结果经 `SessionPersistence` 写
回已关闭日志。默认 `createStoredTitleWriter` 打开 `'write'` 句柄、读取日志取下一 seq，
**同一批** `append` 两条事件（marker-first，与 live 路径一致）：

1. 一条 `ignorable: true` 的 `AUTO_RECORD` plugin record（seq = last+1，
   `data: { titleSeq: 紧随其后的标题 seq }`，也就是 `SessionSeq(seq + 1)`）；
2. `session/title`（`{ title, messageSeqs: [], source: { kind: 'user' } }`，seq = last+2，
   等于 `marker.titleSeq`）。

随后 `flush()`、`close()`（失败也照常 close 并向上抛，由状态机 warn）。这保证会话恢复后
这个标题仍是“自动标题”而非旧改名 pin。写回与 live 一致保持 `[AUTO_RECORD, session/title]`
的 marker-first 顺序（同批提交，降低 marker 缺失风险）。插件卸载则 abort 在途、清状态、
不持久化。

## 启动补查

`installTitleSync` 的 `startupScan`（默认开启）对 `ctx.sessions.list()` 的**所有在线会话**
（不只 subagent）执行：读日志后**用同一份 events 快照**的 `latestTitleSnapshot(events)` 取
最新标题，并与同一份 events 的 `PIN_RECORD` / `AUTO_RECORD` 集合一起传给
`isPinnedTitle`（不再 `getTitle(session) ?? ...`，避免较新的 title 配旧 events 的 marker
把 auto 标题误判成改名 pin）；pinned 跳过；非 pinned 的 user 来源标题（auto marker 或旧
子智能体 auto）不整批重生成；missing/provider/fallback 且有合格输入才按 75ms 排期。
已有 timer 或 in-flight controller 的会话直接跳过（不 supersede/不 abort/不重排）；启动
补查 await 期间的事件监听已注册，不会漏事件。

## 模型调用

- 共享 `bindSessionTitleModel(ctx, 'builtin')` 槽：跟随 UI 里「会话标题」的辅助模型/推理
  等级设置（`auxiliary-model-session-title`）。
- `executeTitleLlm` 直接调用 `ctx.llm.prepareCall` / 流式组装，超时用
  `deadline(request.signal, config.timeoutMs, 'SESSION_TITLE_TIMEOUT')`；路由优先
  `request.route`，否则 `session.requestHeader()?.config`，都没有时
  `slot.resolve(undefined)`。**不写也不调用会写 `session/title-llm-request` 的官方
  `executeSessionTitleLlm`**。
- `parseTitle` 统一使用：拒绝 `tool-calls` / `max-tokens` / 含 tool-call 块 / 空输出；
  `error` / `aborted` finish 透传 failure message；取首个非空行、剥整行星号、按
  `maxTitleBytes` 规范化截断。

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
误放的 `provider` / `model` 与超界 timeout），再检查 `maxInputBytes <= 4096`、目标与
fallback 为正整数、fallback 字节不超过 `maxTitleBytes`。

## 安装与替换关系

`cordis.patch.yml` 禁用 `session-title-llm` 与 `optional-session-title-all-prompts`，再唯一
`insert` 本插件行：

- 本包不再注册 provider；禁用的两个官方 provider（first-prompt 与 all-prompts）不会在后台
  与本插件的直写管线并行改标题。
- 官方 `SessionTitleService` 仍会在人类 `user/message` 后尝试排期/更新标题（它会调用我们
  被禁用的 provider 或生成 fallback）。它会把本插件写的 `user` 来源自动标题当成 pin，
  因而不会自动覆盖；但不影响本插件自己的直写更新（本插件按 marker / 兼容规则判断）。
  官方 service 的 fallback 事件可能回触发本插件一次重生成，这是可接受的。
- 应停用旧的 `dsh-session-title-window`（它注册 provider，会与直写管线并行）与旧
  `dsh-subagent-title-sync`（重复直写）。本包不修改 profile 或旧包；安装 / HMR 验证由
  安装流程负责。
- 本包 patch 的 `disabled` 必须在本 bundle 层生效；`install_bundle` 会把本 bundle 追加到
  `dsh.profile.bundles` 末尾，排在官方 bundle 之后。不要手改 profile。

## 已知限制

- **界面 label 仍优先**：子智能体列表与页头切换器仍优先显示创建标签（`entry.label`）；
  本插件只改会话标题，不改上游标签选择。
- **父子不传播**：标题只写当前会话，父子会话之间不互相继承或同步；fork 的继承标题通过
  继承前缀 pin 判定，不是运行时传播。
- 官方 `SessionTitleService` 把本插件的 `user` 来源标题当 pin（它没有 auto marker 概念）；
  本插件直写管线不依赖官方自动排期，按自己的 marker / 兼容规则继续更新，不受影响。
- **停用本包并回退官方 provider 后**，本包写下的 `source.kind === 'user'` 标题会被官方
  `SessionTitleService` 当作 pin，不会自动更新；需要用户 rename 或显式
  `sessionTitle.refresh(session)` 才能解除（本包在启用时按自己的 auto marker / 兼容规则
  继续更新）。
- 提示词 / JSON framing 是官方 all-prompts 的副本，不随 DSH 升级自动同步。
- 没有自动重试：主会话可显式调 `sessionTitle.refresh(session)`（官方会生成 fallback 或
  调用 provider，可能回触发一次本插件重生成），其它情况等下一条合格消息或启动补查。
- 没有任何 `user/message` 的会话没有可复制的人类消息，因此不会生成标题；但只有
  `agent-message` 的会话照常生成。
- 外部 provider/fallback 标题回触发一次重生成；用户显式改名 pin 之后不再自动更新，
  继承的无 marker 标题按继承前缀 pin；继承的带 `AUTO_RECORD` 自动标题仍可继续更新。
- 不写 `session/title-llm-request`，所以该事件不存在本插件的请求记录；`session/title`
  的 `source.kind` 一律是 `user`。
- 本包没有客户端半部与 UI；pin marker 字符串固定
  `plugin:dsh-subagent-title-sync/title-pin`，auto marker 为
  `plugin:dsh-session-title-sync/auto-title`。
- `engines.dsh`: `>=0.4.0-alpha.1 <0.4.1-0`。

## 验证

在仓库根目录用已 hoist 的依赖运行：

```sh
./node_modules/.bin/tsc -p dsh-session-title-sync/tsconfig.json --noEmit
node dsh-session-title-sync/test/run-all.mjs
```

当前共 10 个测试文件、128 个用例，全部通过；类型检查通过。

测试覆盖：统一状态机（所有 origin 都处理、`user/message` 直接 75ms、debounce、abort /
generation、pin / 继承 pin / auto marker / 旧主会话改名 pin / 旧子智能体自动标题兼容、
外部 rename 写 pin marker、fallback 也写 auto marker、marker 先于标题写入与失败跳过标题、
fork 继承的 AUTO 自动标题可更新、继承无 marker 标题仍 pin、dispose 持久化写回、启动补查
所有在线会话（同 events 快照、跳过已有 timer/in-flight controller）、失败只 warn、
`writeAutoRecord` 转发与失败 warn）；只有 `agent-message` 的主会话
生成标题并写 auto marker；主会话 user + agent-message 混合输入为 `{seq,text}` 且无
`sourceKind`；输入清洗、`collectTitleMessages` 拷贝、严格 `fitInput` 回溯 / 3000 条长历史 /
UTF-8 截断 / `truncated` / 空 framing；`parseTitle` 拒绝规则；持久化 writer 写出
[`AUTO_RECORD`, `session/title`] 同批 marker-first、seq 连续且 marker ignorable；
统一配置默认值与
`maxInputBytes` 1..4096；apply 只校验→绑定→安装（无 provider 注册、无刷新桥）；包形状与
已删除的 provider/main-refresh 模块。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](index.ts) | `name`、`inject`、统一 8 字段 `Config` schema、`apply`（校验配置 → 绑定 builtin 槽 → `await installTitleSync`）；导出 `PIN_RECORD` / `AUTO_RECORD` |
| [`src/config.ts`](src/config.ts) | `TitleSyncConfig` / `ResolvedTitleSyncConfig`、`DEFAULT_TITLE_SYNC_CONFIG`、`MAX_INPUT_BYTES`、`resolveTitleSyncConfig` |
| [`src/ids.ts`](src/ids.ts) | 兼容的 `PIN_RECORD`（旧包名 pin marker）与新 `AUTO_RECORD`（自动标题 marker） |
| [`src/input.ts`](src/input.ts) | `titleInputSourceKind` / `isTitleInputSource`、`cleanMessageContent`、`collectTitleMessages`（输出 `{seq,text}` 人类消息拷贝） |
| [`src/prompt.ts`](src/prompt.ts) | `systemPrompt`（含 omitted）、`buildInput`、从最新回溯的严格 `fitInput`（含 `truncated`）、`titleFromOutput`、`parseTitle` |
| [`src/title-llm.ts`](src/title-llm.ts) | 共享 `executeTitleLlm`：`request.route` 优先、共享辅助槽、不写 `session/title-llm-request` |
| [`src/sync.ts`](src/sync.ts) | 统一直写状态机（所有 origin、user/agent-message 触发、75ms、generation/abort、pin/auto 判定、fallback、dispose、启动补查、`writeAutoRecord`） |
| [`src/persist.ts`](src/persist.ts) | 已 dispose 会话的 `SessionPersistence` 写回：同批 marker-first `[AUTO_RECORD, session/title]`，marker `titleSeq` 指向紧随的标题 seq |
| [`cordis.patch.yml`](cordis.patch.yml) | 禁用官方两个 provider（防并行改标题）+ 唯一插入本插件行 |
| [`package.json`](package.json) | 包名、bundle patch 指向、files、typecheck/test 脚本与合并后的依赖 |
| [`locale/zh.json`](locale/zh.json) / [`locale/en.json`](locale/en.json) | 插件管理器标题与描述（统一会话、user + agent-message 复制为人类消息、字节预算） |
| [`icon.svg`](icon.svg) | 36×36 插件图标 |
