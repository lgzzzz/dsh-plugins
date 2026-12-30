# dsh-plugins 文档

本地 DSH Web 插件的开发 workspace：每个 `dsh-*` 目录是一个可挂进 profile 的插件包，用
`dsh plugin --profile web add <目录>` 挂载；各插件的 devDependencies 统一提升到仓库根
`node_modules`。

仓库的全部文档都收在本目录，分两类，都是「`<主题>.md` 索引 + `<主题>/NN-*.md` 分册」：

- **主题文档**：跨插件的通用机制，见[主题文档](#主题文档)；
- **插件文档**：单个插件的实现与运维，入口见[插件](#插件)表里的「文档」列。

-----

## 插件

| 目录 | 作用 | 文档 |
| --- | --- | --- |
| `dsh-quick-command-palette` | 快捷命令面板：`⌘⌥U`（Windows / Linux 上是 `Ctrl+Alt+U`，与其它固定键同用逻辑 `primary`）弹出与工作区浮层同一套面板（每页固定 10 项、`↑/↓` 页内循环、`←/→` 与滚轮翻页并保留页内位置，首尾页绕回，末页只剩余数）；最前面是设置页「快捷命令面板」里维护的模型（名字后面带「模型」角标，目录外再标「目录外」），模型公布思考等级时第二步原地换成各档强度（不含「默认」档，默认高亮最大一档），选完把当前会话切到「模型 + 强度」（成功关闭、失败留在浮层显示 Host 错误），接着是作用于当前会话的「新建工作树」「团队协作」开关（两行格式一致：角标只有「操作」、副标题只报开启 / 关闭；无会话或对应服务缺席时隐藏，工作区不是 Git 仓库时工作树行隐藏；工作树在发送首条消息时创建），最后是左侧栏的全部入口（角标「入口」，插件 / 自动化任务 / 代码评审 / 代理分流 / DSH 局域网代理等，随已装插件自动出现；`Enter` 切到那个面板，不改面板的固定 / 收起状态，导航后不抢输入框焦点）；打开后直接在顶部输入行打字即可筛选（中英文模糊匹配，顺序不变，角标也能搜，`Esc` 先清筛选再退出）；类型角标按行类型分色（操作蓝 / 入口琥珀 / 模型绿），「当前」排在类型角标之后；退出浮层后焦点自动回到输入框；设置页从 Host 模型目录按提供方添加、删除，列表存在插件即时配置里 | [说明](dsh-quick-command-palette.md) |
| `dsh-workspace-session-switcher` | 两张浮层：`⌘⌥M`（macOS）/ `Ctrl+Alt+M`（Windows）按左侧栏顺序列出工作区、`Enter` 打开该工作区顺序第一的会话（没有会话才新建）；`⌘⌥I` / `Ctrl+Alt+I` 按左侧栏「单列表 + 最近更新 + 隐藏已归档」的顺序列出会话、`Enter` 打开该会话。都是每页固定 10 项（1–10 / 11–20，末页只剩余数）、`↑/↓` 页内首尾循环、`←/→` 与滚轮整页翻页并保留页内位置（目标页不足时夹到末项，首尾页停住）；鼠标点一行即确认（焦点在终端里时同样生效） | [说明](dsh-workspace-session-switcher.md) |
| `dsh-workspace-session-recency` | 工作区的会话列表固定按最近更新排序：视图选项里不再显示「手动排序」，会话行拖不起来；从旧版本留下的手动顺序在加载时写回最近更新并清掉。置顶行仍排在各分组最前，空白「新会话」占位行仍在第一位，插件不给任何行加标签；只改排序，不动分组、归档筛选与搜索 | [说明](dsh-workspace-session-recency.md) |
| `dsh-disable-workspace-drag` | 左侧栏的工作区行拖不动：工作区顺序固定为宿主顺序，拖动不会开始，插入线、落点与 `insertBefore` 写入都不会发生；会话行与空白「新会话」占位行不动，点击展开、行内按钮、右键菜单与悬停卡片照常 | [说明](dsh-disable-workspace-drag.md) |
| `dsh-float-active-workspaces` | 宿主半部：最近有会话活动、任务完成、大模型请求重试耗尽、正在等用户处理（工具审批、提问、计划确认），或新会话落位的工作区自动浮到最前；审批 / 提问两条 waterfall 上只观察、原样把请求交还应答链。浏览器半部：某个工作区被排到第一位、有会话活动，或发生一次新建会话 / fork / 选择工作区时，把左侧栏的工作区列表滚回最上面——「新建会话」复用了已有空白会话也算 | [说明](dsh-float-active-workspaces.md) |
| `dsh-skill-list-ordering` | `/` 技能列表按序号排位：技能 frontmatter 的整数 `order:` 优先，没写的按调用面分段（模型可见记 0、仅用户记 1）；同键保持宿主顺序，小序号能把仅用户技能提到前面、大序号能压到最后（例如 `order: 999` 把低频参考技能停在末尾），不改条目内容、搜索打分与模型侧目录 | [说明](dsh-skill-list-ordering.md) |
| `dsh-fuzzy-trigger-search` | `@` 与 `/` 候选清单的宽松模糊搜索：浏览器半部给 `/` 命令、`/` 技能、`@` 插件补上「任意位置起跳的跳字母缩写」与描述子串命中（每次最多补 12 条），宿主半部把 `@` 文件与会话按更紧凑的对齐重排（文件名内匹配优先于路径散落命中，会话保留同工作区优先）；空查询、选择动作与分区不改，直接用上游本次已建好的索引，不额外遍历工作区或重新列会话 | [说明](dsh-fuzzy-trigger-search.md) |
| `dsh-performance-context-usage` | 输入框下方的统一插件：性能按钮追加会话平均首 token 时长（只显示 `2.3秒` 这样的裸时长）；上下文占用读数改为「已用/总量」Token 数（`300K/500K`，圆环与明细面板保留）；并把「设置 → 通用设置 → 性能与用量」锁定为「详细」且不可改（宿主持续写回 `detailed`，设置行按钮禁用） | [说明](dsh-performance-context-usage.md) |
| `dsh-new-session-team-mode` | 空白新会话行的「新建工作树」右侧加「团队协作」开关：读 `agentTeam` 投影、写 `remote.agentTeams.setEnabled`，模型菜单旧入口保留（A2）；首轮后随 hero 行消失。宿主半部把每次开关写入记成新会话默认值（`volatile` 配置，写回 profile patch），并把同一值同步到上游 `agent-team.defaultEnabled`（保留 `maxTasks` 等字段）；之后新建与恢复后仍空白的会话自动带上，直到再次关闭；只在当前会话团队模式（`agentTeams.isEnabled(agent)`）开启时注入 Lead 分工提示词，关闭时区段文本为空不注入 | [说明](dsh-new-session-team-mode.md) |
| `dsh-subagent-hierarchy-nav` | 子智能体会话的会话面板里加两栏：「主智能体」按从上到下的上级链列出主智能体与各级上级（标题、运行状态），「同级智能体」按父会话面板「子智能体」一栏的同一套顺序（运行中优先、再按最近活跃）列出同一父会话下的全部子智能体（含当前会话，并标出选中态）；点一行把主视图切到该会话；三条依据认父会话，根会话整节隐藏 | [说明](dsh-subagent-hierarchy-nav.md) |
| `dsh-token-usage-and-cost` | 会话面板里加「今日 Token 用量」一栏：一项指标一行（总用量 / 请求数 / 缓存命中 / 未缓存输入 / 缓存读取 / 缓存写入 / 输出 / 费用），数值只用无单位 / K / M；宿主半部拦截 `llm/stream`，把每一次模型调用按天记进 JSONL（长期保留、不清理），所有 provider 统一按模型名套 DeepSeek 官方人民币价目，峰谷按每个请求 provider 自己的时段判定（Ollama 云端 UTC 12–18 峰、旧拼写 `ollma` 同规则；OpenCode Go UTC 01–04 / 06–10 峰；DeepSeek 官方北京时间 09–12 / 14–18 峰含 2026 法定节假日；未知 provider 回退 DeepSeek 时段，谷价是峰价一半）逐笔折成人民币（费用行只显示总额），维护当月累计并把每月汇总写进 `months/YYYY-MM.json`（同样长期保留，供以后读取）；浏览器半部经同源、owner-only 的 SSE 长连接一次收到当天 + 当月读数；首行「切换本月 / 切换今日」在今日与当月之间切换，分区标题随之变成「今日 Token 用量 / 本月 Token 用量」（没有单独的「本月合计」行），只切本地视图不发请求；Token 口径与输入框下方「用量」按钮一致；切换行下方新增「峰谷价」一行：三枚内联品牌徽章（Ollama 云端 / OpenCode Go / DeepSeek 官方 API；Ollama / DeepSeek 采用 Simple Icons 矢量，OpenCode GO 按用户提供的 96×96 图片矢量重绘为内联 SVG，64×36 网格、约 16×9px、黑色字形，三枚图标前景统一为黑色）用红底=峰价、绿底=谷价显示当前时段（颜色是主要状态指示；`title` 提供悬停说明、`aria-label` 提供读屏名，徽章没有额外可见文字，另有 `data-provider` / `data-period`），随整分钟边界自动刷新，今日与本月视图都显示；DeepSeek 指示器忽略中国法定节假日（DeepSeek 官方费用计价仍含节假日；Ollama / OpenCode Go 徽章与费用共用同一套时段规则） | [说明](dsh-token-usage-and-cost.md) |
| `dsh-hide-subagent-forge-row` | 子智能体会话的会话面板里**直接不显示** forge 那条注定失败的 Git 与变更请求连接行（「状态已停止更新」与「重试」一起消失，不留说明、不留占位）：借行槽拿会话作用域，用不可见的标记元素定位分区，一条 CSS 规则隐藏上游那一行；普通会话一行不动 | [说明](dsh-hide-subagent-forge-row.md) |
| `dsh-hide-deepseek-api-card` | 「设置 → 模型」页里**不再出现** DeepSeek API 提供方那张卡片（连同它的凭据状态与编辑入口），DeepSeek 账号与其它提供方照常：在卡片内部渲染一个不可见的标记元素，一条 CSS 规则按标记隐藏整张卡片；不改 provider 路由，模型选择器与网页搜索的计费规则都不受影响 | [说明](dsh-hide-deepseek-api-card.md) |
| `dsh-activity-detail-reveal` | 点开任意活动行（后台/前台任务、团队共享任务、子智能体等）的展开按钮后，会话面板把展开区域的下沿固定在滚动口底边上方 3px：有真实下一条任务行时对齐该任务行目标块下沿，没有时不设目标块、不占位，改为对齐内容下沿；内容放不下时被点行停在滚动口顶边下方 3px，内容在剩余空间内独立滚动；为对齐底边行可上移或下移，但行顶不得高于滚动口顶边下方 3px；仅在面板滚动边界夹逼时取最近可达位置 | [说明](dsh-activity-detail-reveal.md) |
| `dsh-job-sections` | 会话面板分两栏：「后台任务」只显示后台任务；前台命令单开一栏「前台任务」——跑满 1 秒才出现（几十毫秒到几百毫秒的命令完全不出现），一结束就消失（不合成「已结束」行，也不留停留时间）。点一行可展开实时输出（面板内容槽 + 上游终端卡片）；展开着的输出在行搬家、上方行增减时补面板 `scrollTop` 停在屏幕原处（两个分区都适用）；读者自己滚过就把镜头交还。前台一栏是自己注册的会话面板活动（不画行、由面板统一渲染），不改显示顺序、不改上游产物、不改 profile | [说明](dsh-job-sections.md) |
| `dsh-turn-process-display-control` | 轮次过程展开控制：把已结束轮次的中间过程锁定为展开（锁定后标题右侧的展开箭头隐藏）；`⌘⌥.` / `Ctrl+Alt+.` 折叠当前会话已展开的工作步骤（锁定轮次除外），把所有可封口的平铺过程组封口成历史轮次的组头形态，并按阅读线保持阅读位置（同一份折叠实现以客户端服务 `turnProcessDisplayControl` 暴露给其它插件，手机端轮次按钮的「折叠中间步骤」直接调用它）；运行中最后一个仍在流式输出的过程组只在存在更早、非流式且尚未冻结的成员时才封口并显示组头（否则保持平铺、不显示空组头）：更早的非流式成员冻结（组头收起时隐藏），活跃成员与新输出继续显示在组头之后，组头在组仍流式期间显示静态摘要；取消过程组展开体的内层限高滚动口（平铺）；宿主半部把 `ui-chat` 的三项工作步骤设置持续回写为固定值（`transcriptView=detailed`、`collapseTiming=next-input`、`foldedReplies=all`），浏览器半部禁用设置页里这三行的下拉按钮（行保持显示） | [说明](dsh-turn-process-display-control.md) |
| `dsh-change-view-layout-defaults` | 改动视图默认布局：改动卡片标题与会话面板那行「本地变更」打开 changes 页面时默认全屏，其余任何打开右栏的入口默认非全屏；审查标签页按呈现方式默认分栏并默认换行 | [说明](dsh-change-view-layout-defaults.md) |
| `dsh-compact-change-cards` | 紧凑改动卡片：关掉卡片 500ms 悬停浮层；宿主启动时给上游产物打一处版本化原位插入补丁（v3，只插入字符、0 删除 / 0 替换原有字符，支持从 v1 / v2 旧补丁原地升级），让单文件改动卡片也按「已编辑 1 个文件 + 文件行」的汇总形制渲染；干净首次或升级都写干净原文备份，重启后卸载仍可恢复 | [说明](dsh-compact-change-cards.md) |
| `dsh-comment-box-shortcuts` | 行内评论框快捷键：Enter 添加到输入框、Shift+Enter 换行、Esc 取消；输入法组合中与空文本放行 | [说明](dsh-comment-box-shortcuts.md) |
| `dsh-global-keyboard-shortcuts` | 全局键盘快捷键：七条官方命令固定行（`Ctrl+Alt+N` 新会话、`Ctrl+Alt+P` 在本地打开、`Ctrl+Alt+O` 右侧栏、`Ctrl+Alt+\` 工作区文件、`Ctrl+Alt+L` 新建终端、`Ctrl+Alt+Enter` 面板全屏、`Ctrl+Alt+,` 关闭当前页面／窗口，面板全屏与关页在 Web 上焦点不在右栏时回退到活动面板）；免聚焦桥接（`Esc Esc` 停止、审批 `Enter`/`Esc`、提问 `Esc`、全屏右栏 `Esc` 关栏、`⌘⌥J` 聚焦输入框、`⌘⌥/` 先聚焦输入框再切换上游语音输入（空闲点麦克风触发 / setup；recording 再按点第二颗「停止并识别」停止录音并开始转写，不点第一颗取消；其余展开阶段 no-op、仍聚焦并消费；槽或按钮缺席时只聚焦）、`⌘⌥K` 聚焦右边栏、`⌘⌥←/→` 切页、`⌘↑/↓` 与 `⌘⌥↑/↓` 导航会话、`⌘\` 分屏），终端 `.xterm` 内同样生效；两条会话导航键切换后都把侧栏工作区区块顶到顶部（只滚，不改顺序） | [说明](dsh-global-keyboard-shortcuts.md) |
| `dsh-refocus-after-answer` | 作答后把焦点交回输入框：订阅待答交互表，审批「允许 / 拒绝」、提问卡片提交或取消、计划确认（鼠标与键盘作答都算）之后，把键盘与上次的选区还给该会话的输入框；同一回合紧接着的下一个请求不抢，别家插件的浮层收尾也不抢；提问卡片在多个客户端呈现时各管各的 | [说明](dsh-refocus-after-answer.md) |
| `dsh-hide-trajectory-composer` | 会话切到「轨迹」视图时，底部输入框整块隐藏（含它的下沿让白），切回「对话」即恢复、草稿不丢：只在该视图声明 composer 浮层时命中，视图标签行与轨迹表格不动 | [说明](dsh-hide-trajectory-composer.md) |
| `dsh-trajectory-label-alignment` | 轨迹页时间线左侧的「输入 / 模型 / 工具」三行泳道标签在 44px 标签列里横向居中：只把每行 span 拉满整列并换轴对齐，列宽、纵向位置、字号与颜色都不动，切回对话页一切照旧 | [说明](dsh-trajectory-label-alignment.md) |
| `dsh-session-timeout-guard` | 「新建会话」的创建请求加 1 秒超时兜底：Host 不回包时把这次 create 判失败，上游据此清掉按工作区缓存的卡死尝试并弹出「创建失败」提示，下一次点击重新发请求，不必刷新页面；健康路径与复用空白会话的语义都不变 | [说明](dsh-session-timeout-guard.md) |
| `dsh-keyboard-paging` | 消息滚动口翻页补偿：PageUp/PageDown 按可见消息带翻页、Space 的原生翻页被屏蔽；焦点落在左栏 / 右栏自己的滚动口里时整次让位，由原生滚那一栏；焦点在右栏页面自身（pane 容器 / 页签 / 页面空白）时翻该页的内容，不再落到正文 | [说明](dsh-keyboard-paging.md) |
| `dsh-technical-writing-skill` | 把「通用技术文档与文案标准」技能打包成插件自带资产（`technical-doc`，source `bundled`），宿主与用户两处都可调用 | [说明](dsh-technical-writing-skill.md) |
| `dsh-restart-without-approval` | 让 `ds restart` 免授权执行：`tools/pre-execute` 记下 `callId → 命令`，`approval/request` 认领这次沙箱升级并直接回 `allowed-once`，但只认单独一条 `ds restart`（串联、管道、`sudo`、`-f` 都照常询问）。自带一份技能资产：`dsh-restart-without-approval`（重启守则，模型与用户都可调用）；`bin/ds` 是脚本真源，插件副本的绝对路径也在免授权名单里 | [说明](dsh-restart-without-approval.md) |
| `dsh-hide-auto-resume-card` | 纯 shadow 兜底：在 `shell.overlay` 用 priority -1 占住 `session-auto-resume.card` 的单元格并渲染空；恢复通知的主动处理由独立插件 `dsh-auto-handle-resume-notices` 负责（停用本插件也不影响它）。本包 patch 把上游 `policy` / `unsettledPolicy` 覆盖成 `resume`，安装即生效，不用手改 profile patch | [说明](dsh-hide-auto-resume-card.md) |
| `dsh-auto-handle-resume-notices` | 纯 Host：跟随官方 `sessionAutoResume` 服务处理「会话续跑」通知——待决定→resume、当前 run 已落定→dismiss、earlierRuns→acknowledge，官方 view 清空后卡片自然不渲染；不依赖 `dsh-hide-auto-resume-card`（遮蔽兜底），停用遮蔽插件仍照常处理 | [说明](dsh-auto-handle-resume-notices.md) |
| `dsh-lock-layout` | 布局锁定：左右栏 / 右栏文件列表 / 主对话正文宽度都不可拖动改宽（含固定 280px 与宽度把手隐藏；正文限宽与把手隐藏在视口 ≥768px 生效，768–1023px 正文 `V − 104px`、输入卡 `V − 72px`；手机竖屏（<768px、竖屏、粗指针）只把主对话留白放宽到左右各 8px、消息列与输入卡同为 `V − 16px`，并把最终回复操作栏整行居中（允许换行且每行居中）；其余 <768px 交回上游宽度轴与 32px / 16px 内边距、宽度把手不再由插件隐藏）；会话面板常开、停靠探针与固定宽高、层级抬高，启动期恢复被历史关掉的面板；左栏只允许因窗口变窄自动收起（守卫、按钮隐藏与官方绑定清空）；「本地变更」「变更请求」文件列表 280px | [说明](dsh-lock-layout.md) |
| `dsh-unified-font-sizes` | 统一界面字号 14px：右栏预览 / 文档 / 计划、对话卡片（含重试状态行、失败卡片与输出上限提示）、触发条、后台任务区、子智能体会话树、过程组成员区、改动文件卡片、侧栏时间戳、命令结果行、授权卡小字、会话面板整棵子树，以及「本地变更」「变更请求」两页；轨迹视图（账本表格 / 时间轴 / 工具栏，含事件列左侧「第 N 轮」与种类两个徽标）固定 13px，两枚徽标同一条中心线、事件列宽同步加宽让它们不重叠；应用设置里的「字号大小」固定为 14px 且不可修改：宿主半部把 `ui-theme.fontSize` 持续回写为 14px（只锁正文 / 内容字号，不动代码 / 终端字号），浏览器半部禁用设置页该行的增大 / 减小箭头（行保持显示） | [说明](dsh-unified-font-sizes.md) |
| `dsh-disable-ui-animations` | 禁用界面动画：开关左右栏不做轨道动画、右栏打开 / 关闭不做滑入滑出、左栏开关不做内容淡入淡出与轨道滑入、窄屏抽屉左栏开合不滑动、左栏列表的行排序不再播放 FLIP 位移与淡入淡出（包住 `Element.prototype.animate`） | [说明](dsh-disable-ui-animations.md) |
| `dsh-conversation-reading-aids` | 对话区阅读增强：轮次导航轨道常显（悬停预览与点击跳转不变）、手机端把轨道换成三枚圆角方形轮次按钮（上一轮 / 折叠中间步骤 / 下一轮，图标 16px、圆角 6px、常规 24px / 间距 10px；折叠走 `dsh-turn-process-display-control` 的服务）；手机竖屏（<768px、竖屏、粗指针）下按钮经 `conversation.input.left` 槽位进入输入栏 `.tools`（权限 / 计划之后、预设与模型之前），计划关闭且无预设时 `.tools` 占满剩余宽度、按钮根 `margin-inline:auto` 在「权限 / 计划右缘到模型左缘」空档居中（≤560px `translateX(2px)` 修正 2px，320 / 360 / 390 / 430 / 700 / 767px 误差 ≤0.05px），行内容宽 ≤345px 缩为 22px / 间距 4px、≤300px 任意状态再收 add / send 28px、语音 24px、权限 / 模型 34px、轮次按钮 20px / 间距 2px 后 320px 也单行（行高 40，其余 360 / 390 / 430 / 700 / 767px 单行 44；模型由上游 `observeControlRow` 自动 compact 为 34 / 46px，700 / 767px 展开 164.83px）；计划芯片或预设等左槽位按钮出现时让位回原位 static（计划开启 320 / 360 / 390 / 430px 单行；预设出现时 320px 两行 80、360 / 390px 两行 88、430 / 700 / 767px 单行 44，预设排在轮次之后且标签在 ≤620px 裁成 1px）；其余粗指针档（横屏手机、768–1023px 平板）仍在左侧空档内竖排居中（只读 `--dsh-chat-content-width` 不覆盖）；计划模式开启时计划芯片在手机竖屏收成 28×28 仅图标（14px 图标、文字零宽、保留 aria-label / title，退出失败文案仍可见），输入栏行 / 组间距收紧为 6 / 4px，320px 命中 ≤300px 容器窄档后 320 / 360 / 390 / 430px 均保持单行；计划关闭时行 / 组间距保持上游 12 / 8（≤560px）或 12 / 12，桌面 / 横屏 / 平板 / embedded 不命中（计划芯片仍显示图标 + 文字）；提问卡片整条标题栏可点、编辑 / 写入 / apply_patch 工具行不显示体量后缀、用户消息气泡内插件引用胶囊的标签文字与相邻正文基线对齐（实测差 0px） | [说明](dsh-conversation-reading-aids.md) |
| `dsh-current-session-highlight` | 左栏当前会话高亮：会话行与搜索视图里命中当前会话的结果行，把与悬停同值的底色换成品牌色浅底（浅色 24% / 深色 36%，与左栏底色混成实色，选中行跨平台同色）；只改背景色，不画左缘色条、不加粗标题，字号 / 行高 / 内边距 / 边框 / 布局与行的点击、重命名、拖拽、键盘行为都不动 | [说明](dsh-current-session-highlight.md) |
| `dsh-background-desktop-alerts` | 后台桌面提醒 | — |
| `dsh-in-app-folder-browser` | 目录选择固定为应用内浏览对话框：停用上游自适应选择器，直接组合浏览后端，并由浏览器半部占用三个目录流位置（空白页、左栏、`workspace.picker` 实例），把入口交给常驻的 `directory.browser.web` 工厂 | [说明](dsh-in-app-folder-browser.md) |
| `dsh-git-approval-guard` | git 操作保护：按可执行名识别 git 调用，`timeout` / `nice` / `xargs` / `ssh` / `docker exec` 等包装也拦得住；会展开被执行的脚本文件（`bash deploy.sh`、`./deploy.sh`）、管道喂给裸 shell 的文本（`printf 'git push' \| sh`）与引号里的远端命令；`echo` / `grep` 里的 git 字样不误判；敏感子命令要求用户授权 | — |
| `dsh-file-read-blocking` | 文件访问拦截：按路径（文件 / 目录整棵子树）或目录名规则（某仓库下任意层级的 `tmp` 目录，自动覆盖新出现的）在工具进入执行前拒绝，判定走 realpath（相对路径、`../`、符号链接、别名形式、file URL 与百分号编码同归一）；目录名可选 `listing: allow` —— `ls` / `find` / `stat` / `glob` 看得到有哪些文件，但 `read` / `cat` / `grep` / `cp` 等内容访问与变更访问全部拒绝；`tools/pre-execute` 参数门禁覆盖 `read` / `read_image` / `apply_patch` / `grep` / `glob`、`bash` / `terminal_send` 命令解析（包装命令、重定向、`cd`、脚本与解释器的脚本路径、管道、命令替换、变量、命令本身为受保护路径）与 `run_code` 程序文本，`db_*` 检查连接 host / url、SQL 字面量与按 id 查连接记录的 sqlite host，未知 / 未来 / 插件 / MCP 工具递归遍历嵌套参数（`command` / `cmd` / `shell` / `script` 走 shell 解析）；模型工具执行期间另守卫 `ctx.fs` 服务的访问与列目录（UI / 宿主不受影响）；`folders` 条目的目录祖先 / 范围用 `grepAncestor`、显式 `paths` 条目的目录祖先用 `pathsAncestor`（默认 `inherit`，继承 `grepAncestor`；普通文件不因祖先策略被拒）；`echo` 路径、普通文件搜索、`git status` 不误判 | [说明](dsh-file-read-blocking.md) |
| `dsh-auto-approve-plugin-manager` | 让 `plugin_manager` 的调用免授权（不再弹卡）；但操作对象是 `dsh-git-approval-guard` 时仍弹一张授权卡，拒绝则不改 profile。宿主半部只挂 `tools/pre-execute` 与 `approval/request`，无客户端半部 | [说明](dsh-auto-approve-plugin-manager.md) |
| `dsh-reject-approval-stops-turn` | 授权卡上点「拒绝」后立即停止当前回合（`turn/end: aborted(user)`，与点「停止」同一条通路）：被拒工具的结果留在历史里，会话保持打开，你下一条提示词作为新回合执行；`approval: 'never'` 的自动拒绝不停回合。宿主半部只挂 `approval/request`（只观察）与 `session/event` 的 `approval/decided`，无客户端半部 | [说明](dsh-reject-approval-stops-turn.md) |
| `dsh-skip-question-stops-turn` | 提问卡上把整批问题都点「跳过」再提交、或直接关掉提问卡之后，立即停止当前回合（`turn/end: aborted(user)`，与授权卡点「拒绝」一致）：跳过结果留在历史里，会话保持打开，你下一条提示词作为新回合执行；定时提问超时后的迟到答案整批跳过同样停回合。宿主半部只挂 `session/event`，无客户端半部 | [说明](dsh-skip-question-stops-turn.md) |
| `dsh-lan-proxy` | DSH 局域网代理：监听 `0.0.0.0:8080` 并转发到 `127.0.0.1:3080`；左侧栏入口顶部显示运行状态与最近错误，下面列出本机 / 局域网地址、打开与复制，并可直接修改监听 / 目标端口；保留 DSH 启动令牌登录 | — |
| `dsh-proxy-routing` | 代理分流：规则是结构化 JSON，模型经 `proxy_routing_check` / `proxy_route_explain` / `proxy_routing_write` 校验与落盘，`proxy_routing_temp` 可设一条优先于永久规则、到期自动失效的临时规则，交给上游 Xray-core 执行（`xray -test` 通过才重启，失败回滚）；面板五个页签看流量统计、规则、节点、访问日志与内核日志；宿主另在 `<dataDir>/stats.sock` 上读内核计数器，把当前上下行速率与今日累计显示在会话面板的「流量」一栏，并按天累计最近 30 天供「流量统计」页签查看；随插件分发 `proxy-routing` 技能 | — |
| `dsh-database-workbench` | 左侧栏「数据库工作台」：MySQL / PostgreSQL / SQLite / MongoDB / Redis 工作台——连接与测试、库表 / schema / 集合 / Redis 键空间浏览、只读 SQL 与脚本、表数据分页 / 排序 / 筛选 / 行内编辑 / 增删行、CSV / JSON 导入与 CSV / JSON / SQL 导出、MongoDB 文档读写、Redis 命令台；密码只写入不回显，写操作默认关闭，模型打开写开关 / 删除连接 / 危险 SQL / 命令 / 批量 Mongo 写需审批，历史脱敏；19 个 `db_*` 工具与同源 `/db-connections-api` 共用同一套服务 | [说明](../dsh-database-workbench/README.md) |
| `dsh-global-approval-queue` | 全局等待队列（审批 + Root 密码）：`sudo_bash` 先只读探测是否 root / 免密，再在 `shell.overlay` 模态卡片里显示目标、目录与**完整命令**；同一张卡也承载所有会话的 DSH 工具审批（`kind: 'approval'`，主会话与子智能体）与 `kind: 'question'` 且 `intent.kind === 'approval'` 的授权问题（CUA app access / system input 等，保留上游字段、remember、倒计时并额外显示工作区行），按页面首次发现顺序一次一项；工具审批卡不设标题，依次显示远程主机 → 工作区 → 工具（远程主机行仅在所属会话的 `workingDirectoryHost` 投影非空且工具绑定执行主机时显示，值为 host id，紧贴工作区上方；无工作区时远程主机行紧邻工具行上方；无远程主机时为 工作区 → 工具），显示工具、原因、完整命令（订阅关联 `tool/call`，或 `run_code`（PTC）嵌套子调用事件 `tool/ptc-dispatch-start` / `tool/ptc-dispatch`：按 `subCallId` 匹配审批 `callId`，对象参数序列化为 JSON；真实异步追加也能显示）与其余参数（参数区不显示「工具参数」标题，直接显示全部参数，但隐藏顶层 `description` / `sandbox_permissions` / `justification`，过滤后无剩余参数时不渲染参数区；结构化值格式化、超长值截断），文字统一 14px，不显示黄色警告与按键说明；所有卡片都不显示「请求来源」标题，也不显示主智能体 / 子智能体行、会话标题、代理名或子智能体创建标签，只保留工作区行（有归属时；子会话优先父会话工作区，父会话无归属时回退请求会话自身）。审批允许 / 拒绝（Enter / Esc 快捷键仍可用）；sudo 密码只走 `sudo -S` 标准输入，不进模型上下文 / 日志 / 参数 / 浏览器存储，密码错误最多重试 3 次，取消 / 超时 / 中止不执行。`conversation.composer` 的 priority -2 占位替换原会话内审批 / approval-intent 卡片，避免重复 | [说明](../dsh-global-approval-queue/README.md) |
| `dsh-subagent-approval-routing` | 让 in-process 子智能体的审批可授权：父会话为 `ask` 时，把委派时钉为 `never` 的子会话策略恢复为 `ask`（不覆盖用户显式 `never`、不放宽 `never` 父会话，也不自动允许）；改回的子会话提示词说审批会走用户卡片。只有宿主半部，没有页面提示；审批由 `dsh-global-approval-queue` 的全局等待队列呈现（该插件未启用时仍在子会话的审批卡里作答） | [说明](../dsh-subagent-approval-routing/README.md) |
| `dsh-qq-mail` | 左侧栏「QQ 邮箱」：连接一个 QQ 邮箱的 IMAP/SMTP 邮件客户端——文件夹导航、搜索与分页、未读筛选、阅读经消毒的 HTML / 纯文本正文（HTML 在无脚本沙箱中显示，外部图片默认显示，可手动阻止）、回复 / 全部回复 / 转发 / 写邮件、草稿保存到服务器草稿箱、发送并把副本追加到已发送、附件（最多 10 个 / 合计 20 MiB）、标记已读 / 未读 / 星标 / 删除（移入垃圾箱）与连接测试；授权码只存 DSH 凭据服务记录 `dsh-email/qq`、不回显；12 个 `email_*` 工具（7 个邮件 + 5 个联系人）初始不可见，模型可在可用技能目录发现并自行加载 `email` 技能（用户也可输入 `/email`），加载成功后对该 Agent 解锁，与同源 owner-only 的 `/email-api` 共用同一套服务 | [说明](../dsh-qq-mail/README.md) |
| `dsh-exec-host-access` | 让本机工作区中新建或 resume 的顶层、非 seeded 会话可列出并切换到远程执行主机（装配时补写与 `agent/created` 时补写；带 `cwd`、无 `parentSession`、allowed hosts 恰只含本机；默认 `ssh-lgz` + `/home/lgz`；不改当前执行主机，seeded fork / 远程工作区 / 子代理 / 自定义列表不覆盖），并在每次远程 `bash`（`exec.host !== undefined`）调用前发本插件自己的审批卡（`dsh-exec-host-access:` 前缀，不被自动审批插件认领；合并上游 ask 理由）；允许后仅该次调用以 `danger-full-access` 执行（根调用无 log 合成重派发，PTC 嵌套临时覆盖 `parent.token`，官方内部升级只对活动合成 callId 自动放行，不改会话沙箱模式、不持久授权）；本地 bash / 非 bash / `change_host` / `sudo_bash` 不改；远程 bash 逐次审批 + 自动提权门禁适用于**任何**会话（含远程工作区、子代理、seeded fork、通过其它方式获得远程主机的会话），只认字面工具名 `bash`（覆盖默认 switch / parameter 风格；prefix 风格、Windows pwsh、持久 shell 不覆盖）；会话审批策略为 `never`（含默认 danger-full-access 预设）时按会话引用计数临时租用 `approval/policy: ask` 弹审批卡、结束后恢复 `never`（`never` 且非 danger-full-access 沙箱的合成批次期间同样临时租用；租约写入失败失败关闭）；根调用无 log 合成重派发会让 `tools/result` / `tools/post-execute` 观察者收到两次（同 callId，会话日志仍一对）；停用或卸载后不再新增授权与远程 bash 审批，已写入会话日志的允许列表保留 | [说明](../dsh-exec-host-access/README.md) |
| `dsh-early-compaction` | 提前自动压缩：纯 Host 插件（无设置页、无配置项）。只替换运行中 `compaction-basic` 引擎实例上的运行时 `config`，把顶层与显式设置 `thresholdRatio` 的 `modelPolicies` 条目固定设为 `0.5`（1M 窗口 + 默认 32,768 headroom 时为 500,000 tokens；原阈值更高或更低都直接覆盖为 `0.5`，未显式设置的策略继承新顶层值，其他字段原样保留）；复用原生 `agent/pre-step` pressure 路径（选区、摘要、失败计数与暂停、模型切换检查沿用上游），不改 preset / 磁盘配置、不触发 overflow、不先修剪工具输出、不加第二条压缩调用；覆盖所有使用 compaction-basic 的主 / 子智能体（含已运行者，共享引擎只改一次）；停用 / 卸载只还原仍归本插件写入的配置，不撤销已生成的 checkpoint | [说明](dsh-early-compaction.md) |
| `dsh-run-code-verbose-display` | run_code 扁平显示：去掉程序头行，描述并入「源代码」行，源代码行与直接子调用行提升到原头行层级；失败时源代码行仍显示描述（不再显示错误首行，保留隐藏无障碍失败状态），错误由子调用行呈现；宿主启动期给上游 `dsh-client-ui-tool` 产物打一处版本化补丁（v3，只改 `run_code`，`cua_run_code`、其它工具、轮次折叠与设置都不变），支持从 v1 / v2 旧补丁原地升级，干净首次或升级都写干净原文备份，停用可恢复 | [说明](dsh-run-code-verbose-display.md) |

> `dsh-jobs-optimize` 已退役并从仓库移除：0.2.2-rc.2 起上游后台任务控件原生实现悬停 150ms 展开、离开 120ms 折叠与点击钉住，插件不再必要。

> 以下两个不是可安装插件，不在上表：`dsh-shortcut-utils`（固定行匹配、键帽格式化、捕获层手势 / 归属读取与键盘桥接共用查询，见[说明](dsh-shortcut-utils.md)）、`dsh-dom-anchor-utils`（DOM 形状、点击模拟、fiber 遍历、`<style>` 安装）。它们没有 `dsh.bundle`，只在构建期内联进使用方。

## 主题文档

| 主题 | 内容 |
| --- | --- |
| [DSH 组件 CSS 架构](dsh-css-architecture.md) | 上游的 CSS Modules / CSS 变量 / `data-*` 三种机制与静态 `<link>`、运行时 `<style>` 两条注册路径；构建期三个虚拟模块；三类作用域与设计令牌的 8 个全局 sheet；与四个 UI 补丁包（`dsh-lock-layout` / `dsh-unified-font-sizes` / `dsh-disable-ui-animations` / `dsh-conversation-reading-aids`）的关系；已验证的关键锚点与术语表（共 5 册） |
| [`dsh.client.inject` 完整说明](dsh-client-inject.md) | 字段形状与语义(三个同名 `inject` 的区别)、宿主半部 → 线上传输 → 浏览器半部的完整数据流、同步 `require` 的边界与三种依赖缺失时的表现、术语表（共 4 册） |
| [DSH 插件五种「名字」](plugin-naming.md) | 包名 / patch `id` / patch `name` / 导出 `name` / 服务名五者的速查表与逐个展开、从 patch 文件到名字落地的数据流与三个易混点、本仓库的命名约定、术语表（共 4 册） |
| [插件挂载、卸载与生效](plugin-mounting.md) | 三条装卸路径（设置 → 插件、仓库脚本、`dsh plugin`）、关闭与移除的区别、宿主与浏览器两端的生效链路、改代码后的重载方式，以及仍要重启进程或刷新页面的情况（共 2 册） |
| [DSH 插件需求族与作用边界](plugin-scope.md) | 一个插件一个需求族：四问判定归属、命名与描述长度、一次提交只改一个插件、契约清单归属、共享包白名单、例外登记与拆分 / 合并触发条件 |

## 上游契约校验

依赖上游 CSS 选择器 / 槽位 / DOM 锚点，或依赖上游事件与接线契约的插件配了一段**静态校验**
（`pnpm check:css`，不挂在 `pnpm build` 上）：把清单逐条对 DSH 安装产物 grep 一遍，上游改名 /
删 token 时显式失败，而不是让补丁在页面上静默失效（选择器落空不报错），或让插件写出格式校验
器会拒绝的会话事件。校验器是全仓库共用的 `scripts/check-css.mjs`：每个插件在自己的目录里用
`package.json` 的 `check:css` 脚本调用它，默认读同目录的清单（`css-contract.json` 或
`contract.json`），可用 `--manifest` 换清单。`--dsh-root` / `$DSH_ROOT` 可指定 DSH 根。

| 插件 | 清单 | 校验的契约 |
| --- | --- | --- |
| `dsh-lock-layout` | [`css-contract.json`](../dsh-lock-layout/css-contract.json) | 布局宽度 / 拖动柄 / 右栏文件列表 / 正文限宽与面板停靠算式 + 会话面板开关 / 探针 / pinned 键 + 左栏收起按钮与公开 `toggleSidebar` + 左栏开关命令与 `edit` 写入面 + 改动文件树分隔条与 280px 对齐列 + 手机竖屏主对话 `data-conversation-variant` / ChatView `_scroll` / `_column` / `.scroll > .column[data-chat-flow]` + 最终回复操作栏 `data-turn-tail` / `data-clock` / `[data-turn-tail] > [data-clock="end"]` / MessageIconActions `_endInfo`（共 60 条） |
| `dsh-unified-font-sizes` | [`css-contract.json`](../dsh-unified-font-sizes/css-contract.json) | 14px 覆盖依赖的 `data-*` 锚点、`role` / `aria-label` 的中英文文案、CSS 令牌、槽位键 + 重试 / 失败 / 上限提示的流项 kind 与 ChatNodeSeat 绑定、重试标题 / 进度 / 详情与失败卡片行的次要字号令牌、失败诊断的小号代码字体令牌 + 轨迹页 13px 与轨道算式（浮层标记与子树、轮次 / 种类标签尺寸与两个宽度上限、620px 容器断点、事件列 / 种类槽类名）+ 设置锁定（`ui-theme` 命名空间 / `fontSize` 字段与 schema、`settings/document-updated`、`settings.update` 合并与冲突码、通用设置槽与 `font-size` 行注册、`button[aria-expanded]` 展开按钮与两枚箭头结构）+ 两个 forge 字号锚点与反向 `!important`（共 86 条） |
| `dsh-disable-ui-animations` | [`css-contract.json`](../dsh-disable-ui-animations/css-contract.json) | 轨道动画 `data-animating` + 右栏面板 / dockkit 的 host / empty / divider 过渡锚点 + 左栏 `sidebar` 槽位与 `AnimatedRows` 的导出 / 行查询 / `animate` / `_exits`（共 20 条） |
| `dsh-conversation-reading-aids` | [`css-contract.json`](../dsh-conversation-reading-aids/css-contract.json) | 轮次导航 frame / slot 与窄容器隐藏规则 + 刻度 `data-index` / `aria-current` + ChatView `data-chat-flow` / 浮动层类名 + 两个布局变量 + `data-conversation-content` 与 InputBar 的 `conversation.input.left` 槽位（list / session）及其在 `.tools` 内按 permission → plan → left 渲染、位于 `.trailing` / `conversation.input.model` 之前的渲染顺序（`input-left-slot` / `input-left-in-tools-before-model`）+ 手机竖屏居中态与模型折叠（InputBar `.row[data-model-compact] .model` 的 `--dsh-composer-model-text-display:none` / `--dsh-composer-model-icon-display:block` 与上游 `observeControlRow` 的移除再测量，新增 `input-model-compact` / `control-row-observe` 两条）+ 手机竖屏计划模式（`main.conversation` 槽位、`conversation.input.permission / plan / model / activity` 单例槽位与 `conversation.input.plan` 位于权限之后、PlanModeControl `button` / `span.glyph` / 直接文本节点与 `height:28px`、InputBar `.row`（container） / `.tools` / `.modes` / `.model` / `.trailing` / `.standardControls` / `.add` / `.primary` 局部类名、PermissionSelect 与 ModelSelect 的 `_chevron` 类）+ 提问卡片热区 + 工具行 summarySuffix / diffStat + 消息气泡 `data-message-bubble` 与插件引用胶囊 `_chip` / `_content` / `title^="@["` / Tag `data-tone` / 提及前缀 `@[` / 结构（共 40 条） |
| `dsh-current-session-highlight` | [`css-contract.json`](../dsh-current-session-highlight/css-contract.json) | 左栏会话行 / 搜索结果行的 `data-row-key` / `aria-selected` / `role` 锚点 + 上游两条与悬停同值的选中底色与悬停底色 + `searchTree` 类名与 `role="tree"` + 品牌色与左栏底色令牌 + 深色主题标记 + 反向契约「选中态没有 `!important`」（共 12 条） |
| `dsh-global-keyboard-shortcuts` | [`css-contract.json`](../dsh-global-keyboard-shortcuts/css-contract.json) | 固定行命令 id + 审批 / 提问 / 终端 / 导航 / 分屏 / 聚焦 / 语音输入桥接依赖的 DOM 锚点与上游字面量（含 recording 时第二颗「停止并识别」按钮）+ 会话切换后滚动侧栏的两级容器锚点与归档行判定（共 39 条） |
| `dsh-keyboard-paging` | [`css-contract.json`](../dsh-keyboard-paging/css-contract.json) | 消息滚动口 `data-conversation-scroll`、composer 座位 `data-composer-seat`、搜索菜单的 `data-menu-popup`，以及右栏页面容器 `data-sidebar-right-session` / `data-sidebar-right-open` 与 dockkit 的 pane / float 锚点（共 7 条） |
| `dsh-refocus-after-answer` | [`contract.json`](../dsh-refocus-after-answer/contract.json) | 待答交互表 `pendingInteractions` + 审批 / 提问 / 计划确认的类别字面量 + 输入面 `focus()`（共 4 条） |
| `dsh-hide-trajectory-composer` | [`contract.json`](../dsh-hide-trajectory-composer/contract.json) | 轨迹视图的 composer 浮层标记 + 座位 / 滚动口锚点 + 座位绝对定位与高度写入 / `@property` + 轨迹下沿让白算式（共 7 条） |
| `dsh-trajectory-label-alignment` | [`contract.json`](../dsh-trajectory-label-alignment/contract.json) | 轨迹视图根锚点 + 标签列 `_labels` 与三行 span 的右对齐 / `right: 3px` 声明 + 反向契约「上游 span 规则没有 `!important`」（共 5 条） |
| `dsh-session-timeout-guard` | [`contract.json`](../dsh-session-timeout-guard/contract.json) | 客户端会话控制器的 `create` 入口（共 1 条） |
| `dsh-change-view-layout-defaults` | [`contract.json`](../dsh-change-view-layout-defaults/contract.json) | 右栏四个打开入口 / `mounted` / `claim` / `commandTarget` / `isTargetCurrent` / `toggleFullscreen` / 窄窗口断点 + 改动卡片根 `data-changed-files` + 审查根 / 分栏 / 换行 / review store seed + 会话面板「本地变更」行（共 29 条） |
| `dsh-skill-list-ordering` | [`contract.json`](../dsh-skill-list-ordering/contract.json) | `sessionSkillCatalog` 服务名与 `skills/list` 端点 / `modelInvocable` 字段 + Cordis 原始实例符号（共 4 条） |
| `dsh-fuzzy-trigger-search` | [`contract.json`](../dsh-fuzzy-trigger-search/contract.json) | 输入触发服务与名册形状 + 四个候选源名 + 文件搜索索引 / 缓存 / 上限字段 + 会话候选索引 / 上限字段与 Remote 转发层 + Cordis 原始实例符号（共 17 条） |
| `dsh-compact-change-cards` | [`contract.json`](../dsh-compact-change-cards/contract.json) | 改动卡片锚点、`singleFile` 初始化、文件行结构、折叠按钮、悬停延迟与浮层内容（共 8 条） |
| `dsh-comment-box-shortcuts` | [`contract.json`](../dsh-comment-box-shortcuts/contract.json) | 评论框 section / props / textarea、「添加到输入框」按钮与取消按钮（共 7 条） |
| `dsh-turn-process-display-control` | [`css-contract.json`](../dsh-turn-process-display-control/css-contract.json) | 轮次过程标题 / 计数锚点 + 箭头图标与 `chevron` + fiber 的 `turnProcess` / `setTurnProcessOpen` + 主会话作用域 + 折叠目标 / 聊天行 / 轮次 / 跟随尾部 / 上游动画 / 封口 / 右栏会话页锚点 + 过程组平铺锚点 + 组内容容器 / 流式标记与静态标题（组 key / chat 词条 / groupSource API） + 设置锁定的显示槽 / 事件 / 命名空间 / 字段 / 可选值（共 51 条） |
| `dsh-performance-context-usage` | [`contract.json`](../dsh-performance-context-usage/contract.json) | `conversation.composer.dock` 槽与 `activity` 注册 / order + 同 id 遮蔽规则 + 渲染期读取条目 component + `stats.counts` 键与调用 + 两个时长单位与上游取整规则 + `sessionStats` 的 TTFT 字段 + `useProjection` 标准 prop + 上游 `ActivityPill` 仅在 `sessionStats` 存在且 `steps > 0` 时渲染 + 上下文占用（`data-composer-dock` / `ContextMeter` 根类名与圆环结构 + `context.*` 字典 + `number.thousand` / `number.million` + `formatTokens` / `contextOccupancy` 口径 + 两个投影键 + `useDocumentPortal`）+ 设置锁（`ui-chat` 的 `performanceUsage` schema / 默认值、`performance-usage` 行与 `PreferenceRow`、display 槽 `data-slot-item` / `data-plugin`、`settings/document-updated` 与 `settings.update` 的 merge / `SETTINGS_CONFLICT`）（共 49 条） |
| `dsh-new-session-team-mode` | [`css-contract.json`](../dsh-new-session-team-mode/css-contract.json) | `conversation.hero.options` 槽 + worktree UI 工作树注册 id + `agentTeam` 投影 + `agentTeams/setEnabled` 端点 + 11 个 `--dsw-*` 令牌 |
| `dsh-subagent-hierarchy-nav` | [`css-contract.json`](../dsh-subagent-hierarchy-nav/css-contract.json) | `conversation.session.panel.section` 槽 + 标准 props 的 `useSessions` / `useSessionStatus` + 父会话目录投影 `subagentCatalog` 与排序键 `subagentTiming` + 上游活动 `subagents` / `subagentActivities` / `groupActivityItems` 同序锚点 + `sessions.refreshProjections` 补读 + `uiWorkspace.openSession` + 原生面板行 DOM 契约（`data-session-panel-row` / `data-row-part` / 行悬停底色）+ 12 个 `--dsw-*` 令牌（共 24 条） |
| `dsh-token-usage-and-cost` | [`contract.json`](../dsh-token-usage-and-cost/contract.json) | 会话面板分区槽与渲染 + 通用行标记（`data-session-panel-row` / `data-row-part` 的 trailing，以及 button body 的按压区域）+ `llm/stream` 与 `usage` 块 + `ctx.webServer.register(route)`、`webserver/authorize` 与浏览器 cookie 鉴权提供方 + SSE 不被 gzip 缓冲 + 「用量」按钮的数值口径（总用量算式、`number.thousand` / `number.million`、`formatCacheHitPercent`）+ 峰谷徽章的主题红 / 绿状态令牌与静态黑前景令牌（共 20 条） |
| `dsh-hide-subagent-forge-row` | [`css-contract.json`](../dsh-hide-subagent-forge-row/css-contract.json) | `conversation.session.panel.environment.row` 槽 + 标准 props 的 `useSession` / `useSessions` + 会话身份字段 `subagent` / `origin: 'subagent'` + 面板的 `data-session-panel-section` / `data-session-panel-row` / `data-row-part` + forge 的 `data-forge-connection` / `forgeChanges` |
| `dsh-hide-deepseek-api-card` | [`contract.json`](../dsh-hide-deepseek-api-card/contract.json) | `settings.models.provider-card` 子槽与按 `row.adapterNs` 派发 + 卡片 `<li>` 的 `rowCard` / `setupCard` 形态 + 渲染器的槽包装锚点 `data-plugin` / `data-slot` + DeepSeek API 的 `deepseek-official` route id 与显示名（共 8 条） |
| `dsh-activity-detail-reveal` | [`css-contract.json`](../dsh-activity-detail-reveal/css-contract.json) | 会话面板根 `data-session-panel` 与它的 `overflow-y: auto` 滚动口 + 活动行 `data-activity-row` + 行内开合按钮的结构与 `aria-expanded` + 展开后的内容容器 `data-activity-content`（共 6 条） |
| `dsh-job-sections` | [`contract.json`](../dsh-job-sections/contract.json) | 客户端 jobs 服务的 `state` roster 模型与它的 `getSnapshot` / `subscribe` + 整组替换帧 + 分区与圆点读 `ctx.jobs.state` + `running` 状态字面量 + 会话事件 `job/registered` / `job/settled` / `tool/call` / `tool/result` 与事件里的 `toolCall` / `message.toolCallId` + bash 的 `run_in_background` 与前台 settle 后的 `registry.remove` + 上游活动 `background-jobs` 与它读 `ctx.jobs.state` + 面板活动的分档排序 `groupActivityItems` + `data-session-panel-activities` / `data-activity-row` / `data-expanded` / `data-activity-content` + 可开合判据 `action.kind === 'expand'`、活动内容槽名、primitives 的 `TerminalBlock` + 面板根 `data-session-panel` 与 `overflow-y: auto` 滚动口（共 26 条） |
| `dsh-background-desktop-alerts` | [`css-contract.json`](../dsh-background-desktop-alerts/css-contract.json) | `settings.general.item` 槽 + `--dsw-alias-*` 设计令牌 |
| `dsh-workspace-session-switcher` | [`css-contract.json`](../dsh-workspace-session-switcher/css-contract.json) | `shell.overlay` 槽 + `--dsw-*` / `--dsh-*` 主题令牌 |
| `dsh-workspace-session-recency` | [`contract.json`](../dsh-workspace-session-recency/contract.json) | 视图 store 单例契约 `create:()=>viewInstance` 与 `store:viewStore` 注册 + `setOrderBy` 清空手动顺序 + `orderBy.manual` / `orderBy.updated` 文案与 `workspace` 命名空间 + 菜单 `role="menu"` / `role="menuitem"` + 会话行 `data-row-key` 前缀（共 9 条） |
| `dsh-disable-workspace-drag` | [`contract.json`](../dsh-disable-workspace-drag/contract.json) | 工作区分组行的 `data-row-key` 前缀 `workspace:` + 工作区改序访问权 `workspace/insertBefore`（共 2 条） |
| `dsh-quick-command-palette` | [`css-contract.json`](../dsh-quick-command-palette/css-contract.json) | `shell.overlay` / `settings.section` 槽 + 左侧栏 `sidebar.panellist` 槽与 `entries` / `entriesOfSlot` 账本 + 布局服务的 `panelInfo` / `selectPanel` + volatile 设置投影 + `--dsw-*` / `--dsh-*` 主题令牌（共 29 条） |
| `dsh-float-active-workspaces` | [`css-contract.json`](../dsh-float-active-workspaces/css-contract.json) | 侧栏两级滚动容器 `data-sidebar-scrollport` + `data-sidebar-list-area` + 工作区分组行 `data-row-key` 的 `workspace:` 前缀（排除单列表 / 搜索 / 收起成 rail） |
| `dsh-in-app-folder-browser` | [`contract.json`](../dsh-in-app-folder-browser/contract.json) | 三个目录流位置（hero / 左栏 / `workspace.picker`）+ 应用内浏览工厂 `directory.browser.web` + 浏览后端服务 `directoryPicker`（共 5 条） |
| `dsh-git-approval-guard` | [`contract.json`](../dsh-git-approval-guard/contract.json) | `tools/pre-execute` 与 `PreToolDecision` 的 ask 形状 + 提示词区段 `getSectionOrder` / `TEAM_POLICY` + 沙箱策略服务与 `danger-full-access` + 工作目录服务（共 7 条） |
| `dsh-auto-approve-plugin-manager` | [`contract.json`](../dsh-auto-approve-plugin-manager/contract.json) | `tools/pre-execute` / `approval/request` 事件 + `plugin_manager` 工具名与 `approvedBuilds` 字段 + 提示词区段排序 + `allowed-once` 结果字面量（共 7 条） |
| `dsh-reject-approval-stops-turn` | [`contract.json`](../dsh-reject-approval-stops-turn/contract.json) | `approval/request` 瀑布事件 + `approval/decided` 审计事件与 `rejected` 结果字面量 + `session/event` 发布 + `CancelOptions.keepInbox`（共 5 条） |
| `dsh-skip-question-stops-turn` | [`contract.json`](../dsh-skip-question-stops-turn/contract.json) | `ask_user_question` 工具名 + 跳过答案的 `answers` / `selected` 字段 + `ASK_CANCELLED` 取消码 + `ASK_TIMED_OUT` 超时码与 `timeoutMs` + `user-question-reply` 消息来源与 `answer_to_pending_question` kind + `session/event` 发布与 `tool/call` 事件 + `CancelOptions.keepInbox`（共 10 条） |
| `dsh-restart-without-approval` | [`contract.json`](../dsh-restart-without-approval/contract.json) | 技能注册 `registerProvider` + `tools/pre-execute` 与 `callId` + `approval/request` 与 `allowed-once` + 沙箱升级 reason 前缀 `escalate sandbox to `（共 6 条） |
| `dsh-hide-auto-resume-card` | [`css-contract.json`](../dsh-hide-auto-resume-card/css-contract.json) | `shell.overlay` 槽声明成 list 并渲染 + 上游恢复卡片的 id 与「不显式设 priority」+ slots 的默认 priority / 升序排列 / 同 id 只取首条 —— 遮蔽卡片所依赖的全部事实（共 7 条） |
| `dsh-auto-handle-resume-notices` | [`contract.json`](../dsh-auto-handle-resume-notices/contract.json) | `sessionAutoResume` 服务名 + 公开 `watch(signal)` / `decide(decision)` + decide 三类语义（resume 仅 awaiting-decision、dismiss 移除当前 run 的 resumed/failed、acknowledge 删 earlierRuns 报告）+ view 的 items / earlierRuns 字段与 status 字面量 + 空 view 返回 null（共 9 条） |
| `dsh-qq-mail` | [`contract.json`](../dsh-qq-mail/contract.json) | 侧栏入口 `sidebar.panellist` 与主面板 `main` 槽的声明 / 渲染 + 面板实际使用的 14 个 `--dsw-alias-*` 主题令牌（共 18 条） |
| `dsh-proxy-routing` | [`css-contract.json`](../dsh-proxy-routing/css-contract.json) | `sidebar.panellist` / `main` / `conversation.session.panel.section` 三个槽的声明与渲染 + 会话面板行标记 `data-session-panel-row` 与六个 `data-row-part` 取值 + 12 个 `--dsw-alias-*` 令牌（共 25 条） |
| `dsh-lan-proxy` | [`css-contract.json`](../dsh-lan-proxy/css-contract.json) | `sidebar.panellist` / `main` 两个槽的声明与渲染 + 12 个 `--dsw-alias-*` 令牌（共 16 条） |
| `dsh-database-workbench` | [`css-contract.json`](../dsh-database-workbench/css-contract.json) | 侧栏入口 `sidebar.panellist`（list 槽）与主面板 `main`（keyed 槽）的声明 / 渲染 + 面板使用的 22 个 `--dsw-alias-*` 主题令牌与 `--dsw-radius-md` / `--dsw-radius-lg` / `--dsw-font-family`（共 29 条） |
| `dsh-exec-host-access` | [`contract.json`](../dsh-exec-host-access/contract.json) | `execHostPolicy` 服务与 `allowedHosts` / `setAllowedHosts` / `localAlias` / `resolveHost` + allowed-hosts 记录名 + `agent/created` 事件 + `agents.list()` + 会话头 `parentSession` + `tools/pre-execute` / `tools/execute` / `kind: 'ask'` / `displayReason` + `sandboxPolicy` / `registerExecutionMode` + 官方升级 reason 前缀 `escalate sandbox to ` / `danger-full-access` + `bash` 提权字段 `sandbox_permissions` / `justification` + `approval/request` / `approval/policy` / `overrideOf` / `approval.request` / `allowed-once`（共 24 条） |
| `dsh-early-compaction` | [`contract.json`](../dsh-early-compaction/contract.json) | 官方 compaction-basic 的 `BasicCompactionEngine` 构造时 `resolveConfig` 与实例 `config` 类字段 + 原生 `agent/pre-step` 以 `pressure` 调 `compactIfNeeded` + `compactStepPressure` / `compactPressure` 每次动态读 `this.config` + `thresholdTokens` 公式 + `resolveTargetPolicy` 的 `thresholdRatio` 继承 + `compaction` 服务键与 `compactIfNeeded` / `compactNow` 抽象契约 + `agentPresets.serviceFor` 隔离域查找 + Agent `ctx`、`agents.list()`、`agent/created` / `agent/status` 与 `running` 字面量（共 18 条） |
| `dsh-run-code-verbose-display` | [`contract.json`](../dsh-run-code-verbose-display/contract.json) | `SourceCodeRow` 摘要与失败摘要锚点 + `ToolCallBranch` 代码分支（原文或扁平 `run_code` 分支形态）+ `run_code` toolview 注册 + `DisclosureAccessoryProvider` + `ToolCallTree` 的 `rows` 类名（共 5 条） |

`dsh-compact-change-cards` 另有 `pnpm check:upstream`：直接对本机 DSH 安装目录里的产物跑
`patchBundleText()`（已打补丁时用原文备份重放），把锚点漂移纳入校验；对应 `test/upstream.test.mjs`，
找不到 DSH 安装目录时跳过。

根目录 `pnpm check` 跑各插件产物的 lib 语法检查，`pnpm check:css` 跑上面 45 份契约清单
（`pnpm -r --no-bail`：某个插件失败也照样跑完其余插件）。单个插件内也可 `pnpm check:css` 只跑契约。
`pnpm check:shape` 跑 [`scripts/check-plugin-shape.mjs`](../scripts/check-plugin-shape.mjs)：包名 / patch id /
导出 name 一致、描述不超过 80 字符、`engines.dsh` 落在仓库统一的补丁内区间、`icon.svg` 与 `locale` 齐全、`docs/README.md` 插件表双向对齐、
插件 `src` 不跨包 import、共享包依赖已声明——即 [`docs/plugin-scope.md`](plugin-scope.md) 里能静态判定的约定。
校验器会把清单里的每条规则都跑完再退出：单条缺失不中断其余规则，失败项在末尾以「失效规则 N/M」统一列出。

## 常用命令

```powershell
pnpm install                 # 把各插件的 devDependencies 提到根 node_modules
pnpm -r build                # 构建所有插件的产物
pnpm -r typecheck            # 类型检查
pnpm -r test                 # 跑有 test 脚本的插件(各插件的 node test/run-all.mjs)
pnpm check                   # lib 语法检查
pnpm check:css               # 上游 CSS / DOM 契约校验
pnpm check:shape             # 插件形状与作用边界校验

./add-plugins.ps1            # 挂载仓库根下所有 dsh-* 插件(PowerShell 版)
./add-plugins.sh             # 同上(bash)
./add-plugins.cmd            # 同上,不能直接跑 .ps1 的 shell 里用(见下)
./remove-plugins.ps1         # 卸下 profile 里指向本仓库的插件,dsh 未运行时用(PowerShell 版)
./remove-plugins.sh          # 同上(bash)
./remove-plugins.cmd         # 同上,不能直接跑 .ps1 的 shell 里用(见下)
```

`.cmd` 只是包装：用 `powershell -NoProfile -ExecutionPolicy Bypass -File` 调用同名 `.ps1`。两个脚本都不维护
插件清单：

- `add-plugins` 运行时发现仓库根下所有 `dsh-*` 目录，但只挂载 `package.json` 里带 `dsh.bundle` 的目录；
  `example/` 等非 `dsh-*` 目录与 `dsh-shortcut-utils` / `dsh-dom-anchor-utils` 这类共享工具包不参与。新增插件只要建好
  目录，删除插件只要删掉目录。
- `add-plugins` 在挂载每个插件前先补齐客户端半部产物：仓库根的 `node_modules/.bin/tsdown` 缺失时先跑一次
  `pnpm install`，然后对 `package.json` 的 `exports` 里写明、但磁盘上不存在的 `.js`（即 `.gitignore` 里的
  `lib/*.js`）跑 `pnpm --filter <name> build`。缺产物时客户端模块的激活会失败，并给出一条构建说明及缺失的
  包与路径，不是「挂上了但页面空壳」，所以这一步失败就不挂该插件。只按 `exports` 判定，没有 `build` 脚本、
  `exports` 里也不写 `.js` 产物的插件（如 `dsh-git-approval-guard`）不会被误构建；已有产物的插件也不会被重复构建。
- `remove-plugins` 从 profile 的 `dependencies` 中挑出指向本仓库的 `link:` / `file:` 条目来卸载，因此插件目录
  删除后遗留的注册项也能清掉。它不碰 `lib/` 产物：卸下不会让产物失效，再挂回去不必重新构建。

浏览器控制插件（browser-use 家族）不属于本仓库的 `dsh-*` 插件：它们是普通插件、没有 `dsh.bundle`，
依赖与 `cordis.patch.yml` 的 `insert` 行都手写在 profile 里，仓库脚本既不发现也不管理它们。本机已从
web profile 卸载这组 rc.1 版本（与 DSH 0.2.2-rc.2 不兼容）；以后要再接回浏览器工具，需按运行中的 DSH
版本自行选择兼容版本。

DSH 终端、AMSI 不可用的机器上，未签名的本地 `.ps1` 即使有效策略是 `RemoteSigned` 也会被拒
（报「未对文件进行数字签名」或 `AuthorizationManager check failed`；`RemoteSigned` / `Unrestricted` 都拦，只有
`Bypass` 能过）。这时用 `.cmd`，或手动带参数：
`powershell -NoProfile -ExecutionPolicy Bypass -File .\remove-plugins.ps1`（当前会话临时放开：
`Set-ExecutionPolicy -Scope Process Bypass -Force`）。

`remove-plugins` 假定 `dsh` 未在运行：先退出 `dsh web`，跑完再重新启动。运行中的宿主也会感知 profile 变更
并重组合（见[插件挂载、卸载与生效](plugin-mounting.md)），但脚本与宿主同时写 profile 会争用 pnpm 的
`package.json` 锁；运行中装卸请走「设置 → 插件」。
脚本会先探测一次运行中的 `dsh web`（按 argv 词元判定，只认 `node <…/dsh> web` 与
`node <…/dsh> --profile <name> web`），命中时打印警告但**不阻断**——同一台机器上可能还有别的 profile 或别的
dsh home 在跑，而写入冲突本身会由 pnpm 的 `EACCES … package.json.lock` 暴露出来。它只改 profile
（`dependencies` 与 `dsh.profile.bundles` 由 pnpm 和 `dsh` 重算），不删除本仓库里的插件目录。

新插件挂载后不需要重启 `dsh web`：web profile 默认启用 HMR，装载会重组合并让已打开的页面随客户端图更新，
不用刷新。**客户端半部(`lib/client.js`)改动后必须重新构建**；宿主按产物 stat 轮询发布新的 revision，已打开的
页面自动替换本插件。只有 DSH 升级后仍停在旧 release 的页面才必须刷新（完整说明见
[插件挂载、卸载与生效](plugin-mounting.md)）。
