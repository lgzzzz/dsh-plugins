# dsh-auto-handle-resume-notices：自动处理续跑通知

> **概述**：官方「会话续跑」（`@deepseek-ai/dsh-session-auto-resume`）把待决定的会话、当前 run 的续跑进度和未关闭的历史报告放进 `SessionAutoResumeView`，由恢复卡片展示。本插件是纯 Host 插件：跟随官方公开的 `sessionAutoResume` 服务，把这三类通知逐帧处理掉，官方 view 变空后卡片自然不渲染。它不依赖 `dsh-hide-auto-resume-card`（遮蔽兜底）；停用那个兜底插件时，本插件照常清空待处理通知，也不需要浏览器打开。

-----

## 作用范围与边界

- 承载「恢复通知的主动处理」这一需求族：Host 侧跟随官方 view，调公开 `decide`。
- 不负责卡片渲染 / 遮蔽（`dsh-hide-auto-resume-card` 的 `shell.overlay` 空占位），不负责把 `policy` / `unsettledPolicy` 覆盖成 `resume`（那在 card-off 的 `cordis.patch.yml` 里），不提供 UI / Remote 入口，不改上游产物，也不写 profile。
- 与 card-off 分开是因为开关粒度与失败模式不同：用户停用遮蔽插件时，通知处理仍必须继续。本包不 import card-off，也不依赖它的服务；`package.json` 不以它为依赖，`contract.json` 的 9 条官方契约由本包自己维护。

## 做法

| 文件 | 做法 |
|---|---|
| `index.ts` | `ctx.inject(['sessionAutoResume'], …)` 等官方服务；`scope.effect` 里启动 `watchAutoResume` |
| `src/handler.ts` | 跟随 `watch(signal)`，每帧算一次 `decide`；防重复、失败退避、dispose 清理 |
| `devDependencies` | `@deepseek-ai/dsh-session-auto-resume` 仅用于 `import type`（官方 `SessionAutoResumeView` / `SessionAutoResumeDecision` 与 `Context.sessionAutoResume`）；运行时由 Node Type Stripping 擦除 |

官方服务缺席（例如官方的「会话续跑」插件没开）时，`ctx.inject` 不触发回调，本插件保持无操作；没有该服务也就没有恢复卡片。

## 每帧怎么处理通知

`src/handler.ts` 对 `watch` 流送来的每一帧 `SessionAutoResumeView` 做同一件事——把三类待处理内容算成一份 `SessionAutoResumeDecision`，只调一次 `decide`：

| view 里的来源 | 决定 | 官方效果 |
|---|---|---|
| `items` 里 `status === 'awaiting-decision'` | `resume` | 会话进入官方续跑队列，随后自动继续 |
| `items` 里 `status === 'resumed'` 或 `'failed'`（当前 run 已落定） | `dismiss` | 从本次 run 的报告里移除该会话（没有剩余落定项时官方删掉该 run 的报告） |
| `earlierRuns`（以前 Host run 未关闭的报告） | `acknowledge` | 删除那些历史报告（`runs` 表对应项） |
| `items` 里 `status === 'queued'` / `'resuming'` | 不放进任何列表 | 等官方推进到落定后的下一帧再处理 |
| 没有上述任一项（含 items 与 earlierRuns 都空的 view） | 不调 `decide` | — |

只用官方公开的 `watch(AbortSignal)` 与 `decide(SessionAutoResumeDecision)`，不读任何私有字段。

### 防重复、失败与卸载

- 同一份决定成功后，下一帧若还要求完全相同的三组 id（官方没接受，或别的监听者已发过同一决定），不重复发送；view 出现新的待处理内容时才发下一份。这避免了 `decide → publish → 同一帧` 的死循环。
- `decide` 抛错时记 warn 日志并按指数退避重试同一份决定：`retryBaseMs`（默认 1 s）起逐次翻倍，`retryMaxMs`（默认 30 s）封顶，直到成功或卸载。
- `watch` 流抛错或结束时记 warn 日志、同样按退避重开；每收到一帧把流的失败计数清零。
- effect 卸载时 `dispose()`：中止 `watch` 的 `AbortSignal`、清掉 decide 与重开的定时器、不再调 `decide`。`dispose` 幂等，`done` 在循环结束后 resolve。
- 每次成功处理记一条 info 日志（含 resume / dismiss / acknowledge 的数量），前缀 `dsh-auto-handle-resume-notices:`。

## 与 dsh-hide-auto-resume-card 的关系

- 本插件是主动处理的主路径：官方 view 清空后，`RecoveryCard` 在 `items` 与 `earlierRuns` 都空时返回 `null`，卡片自然不渲染。
- `dsh-hide-auto-resume-card` 是遮蔽兜底：只要处理器暂时失败或尚未就绪，它用 `shell.overlay` 的 priority -1 空占位盖住卡片；它的 `cordis.patch.yml` 还把官方策略覆盖成 `resume` / `resume`。
- 两个包互不 import、可分别开关。**停用 card-off 时本插件照常运行**：`awaiting-decision` 仍被 resume，当前 run 的落定项仍被 dismiss，`earlierRuns` 仍被 acknowledge，view 清空后没有内容可渲染。
- 只启用 card-off 而没有本插件时，卡片看不到但官方 view 与 `runs` 表照样积累；只启用本插件时 view 会被清空，但没有遮蔽兜底。推荐两者一起启用。

