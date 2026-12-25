# dsh-hide-auto-resume-card：隐藏续跑卡片

> **概述**：本插件是纯 shadow 兜底：在 `shell.overlay` 用 priority -1 占住官方「会话续跑」的恢复卡片并渲染空。恢复通知的主动处理（待决定 → resume、当前 run 已落定 → dismiss、`earlierRuns` → acknowledge）由独立插件 `dsh-auto-handle-resume-notices` 完成：官方 view 清空后卡片自然不渲染，本包只在处理器不可用或失败时做视觉兜底。本包 `cordis.patch.yml` 同时把官方 `session-auto-resume` 的 `policy` / `unsettledPolicy` 覆盖成 `resume`。代价是卡片上的按钮入口一起消失；要人工否决恢复，停用 `dsh-auto-handle-resume-notices` 与本包后在官方卡片上操作，或把两个策略设成 `off`。

-----

## 做法

| 层 | 做法 |
|---|---|
| 宿主半部 | 空实现（`index.ts` 只导出 `name` 与空的 `apply`） |
| 浏览器半部 | 在 `shell.overlay` 里以 `id: session-auto-resume.card`、`priority: -1` 注册一个渲染 `null` 的条目（兜底） |
| 续跑策略 | 本包 `cordis.patch.yml` 按 id 覆盖官方 `session-auto-resume` 行的 `config`：`policy: resume`、`unsettledPolicy: resume` |

## 与 dsh-auto-handle-resume-notices 的分工

- `dsh-auto-handle-resume-notices` 是主动处理的主路径：Host 半部跟随官方 `sessionAutoResume` 服务，把 `awaiting-decision` → resume、当前 run 已落定 → dismiss、`earlierRuns` → acknowledge；官方 view 清空后 `RecoveryCard` 自然返回 `null`。它不依赖本包的模块或服务，**停用本包照常处理**。
- 本包只做视觉兜底：处理器不可用或失败时，`-1` 空占位仍盖住卡片。
- 只启用本包（没有 handler）时卡片看不到，但官方 view 与 `runs` 表照样积累报告；用户在 profile 把策略改回 `ask` 时产生的 `awaiting-decision` 也没人决定。只启用 handler 不启用本包时 view 被清空，页面没有内容可渲染，但没有视觉兜底。两包一起启用是推荐配置。
- 两个包互不 import、可分别开关。

## 遮蔽机制

`shell.overlay` 是 list slot：同一个 `id` 的条目属于同一单元格，**按 priority 升序只渲染最低的那条**，不同 priority 的注册共存（同 priority 才报冲突）。上游用默认 `priority: 0` 注册卡片，本插件用 `-1` 抢在它前面，卡片组件就永远不渲染；上游那条注册仍然存在，只是不参与渲染。上游的 view 流、`decide` 调用与卸载清理都不受影响。

上游改卡片 id、把 priority 压到 `-1` 以下，或改 `shell.overlay` / list slot 的规则，这条遮蔽即失效。`css-contract.json` 逐条钉住 7 条遮蔽事实。

## 续跑策略：跟着安装生效，不写 profile patch

`policy` / `unsettledPolicy` 里 `ask` 出来的会话会进入 `awaiting-decision`。本包的 `cordis.patch.yml` 因此除挂自己的 `insert` 行外，还按 id 覆盖官方 `session-auto-resume` 行的 `config`：

```yaml
- id: session-auto-resume
  name: '@deepseek-ai/dsh-session-auto-resume'
  config:
    policy: resume
    unsettledPolicy: resume
```

组合顺序是「各 bundle 的 patch → profile patch」，所以这行在装好这个 bundle 时生效，不需要手工改 profile patch；用户在 profile patch 里写的值在更后面一层，仍然优先（想改回 `ask`，就在 profile patch 里写）。卸载本 bundle 时这条覆盖一起消失。即使覆盖不在（比如用户在 profile patch 里设了 `ask`），只要 `dsh-auto-handle-resume-notices` 在跑，`awaiting-decision` 也会被它 resume 掉。

没有在运行时用 `configEditor` 去写这份配置：那样会触发 Loader 按新配置重建上游插件，赶上它正在恢复会话时会取消这次恢复。放在 patch 层是组合期的事，启动期间没有改配置的动作。

