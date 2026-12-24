# dsh-session-title-window

> **概述**：`dsh-session-title-window` 是纯宿主插件，用 `SessionTitleService` 的 provider
> 契约注册一个「窗口版 all-prompts」标题实现，替代官方的
> `optional-session-title-all-prompts`。它按 `maxInputBytes`（4096 字节硬上限）的 UTF-8
> 字节预算保留最近的 `source.kind === 'user'` 消息：从最新往前装填、不再补首条；最新
> 一条单独都放不下时只返回该条（允许超预算，不截断）。长会话的标题因此不再因为全量
> 输入触顶而永久停更。

-----

## 根因

官方 all-prompts provider 的 `request.messages` 是截至当前修订的**全部**合格用户消息，
并随对话增长。`executeSessionTitleLlm` 在发请求前检查
`Buffer.byteLength(prepared.input, 'utf8') > maxInputBytes`；超限在
`session/title-llm-request` 写入之前抛错，automatic 路径只 `logger.warn`，不落 session
事件。此后每条新用户消息都会在同一个检查处失败，旧标题一直保留。

本插件不修改官方包源码，也不直接 `session.append('session/title', …)`：它注册自己的
provider，由服务负责排期、`currentTitle`、取消、结果校验与 `session/title` 写入。

-----

## 行为

| 环节 | 规则 |
| --- | --- |
| 注册 | `ctx.sessionTitle.register({ id: SessionTitleProviderId(name), automatic: 'all-prompts', generate })`，`name = 'dsh-session-title-window'`；`inject = ['sessionTitle', 'llm', 'sessions']` |
| 触发 | 交给 `SessionTitleService`：每条 `source.kind === 'user'` 且规范化后非空的 `user/message` 启动修订；等对应 `request/header`（或匹配的 `llm/stream`）才启动。新消息会 abort 旧修订 |
| 输入 | `anchor = currentTitle?.source.kind === 'provider' ? currentTitle.title : undefined`；`messages = windowMessages(request.messages, anchor, maxInputBytes)`；`input = frameMessages(messages, anchor)`；`inputBytes = Buffer.byteLength(input, 'utf8')`；`messageSeqs = messages.map(m => m.seq)` |
| 窗口 | 从最新消息往前装填，用 `Buffer.byteLength(frameMessages(candidate, anchor), 'utf8') <= maxInputBytes` 判预算（`currentTitle` 计入）；能放多少放多少，不再补首条；若最新一条单独都放不下，则无视预算只返回该条（允许超出 4096，不截断）。全量 fit 时与官方全量输入完全一致 |
| 硬上限 | `maxInputBytes` 是 1–4096 的正整数：Config schema 的 `.max(MAX_INPUT_BYTES)` 与 `resolveTitleWindowConfig` 都会拒绝更大的值 |
| 锚点 | 只锚定 `source.kind === 'provider'` 的当前标题（旧 provider 的也能用）；`fallback` / `user` 不锚定。有锚点时 system prompt 追加官方的「主题未变就原样保留」段落 |
| 省略提示 | 窗口去掉较早消息时，`systemPrompt(..., omitted = true)` 末尾追加 “Some earlier human messages were omitted for input length; use only the supplied messages.”；有锚定的 `currentTitle` 时句尾再加 “and the current title.” |
| 解析 / 拒绝 | 只接受 `finish.kind === 'stop'`；`tool-calls` / `max-tokens`、含 `tool-call` block、或清洗后为空都抛错。否则取第一个非空 trim 行、剥整行星号、`normalizeSessionTitle(..., MAX_SAFE_INTEGER)` |
| 接受 | 由 `SessionTitleService.validateResult` 再规范化并按 `maxTitleBytes`（base 80）截断；`messageSeqs` 必须是非空、唯一、递增的 `request.messages` 子集。随后服务写 `session/title`（`source.kind: 'provider'`，provider 为本插件名） |
| 最新一条兜底 | 最新一条单独都放不下时，无视预算只返回该条（不截断原文）；`generate` 仅本次把 `executeSessionTitleLlm` 的 `config.maxInputBytes` 放宽到 `inputBytes`，不改 `resolved` 或插件配置，请求照常发出 |

