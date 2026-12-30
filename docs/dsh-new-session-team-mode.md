# dsh-new-session-team-mode

在空白新会话行的「新建工作树」右侧加一个「团队协作」开关，并让这个开关**跨会话持久**；
同时在团队模式开启时注入一段要求 Lead 只调度、成员执行实际任务的提示词：

- 浏览器半部只做控件：状态读会话的 `agentTeam` 投影，写入走
  `remote.agentTeams.setEnabled(sessionId, enabled)`；
- 宿主半部做默认值与提示词：把每次模式写入记成新会话的默认值并同步上游
  `agent-team.defaultEnabled`，在下一个新会话上补写开启；只在当前会话的团队模式
  （`agentTeams.isEnabled(agent)`）开启时注入 `agent-team-hero-toggle:team-role` 提示词区段，
  关闭时区段文本为空，不进入系统提示词。

**不遮掉**模型菜单里原有的「启用智能体团队协作」行（方案 A2）—— 首轮前用这个快捷开关，
会话开始后仍可回到模型菜单修改（含上游的停用确认弹窗）。上游包一行未改，从 profile
移除本插件即恢复开关外观；已同步的上游默认值需自行清理（见「作用范围与边界」）。

> 同一组开关也出现在 `dsh-quick-command-palette` 的 `⌘⌥U` 菜单里，排在模型行之后（「新建工作树」+「团队协作」），
> 便于纯键盘操作；两边写的是同一份会话投影与同一个 `agentTeams/setEnabled`，因此也都算
> 「最新选择」，同样会更新新会话的默认值。

-----

## 它加的是什么

| | 行为 |
|---|---|
| 位置 | 槽位 `conversation.hero.options`，`id: agent-team.hero`，`order: 10`；worktree UI 的「新建工作树」在同一槽默认 `order: 0`，所以排到它右边 |
| 出现时机 | 只在 **hero（空白新会话）行**：`conversationPhase` 为 `blank` 且会话已打开。首轮开始（`turn/start`）后整行消失 |
| 外观 | 28px 高芯片：`role="switch"` 的按钮，左侧 28×16 轨道 + 圆点，右侧短标签「团队协作」；`aria-label` / `title` 用全称与说明 |
| 状态 | `useProjection('agentTeam').enabled`，不做乐观更新；点击后只加 pending 锁，等投影追上 |
| 写入 | 注册项 `inject(sessionId)` 交出的 `setEnabled`，最终调 `remote.agentTeams.setEnabled` |
| 默认值 | 每次写入同时成为**新会话的默认值**（宿主半部，见下一节），并把上游 `agent-team.defaultEnabled` 同步为同一值；开关本身的即时行为不变 |
| 团队模式提示词 | 是否注入只看当前会话的团队协作状态（`agentTeams.isEnabled(agent)`，即 hero 开关、`⌘⌥U` 菜单与模型菜单共用的同一份 `team/mode`）：开启时注入 `agent-team-hero-toggle:team-role` 区段（排在 `TEAM_POLICY` 后一位，顺序 601），要求组建团队执行任务、Team Lead 只负责调度、实际任务由其他团队成员完成；关闭时区段文本为空、不进入系统提示词（此前已注入的由上游追加失效说明），仅「新会话默认值」为开启不会让当前会话注入；根与所有成员看到同一段，子代理按根会话的模式判定，读不到模式（没有 `agentTeams`、独立恢复的子代理）时同样不注入 |
| 隐藏条件 | 子代理会话（血缘或会话目录 `origin === 'subagent'` 任一成立）、`agentTeam` 投影缺席、`remote:agentTeams` 链路缺席（整项不注册） |
| 手机端 | 宽度 ≤767px（与上游窄标题栏、左栏抽屉同一档）时整颗芯片 `display: none`：这一行在手机上本来就窄，28px 芯片会把工作区名挤掉；桌面与平板（≥768）保持原样。只隐藏显示，组件照常挂载，写默认值的宿主半部不受影响。同一断点下「新建工作树」芯片由 `dsh-lock-layout` 隐藏，开始页这一行只剩工作区名 |
| 失败反馈 | 开关旁出现红色 `!`，`title` 变成 `mode.failed` 同款文案，Console 打一次 `[dsh-new-session-team-mode]` 告警；勾选态保持在投影值上，不假装成功 |

