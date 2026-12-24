# 子智能体会话标题（dsh-subagent-title-sync）

**纯宿主插件**：让 `header.origin === 'subagent'` 的子智能体会话也有随对话更新的标题。

官方「随对话更新的标题」只把 `user/message` 且 `source.kind === 'user'` 的消息当标题输入；
子智能体会话（普通 `subagent`、`subagent_fork`、复用 subagent 的 Agent Teams 成员）收到的是父
智能体转述的 `agent-message`，`titleInput` 里没有内容，官方 all-prompts provider 不会排期，
所以没有标题、也不会更新。本插件监听 `user/message` / `request/header` / `session/title`，用
`auxiliary-model-session-title` 的模型与推理等级生成，直接写 `session/title`。

**会话 v4 格式**：`session/title` 的 `messageSeqs` 为空当且仅当 `source.kind === 'user'`（非空时
必须逐条引用更早的、`source.kind === 'user'` 的 human `user/message`）；`session/title-llm-request`
也要求非空 human seq。子智能体没有 human `user/message`，所以本插件写出的所有标题（含 fallback 与
模型结果）都是 `{ title, messageSeqs: [], source: { kind: 'user' } }`；不写
`session/title-llm-request`，也不调会写它的 `executeSessionTitleLlm`（改走 `src/title-llm.ts`）。
官方 `SessionTitleService` 把 user 来源当用户改名 pin，因此不再碰这些子会话的标题，由本插件全权
更新。pin marker 见下。

**dispose 竞态**：子会话在标题模型返回前就被 `session/disposed` 时，在途请求不中止；完成后如已不
live，用 `SessionPersistence` 写回已关闭日志（`src/persist.ts`）。

**只改 title。** 上游子智能体列表、页头切换器与右侧会话标签优先显示创建描述 `entry.label`，不读
`title`；这些地方的字面不变。浏览器标签页等读 `title` 投影的地方会跟着变。

## 触发

- `user/message` 且 `source.kind` 为 `agent-message` 或 `user` → 已 pin 就返回；否则标记 pending、
  `generation++`、中止在途请求；**不立即调模型**，等该会话的下一条 `request/header`。
- `request/header` 且该会话 pending → 清 pending；pin 时不排期，否则 75 ms 的 debounce
  （`SCHEDULE_DELAY_MS`）后启动一次生成，合并同一批事件。
- 外部 `session/title` 且 `source.kind === 'user'`（`selfWriting === false`）→ 当用户显式改名：
  `state.pinned = true`、清 pending、中止在途请求，`queueMicrotask` 写 pin marker
  `plugin:dsh-subagent-title-sync/title-pin`（`{ titleSeq: event.seq }`）。
- 外部 `session/title` 为 `provider` / `fallback` → 不是 pin：清 `state.pinned`；pending 时留给
  `request/header`，否则按**全部**合格输入再排期一次。
- 本插件自己写的 `session/title` 不回触发自己（`selfWriting`）。
- 插件 `apply` → 对 `ctx.sessions.list()` 中在线的子会话补查一次：pinned 跳过；非 pinned 的 user
  来源标题视为已有自动标题，不排期（防重载 / HMR 全量重生成）；缺失 / provider / fallback 且有合格
  输入才排期。不扫描离线 / 持久化的会话。
- `session/disposed`，无在途请求 → 清 pending、定时器与状态；有在途请求 → 不 abort，置
  `state.disposed = true` 让请求跑完，返回后如已不 live 就经 `SessionPersistence` 写回标题（见下）。
- 插件卸载 → 中止全部在途请求、清全部定时器与状态（不写回）。

只处理 `header.origin === 'subagent'` 的会话；根会话、`side`、`rewind` 不动。只监听这些事件，
assistant / tool 步骤不触发。

### pin 与用户改名

最新标题是 `source.kind === 'user'` 时，只有 `eventSeq < session.inheritedEventCount`（fork 继承
前缀，seeded fork 继承的 user 标题）或日志里有 `plugin:dsh-subagent-title-sync/title-pin` 记录
（`{ titleSeq }` 等于该标题的 `eventSeq`）才算 pin；其余 user 来源是本插件写的自动标题。

