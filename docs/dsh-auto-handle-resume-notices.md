# dsh-auto-handle-resume-notices：自动处理续跑通知并隐藏恢复卡片

> **概述**：官方「会话续跑」（`@deepseek-ai/dsh-session-auto-resume`）把待决定的会话、当前 run 的续跑进度和未关闭的历史报告放进 `SessionAutoResumeView`，由恢复卡片展示。本插件是 Host + Client 混合插件，三层一起工作：宿主半部跟随官方公开的 `sessionAutoResume` 服务逐帧处理通知（待决定 → resume、当前 run 已落定 → dismiss、`earlierRuns` → acknowledge），官方 view 变空后卡片自然不渲染；浏览器半部在 `shell.overlay` 用 priority -1 占住 `session-auto-resume.card` 的单元格并渲染空，处理器不可用或失败时继续遮蔽卡片；本包 `cordis.patch.yml` 还把官方续跑策略覆盖为 `policy: resume` / `unsettledPolicy: resume`，安装即生效。代价是卡片上的按钮入口一起消失；要人工否决恢复，停用本插件后在官方卡片上操作，或在 profile patch 把两个策略设成 `off`。

-----

## 作用范围与边界

- 承载「恢复通知的主动处理 + 恢复卡片遮蔽 + 续跑策略覆盖」这一需求族：三者在同一个 bundle 里，装 / 停整包一起生效或消失。
- 不提供 UI / Remote 入口，不改上游产物，也不写 profile。
- 宿主半部只调用官方公开的 `watch(AbortSignal)` 与 `decide(SessionAutoResumeDecision)`，不读任何私有字段；浏览器半部只动 `shell.overlay` 的这一个单元格；Host 的标记、恢复队列与继续消息仍归上游。
- 顺序与兜底：宿主主动处理是主路径；浏览器遮蔽在处理器暂时失败或尚未就绪时兜底；策略覆盖在组合期消掉 `awaiting-decision` 的来源。三者都在本包内，升级时由 `contract.json` 的 16 条构建后契约分别盯着宿主 API / 语义与遮蔽依赖的槽位 / 机制。

## 做法

| 层 / 文件 | 做法 |
|---|---|
| 宿主入口 `index.ts` | `ctx.inject(['sessionAutoResume'], …)` 等官方服务；`scope.effect` 里启动 `watchAutoResume`，卸载时中止 |
| 宿主处理器 `src/handler.ts` | 跟随 `watch(signal)`，每帧算一次 `decide`；防重复、失败退避、dispose 清理 |
| 浏览器半部 `src/client.ts` | 在 `shell.overlay` 里以 `id: session-auto-resume.card`、`priority: -1` 注册一个渲染 `null` 的条目（兜底） |
| 续跑策略 `cordis.patch.yml` | 按 id 覆盖官方 `session-auto-resume` 行的 `config`：`policy: resume`、`unsettledPolicy: resume` |
| `devDependencies` | `@deepseek-ai/dsh-session-auto-resume` 仅用于 `import type`（官方 `SessionAutoResumeView` / `SessionAutoResumeDecision` 与 `Context.sessionAutoResume`），运行时由 Node Type Stripping 擦除；客户端类型来自 `@deepseek-ai/dsh-client-ui-*` 的 type-only import |

官方服务缺席（例如官方的「会话续跑」插件没开）时，`ctx.inject` 不触发回调，宿主半部保持无操作；没有该服务也就没有恢复卡片。

## 主动处理：每帧怎么处理通知

`src/handler.ts` 对 `watch` 流送来的每一帧 `SessionAutoResumeView` 做同一件事——把三类待处理内容算成一份 `SessionAutoResumeDecision`，只调一次 `decide`：

| view 里的来源 | 决定 | 官方效果 |
|---|---|---|
| `items` 里 `status === 'awaiting-decision'` | `resume` | 会话进入官方续跑队列，随后自动继续 |
| `items` 里 `status === 'resumed'` 或 `'failed'`（当前 run 已落定） | `dismiss` | 从本次 run 的报告里移除该会话（没有剩余落定项时官方删掉该 run 的报告） |
| `earlierRuns`（以前 Host run 未关闭的报告） | `acknowledge` | 删除那些历史报告（`runs` 表对应项） |
| `items` 里 `status === 'queued'` / `'resuming'` | 不放进任何列表 | 等官方推进到落定后的下一帧再处理 |
| 没有上述任一项（含 items 与 earlierRuns 都空的 view） | 不调 `decide` | — |

### 防重复、失败与卸载

