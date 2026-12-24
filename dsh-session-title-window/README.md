# dsh-session-title-window

**纯宿主插件**：注册窗口版 `all-prompts` 标题 provider，替代官方的
`optional-session-title-all-prompts`。标题输入按 `maxInputBytes`（4096 字节硬上限）的
UTF-8 字节预算从最新用户消息往前装填、**不再补首条**；最新一条单独都放不下时只返回
该条并允许超出预算（不截断文本）。`messageSeqs` 只包含窗口内的 seq。

## 问题

官方 all-prompts 的 `request.messages` 是截至当前修订的**全部** `source.kind === 'user'`
消息，会话越长输入越大。`executeSessionTitleLlm` 在发请求之前检查
`Buffer.byteLength(input, 'utf8') > maxInputBytes`；超限直接抛错，而且此时尚未写
`session/title-llm-request`。automatic 路径只留下一条 `logger.warn`，旧标题保持不变，
之后每条用户消息都会再次失败，直到 `maxInputBytes` 被调大或会话结束。

本插件把同一套 provider 契约做成「窗口版」：不改官方源码，不自己写 `session/title`，
由 `SessionTitleService` 负责排期、`currentTitle`、取消、接受与校验。

## 行为

- **触发**：`automatic: 'all-prompts'`，由 `SessionTitleService` 排期：每条合格的
  `user/message`（`source.kind === 'user'` 且规范化后非空）都会启动修订；新消息会让
  旧的 active 修订 abort。真正调用模型要等对应 `request/header` 出现（同路由重放走
  `llm/stream`）。seeded 历史照常计入；子智能体会话里的 `agent-message` 不是 service
  认可的输入，本插件不覆盖。
- **输入**：JSON framing 与官方 all-prompts 逐字一致（有可锚定的 `currentTitle` 时是
  `{ currentTitle, messages }`，否则是 `messages` 数组）。只有当前标题
  `source.kind === 'provider'` 才把它当 `currentTitle` 并追加「主题未变就原样保留」的
  稳定性指令；fallback 与用户标题不锚定。`currentTitle` 本身也计入 `maxInputBytes`。
- **窗口**：从最新一条开始往前装填，以最终 `frameMessages(...)` 的
  `Buffer.byteLength(..., 'utf8') <= maxInputBytes` 判定，能放多少放多少，**不再补首条**。
  最新一条单独都放不下时，无视预算只返回该条（允许超过 4096，不截断文本）；
  `generate` 只在这次执行里把 `executeSessionTitleLlm` 的 `maxInputBytes` 放宽到
  输入字节数，不修改已解析的配置。**全量消息能放下时结果与官方完全相同**（包括顺序与
  消息对象）。窗口内仍是原消息、原顺序，不改写文本。
- **`messageSeqs`**：只返回窗口内消息的 seq（升序）。服务拿 `request.messages` 的
  index map 校验「非空、唯一、递增、来自请求」；窗口是它的有序子集，因此通过。
- **锚点/当前标题**：`currentTitle` 来自 `SessionTitleService` 的日志快照，本插件不
  自己读取或重建；只按 `source.kind === 'provider'` 锚定（旧 provider 的 provider
  来源也算）。
- **拒绝 / 接受**：`finish.kind !== 'stop'`（`tool-calls` / `max-tokens`）、响应含
  `tool-call` block、或清洗后为空都抛错。否则取模型输出第一个非空 trim 行、剥掉
  包住整行的 1–3 个星号，再做 `normalizeSessionTitle(..., Number.MAX_SAFE_INTEGER)`；
  service 接受时再按 `maxTitleBytes`（base 配置为 80）截断并写 `session/title`，
  `source.kind = 'provider'`、`provider = 'dsh-session-title-window'`。
- **最新一条都放不下**：只返回最新那一条，**不截断文本**；执行器单次放宽
  `maxInputBytes` 后请求照常发出，结果仍按正常流程校验与接受。这是唯一允许最终输入
  超过 4096 的情况。
