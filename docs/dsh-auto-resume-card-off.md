# dsh-auto-resume-card-off：关闭续跑恢复卡片

> **概述**：官方「会话续跑」（`@deepseek-ai/dsh-session-auto-resume`）在被中断的会话上照常继续，但窗口右上角那张恢复卡片不再渲染——既不会列出一串待决定的会话，也不会在恢复后显示进度 / 报告。代价是这张卡片上的按钮一起消失，所以要让所有可续跑的会话默认续跑（见下面的前提）。

-----

## 做法

| 层 | 做法 |
|---|---|
| 宿主半部 | 空实现；续跑策略写在**本包的 `cordis.patch.yml`** 里，随 bundle 合入，安装即生效 |
| 浏览器半部 | 在 `shell.overlay` 里以 `id: session-auto-resume.card`、`priority: -1` 注册一个渲染 `null` 的条目 |

`shell.overlay` 是 list slot：同一个 `id` 的条目属于同一单元格，**按 priority 升序只渲染最低的那条**，不同 priority 的注册共存（同 priority 才报冲突）。上游用默认 `priority: 0` 注册卡片，本插件用 `-1` 抢在它前面，卡片组件就永远不渲染；上游那条注册仍然存在，只是不参与渲染。上游的 view 流、`decide` 调用与卸载清理都不受影响。

## 续跑策略：跟着安装生效，不写 profile patch

卡片是 `policy` / `unsettledPolicy` 里 `ask` 状态唯一的处理入口。卡片不渲染以后，`ask` 出来的会话会一直挂着没人决定，所以两个策略必须是 `resume`（默认值里 `policy` 已是 `resume`，`unsettledPolicy` 默认是 `ask`）。

本包的 `cordis.patch.yml` 因此带两条 patch：一条 `insert` 挂自己，一条按 id 覆盖 `session-auto-resume` 这一行的 `config`：

```yaml
- id: session-auto-resume
  name: '@deepseek-ai/dsh-session-auto-resume'
  config:
    policy: resume
    unsettledPolicy: resume
```

组合顺序是「各 bundle 的 patch → profile patch」，所以这行在装好这个 bundle 时就已生效，**不需要再手工改一次 profile patch**；反过来，你在 profile patch 里自己写的值排在更后面，仍然优先（想改回 `ask` 就直接在 profile patch 里写，或者关掉本插件）。卸载本 bundle 时这条覆盖一起消失。

没有在运行时用 `configEditor` 去写这份配置：那样会触发 Loader 按新配置重建上游插件，赶上它正在恢复会话时会**取消这次恢复**（表现就是「重启了，但会话没有自动续跑」）。放在 patch 层是组合期的事，启动期间没有改配置的动作。

## 边界

- 只影响浏览器：会话标记、恢复队列、继续消息、存储里的报告都还是上游那套，`runs` 表照样积累（只是没人看）。
- 上游若把卡片 id 改名，或把 priority 压到 `-1` 以下，遮蔽即失效；升级 DSH 后用它自己的插件页复核一次。
- 卡片消失等于放弃「人工否决恢复」这个入口，要中止反复崩溃触发的续跑循环，只能关掉本插件或把策略设回 `ask` / `off`。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/client.ts` | 浏览器入口：在 `shell.overlay` 注册 `session-auto-resume.card` 的空占位（priority `-1`） |
| `index.ts` | 宿主入口：空实现 |
| `test/artifact-client.test.mjs` | 载入 `lib/client.js`，断言单元格 id、priority 与空渲染 |

## 验证

- `pnpm --filter dsh-auto-resume-card-off build && node test/run-all.mjs`
- 插件页的 slot 检查器里，`shell.overlay` 的 `session-auto-resume.card` 单元格应出现两条注册，渲染的是 priority `-1` 的那条。
- 手工：重启 dsh web 后右上角不再出现卡片；被中断的会话仍收到「收到执行请求」的继续消息。

## 进一步探索

- [插件需求族与作用边界](plugin-scope.md)
- [dsh-restart](dsh-restart.md) —— 重启 dsh web 的免授权入口。
