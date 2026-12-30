/**
 * 字号统一的样式规则：右栏预览 / 文档 / 计划、对话卡片、重试状态行 / 失败卡片 / 输出上限提示、
 * 触发条、后台任务区、子智能体会话树、过程组成员区、改动文件卡片、侧栏时间戳、命令结果行、
 * 授权卡小字与会话面板整棵子树统一 14px，
 * 轨迹视图（账本表格 / 时间轴 / 工具栏）固定 13px。
 *
 * 原则上只改 `font-size`：行高、字重、字体族与颜色保持上游。上游字号声明在各自的 CSS Module 上，
 * 模块样式与插件 `<style>` 谁先生效不归本插件掌握，因此规则一律按「根 + 全部后代」写并带
 * `!important`。主对话正文的**宽度**规则在 `dsh-lock-layout`。
 *
 * 唯一的布局改动在轨迹页：事件列左侧的两个徽标放大到 13px 后，上游按 8px/10px 留的轨道装不下，
 * 本包同时改事件列宽与事件单元格的左内边距（另加轮次标签的行高），算式与边界见文件末尾那一节。
 *
 * 锚点清单见同目录 `css-contract.json`，构建后由 `../scripts/check-css.mjs` 逐条校验。
 */
/** 轨迹视图在 conversation.view 槽里的 list 行根锚点：仅当前视图是轨迹视图时挂载。 */
export const TRAJECTORY_VIEW_ANCHOR = '[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]'