- **没有自动重试、没有 UI**：标题请求是直接 `ctx.llm.stream` 消费方，`dsh-llm-retry`
  不包它；要立即重试用 `ctx.sessionTitle.refresh(session)`（目前没有 UI 入口），或者
  等下一条 qualifying 用户消息。用户在 UI 改名产生的 `source.kind === 'user'` 标题是
  pin，service 不会自动覆盖（`refresh()` 才会解除）。

## 配置

`index.ts` 的 `Config` 与官方 all-prompts 同形：**五个字段全部必填**，没有库默认值。
`maxInputBytes` 由本包内联 schema 声明（正整数，1–`MAX_INPUT_BYTES`=4096）；
`maxOutputTokens` / `timeoutMs` 复用 `SessionTitleLlmConfigFields`。
`resolveTitleWindowConfig` 会先拆出 `targetWords` / `targetCjkCharacters`，再把其余三个
字段交给 `resolveSessionTitleLlmConfig`（它拒绝未知键）；结果超过 4096 时抛
`dsh-session-title-window: maxInputBytes must not exceed 4096`。

| 配置项 | 挂载行给的默认 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题的目标词数（只进 system prompt） |
| `targetCjkCharacters` | 10 | CJK 标题的目标字符数（只进 system prompt） |
| `maxInputBytes` | 4096 | 最终 framing 输入的 UTF-8 字节上限，**硬上限 4096**（更大值被 schema 与运行时校验拒绝）；窗口按它选择 |
| `maxOutputTokens` | 4096 | 标题请求输出上限（推理 token 也计入） |
| `timeoutMs` | 60000 | 端到端 deadline，包含路由解析与整个流 |

`auxiliary-model-session-title` 的模型 / 推理等级设置与官方标题共用；本插件不再单独
设置 `provider` / `model`（不要写进 `config`）。

## 安装与替换关系

`cordis.patch.yml` **先**按 id 禁用官方的 `optional-session-title-all-prompts`，**再**
`insert` 本插件的 `dsh-session-title-window` 行。安装后应满足：

- `optional-session-title-all-prompts` disabled；`session-title-llm`（first-prompt）仍然
  disabled；只有本插件注册 provider。本包 patch 也显式禁用 `session-title-llm` 兜底：
  即使官方 `@deepseek-ai/dsh-experimental-session-titles-bundle` 被整体禁用，
  first-prompt provider 也不会复活来抢占唯一的 `sessionTitle` 槽。
- 二者同时启用时，`SessionTitleService.register` 会抛
  `session-title provider "..." is already registered`。必须确保最终组合里只有一个
  enabled 的标题 provider。
- `disabled: true` 必须在本 bundle 的 patch 层生效。当前 profile 的 patch 会整体覆盖
  `optional-session-title-all-prompts` 的 config，但不会清 `disabled`；安装请用
  `plugin_manager` 的 `install_bundle`（target 传本目录的绝对路径），它会把本 bundle
  追加到 `dsh.profile.bundles` 末尾，从而排在官方 bundle 之后。不要手改 profile。
- 当前 Web profile 的 HMR 是启用状态：安装 / 重新组合后直接生效，通常无需重启；如果
  没有 HMR 或返回 `restart-required`，再重启。
- 禁用旧 provider 后到新 provider 加载前，标题服务仍可工作，只是没有 provider：
  fallback 仍会生成，旧标题保留。

## 验证

```sh
pnpm --filter dsh-session-title-window typecheck
pnpm --filter dsh-session-title-window test
```

1. 安装后看 `plugin_manager list_plugins`：`include:dsh-session-title-window` 为
   enabled/active，`optional-session-title-all-prompts` 与 `session-title-llm` 为 disabled。