三个决定行为的事实：

1. **开团队协作写的是 `team/mode` 事件，不是 `turn/start`**。会话列表元数据里的 `blank`
   只在 `turn/start` 时翻假，所以点完开关，hero 行和开关都不会消失。
2. **hero 行天然是「开跑前」的入口**。首轮开始后要改团队设置，仍走模型菜单里的旧行；
   A2 保留它，也保留了「停用前确认」这条上游流程。
3. **持久默认值仍以 `team/mode` 事件为唯一入口**。它跟随 `team/mode` 事件；写入 profile 时
   同时改本插件与上游 `agent-team.defaultEnabled` 两处配置，而新会话只在本插件 `agent/created`
   时补写，所以会话日志仍是模式选择的唯一真源。

-----

## 默认值：开一次，新会话沿用

开关一次就把当前选择记为**新会话的默认值**，直到再次把它关掉。规则都落在宿主半部
（`index.ts`），没有新的会话事件类型、也没有新的 remote 端点：

| | 规则 |
|---|---|
| 记住选择 | 监听全局 `session/event`：任何根会话写入 `team/mode`（hero 开关、`⌘⌥U` 菜单、模型菜单旧行）就把同一个值写进本插件的 `defaultEnabled` 配置 |
| 新会话沿用 | 监听 `agent/created`：`startup`（新建）与「恢复后仍空白」的会话，在默认值为真、会话自己还没开启时补一条 `team/mode: true` |
| 保存方式 | 配置字段标了 `volatile()`，写回走 `configEditor`（改 profile patch），运行中的实例直接读到新值，**不重挂插件、不动浏览器半部** |
| 同步上游 | 保存自身配置后，从 `configEditor.entries()` 里按 `options.id === 'agent-team'` 或 `options.name === '@deepseek-ai/dsh-agent-team'` 找到上游行，把 `defaultEnabled` 改成同一个值并保留 `maxTasks` 等其它字段；`defaultEnabled` 已是同一值跳过，行不存在静默跳过，失败只记日志 |
| 不改写历史 | 恢复有对话历史的会话、`clear`（清空上下文）、`compact`（压缩）都不在范围；当前会话的显式选择永远先生效，默认值只管还没开始对话的会话 |
| 空白会话上的旧开关 | 空白阶段被显式关过的会话，恢复时若默认值仍为开启，会按默认值重新开启：规则是「最新选择即默认」，不是「每个会话各记一份」 |
| 子代理 | 不补写（Host 端本来也会以 `TEAM_LEAD_REQUIRED` 拒绝） |
| 失败 | 保存失败 / 上游同步失败 / 补写失败都只记 `[dsh-new-session-team-mode]` 日志（相同上游失败按原因去重）：前者不该挡住开关本身，后者更不该让会话创建失败 |
| 没有 `configEditor` 的 profile | 只在第一次写入时提醒一次，开关仍按会话生效，只是默认值不跨重启保留 |

为什么是「跟随事件」而不是让开关直接写配置：两个入口（hero、`⌘⌥U`）和上游模型菜单写的是
同一个 `agentTeams.setEnabled`，跟随事件只维护一处；代价是任何代码写入 `team/mode` 都会更新
默认值，这与「最新选择即默认」的语义一致。

上游 0.4.1 的 `dsh-agent-team` 也已内置 `agent-team.defaultEnabled`：模型菜单会直接写它，
它自己也会在新建根会话时按它自动开启。两处默认值必须同值，否则用模型菜单开启、再用 hero
或 `⌘⌥U` 关闭时，只关掉本插件配置，上游仍会在下个新会话把团队协作打开；所以本插件在保存
自身配置时把上游字段一起同步（跳过相同值、容忍上游行缺失与保存失败）。

