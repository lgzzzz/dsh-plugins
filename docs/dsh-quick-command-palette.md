# dsh-quick-command-palette

按 **`⌘⌥U`**（Windows / Linux 上是 `Ctrl+Alt+U`；逻辑组合 `primary+alt+U`，与仓库其它固定键一致）弹出**快捷命令面板**：顶部是作用于**当前主视图会话**的「新建工作树」与「团队协作」开关（工作区不是 Git 仓库时工作树那一行不显示），接着是**左侧栏的全部入口**（插件、自动化任务、代码评审、代理分流、DSH 局域网代理……跟着已装插件自动出现），下面才是**设置里维护的模型列表**。**菜单没有标题，顶部就是一行空的筛选输入**：打开后直接打字，中文与英文都按模糊匹配留下命中的行（详见[输入筛选](#输入筛选菜单顶部)）。`Enter` / 点击一行：入口行切到那个面板，模型行选中模型；模型公布了思考等级时浮层原地换成第二步，选一档后把当前会话切换到「模型 + 强度」。浮层与 [`dsh-workspace-session-switcher`](dsh-workspace-session-switcher.md) 同一套面板 —— 一屏 10 行、窗口连续滑动、滚轮一格一行、`←` / `→` 滑一整屏；列表循环，两端继续走会绕回另一端。退出浮层（`Esc` 关闭或确认成功）后焦点自动回到输入框，可以直接接着打字（**导航到入口不算**，见下）。设置页「快捷命令面板」从 Host 模型目录里按提供方浏览、添加，也能删除；列表保存在本插件的即时配置里，增删立刻反映到浮层。

-----

## 目录

- [它做什么](#它做什么)
- [安装与启用](#安装与启用)
- [实现要点](#实现要点)
- [验证](#验证)
- [边界](#边界)

-----

## 它做什么

### 输入筛选（菜单顶部）

- **菜单没有标题、输入框没有边框**：顶部直接是一行筛选输入，没有标题文字、没有占位提示、也没有边框或底色，字号与候选条目一致；里面只有你自己输入的内容（打开菜单时一定是空的，退格清空后也回到空输入）。
- **中英文都能匹配**：标题本身当然参与匹配（入口与快捷操作是中文名，模型名通常是英文）；英文还能命中行的副标题与稳定 key —— 入口行的副标题是面板 id（`plugins` / `proxy`……），模型行的副标题与 key 带 provider、模型 id 与强度。不做拼音转换：拼音要等输入法上屏后按中文匹配。大小写不敏感，全角空格按空白处理。
- **匹配是逐词 + 模糊的**：查询按空白切成若干词（中文通常只有一个词），每个词都要在某一行的某个字段里命中，这一行才留下。命中优先级是整词 > 前缀 > 子串 > **子序列**（字符按顺序出现、允许中间跳过），所以 `dsk` 也能找到 `DeepSeek Chat`。
- **角标也能搜**：行的角标同样参与匹配 —— 输入「入口」列出全部左侧栏入口，输入「操作」列出两个快捷开关，输入「模型」列出全部模型，「当前面板」只留下正在查看的那个面板。
- **过滤不改顺序**：仍是「快捷操作 → 左侧栏入口 → 模型」，不按相关度重排；选中行跳到第一条命中。输入框右侧的计数只报命中数（例如「1 个入口」），没有命中时显示「没有匹配」和一句清除提示。
- **`Esc` 先清筛选、再退出**：有查询词时按 `Esc` 只清空输入（菜单不关，底栏提示变成「Esc 清除筛选」）；没有查询词时才是退回上一步 / 关闭。组字过程中的 `Esc` 归输入法，不会误清筛选。
- **打开即聚焦，点完一行回来**：焦点一打开就在输入框里；点过某一行（例如切换了一个开关，菜单不关）之后焦点也会回到输入框，下一次按键仍然是在筛选。焦点万一被丢回页面（点面板留白），第一个可打印字符会先把它送回输入框。`Enter`、`↑` / `↓`、`←` / `→`、滚轮仍然归菜单。
- **换步骤 / 重开都会清空**：进入思考等级那一步、从第二步退回、关闭后重开都会清掉查询词 —— 上一屏的词是拿来找模型的，不该把思考等级过滤没。
- **第二步同样能筛选**：思考等级列表也走同一份规则，例如输入 `max` 只留下 Max。

### 快捷操作（`primary+alt+U` 菜单的顶部两行）

两行在「有会话 + 对应服务可用」时出现在菜单顶部（工作树额外要求当前目录是 Git 仓库），只用键盘就能完成：

- **新建工作树**：读当前会话 worktree UI 流（`remote.worktreeUi.follow`，与 hero 行勾选框同源）里的 `worktree.request` / `worktree.created`。没有请求时 `Enter` 调 worktree UI 的 `requestWorktree(sessionId, null, null)`（基分支 `from` = 当前 HEAD，分支名 `name` = 自动生成），再按一次 `Enter` 取消请求。和空白新会话行上的同名勾选框完全等价：**请求不会立刻创建工作树**，首条消息发送时才真正创建。已创建时再按 `Enter` 只给出提示、不重复请求。副标题**只报「已开启 / 已关闭」**，不再写创建时机或分支名。当前目录不是 Git 仓库（worktree UI `checkout.state === 'none'`）时这一行**整行隐藏**。不读 `sessionWorktree` 投影：它的客户端视图只保留已创建的工作树，看不到仍处于「请求中」的状态。
- **团队协作**：读当前会话的 `agentTeam` 投影，`Enter` 调 `remote.agentTeams.setEnabled(sessionId, !enabled)`；成功与失败都**不关闭浮层**。与 hero 行上的开关行为一致，不做停用确认。工作树请求与团队开关写入成功后都会保留一个「写前旧值 / 写入目标」覆盖：投影或 worktree UI 流随后推来同一目标时才撤掉，所以关闭浮层再打开不会被还没追上的旧投影显示回旧状态。装了 `dsh-new-session-team-mode` 时，这里写出的模式也会被它的宿主半部记成新会话默认值（与 hero 开关同一条规则），见[新会话团队模式](dsh-new-session-team-mode.md)。
- **两行显示规则一致**：都在「有会话 + 对应服务可用」时出现，角标都只有蓝色的「操作」，副标题都只报「已开启 / 已关闭」；工作树行额外要求当前目录是 Git 仓库。没有会话、服务未挂载时对应行直接隐藏，不再用副标题写「服务不可用」之类的提示。
- **两行共用菜单交互**：`↑` / `↓` 选行、`Enter` 执行、`Esc` 关闭；打开菜单时选中行仍落在「当前」模型上，从当前模型往上按 `↑` 会先经过左侧栏入口、最后到达这两行（一屏装得下时它们始终在最上面）。底栏在选中操作行时显示「Enter 执行」。执行过程中**不显示**「正在设置…」这类中间态，成功与否只体现在行上的角标与副标题。
- **失败留在菜单里**：Host 拒绝时（例如会话已经开始后的 `worktreeUi/session-started`、团队设置的写入失败）把原因显示在菜单底部，按 `Esc` 回到输入框。

### 左侧栏入口（菜单中段）

- **来源是左侧栏本身**：槽位 `sidebar.panellist` 的全部注册项 —— 也就是左侧栏那排面板按钮（由 ui-sidebar 声明；每个注册项的 `id` 与 `main` 槽的 key 同名）。菜单按注册项的 `order` 列出，名字用注册的 `label`（可能是按当前语言现算的 thunk，语言切换后自动重读），副标题是面板 id。本 profile 里就是「插件 / 自动化任务 / 代码评审 / 代理分流 / DSH 局域网代理」，装了新面板就多一行，卸载就少一行。
- **确认即导航**：`Enter` / 点击一行调 `layout.selectPanel(id)`，与点左侧栏那枚按钮等价（不改面板的固定 / 收起状态，只切中央栏）；成功后关闭菜单。入口行带琥珀色的「入口」角标，当前正在查看的面板再加一枚「当前面板」—— 它**不用**模型的「当前」标记，两者含义不同。
- **导航成功不抢输入框焦点**：模型确认成功后的关闭会把焦点交还 composer；入口导航后的关闭**不交还** —— 画面已经不在会话上，抢焦点会把键盘塞进看不见的输入框。
- **失败留在菜单里**：面板在投影与确认之间被卸载（`layout.selectPanel` 抛 `not registered`）时，原因显示在菜单底部，菜单不关。
- **没有会话也能用**：入口行不依赖会话，空白新会话页也能直接按快捷键跳去插件 / 自动化任务 / 代理分流等面板。
- **随服务晚到**：`layout` 服务缺席（组合里没装布局外壳）时整族入口行不出现；晚到也能补上，入口行的注册变化同样实时跟随。

### 模型浮层（`primary+alt+U`）

- **两步选择**：第一步列设置里的模型；确认后，如果模型目录公布了这个模型的思考等级，候选原地换成这个模型公布的各档强度（标题「选择思考等级」，下面一行带模型名；**不再提供「默认」档**），再确认才真正切换。模型没有公布强度（或目录不可用）时第一步确认直接切换。
- **思考等级默认高亮最大一档**：进入第二步时选中模型目录里强度最大的一档（上游适配器按强度从低到高公布目录的 `efforts`，取最后一个候选）；设置行固定的强度与会话当前强度都不改变选中行，会话当前强度只用来标「当前」角标。直接按 `Enter` 就切到最大强度，要换别的强度用 `↑` / `↓` 移动。第二步按 `Esc` 退回模型列表并回到刚才那一行，再按 `Esc` 关闭。
- **目录刷新不挡确认**：打开浮层时只在**后台**刷新目录 —— 已有目录时 `catalogStatus` 保持就绪、自动刷新距上次成功不足一分钟就不再请求；确认模型直接用手里这份读数，不等刷新回来。只有**一份目录都没有**时才会等，等待期间状态区显示「正在读取模型目录…」。后台刷新失败保留上一次目录，只把原因记在设置页「刷新模型目录」旁边：一次断线不会让已加载的行变成「目录外」。
- **候选 = 设置里保存的列表**：顺序照抄列表（先添加的在前），不排序、不截断；一屏只渲染连续 10 行，顶部右侧显示「n 个模型 · m 个操作」（只有模型时才是原来的「n 个模型 · 显示 a–b」），装得下时退化成「n 个模型」。
- **每行常驻「模型」角标**：与快捷操作行的「操作」、入口行的「入口」同一个约定，模型行在名字后面带一枚绿色的「模型」角标；目录里找不到的模型再追加「目录外」，它和「当前」一样是状态角标。三种类型角标各用一色（操作蓝 / 入口琥珀 / 模型绿），一眼能分出行的来路。
- **「当前」排在类型角标之后**：同一提供方 + 模型的当前行读作「模型 → 当前」，不把状态标记挤在名字和类型之间。它是反色实心 pill（浅色主题深底浅字、深色主题浅底深字），与描边风格的彩色类型角标一眼就能分开，也不会和行本身的选中底色混在一起。角标同样参与筛选，所以输入「模型」只留下模型行。
- **窗口连续滑动**：滚轮一格就滑一行（1–10 → 2–11），与滚轮幅度无关；`←` / `→` 滑一整屏，`↑` / `↓` 移选中行并在它离开窗口时把窗口贴到边上。**列表循环**：末行再 ↓ 回到首行、首行再 ↑ 到末行，`←` / `→` 与滚轮到两端同样绕回。
- **光标默认停在当前模型上**：读主视图会话的 `modelSelection` 投影（没有显式选择时用模型目录里的默认值），同一提供方 + 模型的行带「当前」角标，打开时选中行就落在它上面 —— 直接 `Enter` 是「再确认一次当前模型」，往上按 `↑` 才走到左侧栏入口与快捷操作。数据没到位（设置列表、模型目录、会话投影晚到）时先落在第一行模型上，它们到位后**自动把光标补到当前模型**：只要用户没自己移动过选中行、也没在筛选。清空筛选词同样回到当前模型，与刚打开时一致。
- **`Enter` / 点击一行 = 切换模型**：调 `session.selectModel({ sessionId, provider, model, reasoningEffort? })`。成功后关闭浮层；失败时浮层**留在原地**，底部显示 Host 的 `code: message`（例如会话被另一个 DSH 占用的 `session/writer-held`）。
- **列表里的模型可以暂时不在目录里**：提供方下架、账号退登之后，存着的行照旧列出并标「目录外」，标题退回模型 id、副标题退回 provider id —— 浮层不替用户静默删数据，删不删是设置页的决定。
- **名称来自 Host 模型目录**：目录里有显示名时用目录名（模型名 / 提供方名 / 推理强度名），目录还没加载完时先显示 id，加载完成后原地换名，不闪退、不关闭。
- **没有打开的会话**：浮层照常打开并列出候选；模型确认时给出「先在左侧栏打开或新建一个会话」的提示，两行快捷操作则在副标题里直接说明。
- **随处都能按**：插件在 window 捕获阶段还挂了一条打开键监听，命中即吞掉这一按再开浮层。它覆盖 composer、设置页、终端（终端会 `stopPropagation`，固定通道的 window 冒泡收不到），捕获先跑，固定通道不会收到同一按、不会开两次。
- **退出后焦点回到输入框**：`Esc` 关闭、或在第一步 / 第二步确认成功导致浮层关闭后，浮层自动把键盘焦点交还**当前主视图会话**的输入框（走上游 `SessionInput.focus()`，连上次的选区一起交还），不用再点一下输入框才能接着输入。第二步按 `Esc` 退回模型列表**不算退出**，浮层还开着就不抢焦点；两步之间重开浮层同样不交还。没有打开的会话、或组合里没装会话 UI（`conversation` 服务缺席）时静默跳过，不会因此报错。

### 设置页「快捷命令面板」

- **位置**：设置面板左侧导航，排在「模型」与「插件」之间。
- **列表**：显示浮层里的全部模型（模型名 + 提供方 · 推理强度 + 可选「目录外」标），每行一个「删除」按钮。
- **添加**：点「添加模型」展开 Host 模型目录，按提供方分组（DeepSeek 账号第一、DeepSeek 第二，第三方保持目录顺序）列出模型；点「添加」写入列表，已添加的行显示「已添加」。目录加载失败时页面显示原因和「刷新模型目录」入口；目录为空时提示先去「设置 → 模型」配置提供方。
- **写入**：每次增删把整份列表按路径写回 `models` 字段；写入进行中禁用增删按钮，Host 拒绝时保留原列表并显示原因。
- **当前会话**：页面顶部显示主视图会话当前使用的模型（没有会话或从未选择时说明「跟随默认」）。

-----

## 安装与启用

先构建浏览器半部，再把包挂进 web profile。

```bash
cd dsh-quick-command-palette
pnpm install          # 首次：把 react / react-dom / @types/* 落进仓库根 node_modules
pnpm build            # 或 ../node_modules/.bin/tsdown

dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-quick-command-palette
```

挂载后不需要重启 `dsh web`，也不用刷新浏览器：web profile 默认启用 HMR，装载会立即重组合，已打开的页面随客户端图更新加载本插件（`dsh.client.platform=web` + `immediately` 只决定页面启动时的预取，不决定能否热挂）。生效链路与例外见[插件挂载、卸载与生效](plugin-mounting.md)。

第一次打开时列表为空。进入「设置 → 快捷命令面板 → 添加模型」，从当前模型目录里挑几个；之后 `⌘⌥U`（Windows / Linux 上是 `Ctrl+Alt+U`）就能切换。菜单顶部的快捷操作要求 profile 里同时装有 worktree UI（`remote.worktreeUi`，forge bundle 会挂载它）与带 `agentTeams` 的远程链路；缺哪一条，对应行就直接不显示。

-----

## 实现要点

| 关注点 | 做法 |
| --- | --- |
| 快捷键 | 注册一条**固定行**（group `application`）：`dsh-quick-menu.model-switch` 占逻辑组合 `primary+alt+U`（macOS 上是 `⌘⌥U`，Windows / Linux 上是 `Ctrl+Alt+U`），键帽按同一平台展开；经 `observeFixedInput` 的固定通道收键，命中时立刻 `consume()`（适配器就是 `preventDefault`）—— 固定行只「占住」组合键，不消费的话平台会把同一次按键再当一次自己的快捷键 |
| 打开键的捕获兜底 | 固定通道挂在 window 冒泡上，页面里任何一处 `stopPropagation`（终端、模态、编辑器）都会让它收不到；所以另挂 window 捕获阶段 `keydown` 监听，判定与固定通道共用 `ownedModelSwitch`，命中即 `preventDefault()+stopPropagation()` 再开浮层。捕获先跑，固定通道收不到同一按，不会开两次 |
| 浮层 | 注册进 `shell.overlay`（`order: 70`），等 ui-layout 声明该槽后再注册；业务 props 只由 `options.inject: () => ({ store, data, query, view, effortView, onBack, t })` 交出来，注册的第二个参数是组件本体 |
| 列表的真源 | 宿主 Config 的 `models` 字段（`z.array(...).volatile()`）：`dsh-settings` 只投影带 volatile 的命名空间，设置文档因此能读到、也能按路径写回；浏览器半部经 `ctx.configForms.get('dsh-quick-command-palette')` 读同一份快照并订阅变化 |
| 设置页 | 注册进 `settings.section`（id `dsh-quick-command-palette`，`order: 70`，label「快捷命令面板」）；Host 半部用 `settings.configure({ auto: false })` 关掉按 schema 自动生成的通用表单页，避免出现两张编辑同一字段的页面 |
| 写入 | `form.mutate([{ op: 'set', path: ['models'], value }])` 整份替换（不是字段级 `set`，因为值是一个数组）；写入状态与 `writeError` 放在数据快照里，页面据此禁用按钮并显示原因 |
| 当前选择 | 读 `sessions.list` 快照里主视图会话（`retainedBy.mainView > 0`）的 `projectionValues.modelSelection.next ?? lastUsed`；没有显式选择时回退到模型目录的 `default` |
| 快捷操作行 | `src/actions.ts` 把 worktree UI 流的 `worktree` 与 `projectionValues.agentTeam` 收窄成两种事实，投影成 `PaletteRow`（`key` 是 `action:worktree` / `action:team`），排在模型行前面。两行都在「有会话 + 对应服务可用」时出现（工作树额外要求 `checkout` 不是 `none`），副标题只报开启 / 关闭，角标只有「操作」。`syncRows` 重投影时按 key 找回选中行，避免前插操作行后选中行跳到「新建工作树」上 |
| 左侧栏入口行 | `src/panels.ts` 把 `sidebar.panellist` 的注册项投影成 `PaletteRow`（`key` 是 `panel:<id>`，标题取注册的 `label`，副标题是面板 id，角标「入口」，当前面板多一枚「当前面板」），排在快捷操作之后、模型之前。注册项变化与语言切换重读注册项（`label` 可能是 thunk），`layout.panelInfo` 变化只重投影角标。注册项的读取面只按公开槽位形状取 `entriesOfSlot('sidebar.panellist')`（`id` / `order` / `label`），不把 ui-sidebar 变成依赖；`label` 抛错退回 id，重复 id 只取第一个 |
| 入口导航 | 确认走 `ctx.layout.selectPanel(id)`（ui-layout 提供），与点左侧栏按钮同一条路径；`selectPanel` 对未注册的 main key 会抛错，抛错把原因留在浮层底部、浮层不关。导航成功关浮层时用一次性标记跳过 composer 焦点交还；`layout` / `panelInfo` 缺一就不显示入口行 |
| 工作树开关 | 展示读 `remote.worktreeUi.follow` 每帧的 `worktree.request` / `worktree.created`（与 hero 勾选框同源）；写入走 `requestWorktree(sessionId, null, null)`（`from` = 当前 HEAD，`name` = 自动生成）/ `cancelWorktree(sessionId)`。成功不关浮层，先按写入结果更新快照并记下写前旧值，worktree UI 流推来目标后才撤掉覆盖。已创建时不再发请求；副标题只显示「已开启 / 已关闭」 |
| worktree UI 流 | `remote.worktreeUi.follow(sessionId)` 每帧是完整的 `WorktreeUiState`：取 `checkout.state` 到快照的 `checkout`（`none` 时工作树行整行隐藏），取 `worktree` 到工作树事实。流断开保留最后一次读数，会话切换时换一条流 |
| 新会话团队模式 | `remote.agentTeams.setEnabled(sessionId, !enabled)`；成功不关浮层，按写入结果更新快照里的 `team.enabled` 并记下写前旧值。会话目录推来同一目标时撤掉覆盖，推来第三种值说明别处改过设置，直接采用新值 |
| 快捷操作的服务链路 | `remote:worktreeUi` / `remote:agentTeams` 各用一条等待子 fiber（`scope.inject`）接上（0.4.0 起关联服务键用冒号，属性读取仍是 `ctx.remote.worktreeUi` / `ctx.remote.agentTeams`）；缺席时对应行直接隐藏。`remote.*` 是生成出来的命名空间，不能直接 `scope.get` |
| 切换模型 | `remote.session.selectModel({ sessionId, provider, model, reasoningEffort? })`：请求只带一个会话与完整选择，Host 负责规范化并保存默认值；成功后把返回的 `selected` 写回快照，投影随后也会推同一个值 |
| 模型目录 | `remote.models.catalog()`（DSH 0.2.3-alpha.4 起目录由设置控制器提供，不再挂在 `remote.session`）：打开浮层、进入设置页时拉取，并发调用共用一次请求。**已经有目录时只做后台刷新**：`catalogStatus` 保持 `ready`，`catalogRefreshing` 标记在途，自动刷新有 60 秒新鲜窗口（`CATALOG_FRESH_MS`），刷新失败保留上一次目录、只写 `catalogError`；**一份目录都没有时**才进入 `loading` 并让确认等待（状态区显示「正在读取模型目录…」）。设置页的「刷新模型目录」用 `force` 跳过去抖窗口。`groups` 展开成设置页的分组与浮层的显示名，`failures` 原样显示 |
| 思考等级 | `remote.models.catalog()` 里每个模型的 `reasoning.efforts` 展开成各档强度，不再生成「默认」档；行身份是 `[provider, model, effort]`。`initialEffortIndex` 取目录里最后一个候选（最大一档）；模型没有公布强度时候选为空，第一步确认直接切换。投影规则在 `src/model.ts` 的 `effortChoices` / `effortRows` / `initialEffortIndex` |
| 候选投影 | 列表顺序照抄；`matchesCurrent` 里「没写推理强度」的选择覆盖同模型的任意强度，「写了强度」的要求强度相等；每行都带「模型」角标，目录里找不到的再追加「目录外」。规则在 `src/model.ts`，设置页与浮层共用 |
| 行角标与配色 | 每行 `badges` 的第一枚是类型角标，渲染成 `.dsh-quick-menu-badge-type`，行上的 `data-kind`（`action` / `panel` / `model` / `effort`）决定颜色：操作蓝（`--dsw-alias-state-business-primary`）、入口琥珀（`--dsw-alias-state-warn-primary`）、模型绿（`--dsw-alias-state-success-primary`）；其余角标（「目录外」「当前面板」）是状态角标，沿用角标底色。「当前」另成一组样式：反色实心 pill，底色 `--dsw-alias-label-primary`、文字 `--dsw-alias-label-primary-inverted`，浅色主题深底浅字、深色主题浅底深字，两种主题下都保持高对比；它总画在类型角标之后、状态角标之前 |
| 筛选输入 | 菜单顶部是一个真实的 `<input>`（没有标题、没有占位符、没有边框，打开菜单就聚焦），字号与候选行共用 `--dsh-quick-menu-item-font-size`。查询词存在 `src/search.ts` 的 `QueryStore` 里（`search.ts` 同时提供 `filterRows` / `matchScore` / `escapeAction`），组件只把 `onChange` 交给它 |
| 过滤时机 | 在行投影处过滤：`syncRows` 对「操作 + 入口 + 模型」、`projectPalette` / `enterEfforts` 对思考等级行统一走 `filterRows`。浮层 store 仍只管「给什么列什么」，所以索引、翻页、确认都不用知道筛选 |
| 筛选后的选中与退回 | 查询词一变就把选中行放回第一条命中，**清空查询词则回到「当前」模型**（没有当前模型时回到第一行模型）；进入思考等级时清空查询词，退回模型列表时**按行的稳定 key** 找回刚才确认的那一行（不能用筛选时的下标，那时列表已经被筛过） |
| 打开时的落点 | `openPalette` 打开时选中 `currentChoiceIndex`（「当前」那一行），没有时落在第一行模型上；同时记下落点的稳定 key 与「还没找到当前模型」的标记。`syncRows` 每次重投影后由 `placeOnCurrentModel` 补位：数据（设置列表 / 目录 / 会话投影）晚到、用户没移动过选中行（key 仍是打开时那一个）、也没在筛选时，把光标补到当前模型。进入第二步 / 退回 / 关闭 / 筛选都会清掉这个标记，晚到的数据不再抢落点 |
| 输入焦点 | 打开菜单时聚焦输入框；行的 `onClick` 在动作执行后把焦点交还输入框；document 捕获阶段再兜一条：焦点不在输入框时，第一个可打印字符先把焦点送回去（不 `preventDefault`，字符照常落进输入框） |
| 浮层内的按键 | 在 document 捕获阶段接管 `Esc` / `Enter` / `↑` / `↓`（选行）与 `←` / `→`（滑一整屏），带修饰键的按键一律放行；确认**不**预先关闭浮层，失败时它要留着显示错误。`Esc` 交给 `escapeAction` 决定：有查询词先清筛选，否则第二步退回、第一步关闭 |
| 退出浮层后的焦点 | 订阅浮层 store 的「开 → 关」边沿统一收口（覆盖 `Esc` 关闭与切换成功两条关闭路径；两步之间退回 / 重开不算关闭），经 `sessions.scope(id).get('conversation').input.for(actx).focus()` 把键盘与上次的选区交还当前主视图会话的输入框。**中央栏停在入口面板上（`layout.panelInfo.activePanelId !== null`）或本次关闭来自入口导航时跳过**（没有可见的输入框，也不该抢焦点）。没有会话 / `conversation` 服务缺席时静默跳过；`for()` 抛错（会话正在换代）只记一条警告 |
| 状态区与高度稳定 | 「正在切换模型…」「正在读取模型目录…」与错误文案放在一个**常驻的定高状态区**里（`.dsh-quick-menu-status`，`min-height` + `box-sizing: border-box`）。浮层在视口里垂直居中，高度一变整块会上下跳一下；常驻状态区让面板高度保持不动。快捷操作**不显示**「正在设置工作树…」/「正在保存团队协作设置…」这类中间态，只用行上的角标与副标题体现结果 |
| 滚轮 | 监听挂在浮层根节点上（`passive: false`），每次都 `preventDefault()`；`wheelStep` 只看方向（非零即 ±1），所以一格固定滑一行；`ctrlKey` 的捏合手势放行 |
| 服务晚到 | 只等 `slots` / `shortcuts`；`configForms`、`sessions`、`remote`、`layout` 各用等待子 fiber 接上（设置文档、会话目录、远程链路、布局服务都可能比本插件激活晚）。缺席时浮层照常能开，表现为空列表、没有会话提示、入口行整族不出现，或可读的服务不可用错误 |
| 样式 | 插件自己的 `<style>`（随 fiber 卸载移除），只用自己的类名与主题令牌 `--dsw-*` / `--dsh-*`，亮 / 暗主题自动跟随 |
| 文案 | Client locale（`src/locales.ts` 的 zh / en）：浮层、设置页、快捷操作行与错误提示都按命名空间取；`quickActionTextsOf(t)` / `modelTextsOf(t)` 把文案面交给 `actions.ts` / `model.ts`，locale 服务缺席时退回简体中文 |
| 组件 | `src/components.tsx` 的 `ModelOverlay` / `ModelSettingsSection`（JSX，自动运行时）；`src/views.ts` 管浮层文案与计数，`src/styles.ts` 管样式表，`src/client.ts` 只做装配与数据动作 |

宿主半部（`index.ts`）只声明 Config schema 与 `auto: false`，没有构建产物，由 Node Type Stripping 直接加载；**改客户端代码必须重建 `lib/client.js`**。

-----

## 验证

```bash
cd dsh-quick-command-palette
pnpm typecheck                 # tsc --noEmit
pnpm check:css                 # 上游槽位 / 主题令牌契约校验（--dsh-root / $DSH_ROOT 可指定 DSH 根）
node test/run-all.mjs          # 九个测试文件
```

`scripts/check-css.mjs` 按本包清单逐条校验 `shell.overlay` / `settings.section` 两个槽位、左侧栏入口族读取的 `sidebar.panellist` 槽与 `entries` / `entriesOfSlot` 账本方法、布局服务的 `panelInfo` / `selectPanel`，以及样式表消费的全部主题令牌；清单在 [`css-contract.json`](../dsh-quick-command-palette/css-contract.json)，上游改名 / 删 token 时显式失败。

| 测试文件 | 覆盖 |
| --- | --- |
| `test/palette.test.mjs` | 纯状态：固定行的逻辑组合（`primary` 按平台展开成 ⌘⌥U / Ctrl+Alt+U，各平台只认自己那一组）、下标收敛、窗口（最大起点 / 收敛 / 按行滑动 / 整屏 / 贴边）、store 的连续滑动与循环绕回、滚轮一格一行、浮层六键 |
| `test/search.test.mjs` | 搜索：查询词归一化与切词（大小写、连续空白、全角空格）、字段打分优先级（整词 > 前缀 > 子串 > 子序列）、参与匹配的字段（标题 / 副标题 / key / 角标）、中英文、面板 id / 模型 id 与角标分类（操作 / 入口 / 模型）的过滤、多词 AND、过滤保持原顺序、空查询原样返回、`Esc` 的去向（清筛选 / 退回 / 关闭）、查询词存储 |
| `test/model.test.mjs` | 配置读写（坏形状、去重、保序）、选择身份（强度算身份、分隔符不撞车）、当前匹配、目录排序 / 展开 / 显示名回退、候选行的 `model` 行类型、「模型」与「目录外」角标及「当前」标记（目录没就绪时不标「目录外」，角标文案可替换）、思考等级候选 / `effort` 行类型 / 当前标记 / 初始选中最大一档 / 写回形状 |
| `test/actions.test.mjs` | 快捷操作行的纯投影：worktree UI `worktree` / `agentTeam` 事实收窄（坏形状 → null）、写前旧值与写入目标的同值比较、worktree UI 流里的 Git 检查结果、工作树 / 团队行在各种状态下的副标题与角标（工作树只报开启 / 关闭，非 Git 仓库不出行）、`action` 行类型、操作行计数与「第一行模型」下标（跳过操作行与入口行） |
| `test/panels.test.mjs` | 左侧栏入口的纯投影：`panel:` key 的解码 / 判定、入口行的顺序、`panel` 行类型与副标题、`入口` 与 `当前面板` 角标、空列表与可替换文案、入口计数 |
| `test/host.test.mjs` | 宿主 Config：默认空列表、必填字段校验、`models` 带 `volatile`（设置文档才会投影它）、`apply` 只声明 `auto: false` |
| `test/overlay.test.mjs` | 真 React 渲染：候选 / 模型与目录外角标 / 当前角标 / 选中行、`data-kind` 行类型标记与「当前」排在类型角标之后、入口行的角标与「Enter 打开」提示、计数把入口与模型分开报、菜单顶部的空筛选输入框（无标题 / 无占位符 / combobox 标记）、输入后只剩命中行且计数与空态跟着变、空态、错误与进行中提示、一屏 10 行与 2–11 窗口、六键接管（含第二步 `Esc` 返回）、滚轮、设置页的列表 / 只读 / 目录错误 / 不可用状态 |
| `test/install.test.mjs` | 装配：固定行与两个槽位、`primary+alt+U` 打开并消费、顶部快捷操作（↑ 到操作行、`Enter` 请求 / 取消工作树、切换团队协作、关闭再打开保留刚写入的状态、换会话不沿用上一条会话的覆盖、失败留在浮层、已创建工作树 / 缺服务 / 没有会话 / 非 Git 仓库整行隐藏、不显示中间态）、左侧栏入口（排在操作之后 / 模型之前、`Enter` 走 `layout.selectPanel` 并关闭、导航成功不抢 composer 焦点、当前面板角标跟着别处切换、注册项晚到 / 变化后补上、`layout` 晚到后才出现、确认时面板已被卸载则错误留在浮层）、输入筛选（中文 / 英文过滤三类行、选中回到第一行、清空查询词回到当前模型、筛选后 `Enter` 确认命中的那一行、进入思考等级与重开都清空查询词、退回模型列表按 key 找回原来那一行）、两步选择（模型 → 思考等级，默认高亮最大一档）与 `Esc` 返回、目录后台刷新在途时确认不等它（并保持 `ready`）、无目录时才等待并显示「正在读取模型目录…」、新鲜窗口内重开不重复重建、后台刷新失败保留上一次目录、候选来自设置与目录、行类型标记与「当前」在类型角标之后、`Enter` 走 `selectModel` 并在成功后关闭、失败留在浮层、没有会话 / 没有远程 / 设置服务晚到（浮层已打开时数据到位后选中行补到当前模型，会话投影晚到补到会话真正的选择，用户已移动或正在筛选时不抢落点）、全局捕获（终端 / 页面）与卸载清理、固定行被挤掉时两条通路都不抢、macOS 上认 ⌘⌥U 而不认 Ctrl+Alt+U、设置页增删与写入被拒、退出浮层后焦点交还输入框（`Esc` 关闭 / 切换成功都交还，第二步退回不交还，无会话与 `conversation` 服务缺席时静默跳过） |
| `test/artifact-client.test.mjs` | 产物：模块 id / 插件名 / `inject`、只向模块表要 `react`、浮动行 + 浮层 + 设置页、候选与切换、设置页写入随产物发布、依赖缺失时只是不安装 |

`test/run-all.mjs` 用 `spawnSync` 逐个跑；受限沙箱里 spawn 被拒时直接逐个执行：

```bash
node test/palette.test.mjs && node test/search.test.mjs && node test/model.test.mjs && node test/actions.test.mjs && node test/panels.test.mjs && node test/host.test.mjs \
  && node test/overlay.test.mjs && node test/install.test.mjs && node test/artifact-client.test.mjs
```

-----

## 边界

- **快捷操作只作用于当前主视图会话**：菜单没有会话选择器。工作树请求与团队协作设置都写在 `retainedBy.mainView` 那个会话上；要改别的会话，先在左侧栏打开它。
- **工作树行只在 Git 仓库里出现**：目录不是 Git 仓库（`checkout.state === 'none'`）时整行隐藏；没有打开会话或 worktree UI 未启用时也不显示。团队行同样在没有会话或团队服务未挂载时隐藏。两行副标题都只有「已开启 / 已关闭」。
- **工作树请求不等于立刻创建**：`Enter` 只是打开 worktree UI 的工作树请求（与 hero 行的勾选框相同），首条消息发送时才创建；已经创建过的会话不会重复请求。工作树的基础分支固定用当前 HEAD，菜单不提供选分支入口。
- **团队协作不做停用确认**：与 hero 开关一致直接写入；上游模型菜单里的停用确认流程不受影响，仍可在那里使用。
- **入口只列已挂载的面板**：列表来自 `sidebar.panellist` 的注册项；面板被卸载或 `layout` 缺席时不出现。被左侧栏「更多」菜单收起的入口仍然在列表里（`sidebar.panellist` 注册项还在），选它只切中央栏，**不改**面板的固定 / 收起状态。
- **只切当前主视图会话**：浮层没有会话选择器。要切别的会话，先在左侧栏打开它。subagent 子会话不提供这个入口（Host 的 `selectModel` 也不接受）。
- **焦点只交还当前主视图会话的输入框**：退出浮层后焦点直接回到这个输入框，不恢复「打开浮层前聚焦的那个元素」（例如从终端或设置页按下 `⌘⌥U` 也一样）。**入口导航后的关闭不交还**（画面已经不在会话上），**停在入口面板上按 `Esc` 关闭同样不交还**（没有可见的输入框），也不恢复原焦点。组合里没有会话 UI 或当前没有会话时什么也不做，焦点留在原处。
- **列表不自动跟随目录**：模型下架不会从列表里消失，只会标「目录外」；重新上架后角标消失。删除由用户在设置页决定。
- **添加只从 Host 模型目录里挑**：模型目录拉不到时「添加模型」面板没有候选（页面显示原因与刷新入口），删除仍然可用。目录里没有的路由可以先手工写进 profile 的 `models`，它会以「目录外」的形式出现在浮层里。
- **设置页只添加模型本身**：从目录添加时 `reasoningEffort` 留空（交给默认值）。需要固定强度时，在 profile patch 里给 `models` 条目写 `reasoningEffort`；列表会按「未写强度」与「显式强度」分成两行，浮层分别标出。模型没有公布思考等级时按条目原样写回；公布了思考等级时进入第二步，仍默认高亮最大一档，要固定强度就手动移到那一行。
- **搜索只做子序列模糊匹配**：不做拼音 / 首字母 / 分词，不按相关度重排、也不做命中高亮；中文查询要等输入法上屏（组字期间的按键与 `Esc` 归输入法）。匹配范围就是行上已有的字段（标题、副标题、稳定 key、角标），没有为每一行单独维护搜索别名 —— 新面板的英文名来自它的面板 id，模型的英文名来自 provider / 模型 id。搜不到时按退格或 `Esc` 清除。
- **不做拖拽排序**：列表顺序就是添加顺序；要调整顺序只能改 profile 里的 `models` 数组。候选多时靠筛选、滚轮 / `←` / `→` 滑动。
- **一次只列 10 行、不做虚拟滚动**：窗口一次渲染连续 10 行；视口矮于约 800px 时列表内部滚动，键盘选中行会自动滚进可见区。
- **设置页只在 Web 客户端出现**：它注册进 `settings.section`，由 ui-settings-general 渲染；没有该外壳的组合里浮层仍可用，但列表只能通过 profile patch 编辑。
- **改键位要改源码**：固定行不可在快捷键设置里改。键位声明在 [`src/palette.ts`](../dsh-quick-command-palette/src/palette.ts) 的 `MODEL_SWITCH_BINDING` / `modelSwitchKeys`，改完重建即可（宿主按产物 stat 轮询替换，无需重启）。这里用的是逻辑 `primary`（与 `dsh-workspace-session-switcher`、`dsh-global-keyboard-shortcuts` 的固定键同一套规则）：macOS 上落成 `⌘⌥U`，Windows / Linux 上是 `Ctrl+Alt+U`。注意 `⌘⌥U` 同时是 Safari / Chrome 的「查看网页源代码」：在浏览器里它可能先被浏览器截走、页面收不到；在 DSH 桌面端里没有这个冲突。
- **不消费其它组合键**：只有 `primary+alt+U` 被本插件接管；别的组合键（含 `⌘⌥M`、`⌘⌥I`、`⌘H`）照旧归平台与浏览器。