`messageSeqs` 只含窗口内消息的 seq：服务用 `request.messages` 的 index map 校验，窗口
是它的有序子集，所以通过；全量 seq 配子集 input 会导致不匹配。

-----

## 配置

五个字段都**必填**（无库默认值），与官方 all-prompts 同形。`maxInputBytes` 由本包 schema
声明为 1–4096 的正整数（`MAX_INPUT_BYTES`）；`maxOutputTokens` / `timeoutMs` 复用
`SessionTitleLlmConfigFields`。`resolveTitleWindowConfig` 先拆出两个 target 字段，再把
执行控制交给 `resolveSessionTitleLlmConfig`（它拒绝未知键）；随后若 `maxInputBytes > 4096`
则抛 `dsh-session-title-window: maxInputBytes must not exceed 4096`。

| 配置项 | 挂载行给的默认 | 说明 |
| --- | ---: | --- |
| `targetWords` | 5 | 非 CJK 标题目标词数（只进 prompt） |
| `targetCjkCharacters` | 10 | CJK 标题目标字符数（只进 prompt） |
| `maxInputBytes` | 4096 | framing 后输入 UTF-8 字节上限，**硬上限 4096**（更大值被拒绝）；窗口按它选择 |
| `maxOutputTokens` | 4096 | 标题输出 token 上限（推理 token 也计入） |
| `timeoutMs` | 60000 | 端到端 deadline（含路由解析与整个流） |

模型与推理等级仍由 `auxiliary-model-session-title` 的 `model` / `reasoningEffort` 决定，
和官方标题共用那个槽。

-----

## 文件职责

| 文件 | 职责 |
| --- | --- |
| [`index.ts`](../dsh-session-title-window/index.ts) | `name`（纯字符串字面量）、`inject`、`Config` schema（`maxInputBytes` 1–4096）、`apply`（`resolveTitleWindowConfig` → 一次 `bindSessionTitleModel(ctx,'bundle')` → `sessionTitle.register`）与 `generate`（单条兜底时单次放宽执行器上限） |
| [`src/config.ts`](../dsh-session-title-window/src/config.ts) | 配置类型、`MAX_INPUT_BYTES`、`assertTitleTarget`、`resolveTitleWindowConfig`（含 4096 上限校验） |
| [`src/window.ts`](../dsh-session-title-window/src/window.ts) | `frameMessages` 与 `windowMessages`（窗口选择、`messageSeqs` 源；不补首条，最新一条放不下时返回该条兜底） |
| [`src/prompt.ts`](../dsh-session-title-window/src/prompt.ts) | `systemPrompt`、`titleFromOutput`、`titleFromResponse`，及 omitted 提示 |
| [`cordis.patch.yml`](../dsh-session-title-window/cordis.patch.yml) | 按 id 禁 base 的 first-prompt（`session-title-llm`）与官方 `optional-session-title-all-prompts`，再 insert 本插件行（`maxInputBytes` 4096 等配置）；前者是兜底，即使官方 experimental bundle 整体被禁用也不会让 first-prompt 抢占唯一的 `sessionTitle` 槽 |
| [`locale/zh.json`](../dsh-session-title-window/locale/zh.json) / [`locale/en.json`](../dsh-session-title-window/locale/en.json) | 插件管理器名称与描述；不写 `meta.detail`，详情回落 README |
| [`icon.svg`](../dsh-session-title-window/icon.svg) | 36×36 图标 |

-----

## 上游契约