提示词注入与默认值互不代劳：`defaultEnabled` 只决定新会话是否自动补写 `team/mode: true`；
当前会话是否注入分工提示词只看该会话树此刻的团队模式，关闭时区段文本为空。

-----

## 为什么是这个方案

| 方案 | 结论 |
|---|---|
| 只改 CSS 把开关挪过去 | 不可行：两个控件在不同渲染子树里（hero 行 vs 模型弹出层），CSS 不能跨子树移动 DOM |
| 改 DSH 上游 `ui-agent-team` 包 | 最干净，但改的是 npm 产物，升级即丢失；长期应提上游 PR |
| **新增客户端插件（本实现）** | 不改上游包，可从 profile 卸载；同步过的上游默认值需自行清理 |
| 真移动（再遮蔽菜单旧行） | 更贴近「移动」字面，但首轮后就不能再改设置；本次按用户选择走 A2，不做遮蔽 |
| 持久默认值挂在客户端（localStorage / 每次新会话补写） | 只覆盖打开过的浏览器，且每次打开新会话都要补写一遍；宿主半部在会话创建那一刻补写，CLI / 其它客户端创建的会话同样生效 |
| 只依赖上游 `agent-team.defaultEnabled`（0.4.1 起） | 上游只在新建根会话（`startup`）时按默认值开启，不覆盖「恢复后仍空白」的会话；本插件保留自己的默认值覆盖这条路径，并把同一值同步给上游，避免模型菜单与 hero / `⌘⌥U` 两套入口分叉 |

-----

## 实现文件

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-new-session-team-mode/src/client.ts) | 浏览器入口：注册字典、挂样式、等 `remote:agentTeams`、注册 hero 槽 |
| [`src/component.tsx`](../dsh-new-session-team-mode/src/component.tsx) | `role="switch"` 芯片组件；读投影、pending 锁、失败标记 |
| [`src/registration.ts`](../dsh-new-session-team-mode/src/registration.ts) | 槽键 / 注册 id / `order` 与注册选项（纯模块，测试可直接 import） |
| [`src/logic.ts`](../dsh-new-session-team-mode/src/logic.ts) | 可见性、失败文案、异常收敛 |
| [`src/team-default.ts`](../dsh-new-session-team-mode/src/team-default.ts) | 宿主半部的纯逻辑：哪些会话该按默认值补写、`team/mode` 事件识别（测试可直接 import） |
| [`src/team-prompt.ts`](../dsh-new-session-team-mode/src/team-prompt.ts) | 团队模式提示词的区段名与正文常量 |
| [`src/styles.ts`](../dsh-new-session-team-mode/src/styles.ts) | 插件前缀的芯片样式（挂一张 `<style>`，不依赖上游 primitives） |
| [`src/locales.ts`](../dsh-new-session-team-mode/src/locales.ts) | 本插件字典（zh / en） |
| [`index.ts`](../dsh-new-session-team-mode/index.ts) | 宿主半部：`defaultEnabled` 配置、跟随 `team/mode` 保存、同步上游 `agent-team.defaultEnabled`、在 `agent/created` 上补写、注册 `agent-team-hero-toggle:team-role` 提示词区段 |
| [`test/default.test.mjs`](../dsh-new-session-team-mode/test/default.test.mjs) | 宿主半部：判定矩阵、事件识别、保存与补写的装配、上游同步（开启 / 关闭 / 按包名匹配 / 行缺失 / 值相同跳过 / 失败只告警 / 重复失败去重），以及提示词注入条件（开启 / 关闭 / 动态切换 / 子代理跟随根 / 服务缺席 / 抛错，假 Context） |
| [`check-css.mjs`](../scripts/check-css.mjs) + [`css-contract.json`](../dsh-new-session-team-mode/css-contract.json) | 上游槽位 / 注册 / 投影 / 端点 / 令牌的静态契约 |

`dsh.client.platform = web`、`immediately: true`：页面加载即挂，不等某个页面打开。宿主半部
的 `dsh.bundle.patch` 把同一行挂进 Host，两条半部互相独立：没有团队服务的部署里宿主半部
静默不做事，浏览器半部本来就不会注册开关。

-----

## 作用范围与边界