export const CSS = `
/* 右栏预览正文跟随应用字号（默认 14px），代码块同样 14px */
[data-textpreview-body] {
  font-size: var(--dsh-content-font-size, 14px) !important;
  --dsw-font-markdown-code-block: 400 var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--ds-font-family-code);
}

/* 变更审查代码块字体 14px */
[data-changes-review] {
  --dsw-font-markdown-code-block: 400 var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--ds-font-family-code);
}

/* 变更审查 diff 行高 22px（随 --dsh-content-font-delta 缩放） */
[data-changes-review] [data-diff-line] {
  min-height: calc(22px + var(--dsh-content-font-delta, 0px)) !important;
  line-height: calc(22px + var(--dsh-content-font-delta, 0px)) !important;
}

/* 文档表格 / 表头 14px，代码块 14px */
[data-document-markdown] {
  --dsw-font-markdown-table: var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--dsw-font-family);
  --dsw-font-markdown-table-head: 500 var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--dsw-font-family);
  --dsw-font-markdown-code-block: 400 var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--ds-font-family-code);
}

/* 文档行内代码跟随正文 1em */
[data-textpreview-body] [data-document-markdown] :not(pre) > code {
  font-size: 1em !important;
}

/* 计划预览（右栏 PlanPreview）的 Markdown 正文与文档预览同一套字号：代码块 14px / 22px
   （上游 11px / 19px）、表格与表头 14px / 22px（上游 13px / 22px）、行内代码 1em
   （上游 .875em，即 12.25px）。PlanPreview 的 Markdown 根节点是只有构建哈希类名的
   <div class="_markdown_…">，没有 data-*；aria-label 是计划标题、随内容变化，也不能当锚点，
   所以锚在本节自己的 data-plan-preview 上。行内代码那条用元素类型 section 把特异性提到 (0,1,3)：
   上游 .markdown :not(pre) > code 是 (0,1,2) 且同样带 !important，仅靠源码顺序在模块样式
   后注入时会失效；section 是上游渲染的根元素类型，不是位置猜测，由 css-contract.json 的
   plan-preview-section 钉住。代码块与表格只改令牌、不碰 pre / table 元素：上游分别经
   --dsl-code-block-content-font 与 font: var(--dsw-font-markdown-table[-head]) 消费这三个令牌。 */
section[data-plan-preview] {
  --dsw-font-markdown-code-block: 400 var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--ds-font-family-code);
  --dsw-font-markdown-table: var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--dsw-font-family);
  --dsw-font-markdown-table-head: 500 var(--dsh-content-font-size, 14px) / calc(22px + var(--dsh-content-font-delta, 0px)) var(--dsw-font-family);
}

section[data-plan-preview] :not(pre) > code {
  font-size: 1em !important;
}

/* 计划卡片（对话里的持久计划卡，data-plan-card）自身与整棵子树 14px。
   卡片根元素没有 font-size（上游只写 font: inherit），标题 13px、描述 10px、打开按钮 12px
   各自声明在哈希类名上；根元素与后代都要覆盖，并靠 !important 压过后代自己的声明
   （上游 <style> 由模块自注入、挂载顺序不归本插件掌握）。
   锚在 data-plan-card 上：取值是 plan.callId，随每次工具调用变化，所以选择器不带取值；
   属性名稳定，与 data-plan-artifacts / data-plan-preview 是同一套命名。 */
[data-plan-card],
[data-plan-card] * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 卡片内代码块 14px */
[data-chat-flow-kind] pre,
[data-chat-flow-kind] pre code {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 对话流内的行内代码 14px（卡片与最终回答正文都在这棵子树里）。
   上游 .…_markdown :not(pre) > code 声明 font-size: .875em !important，特异性 (0,1,2)；本插件的
   <style> 在启动期挂到 head 前部（实测排在模块样式之前），!important 让平局只剩源码顺序可比，
   所以 [data-chat-flow-kind] :not(pre) > code 这种同为 (0,1,2) 的选择器会输给后注入的模块样式，
   正文行内代码落到 12.25px。把锚点属性重复一次只把特异性抬到 (0,2,2)，命中范围不变，不再依赖
   挂载先后；compact 变体（思考等过程文本，font-size: 1em）本来就继承父级的 14px，这条对它是幂等的。 */
[data-chat-flow-kind][data-chat-flow-kind] :not(pre) > code {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 卡片内表格 14px */
[data-chat-flow-kind] table th,
[data-chat-flow-kind] table td {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 重试状态行 / 失败卡片 / 输出上限提示（流项 data-chat-flow-kind 取 model-retry / turn-error /
   turn-max-tokens）自身与整棵子树 14px。
   ChatNodeSeat 给每个对话流项根写 data-chat-flow-kind=<kind>；重试行的 grouped 与 ungrouped
   两种形态都在同一个 model-retry 根下（grouped 只是根内多一层 retryBesideGroups），根 + 全部
   后代一并覆盖，展开后的重试详情 / 详情按钮 / 失败诊断不用各自找类名。
   上游 .turnErrorRow 与 .retryTitle / .retryProgress / .retryDetails 用
   --dsh-content-font-size-secondary（默认 13px），grouped 形态只把标题与进度提到主字号，
   详情仍是 13px；.failureDiagnostic 用 font: var(--dsw-font-markdown-code-block-small) 简写
   （默认 11px/16px 代码字体族）。font-size 上的 !important 压过简写里的 11px，但简写里的
   行高仍会留在 16px，14px 的字挤不进 16px 行高，所以在同一批根节点上把该令牌改成
   14px / 19px 代码字体族（行高 = 字号 + 5px，与工具卡 / 样例卡 / 计划卡片的代码块同一写法）。
   只改字号与这一处诊断块行高：图标尺寸、颜色、布局与其它 flow kind 都不动。上游 kind
   字面量、ChatNodeSeat 的绑定与两处令牌用法见 css-contract.json 的 flow-kind-* /
   chat-node-kind-binding / retry-*-secondary-token / turn-error-row-secondary-token /
   failure-diagnostic-code-token。 */
[data-chat-flow-kind="model-retry"],
[data-chat-flow-kind="turn-error"],
[data-chat-flow-kind="turn-max-tokens"] {
  --dsw-font-markdown-code-block-small: var(--dsh-content-font-size, 14px)/calc(var(--dsh-content-font-size, 14px) + 5px) var(--ds-font-family-code);
}

[data-chat-flow-kind="model-retry"],
[data-chat-flow-kind="model-retry"] *,
[data-chat-flow-kind="turn-error"],
[data-chat-flow-kind="turn-error"] *,
[data-chat-flow-kind="turn-max-tokens"],
[data-chat-flow-kind="turn-max-tokens"] * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 工具卡 / 样例卡代码块与小号代码 14px */
[data-tool],
[data-sample] {
  --dsw-font-markdown-code-block-small: var(--dsh-content-font-size, 14px)/calc(var(--dsh-content-font-size, 14px) + 2px) var(--ds-font-family-code);
  --dsw-font-markdown-code-block: var(--dsh-content-font-size, 14px)/calc(var(--dsh-content-font-size, 14px) + 5px) var(--ds-font-family-code);
}

/* 样例卡后续内容代码块与小号代码 14px */
[data-sample] + * {
  --dsw-font-markdown-code-block-small: var(--dsh-content-font-size, 14px)/calc(var(--dsh-content-font-size, 14px) + 2px) var(--ds-font-family-code);
  --dsw-font-markdown-code-block: var(--dsh-content-font-size, 14px)/calc(var(--dsh-content-font-size, 14px) + 5px) var(--ds-font-family-code);
}

/* 触发条标题固定 14px */
[data-turn-trigger] > button {
  --dsh-content-font-size: var(--dsh-content-font-size, 14px);
}

/* 触发条展开体正文 14px / 21px */
[data-turn-trigger] > div {
  --dsw-font-xxs-12: var(--dsh-content-font-size, 14px)/calc(var(--dsh-content-font-size, 14px) + 7px) var(--dsw-font-family);
}

/* 会话标题栏(动作图标那一行)整行 14px */
[data-slot="conversation.session.header"] * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 后台任务区自身与整棵子树 14px(默认 14px,跟随 --dsh-content-font-size)。
   0.3 起后台任务改由会话面板的活动分栏渲染,区块根是带 data-session-panel-activities="background-jobs"
   的容器(上游 job 活动 id),渲染在会话面板里,宽度由面板给,不需要补丁。
   区里的分行 / 停止按钮 / 命令行 / 状态 / 时长 / 提示行各自声明了 10–12px,容器自己不声明
   font-size,所以根元素与后代都要显式覆盖,且要 !important 压过后代声明。
   这条不能省:面板在右栏里,不在会话标题栏那一行,[data-slot="conversation.session.header"] *
   那条 14px 覆盖不到它。锚点 data-session-panel-activities 是上游这个活动分栏唯一的语义标记,
   由 css-contract.json 的 jobs-section-attr 在构建后报失效。 */
[data-session-panel-activities="background-jobs"],
[data-session-panel-activities="background-jobs"] * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 子智能体会话树（role="tree" 精确锚点）自身与子元素 14px */
div[role="tree"]:is([aria-label="子智能体会话"], [aria-label="Subagent sessions"]),
div[role="tree"]:is([aria-label="子智能体会话"], [aria-label="Subagent sessions"]) * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 过程组（data-step-process）的成员区整棵子树 14px：组成员（思考 / 工具卡 / 回复）都渲染在
   [data-step-process-content] 下；它自己在上游没有任何 font-size 声明（上游 .…_content 只声明
   display / flex-direction），字号靠继承，成员内部又会各自声明更小的字号。
   这条规则的 !important 用来压过后代自己声明的小字号，覆盖的是组内每个元素的 font-size：组内成员的
   字号（披露行 / 样例卡 / 压缩卡标题与摘要、展开体正文、compact markdown 正文、工具详情卡整块）全部
   由它给出，文件里因此没有只作用于组内的卡片级字号规则。两处例外由本文件的其它规则负责：
     - 组内行内 code：上游 .markdown / .compact 的 :not(pre) > code 带更高特异性的 font-size
       !important，由 [data-chat-flow-kind] :not(pre) > code 压住；
     - 代码块 / 小号代码的行高 / 字重 / 字体族：--dsw-font-markdown-code-block 与 -small 是 font
       简写，本规则只覆盖 font-size，故工具卡 / 样例卡那两条令牌规则保留。
   行首状态标记（[role="img"]，即 + / − 变更字形）排除在这条规则之外：字号保留上游声明（工具详情卡里是 16px）。:where() 不贡献特异性，
   排除后这条选择器仍是(0,1,0)，与覆盖其余元素时一致。
   文件里其余的 [data-chat-flow-kind] 规则服务于组外节点：最终回答是一个独立的 [data-chat-flow-kind]
   流项，它的 pre / 行内 code / 表格不在组内，不能只靠这条规则覆盖。 */
[data-step-process-content],
[data-step-process-content] *:where(:not([role="img"])) {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 改动文件卡片(data-changed-files="true")自身与整棵子树 14px。
   卡片内的字号由上游 ChangedFiles.module.css 各自声明:标题 13px、统计行 10px、文件名行 11px、
   路径 12px、展开按钮 12px;卡片根元素自己反而没有 font-size,所以根元素与后代都要覆盖,
   并靠 !important 压过后代自己的声明 —— 本选择器的后代段与上游 .…_title / .…_row 同为 (0,1,0),
   而上游的 <style> 由模块自注入、挂载顺序不归本插件掌握,不能只靠源码顺序取胜。
   取值钉在 "true" 上:上游写作 "data-changed-files": true(React 把布尔属性渲染成 ="true"),
   与卡片自己的 [data-single=true] 是同一套写法,取值变了选择器就整条落空,
   由 css-contract.json 的 changed-files-attr 在构建后报失效。
   500ms 悬停预览(ChangedFilePreview)是 HoverCard 的内容、portal 到 document.body,
   不在卡片子树里,字号不由这条规则负责(装 dsh-compact-change-cards 后它也不再打开)。 */
[data-changed-files="true"],
[data-changed-files="true"] * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 侧栏会话行的时间戳 13px(上游 10px;行高不动,仍是上游 16px)。固定值,不引用 --dsh-content-font-size。
   这个 span 上没有任何 data-* 属性,唯一的抓手是 CSS Module 的局部类名 time:生成名是 [hash]_[local],
   构建只换 [hash] 前缀、_time 不变,所以用 [class*="_time"] 通配符匹配类名。
   行锚点靠 data-row-key 的取值前缀区分行的种类 —— 会话行 session:<id>、工作区行 workspace:<key>、
   溢出提示行 overflow:<key>、新建会话占位行 empty,所以 [data-row-key^="session:"] 只命中会话行。
   特异性 (0,2,0) 大于上游 .…_time 的 (0,1,0),无需 !important。
   行锚点消失、或局部名不再叫 time 时本规则整条落空,字号退回上游 10px,由 css-contract.json 的
   session-row-key-anchor / session-time-class 两条契约在构建后报「失效规则」。 */
[data-row-key^="session:"] [class*="_time"] {
  font-size: 13px;
}

/* 命令结果行 14px(斜杠命令在消息流里的那一行,例如 /plan 的
   「Plan mode on. Use /plan off to leave.」,上游默认 13px)。
   CommandNodeView 把命令结果渲染进 [data-slot="conversation.chat.commandview"] 槽位;行内两段文字
   各自声明字号:标题是 DisclosureRow 原语的 .…_title,摘要是 GenericCommandCard 的 .…_summary,
   两者都取 --dsh-content-font-size-secondary。该令牌在 body 上由主题算成
   min(主字号 − 1px, max(13px, 主字号 − 2px)),默认主字号 14px 时即 13px。
   这里在槽位包装上把该令牌改成主字号:两段文字一起跟随,展开体 <pre> 用的是代码字体令牌,不受影响。
   槽位包装是 display:contents、不生成盒子,自定义属性照常继承;改的是变量而不是 font-size,
   因此不需要 !important,也不与上游 .…_title / .…_summary 的特异性竞争。
   规则对整个槽位生效:所有斜杠命令的结果行走同一个槽位,各命令注册的自定义视图也在其中,
   它们的次要字号一并变成主字号。槽位键消失时整条落空、字号退回 13px,
   由 css-contract.json 的 commandview-slot 契约在构建后报失效。 */
[data-slot="conversation.chat.commandview"] {
  --dsh-content-font-size-secondary: var(--dsh-content-font-size, 14px);
}

/* 授权卡片(conversation.approval.card)里的小字 14px。
   卡片自己的字号都是固定 px:大字标题 .…_headline 是 15px/24px;顶部「等待审批」状态条
   .…_strip 是 13px/18px,说明行 .…_description 与命令行 .…_command 都是 13px/20px。
   三处小字都写死 14px、不引用 --dsh-content-font-size,保持「15 大字 > 14 小字」的层级
   不随应用字号翻转;行高保持上游(状态条 18px,说明行 / 命令行 20px)。三处小字的锚点:
     - 状态条:它没有 data-* 属性,唯一抓手是 CSS Module 的局部类名 strip —— 生成名是
       [hash]_strip,构建只换前缀,与侧栏时间戳的 _time 是同一套写法;锚点写成
       [data-approval-key] [class*="_strip"],作用域限定在授权卡片内,卡片里没有别的类名
       以 _strip 结尾;
     - 说明行:调用方传入 description 时渲染成正文容器 [data-approval-scroll] 的直接子元素
       <p>(工具审批不带 description;CUA 应用授权等 factory 调用方会带);
     - 命令行:工具审批的详情子槽位 conversation.approval.detail,由 SlotOutlet 渲染成
       [data-slot="conversation.approval.detail"] 的 display:contents 包装,包在 .…_command
       (13px)里。字号落在包装上,包装里的文本继承 14px;自定义详情内容自己声明的字号仍以自己为准。
   锚点:[data-approval-key] 是 ApprovalCard 根元素上的请求键属性(approval:<n>),三处小字都在
   它的子树里。三条选择器的特异性分别是 (0,2,0) / (0,2,1) / (0,2,0),都大于上游 .…_strip /
   .…_description / .…_command 的 (0,1,0),不依赖源码顺序;!important 只为不被模块样式重新
   挂载时的顺序翻盘(本插件 <style> 在启动期挂载,与模块样式谁先挂上不归本插件掌握)。
   上游改掉卡片根 / strip 这个局部名 / 正文容器 / 说明行的渲染方式 / 子槽位键时,对应规则
   整条落空,由 css-contract.json 的 approval-key-attr / approval-strip-class /
   approval-scroll-attr / approval-description-structure / approval-detail-slot 五条契约在
   构建后报失效。 */
[data-approval-key] [class*="_strip"],
[data-approval-key] [data-approval-scroll] > p,
[data-approval-key] [data-slot="conversation.approval.detail"] {
  font-size: 14px !important;
}

/* 会话面板([data-session-panel])自身与整棵子树 14px(跟随 --dsh-content-font-size,默认 14px)。
   面板的内容是各插件注册的 section:环境(工作目录 / 工作树 / 项目)、变更请求、主智能体、
   子智能体会话树、共享任务、今日 Token 用量、后台任务。字号散落在几十个 CSS Module 里:
   区块标题 12px/18px(._…_title 的 var(--dsw-font-xxs-12))、行 13px/20px(._…_row 的
   var(--dsw-font-xs-13))、行的第二行 12px/17px、折叠行 12px/16px、环境备注 12px/18px、
   后台任务区 10–12px、子智能体会话树 12px、各 section 的操作按钮/计数也各自声明 10–13px。
   逐个组件覆盖既容易漏、又会随 section 增删漂移,所以按面板根锚点统一整棵子树。
   面板根 aside 自己没有 font-size,继承 body 的 16px;后代又各自声明更小的字号,因此根元素
   与后代都要覆盖,并靠 !important 压过后代自己的声明(上游 <style> 由模块自注入,挂载顺序
   不归本插件掌握)。
   只改 font-size:行高 / 字重 / 字体族 / 颜色保持上游 —— 行高仍按上游的 17–20px 排版,
   区块标题保留 --dsw-font-xxs-12 里的 18px 行高,只把字号提到 14px;面板宽度固定 300px
   (见 dsh-lock-layout 的停靠面板宽度规则),字号变大后长文本按上游的 ellipsis / nowrap 截断,不会撑破面板。
   --dsh-content-font-size 由主题写在 document.body 的行内样式上(默认 14px),aside 在 body
   下、变量可继承;取值与 [data-session-panel-activities="background-jobs"]、子智能体会话树两条窄作用域规则一致,字号设置
   变大时整个面板一起跟随(默认即 14px)。
   面板里的右键菜单 / tooltip 是 portal 到 document.body 的共享浮层,不在 [data-session-panel]
   子树里,字号不变;面板行详情的 HoverCard 是面板自己的详情视图(portal 到 body,标题本来就是
   14px,说明行 / 状态 / 指标是 12px),单独用 [data-session-panel-details] 锚点一并提到 14px。
   锚点:data-session-panel 是 aside 根上的呈现态属性(docked / overlay),data-session-panel-details
   是 PanelDetails 根上的标记。属性改名时规则整条落空、面板字号回到上游 10–13px,
   由 css-contract.json 的 panel-docked-attr / session-panel-details-attr 两条契约在构建后报失效。 */
[data-session-panel],
[data-session-panel] *,
[data-session-panel-details],
[data-session-panel-details] * {
  font-size: var(--dsh-content-font-size, 14px) !important;
}

/* 轨迹视图(conversation.view 槽里的轨迹列表项根)自身与整棵子树固定 13px,
   也包括事件列左侧的两个徽标:「第 N 轮」轮次标签与「用户 / 助手 / 工具」种类标签。
   轨迹页把事件账本渲染成「工具栏 + 时间轴 + 密集表格」:字号散落在 TrajectoryTable /
   TrajectoryTimeline / TrajectoryToolbar / TrajectoryCell / TrajectoryTurnHeader /
   TrajectoryGroupHeader 六个 CSS Module 里 —— 表头与正文 11–13px、工具栏 12px、时间轴
   刻度 10px、轮次标签 8–9px、工具调用代码片段 11–12px、详情标题 15–16px。逐个组件覆盖既容易漏、
   又会随上游增删漂移,所以按视图根锚点统一整棵子树。
   13px 是固定值、不引用 --dsh-content-font-size:轨迹页是用户单独指定的档位(与侧栏时间戳
   固定 13px 同一类例外),应用字号设置变化时它不跟随。
   锚点 [data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"] 是槽位渲染器
   给 conversation.view 列表行根写的提供方包名标记:轨迹包以 id trajectory 注册,切换视图时
   只挂载当前视图的行根,工具栏、时间轴与表格都在这个根的子树里。0.4.0 起视图根不再输出
   composer 浮层标记。渲染器不再写行根标记或轨迹视图不再注册时,规则整条
   落空、轨迹页字号回到上游 8–16px,由 css-contract.json 的 trajectory-slot-item-anchor /
   trajectory-view-entry / trajectory-children 三条契约在构建后报失效。上游若开始用
   !important 钉字号,本插件的 !important 可能被压过,由 no-important-font-size-trajectory
   反向契约报失效。
   portal 到 document.body 的共享浮层(右键菜单、共享 tooltip)不在该子树里,字号不变。

   为什么两个徽标要连轨道一起改:上游给它们留的轨道是按 8px/10px 算的 —— 事件列 84px(中文)/
   122px(其它语言)、事件单元格 padding-left 36px、种类槽 44 / 76px,两个徽标分别贴左缘与右缘
   共用这条 84px 宽的轨道。放大到 13px 后轮次标签 chip 最宽 74px(turnLabelFull 的 max-width 64
    加左右 padding 5),种类标签最宽 84px(kindTagLabel 的 max-width 72 加左右 padding 5 与
    1px 边框),两者横着必然压在一起;13px 字形也会顶出 12px 的底色 —— 请求边界圆点画在这条
    轨道的上沿,字形再往上冒就会压到它。所以本插件同时改事件列宽与事件单元格的左内边距
    (另加轮次标签的行高):只动这三处,表格行高、列数、滚动与单元格内容都不动。
    宽档(表格容器 >620px)的算式:种类标签改成贴左内边距(不再像上游那样右对齐到内容列),
    轮次标签在「事件列左缘 → 种类标签左缘」之间左右等距居中(全区间 78px):chip 两侧留白
    相等,一位轮次 9.25px、两位 5.35px、三位 2px(中文 chip 被 64px 的 max-width 截到 74px,
    78 - 74 = 4px,每侧 2px,是「第 999 轮」还能放下的下限)。列宽 = 78 + 最宽种类标签 + 4:
    中文种类标签最长三字 52.4px,列宽 78 + 53 + 4 = 135px;其它语言封顶 84px,列宽
    78 + 84 + 4 = 166px。右侧留给内容列的空白是中文典型 14px、最宽标签行 0.6px。左对齐是为了「间距不随种类标签长短漂移」:右对齐时短标签(用户 / 工具)会把间距
    拉大到 30px 以上,长标签又贴到 8px。窄档(表格容器 ≤620px)上游把轮次标签切成 #N、
    种类标签只留 19px 图标:列宽 82px、padding-left 58px(同样留 6px 内缩),图标从 58px 起,
    #999 chip 41.2px 留 10.8px,#9999 chip 49px 也还有 3px。窄档比宽档松(58 - 31.7 = 26.3px)
    是故意的:#N 最多到四位数,而宽档的「第 N 轮」在两位数时就要留出 8px 以上。两档以 620px
    为界,与上游的容器查询互补 —— 上游断点改动时由 css-contract.json 的
    trajectory-container-breakpoint 契约报失效。
   轮次标签的底色(上下 1px + 行高 10px = 12px)同样是按 8px 字号定的,13px 字形会顶出底色:
   只把行高提到 16px(底色长到 18px,仍在 30px 行内),字号、颜色、位置与截断都不动,
   上游改行高或样式时由 turn-label-metrics 契约报失效。
   两个宽度上限(turnLabelFull 64px / kindTagLabel 72px)是轨道算式的输入,上游改动时由
   turn-label-width-cap / kind-tag-width-cap 两条契约报失效;上游改名(类名片段 _turnLabel /
   _kindTag / _event / _kindSlot / _eventColumn)时由 turn-label-metrics / kind-tag-metrics /
   event-rail-padding 三条契约报失效。详情面板标题里的种类徽标用的是同一个 _kindTag 类,
   也会一起到 13px —— 那里没有轨道约束,不参与上面的算式。 */
${TRAJECTORY_VIEW_ANCHOR},
${TRAJECTORY_VIEW_ANCHOR} * {
  font-size: 13px !important;
}

/* 轮次标签:提行高让 13px 字形落回自己的底色里(底色随内容长到 18px),同时把标签从行顶
   挪到行内垂直居中 —— 上游把轮次标签钉在行顶(top:0),种类标签却在行内居中,13px 后两者
   中心线差 5.5px,读起来一高一低。行高 30px、标签 18px,居中后上下各留 6px,与种类标签
   (19px) 共线。translate 用自身高度的一半,不写死 9px。
   水平方向把它放进「事件列左缘 → 种类标签左缘」这个区间里居中:区间右端 = 事件单元格的
   左内边距(宽档 78px / 窄档 58px),因为种类标签贴左内边距、左缘固定;左对齐之前上游是
   右对齐,左缘会随标签宽度漂移,区间就不稳。做法是绝对定位同时给 left / right、宽度保持
   max-content、左右 margin 为 auto —— 三者都非 auto 时两个 auto margin 取相等值( CSS 2.1
   §10.3.7 ),于是两侧留白相等。区间宽度是按「轮次最多 999 轮」定的:最宽的 chip 是
   「第 999 轮」(上游 max-width 64px 截断后 74px),78 - 74 = 4px,两侧各 2px 兜底;一位轮次
   两侧各 9.25px、两位各 5.35px(中文),左缘因此逐行轻微变化。轮次位数超过三位时 chip 被
   max-width 封顶,不会再挤,但也放不下第四位数字 —— 这是 78px 区间的前提。
   选择器限定成事件单元格的直接子元素(td > span):标签内部的 _turnLabelFull / _turnLabelCompact
   两个网格项也带「turnLabel」类名片段,若一并命中,translate 会把文字再往上提自身高度的一半,
   底色居中了、文字却没居中。 */
${TRAJECTORY_VIEW_ANCHOR} td[class*="_event"] > [class*="_turnLabel"] {
  top: 50% !important;
  left: 0 !important;
  right: calc(100% - 58px) !important;
  width: max-content !important;
  margin-left: auto !important;
  margin-right: auto !important;
  translate: 0 -50%;
  line-height: 16px !important;
}

/* 窄档轨道(表格容器 ≤620px,默认):上游此时显示 #N 与 19px 图标,这里只把轨道放宽到
   容得下 13px 的 #N 与图标之间的间距(含 6px 内缩)。宽档在下面的容器查询里覆盖。 */
${TRAJECTORY_VIEW_ANCHOR} [class*="_eventColumn"] {
  width: 82px !important;
}

${TRAJECTORY_VIEW_ANCHOR} td[class*="_event"] {
  padding-left: 58px !important;
}

/* 宽档轨道(表格容器 >620px):轮次标签与种类标签都显示完整文本。种类标签从内容盒左缘起排
   (width: auto 让种类槽收缩到标签宽度,不再按上游 76 / 44px 的槽宽右对齐),两个 13px 徽标
   的留白就是区间减最宽 chip 的一半:78 - 74 = 4px,每侧 2px(典型一位轮次每侧 9.25px)。容器查询不带名字:元素最近的查询容器
   就是上游 tablePane,与上游自己那条 (width<=620px) 的容器一致,不受容器名构建哈希影响。 */
@container (width > 620px) {
  ${TRAJECTORY_VIEW_ANCHOR} [class*="_eventColumn"] {
    width: 166px !important;
  }

  ${TRAJECTORY_VIEW_ANCHOR} [class*="_eventColumn"]:lang(zh) {
    width: 135px !important;
  }

  ${TRAJECTORY_VIEW_ANCHOR} [class*="_kindSlot"] {
    width: auto !important;
  }

  ${TRAJECTORY_VIEW_ANCHOR} td[class*="_event"] {
    padding-left: 78px !important;
  }

  /* 宽档的居中区间右端:82px(种类标签左缘 = 左内边距)。 */
  ${TRAJECTORY_VIEW_ANCHOR} td[class*="_event"] > [class*="_turnLabel"] {
    right: calc(100% - 78px) !important;
  }
}
`