- 同一份决定成功后，下一帧若还要求完全相同的三组 id（官方没接受，或别的监听者已发过同一决定），不重复发送；view 出现新的待处理内容时才发下一份。这避免了 `decide → publish → 同一帧` 的死循环。
- `decide` 抛错时记 warn 日志并按指数退避重试同一份决定：`retryBaseMs`（默认 1 s）起逐次翻倍，`retryMaxMs`（默认 30 s）封顶，直到成功或卸载。
- `watch` 流抛错或结束时记 warn 日志、同样按退避重开；每收到一帧把流的失败计数清零。
- effect 卸载时 `dispose()`：中止 `watch` 的 `AbortSignal`、清掉 decide 与重开的定时器、不再调 `decide`。`dispose` 幂等，`done` 在循环结束后 resolve。
- 每次成功处理记一条 info 日志（含 resume / dismiss / acknowledge 的数量），前缀 `dsh-auto-handle-resume-notices:`。

## 遮蔽机制

`shell.overlay` 是 list slot：同一个 `id` 的条目属于同一单元格，**按 priority 升序只渲染最低的那条**，不同 priority 的注册共存（同 priority 才报冲突）。上游用默认 `priority: 0` 注册卡片，本插件用 `-1` 抢在它前面，卡片组件就永远不渲染；上游那条注册仍然存在，只是不参与渲染。上游的 view 流、`decide` 调用与卸载清理都不受影响。

宿主处理器是主路径：官方 view 清空后，`RecoveryCard` 在 `items` 与 `earlierRuns` 都空时返回 `null`，卡片自然不渲染。遮蔽层只在处理器暂时失败或尚未就绪时兜底，仍不让卡片露出。

上游改卡片 id、把 priority 压到 `-1` 以下，或改 `shell.overlay` / list slot 的规则，这条遮蔽即失效；`contract.json` 逐条钉住 7 条遮蔽事实。

## 续跑策略：跟着安装生效，不写 profile patch

`policy` / `unsettledPolicy` 里 `ask` 出来的会话会进入 `awaiting-decision`。本包的 `cordis.patch.yml` 因此除挂自己的 `insert` 行外，还按 id 覆盖官方 `session-auto-resume` 行的 `config`：

```yaml
- id: session-auto-resume
  name: '@deepseek-ai/dsh-session-auto-resume'
  config:
    policy: resume
    unsettledPolicy: resume
```

组合顺序是「各 bundle 的 patch → profile patch」，所以这行在装好这个 bundle 时生效，不需要手工改 profile patch；用户在 profile patch 里写的值在更后面一层，仍然优先（想改回 `ask`，就在 profile patch 里写）。卸载本 bundle 时这条覆盖一起消失。即使覆盖不在（比如用户在 profile patch 里设了 `ask`），只要本插件在跑，宿主半部也会把 `awaiting-decision` resume 掉。

没有在运行时用 `configEditor` 去写这份配置：那样会触发 Loader 按新配置重建上游插件，赶上它正在恢复会话时会取消这次恢复。放在 patch 层是组合期的事，启动期间没有改配置的动作。

## 边界与可靠性

- 三层都在本 bundle 里：停用本插件时主动处理、遮蔽与策略覆盖一起消失，恢复卡片按官方默认策略显示，没人清理通知。当前 run 的 `resumed` / `failed` 报告与历史报告会留在 `runs` 表；官方默认值（`policy: resume`、`unsettledPolicy: ask`）可能重新产生 `awaiting-decision` 并显示卡片。
- 若要在本插件不可用时也不出现 `awaiting-decision`，可在 profile 自己的 `cordis.patch.yml`（`~/.dsh/profiles/<profile>/cordis.patch.yml`）里、官方行之后加同样的 `session-auto-resume` config 覆盖（`policy: resume`、`unsettledPolicy: resume`）。这是仓库外改动，需用户明确授权；本插件不改它。仅靠 profile 级覆盖只能消掉 `awaiting-decision`，当前 run 与历史报告仍要由宿主半部（或手动关掉报告）清理。
- 官方公开 API / 语义（服务名、`watch`、`decide` 三类语义、view 字段与状态字面量、空 view 返回 `null`）由 `contract.json` 的 9 条宿主检查钉住；上游改了而没跑 `check:css` 时，处理器可能静默失效。此时浏览器半部的 `-1` 空占位仍藏得住卡片，但待处理通知会重新堆积。
- 反向同理：遮蔽失效（如上游改了卡片 id）而处理器正常时，view 已空，卡片仍自然不渲染。两类检查都在 `contract.json` 的 16 条里，升级检查时先报出上游变化。
- 官方 `decide` 的存储写失败由上游内部处理（内存中的 view 已清，重启后旧报告可能再出现，本插件会再次清）。
- 失败的续跑报告会被 `dismiss` 掉，失败原因不会留在卡片上；要排查请看 Host 日志。
- 卡片被遮蔽（兜底）或 view 已空时，卡片上的人工入口（单独勾选续跑 / 否决恢复 / 手动关闭报告）都不存在。要人工选择，停用本插件后在官方卡片上操作，或在 profile patch 把 `policy` 与 `unsettledPolicy` 都设成 `off`（直接遗忘标记、不续跑）。
- 只影响浏览器渲染、Host 通知处理与官方策略覆盖：会话标记、恢复队列、继续消息、`runs` 表仍归上游。宿主半部启用时 `runs` 的当前 run 落定项被 dismiss、历史报告被 acknowledge 清空；停用时不清理，`runs` 照样积累。