| | 结果 |
|---|---|
| 空白新会话行 | 工作树右侧出现「团队协作」开关，勾选即写入当前会话；刷新后按投影恢复 |
| 开启一次之后 | 之后新建的会话（以及恢复后仍空白的会话）自动带上团队协作，本插件与上游 `agent-team.defaultEnabled` 同步为 `true`，宿主的补写发生在首个回合之前 |
| 关闭一次之后 | 本插件的默认值与上游 `agent-team.defaultEnabled` 一起关掉，之后的新会话恢复为默认关闭 |
| 上游同步 | 每次保存本插件默认值时，profile 里 `agent-team` 行的 `defaultEnabled` 同步为同一值，`maxTasks` 等其它字段保留；值已相同不写文件，行不存在静默跳过，编辑失败只记日志，开关仍按会话生效 |
| 已有会话 | 不改写：它们各自记着的模式选择照旧；下次刷新只是按投影显示 |
| 首轮开始后的会话 | hero 行消失，开关不可见；模型菜单里的旧行仍可改（A2），改动同样成为新默认 |
| 子代理会话 | 不渲染、不补写（Host 端也会以 `TEAM_LEAD_REQUIRED` 拒绝子代理写入） |
| 未挂团队服务的部署 | `remote:agentTeams` 等不到，开关整项不注册；宿主半部读不到 `agentTeams` 时静默跳过，不报错 |
| 团队模式提示词 | 只在当前会话团队模式开启时注入；关闭时区段文本为空不注入，即使 `defaultEnabled` 为真也一样 |
| 投影尚未加载 | 不渲染，投影到达后自动出现 |
| 停用团队协作 | 直接写入，不弹确认：hero 阶段正常没有 `modelSelection.lastUsed`，上游确认条件不成立；极端情况下（已有 lastUsed 但仍处于 blank）会跳过确认，这是已知边界 |
| 窄窗口 | 可见标签用短文案「团队协作」，全称在 `aria-label` 与 `title`；若仍挤压左侧控件，行本身是上游布局，本插件不改 |
| 语言 | 注册 zh / en；其余语言由 locale 服务的回退链处理 |
| 卸载插件 | 注册项与样式随 fiber 回收；模型菜单旧行从未改动；已经写进 profile 的本插件 `defaultEnabled` 与同步过的上游 `agent-team.defaultEnabled` 都留在文中。若上游值为 `true`，卸载后新会话仍会被上游自动开启，需要连 `agent-team` 行的 `defaultEnabled` 一起删掉或改为 `false` |

与模型菜单旧行的差别（有意保留）：旧行在写入失败时用菜单自带 toast 报错；本开关没有菜单
上下文，用红色 `!` + `title` + Console 告警替代，不引入新的全局浮层。

-----

## 怎么确认它真的生效

装载后开发者工具 Console：

```js
// 空白新会话页：开关在不在、状态对不对
const el = document.querySelector('[role="switch"][aria-label="启用智能体团队协作"]')
el?.getAttribute('aria-checked')      // "false" / "true"
el?.textContent                       // 含「团队协作」
el?.title                             // 说明文案（失败时是失败原因）

// 样式表是否挂上
document.querySelector('style[data-plugin-css="dsh-new-session-team-mode/hero-toggle.css"]') !== null

// 旧行仍然存在（A2）
// 打开模型菜单，菜单里仍有「启用智能体团队协作」这一行
```

宿主侧看两处：

```bash
# 1) 默认值是否写进 profile（首次开关后出现；值为最近一次选择）
grep -A3 'id: dsh-new-session-team-mode' ~/.dsh/profiles/web/cordis.patch.yml

# 1b) 上游默认值是否同步（应与上一条是同一个值；没写过默认关闭）
grep -A4 'id: agent-team' ~/.dsh/profiles/web/cordis.patch.yml

# 2) 新会话是否在第一个回合前补写：解压该会话的日志，按 seq 看 team/mode 是否早于 turn/start
zstd -dc ~/.dsh/sessions/<目录>/<会话>/session.v4.jsonl.zstd | grep -n 'team/mode'
```