## 可靠性边界

- 本包的遮蔽与策略覆盖都在本 bundle 里：停用本插件时两者一起消失。`dsh-auto-handle-resume-notices` 仍启用时它照常清空 view；它也停用时，官方默认值（`policy: resume`、`unsettledPolicy: ask`）可能重新产生 `awaiting-decision` 并显示卡片。保持 `dsh-auto-handle-resume-notices` 启用是「不留待处理」的主保障。
- 若要在本包不可用时也不出现 `awaiting-decision`，可在 profile 自己的 `cordis.patch.yml`（`~/.dsh/profiles/<profile>/cordis.patch.yml`）里，在官方行之后加同样的 `session-auto-resume` config 覆盖（`policy: resume`、`unsettledPolicy: resume`）。这是仓库外改动，需用户明确授权；本包不改它。仅靠 profile 级覆盖只能消掉 `awaiting-decision`，当前 run 与历史报告仍要由 handler（或手动关掉报告）清理。
- 遮蔽失效（如上游改了卡片 id）但 handler 正常时，view 已空，卡片仍自然不渲染；handler 失效但遮蔽正常时，卡片被藏住而待处理通知照样积累（重试仍在退避中）。`css-contract.json` 的遮蔽检查与 `dsh-auto-handle-resume-notices` 的 `contract.json` 分别在升级检查时先报出这两侧的上游变化。

## 边界

- 只影响浏览器渲染与官方策略覆盖：会话标记、恢复队列、继续消息、`runs` 表仍归上游。handler 启用时 `runs` 的当前 run 落定项被 dismiss、历史报告被 acknowledge 清空；handler 停用时不清理，`runs` 照样积累。
- 卡片被遮蔽（兜底）或 view 已空时，卡片上的人工入口（单独勾选续跑 / 否决恢复 / 手动关闭报告）都不存在。要人工选择，停用 `dsh-auto-handle-resume-notices` 与本包后在官方卡片上操作，或在 profile patch 把 `policy` 与 `unsettledPolicy` 都设成 `off`（直接遗忘标记、不续跑）。
- 本包只提供遮蔽与策略覆盖，不清理任何通知；通知是否待处理由 `dsh-auto-handle-resume-notices` 的 `decide` 决定。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主入口：空实现（只导出 `name` 与空 `apply`） |
| `src/client.ts` | 浏览器入口：`shell.overlay` 的 `session-auto-resume.card` 空占位（priority `-1`） |
| `cordis.patch.yml` | 挂载本插件 + 把官方 `session-auto-resume` 的 config 覆盖为 `resume` / `resume` |
| `css-contract.json` | 遮蔽依赖的 7 条官方事实 |
| `test/artifact-client.test.mjs` | 载入 `lib/client.js`，断言遮蔽仍注册、priority 与空渲染 |

## 验证

```sh
pnpm --filter dsh-hide-auto-resume-card typecheck
pnpm --filter dsh-hide-auto-resume-card build
pnpm --filter dsh-hide-auto-resume-card test
pnpm --filter dsh-hide-auto-resume-card check:css
pnpm --filter dsh-hide-auto-resume-card check
```

- `test` 只有 `artifact-client.test.mjs`：断言 `shell.overlay` 的 `session-auto-resume.card` 仍由 priority `-1` 的空组件占住。`check:css` 7/7 通过时，遮蔽依赖的官方锚点都还在。主动处理的通知测试在 `dsh-auto-handle-resume-notices`。
- 手工：重启 dsh web（见 [dsh-restart-without-approval](dsh-restart-without-approval.md)）后右上角不出现恢复卡片；被中断的会话仍收到「收到执行请求」的继续消息。停用 `dsh-auto-handle-resume-notices` 后卡片仍被本包藏住，但官方 view 与 `runs` 表会开始积累（重新启用 handler 会清掉）。

## 进一步探索

- [dsh-auto-handle-resume-notices：自动处理续跑通知](dsh-auto-handle-resume-notices.md)
- [插件需求族与作用边界](plugin-scope.md)
- [dsh-restart-without-approval](dsh-restart-without-approval.md) —— 重启 dsh web 的免授权入口。