2. 在一个超过原 4096B 的长会话里发一条用户消息，或调用
   `ctx.sessionTitle.refresh(session)`；解压 `session.v4.jsonl.zstd` 后应出现
   `session/title-llm-request`：`titleProvider` 为 `dsh-session-title-window`，
   `maxTokens` 4096、`reasoningEffort` 为 `low`，输入字节通常 ≤ 4096（长会话里
   `messages` 只含窗口内消息，可能少于全部历史；只有最新一条单独放不下的兜底才会
   超过 4096），随后出现 `session/title` 且
   `source.kind: 'provider'`、`source.provider: 'dsh-session-title-window'`。
3. 可另用较小的 `maxInputBytes` 验证窗口只保留最近消息、不补首条，且配置 > 4096 会被
   拒绝；用只有一条超长消息的会话验证兜底：请求仍发出，输入超过 4096 且原文不截断，
   随后正常写 `session/title`。

## 已知边界

- **只覆盖 `source.kind === 'user'` 的输入**：子智能体的 `agent-message` 不在 service
  的标题输入资格内，本插件不改变这一筛选，也不处理 `origin` 为 subagent 的 relay。
- 用户改名 pin 之后自动更新停止；`refresh()` 是显式的 unpin 入口。seeded / subagent
  的合格 user 消息由 service 正常排期（不要照 first-prompt 的 `isSeeded` / `origin`
  条件）。
- **4096 是硬上限**：`MAX_INPUT_BYTES` 同时写进 Config schema 的 `max` 与
  `resolveTitleWindowConfig` 的运行时校验，配置更大的值会在绑定 / 注册前被拒绝；唯一
  允许最终输入超过 4096 的路径是最新一条单独放不下的单条兜底。
- **不截断文本**：最新一条单独超 `maxInputBytes`（或 `currentTitle` 让带锚点的输入
  超限）时只返回该条，`generate` 仅在这次执行里把执行器上限放宽到实际输入字节数；
  不会改写原文，也不会伪造 `messageSeqs` 去代表被改写的文本。
- 输入变短只代表可能丢掉较早主题；有 provider `currentTitle` 锚点时模型被要求保持
  标题，但语义只能靠模型指令，不做确定性核对。
- 提示词、JSON framing 与拒绝规则是官方 all-prompts 的副本，不随 DSH 升级自动同步。
- 没有客户端半部、没有 UI、没有自动重试；`session/title-llm-request` 的
  `titleProvider` 可用来区分本插件与官方请求。

**engines.dsh**：`>=0.4.0-alpha.1 <0.4.1-0`（与 `dsh-session-title` /
`dsh-session-title-llm` 0.4.0-alpha.1 对齐）。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](index.ts) | `name`、`inject`、`Config` schema（`maxInputBytes` 1–4096）、`apply`：校验 → 绑定共享槽 → 注册 provider → 窗口化 `generate`（单条兜底时单次放宽执行器上限） |
| [`src/config.ts`](src/config.ts) | `TitleWindowConfig` / `ResolvedTitleWindowConfig` 类型、`MAX_INPUT_BYTES`、`resolveTitleWindowConfig`、target 与 4096 上限校验 |
| [`src/window.ts`](src/window.ts) | 与官方一致的 `frameMessages`；`windowMessages` 按预算从最新往前装填、不补首条，最新一条放不下时返回该条兜底 |
| [`src/prompt.ts`](src/prompt.ts) | 官方对齐的 `systemPrompt`（含 omitted 提示）、`titleFromOutput`、`titleFromResponse` |
| [`cordis.patch.yml`](cordis.patch.yml) | 禁用官方 all-prompts 行与 first-prompt 行 + 插入本插件行（`maxInputBytes` 4096） |
| [`locale/zh.json`](locale/zh.json) / [`locale/en.json`](locale/en.json) | 插件管理器标题与描述（无 `meta.detail`，详情回落 README） |
| [`icon.svg`](icon.svg) | 36×36 插件图标 |