## 启用

本插件必须挂载到 web profile 才会运行。在「设置 → 插件」里通过「添加插件」输入目录的绝对路径（安装后打开开关），或直接写 profile：

```bash
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-auto-handle-resume-notices
```

写入 profile 由用户 / 授权流程确认，插件自身不改 profile。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主入口：`ctx.inject(['sessionAutoResume'])` 等官方服务，在 `ctx.effect` 里启动 / 卸载 handler |
| `src/handler.ts` | 宿主处理器：`planDecision`、跟随 `watch`、一次性 `decide`、防重复、失败退避重试与 dispose |
| `src/client.ts` | 浏览器入口：`shell.overlay` 的 `session-auto-resume.card` 空占位（priority `-1`） |
| `cordis.patch.yml` | 挂载本插件 + 把官方 `session-auto-resume` 的 config 覆盖为 `resume` / `resume` |
| `contract.json` | 16 条构建后契约：宿主公开 API / 处理语义 / 空 view 返回 null（9 条）+ 遮蔽依赖的槽位与机制（7 条） |
| `test/artifact-client.test.mjs` | 载入 `lib/client.js`，断言模块 id / 导出 name 是包名，遮蔽仍注册、priority 与空渲染 |
| `test/handler.test.mjs` | 三类通知的处理、queued / resuming 不动、重复帧幂等、失败退避重试、watch 重开、dispose，以及按官方公开语义把整份 view 清空 |
| `test/plugin-shape.test.mjs` | 混合形态（`dsh.client`、`exports['./client']`、patch 挂载与策略覆盖、依赖 / import 白名单）、宿主 apply、effect 卸载中止、描述长度 |
| `test/cordis-integration.test.mjs` | 真实 Cordis `Context`：服务缺席不启动、`provide` 后启动 watch、fiber 卸载中止 watch |

## 验证

```sh
pnpm --filter dsh-auto-handle-resume-notices build
pnpm --filter dsh-auto-handle-resume-notices typecheck
pnpm --filter dsh-auto-handle-resume-notices test
pnpm --filter dsh-auto-handle-resume-notices check:css
pnpm --filter dsh-auto-handle-resume-notices check
```

- `build` 产出浏览器半部 `lib/client.js`（及 sourcemap）；宿主半部 `index.ts` 由 Node Type Stripping 直接加载，无需编译。
- `test` 实际跑 4 个文件（见 `test/run-all.mjs`）。`handler.test.mjs` 的最后一组用只实现官方 watch / decide 公开语义的假服务，验证整份 view 的 `items` 与 `earlierRuns` 最终都为空；`artifact-client.test.mjs` 载入构建后的 `lib/client.js` 验证遮蔽注册与空渲染；`plugin-shape.test.mjs` 断言混合形态与依赖 / import 白名单；`cordis-integration.test.mjs` 只用本插件验证真实 Cordis 装配。`check:css` 16/16 通过时，宿主与遮蔽依赖的官方锚点都还在。
- 手工：重启 dsh web（见 [dsh-restart-without-approval](dsh-restart-without-approval.md)），Host 日志应出现 `dsh-auto-handle-resume-notices: handled recovery notifications (resume N, dismiss M, acknowledge K)`；右上角不出现恢复卡片；被中断的会话仍收到「收到执行请求」的继续消息。停用本插件后卡片与策略覆盖一起消失，恢复卡片按官方默认策略显示。

## 进一步探索

- [插件需求族与作用边界](plugin-scope.md)
- [插件挂载、卸载与生效](plugin-mounting.md)
- [dsh-restart-without-approval](dsh-restart-without-approval.md) —— 重启 dsh web 的免授权入口。