## 启用

本插件必须挂载到 web profile 才会运行。在「设置 → 插件」里通过「添加插件」输入目录的绝对路径（安装后打开开关），或直接写 profile：

```bash
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-auto-handle-resume-notices
```

写入 profile 由用户 / 授权流程确认，插件自身不改 profile。启用后确认 `dsh-hide-auto-resume-card` 仍处于启用状态（兜底，可选但推荐）。

## 可靠性边界

- 本插件停用后没有代码清理通知：`dsh-hide-auto-resume-card` 仍在时会藏住卡片，但当前 run 的 `resumed` / `failed` 报告与历史报告会留在 `runs` 表；若 card-off 也停用，官方默认值（`policy: resume`、`unsettledPolicy: ask`）会重新产生 `awaiting-decision` 并显示卡片。
- 想降低「本插件不可用时也不出现 `awaiting-decision`」的风险，可在 profile 自己的 `cordis.patch.yml`（`~/.dsh/profiles/<profile>/cordis.patch.yml`）里、官方行之后加 `session-auto-resume` 的 config 覆盖（`policy: resume`、`unsettledPolicy: resume`）。这是仓库外改动，需用户明确授权；本插件不改它。仅靠这一覆盖只能消掉 `awaiting-decision`，当前 run 与历史报告仍要由本插件（或用户手动关掉报告）清理。
- 官方公开 API / 语义（服务名、`watch`、`decide` 三类语义、view 字段与状态字面量、空 view 返回 `null`）由 `contract.json` 的 9 条检查钉住。上游改了而没跑 `check:css` 时，handler 可能静默失效；此时 card-off 仍藏得住卡片，但待处理通知会重新堆积。
- 官方 `decide` 的存储写失败由上游内部处理（内存中的 view 已清，重启后旧报告可能再出现，本插件会再次清）。
- 失败的续跑报告会被 `dismiss` 掉，失败原因不会留在卡片上；要排查请看 Host 日志。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主入口：`ctx.inject(['sessionAutoResume'])` 等官方服务，在 `ctx.effect` 里启动 / 卸载 handler |
| `src/handler.ts` | 宿主处理器：`planDecision`、跟随 `watch`、一次性 `decide`、防重复、失败退避重试与 dispose |
| `contract.json` | 官方公开 API 与处理语义的 9 条构建后契约 |
| `cordis.patch.yml` | 挂载本插件（纯 Host，无客户端半部） |
| `test/handler.test.mjs` | 三类通知的处理、queued / resuming 不动、重复帧幂等、失败退避重试、watch 重开、dispose，以及按官方公开语义把整份 view 清空 |
| `test/plugin-shape.test.mjs` | 纯 Host、不依赖 card-off、`ctx.inject(['sessionAutoResume'])`、effect 卸载中止、描述长度 |
| `test/cordis-integration.test.mjs` | 真实 Cordis `Context`：服务缺席不启动、`provide` 后启动 watch、fiber 卸载中止 watch |

## 验证

```sh
pnpm --filter dsh-auto-handle-resume-notices typecheck
pnpm --filter dsh-auto-handle-resume-notices test
pnpm --filter dsh-auto-handle-resume-notices check:css
pnpm --filter dsh-auto-handle-resume-notices check
```

- 纯 Host、没有客户端产物，所以没有 `build` 脚本；`index.ts` 由 Node Type Stripping 直接加载。
- `test` 实际跑 3 个文件（见 `test/run-all.mjs`）。`handler.test.mjs` 的最后一组用只实现官方 watch / decide 公开语义的假服务，验证整份 view 的 `items` 与 `earlierRuns` 最终都为空；该测试只 import 本包 handler，不加载 card-off（`plugin-shape.test.mjs` 另外断言本包不依赖 card-off，`cordis-integration.test.mjs` 只用本插件）。`check:css` 9/9 通过时，官方锚点都还在。
- 手工：重启 dsh web（见 [dsh-restart-without-approval](dsh-restart-without-approval.md)），Host 日志应出现 `dsh-auto-handle-resume-notices: handled recovery notifications (resume N, dismiss M, acknowledge K)`；右上角不出现恢复卡片；被中断的会话仍收到「收到执行请求」的继续消息。停用 `dsh-hide-auto-resume-card` 后日志应继续出现、view 仍被清空。

## 进一步探索

- [插件需求族与作用边界](plugin-scope.md)
- [dsh-hide-auto-resume-card：隐藏续跑卡片](dsh-hide-auto-resume-card.md)
- [插件挂载、卸载与生效](plugin-mounting.md)
- [dsh-restart-without-approval](dsh-restart-without-approval.md) —— 重启 dsh web 的免授权入口。