运行中收到外部写入的 user 来源 `session/title`（`selfWriting === false`）时，本插件把它当用户显式
改名：`state.pinned = true`、清 pending、`generation++` 并中止在途请求，再在 `queueMicrotask` 里用
`appendPluginRecord(session, PIN_RECORD, { titleSeq: event.seq })` 写一条 `ignorable` 插件记录持久化
pin；写失败只 warn。pin 判据由 `isPinnedTitle(session, title, collectPinnedTitleSeqs(events))` 从
事件日志重算（`getTitle` 缺失时用 `latestTitleSnapshot(events)`）。子智能体会话在上游没有改名 UI，
pin 主要来自 API 改名（如 `sessionTitle.rename`）与 seeded fork 继承。

### dispose 竞态与持久化写回

快速结束的子智能体可能在 `turn/end` 后马上被 `session/disposed`（subagent activation 结算时会
dispose 会话），而标题模型还没返回。`session/disposed` 时：

- 没有在途请求（还在 debounce，或 `readEvents` 期间 dispose）：照旧清 pending、定时器与状态，不生成。
- 有在途请求（`state.controller` 存在）：不 abort，置 `state.disposed = true`；请求返回后若会话仍 live
  → `session.append('session/title', …)`，已不 live → `parseTitle` 后用
  `writeStoredTitle(session, title)` 写回持久化日志。

默认的 `writeStoredTitle` 是 `src/persist.ts` 的 `createStoredTitleWriter(ctx)`：
`ctx.get('sessionPersistence')`（不在 `inject`）→ `open(session.id, 'write')` → `read()` 取下一 seq →
追加 `session/title`（`messageSeqs: []`、`source: { kind: 'user' }`）→ `flush()` → `close()`；
`sessionPersistence` 缺席、open / append / flush 失败都只 warn，不重试。`createTitleSync` 的 options 与
`installTitleSync` 的 deps 新增 `writeStoredTitle`；`stateOf` 多一个 `disposed`。插件卸载仍 abort 全部
在途请求且不写回。

## 输入

- 会话日志里全部合格的 `user/message`（`source.kind` 为 `agent-message` 或 `user`，按 seq 升序；
  fork / seeded 继承的历史也计入）。`agent-instructions`、`runtime-context`、`skill-catalog`、
  `time-context` 等其它来源忽略；清洗并规范化后为空的消息跳过。
- 清洗：`agent-message` 第一个 `Agent <name> sent a message: ` 前缀文本块；以
  `Your final answer is delivered automatically if your parent is still online.` 开头的引导块。
  其余文本块以 `\n` 连接并 trim。
- 预算：JSON framing 与官方 all-prompts 相同（有锚点时是 `{ currentTitle, messages }`，否则是
  `messages` 数组）。超过 `maxInputBytes` 时从最旧消息开始丢并重算；只剩最新一条仍超长就按 UTF-8
  边界安全截断它的文本。`messageSeqs` 只含实际纳入的消息（内存中的 prepared，不写日志）。
- 锚定：写 fallback **之前**的 `afterRead` 存在且 `source.kind !== 'fallback'` 就把它作为
  `currentTitle` 放进 JSON，并追加官方 all-prompts 的「主题未变就原样保留」稳定性指令。`provider`
  来源和本插件先前写的 user 自动标题都算锚点；`fallback` 来源不锚，本轮刚写的 fallback 也不锚。
- 解析与写入：取模型输出第一个非空行，剥掉包住整行的星号强调；只接受 finish `stop`。`tool-calls` /
  `max-tokens` / `error` / `aborted`、含 tool-call 块或输出为空都算失败。标题经
  `normalizeSessionTitle(title, maxTitleBytes)` 后非空才写入 `session/title`，形状固定为
  `{ title, messageSeqs: [], source: { kind: 'user' } }`；不写 `session/title-llm-request`，标题事件
  没有 provider / model 字段。
- 首标题 fallback：会话还没有任何标题时，先写同样形状的 fallback（用第一条合格消息、按
  `fallbackMaxWords` / `fallbackMaxBytes` 调官方 `fallbackSessionTitle`），模型结果到达后替换它。
- 模型调用：不再走 `executeSessionTitleLlm`。`src/title-llm.ts` 的 `executeTitleLlm` 直接
  `bindSessionTitleModel(ctx, 'builtin')` 取共享 `session-title` 辅助模型槽 → `slot.resolve(主路由)`
  → `ctx.llm.prepareCall({ ...route, maxTokens })` → `call.stream({ ..., purpose: 'session-title' })`
  → `BlockAssembler`；主路由来自 `session.requestHeader()?.config`，`deadline`（`timeoutMs`）与
  `request.signal` 管超时 / 取消。