| 上游 API / 事实 | 本插件怎么用 | 失效时 |
| --- | --- | --- |
| `SessionTitleService.register` 只接受一个非 closing 的 provider；`automatic: 'all-prompts'` | 注册窗口 provider；`disabled` 释放旧槽，HMR 的 closing 期间可替换 | 两者同时启用 → `already registered`；旧 provider 未禁 → 新 provider 加载失败 |
| `SessionTitleService` 的 `request.messages` 只含 `source.kind === 'user'` 的合规 `user/message`；seeded 历史计入 | 窗口只在这个集合上裁 | `agent-message` / subagent relay 不会被覆盖；没有 eligible 消息时不排期 |
| `SessionTitleService.validateResult` 对 `messageSeqs` 的「非空、唯一、递增、来自请求」校验 | 只返回窗口 seq | 返回全量 seq 会被拒绝 |
| `currentTitle` 的 `source.kind` 与 `provider` 来源、user pin | `provider` 才锚定；`user` 时 service 跳过自动更新 | anchor / pin 判断失效 |
| `bindSessionTitleModel(ctx, 'bundle')`、`executeSessionTitleLlm`、`resolveSessionTitleLlmConfig`、`SessionTitleLlmConfigFields`（`@deepseek-ai/dsh-session-title-llm`） | 共享槽、输入 / 输出 / 超时 / 取消、`session/title-llm-request` 记录 | 生成失败或约束失效 |
| 官方 all-prompts 的 system prompt、JSON framing、输出清洗 / 拒绝规则 | 副本对齐（不是运行时 import） | 上游改 prompt 时本包不自动跟随 |
| `normalizeSessionTitle`、`SessionTitleProviderId`（`@deepseek-ai/dsh-session-title`） | 标题规范化、品牌化的 provider id | 校验 / 类型失效 |
| `auxiliary-model-session-title` 的 `config.model` / `reasoningEffort` | 通过 `bindSessionTitleModel` 共享 | 标题走默认辅助模型 / 最低推理等级 |

-----

## 验证

```sh
pnpm --filter dsh-session-title-window typecheck
pnpm --filter dsh-session-title-window test
```

安装后 `plugin_manager list_plugins` 应显示本插件行 active、`optional-session-title-all-prompts`
与 `session-title-llm` 均 disabled。在一个超过原 4096B 的会话发用户消息，解压
`session.v4.jsonl.zstd`：新 `session/title-llm-request` 的 `titleProvider` 为
`dsh-session-title-window`，`maxTokens` 4096、`reasoningEffort` `low`，输入字节
通常 ≤ 4096（只有最新一条单独放不下的兜底才会超过，且不截断），`messages` 只含窗口内
消息；随后有 `session/title` 且 `source.kind: 'provider'` / `source.provider: 'dsh-session-title-window'`。

-----

## 已知边界

- **只覆盖 `source.kind === 'user'`**：service 的资格判断先于 provider，子智能体的
  `agent-message` 不在其内；本插件不改这一筛选，也不按 `origin` 区分。
- **用户改名 pin**：`source.kind === 'user'` 后 service 不再自动覆盖；显式
  `sessionTitle.refresh(session)` 是手动重试 / unpin 入口（当前无 UI caller）。
- **4096 是硬上限**：Config schema 与 `resolveTitleWindowConfig` 拒绝更大的
  `maxInputBytes`；唯一允许最终输入超过 4096 的路径是最新一条单独放不下的兜底。
- **不截断文本**：兜底直接使用最新一条原文，`generate` 只在本次调用把执行器上限放宽到
  `inputBytes`；不改写原文，也不伪造 `messageSeqs` 代表被改写的文本。
- **丢早期主题**：窗口优先最近消息，`currentTitle` 锚定只靠模型按指令保持，非确定性。
- **无 UI、无自动重试**：直接 `ctx.llm.stream` 的标题请求不被 `dsh-llm-retry` 覆盖；
  改输入预算或窗口后，旧会话要等下一条用户消息或 `refresh()` 才会刷新。
- **prompt 是副本**：上游改 all-prompts 文案 / 解析规则时本包不会自动跟随。

**engines.dsh**：`>=0.4.0-alpha.1 <0.4.1-0`。

## 相关

- [dsh-subagent-title-sync](dsh-subagent-title-sync.md)：直接 append 的 subagent 标题路径
- [dsh-session-title-window README](../dsh-session-title-window/README.md)