- 页面没有开关、Console 也没有本插件告警 → 先看 `__DSH_BOOT__` 里有没有
  `dsh-new-session-team-mode`，没有就是没装进 profile（或页面在插件装载前就已打开、没收到图更新）。
- 开关出现但点击无反应 → 看 Console 是否有 `[dsh-new-session-team-mode] 保存团队协作设置失败`，
  以及 Host 侧 `agentTeams/setEnabled` 是否可达。
- 开关能点、但新会话没有自动开启 → 看 Host 日志里有没有 `[dsh-new-session-team-mode]` 告警
  （保存、上游同步或补写失败），以及 profile patch 里 `defaultEnabled` 是否为 `true`。
- 开关关闭后新会话仍自动开启 → 检查 profile 里 `agent-team.defaultEnabled` 是否与本插件
  一致；Host 日志出现 `[dsh-new-session-team-mode] 同步上游 agent-team.defaultEnabled 失败`
  说明上游配置没有写成。
- 首轮后开关消失是预期行为，不是 bug；去模型菜单改。

-----

## 构建、测试与挂载

```bash
# 仓库根：新包记进 workspace / lockfile
pnpm install

# 构建浏览器半部（tsdown → lib/client.js）并跑全部校验
pnpm --filter dsh-new-session-team-mode build
pnpm --filter dsh-new-session-team-mode test
pnpm --filter dsh-new-session-team-mode typecheck
pnpm --filter dsh-new-session-team-mode check:css

# 挂进 web profile（路径按当前 checkout 调整）
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-new-session-team-mode
```

挂载后不需要重启 `dsh web` 或刷新页面：HMR 会重组合，已打开的页面随客户端图加载本插件。
客户端半部改动后要重新 `build`（产物 mtime 轮询会让页面换掉这一行）。宿主半部的源码改动
**不会自己热替换**：HMR 默认不监视模块源码，它在下一次重组合时生效（改一下 profile 的
`cordis.patch.yml`，或在「设置 → 插件」里对任意条目做一次管理操作）。从 profile 移除本包
同样实时恢复原状（注册项与样式随 fiber 回收），但已经保存的本插件 `defaultEnabled` 与同步过的
上游 `agent-team.defaultEnabled` 要自己清理（见「作用范围与边界」）。
详见[插件挂载、卸载与生效](plugin-mounting.md)。

> 在 `.agents/worktrees/*` 会话里预览时，`dsh plugin add` 会把这个临时 worktree 路径写进
> profile；合并回主 checkout 后应 `remove` 再按主仓库路径 `add` 一次，避免 worktree 删除后
> profile 指向失效路径。

-----

## 上游契约与校验

[`check-css.mjs`](../scripts/check-css.mjs) 按 [`css-contract.json`](../dsh-new-session-team-mode/css-contract.json)
对 DSH 安装产物逐条 grep，`pnpm check:css` 触发（不挂在 `pnpm build` 上）。校验 15 条：

- `conversation.hero.options` 仍被新会话行渲染（`dsh-client-ui-conversation/lib`）；
- worktree UI 仍以 `id: worktree-ui.option` 注册在同一槽（`dsh-client-ui-worktree/lib`）；
- `agentTeam` 投影键与 `agentTeams/setEnabled` 端点仍在（`dsh-agent-team/lib`）；
- 芯片样式消费的 11 个 `--dsw-*` 令牌仍在（`dsh-client-ui-theme/lib`）。

宿主半部依赖的上游面由类型检查与 `test/default.test.mjs` 守住：`agent/created` 的
`source`（`startup` / `resume`）、`team/mode` 事件负载、`agentTeams.isEnabled/setEnabled`、
提示词区段 `text` 回调拿到的 `AssembleContext.agent`、`ctx.fiber.entry`、`configEditor.edit` 与
`configEditor.entries()`、`agent-team` 行的 `options.id` / `options.name` / `defaultEnabled` 字段。
任一改名都会在 `pnpm typecheck` 或测试装配里显式失败；
运行时找不到槽/链路时本插件静默不装，不冒泡异常。