## 配置

`Config` 的八个字段都带默认值，覆盖写在挂载这一行的 `config` 上。`apply` 校验各值为正整数、
`fallbackMaxBytes <= maxTitleBytes`；`maxInputBytes` / `maxOutputTokens` / `timeoutMs` 交给官方
`resolveSessionTitleLlmConfig` 校验。

| 配置项 | 默认 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题的目标词数（只进系统提示词，不硬截断） |
| `targetCjkCharacters` | 10 | CJK 标题的目标字符数（同上） |
| `maxInputBytes` | 4096 | JSON framing 后输入文本的 UTF-8 字节上限 |
| `maxOutputTokens` | 4096 | 标题请求的输出 token 上限，独立于对话请求 |
| `timeoutMs` | 60000 | 一次标题请求的端到端超时 |
| `maxTitleBytes` | 80 | 接受标题的 UTF-8 字节上限（`normalizeSessionTitle`） |
| `fallbackMaxWords` | 5 | 首标题 fallback 的最大词数 |
| `fallbackMaxBytes` | 40 | 首标题 fallback 的最大 UTF-8 字节数；不得大于 `maxTitleBytes` |

## 并发、失败与清理

- 每会话状态 `{ generation, pending, pinned, disposed, controller, timer }`；新输入、用户 pin 都
  `generation++` 并中止旧请求（dispose 的差异见上）；过期结果写不进去。同一会话同一时刻至多一个在途
  生成；排期前有 75 ms 的 debounce（`SCHEDULE_DELAY_MS`）。
- `readEvents` 后按日志重算 pin；模型返回后重查 generation 未变、`state.controller === controller`、
  `state.pinned` 仍为 false；模型调用期间 dispose 的会话（`!isLive` 且 `state.disposed`）改走持久化
  写回，其它失活情况丢弃。
- 非 abort 的失败（模型错误、解析失败——含 finish `error` / `aborted`、读日志失败、持久化写回失败
  等）只 `ctx.logger.warn`，不抛给会话，旧标题保留；`request.signal` 的 abort 静默。
- 插件自己写的 `session/title` 在 append 期间不回流触发自己（`selfWriting`），避免循环；pin marker
  写失败只 warn。

## 安装

在 profile 的 `dsh.profile.bundles` 加入 `dsh-subagent-title-sync`（设置 → 插件，或
`plugin_manager install_bundle`），或让 profile 的依赖指向本目录。纯宿主插件，没有客户端半部，
不需要构建产物；安装后按插件管理器的提示重载或重启 `dsh web` 即可。前提是 `sessions`、`llm`、
`sessionTitle` 三个服务存在；标题模型由 `auxiliary-model-session-title` 决定（与官方标题同一个
`session-title` 辅助模型槽）。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](index.ts) | 宿主入口与装配：`name`、`inject`、`Config` schema 与默认值、`apply`（校验 → `bindSessionTitleModel(ctx, 'builtin')` → `installTitleSync`）；再导出 `PIN_RECORD` |
| [`src/config.ts`](src/config.ts) | 配置类型、`DEFAULT_TITLE_SYNC_CONFIG` 与 `resolveTitleSyncConfig` 校验 |
| [`src/input.ts`](src/input.ts) | 作用域与输入：`isSubagent`、`isTitleInputSource`、`collectTitleMessages`、`cleanMessageContent` |
| [`src/prompt.ts`](src/prompt.ts) | 与官方 all-prompts 对齐的 `systemPrompt`、`buildInput`、`fitInput` 预算裁剪、`parseTitle`（含 `error` / `aborted` finish 的拒绝） |
| [`src/title-llm.ts`](src/title-llm.ts) | 直接调用辅助模型：`slot.resolve` → `ctx.llm.prepareCall` → `BlockAssembler`；`deadline` 超时 / abort；不写 `session/title-llm-request` |
| [`src/sync.ts`](src/sync.ts) | 状态机：事件触发、debounce、generation 与 abort、pin 判定 / pin marker、fallback、apply 补查、dispose 竞态、卸载清理；`writeStoredTitle` |
| [`src/persist.ts`](src/persist.ts) | 已 dispose 会话的标题写回：`createStoredTitleWriter` → `ctx.get('sessionPersistence').open(id, 'write')` → `read()` → `append(session/title)` → `flush()` → `close()` |
| [`cordis.patch.yml`](cordis.patch.yml) | 挂载行（`insert`） |
| [`package.json`](package.json) | 包元数据、`exports`、`dsh.bundle.patch`、`typecheck` / `test` 脚本 |
| [`locale/zh.json`](locale/zh.json) / [`locale/en.json`](locale/en.json) | 插件管理器的名称与描述（没有 `meta.detail`，详情回落本 README） |
| [`icon.svg`](icon.svg) | 插件图标 |
| [`test/run-all.mjs`](test/run-all.mjs) | 测试入口；跑 `test/*.test.mjs` |

实现细节、上游契约与完整的行为表见[仓库主题文档](../docs/dsh-subagent-title-sync.md)。

## 验证

```sh
pnpm --filter dsh-subagent-title-sync typecheck
pnpm --filter dsh-subagent-title-sync test
```

`test` 跑 `test/run-all.mjs`（7 个 `*.test.mjs`：input / prompt / sync / config / install / title-llm /
persist）。测试通过 `createTitleSync` 注入 `execute` / `getTitle` / 定时器、`writePinRecord` 与
`writeStoredTitle`，title-llm 用假模型与槽，不调用真实模型。

手工验收（`auxiliary-model-session-title` 配好标题模型）：

- 启用插件，让一个子智能体做任务（普通 / fork / 团队都试）：首个 `request/header` 之后，日志先出现
  `source.kind: 'user'`、`messageSeqs: []` 的 fallback，模型返回后出现形状相同的标题；浏览器标签页
  标题更新。日志里没有本插件写的 provider 来源标题或 `session/title-llm-request`。
- 继续对话：标题随话题更新；经 API 改名（如 `sessionTitle.rename`）后不再被覆盖，并写出
  `plugin:dsh-subagent-title-sync/title-pin` 记录。
- 把标题模型配错或关掉：Host 日志有 `[dsh-subagent-title-sync] … title sync generation failed: …`
  的 warn，旧标题（或 fallback 标题）保留，回合不受影响。
- 根会话的标题行为不变；`seeded fork` 继承的 user 标题按 pin 处理；重载时非 pinned 的 user 自动
  标题不重生成。
- 快速子智能体在标题请求未返回时 `session/disposed`：请求不 abort，模型返回后持久化日志里出现该
  标题（`messageSeqs: []`、`source.kind: 'user'`），重新打开 / 重载会话可见；期间不广播 live
  `session/event`。

## 边界

- 只改 `title` 投影：上游子智能体列表、页头切换器与右侧会话标签优先显示创建描述 `entry.label`，
  不读 `title`，这些地方的字面不变；浏览器标签页等读 `title` 的地方会变。
- 所有标题都是 `source.kind: 'user'` + `messageSeqs: []`：v4 下没有 human `user/message` 可引用，也
  不写 `session/title-llm-request`；标题事件没有 provider / model 字段，pin 只能靠继承前缀与插件
  记录判断。
- 只覆盖 `origin === 'subagent'`；根会话、`side`、`rewind` 不走本插件。
- pin 主要来自 API 改名与 seeded fork 继承（上游无改名 UI）；pin marker 写失败只 warn。
- 只监听 `user/message` / `request/header` / `session/title`；assistant / tool 步骤不触发。apply 的
  补查只扫在线会话，非 pinned 的 user 自动标题不重生成，离线持久化会话不扫。
- 超过 `maxInputBytes` 会从最旧消息开始丢，可能损失早期主题；`currentTitle` 锚定（provider 或本
  插件先前写的 user 自动标题，`fallback` 不算）只是缓解。
- 辅助模型不可用 / 超时只 warn，旧标题保留，首标题 fallback 可能留在那里。
- `session/disposed` 之后经 `SessionPersistence` 写入的标题不广播 live `session/event` / `title`
  投影；打开 / 重载该会话时以日志为准，打开前列表缓存可能仍是旧标题。插件卸载时在途请求被
  abort，不写回。
- prompt / 解析规则是官方 all-prompts 的副本，不随 DSH 升级自动同步；没有客户端半部与配置 UI。
