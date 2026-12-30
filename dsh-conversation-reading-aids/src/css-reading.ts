/**
 * 对话区阅读相关的五条样式规则：轮次导航轨道常显、手机端轨道换成三枚轮次按钮
 * （手机竖屏横排在输入栏左槽位 conversation.input.left 内、平时在权限 / 计划右缘到模型左缘
 * 的空档居中，计划芯片或预设等左槽位按钮出现时让位回左槽位原位 static；计划模式时进一步
 * 收紧工具行与 320px 窄屏档，其它粗指针档仍竖排在左侧空档）、提问卡片整条标题栏可点、
 * 编辑 / 写入 / apply_patch 工具行不再显示体量后缀、
 * 用户消息气泡里插件引用胶囊的标签文字与相邻正文基线对齐。
 *
 * 只调整呈现（显示与否、可点击区域、手机端按钮外观与位置、行内基线），不改字号体系与布局宽度：
 * 字号在 `dsh-unified-font-sizes`，宽度与面板在 `dsh-lock-layout`。本表唯一的 `font-size` 声明是
 * 手机竖屏计划模式芯片的 `font-size: 0`——把文字标签压成零宽而保留 aria-label / title，
 * 不是字号调整。本表只在非手机竖屏的粗指针档读取 `--dsh-chat-content-width` 计算按钮在左侧
 * 空档里的位置，不覆盖它。
 *
 * 锚点清单见同目录 `css-contract.json`，构建后由 `../scripts/check-css.mjs` 逐条校验。
 */
import { PHONE_PORTRAIT_QUERY, TOUCH_QUERY } from './rail.ts'

export const CSS = `
/* 编辑 / 写入 / apply_patch 的工具行不再显示体量后缀(「4KB」)。
   上游 FileMutationRow 把工具参数里正在流式生成或已经落定的正文(content / old_string /
   new_string)算成整数 KB,用 t('tool.preparing.content', {kilobytes}) 取文案后作为 summarySuffix
   交给 ToolRow:摘要那一列是文件路径,后缀就是紧随其后的「4KB」,同一行还可能再跟着 diff 统计
    (+12 −3)。这些行只出现在过程组里,改的是工具行自身。
    三个工具注册在同一个工具视图(FileMutationRow)上,ToolRow 根上带 data-tool(取值就是注册键
    apply_patch / edit / write)与 data-state;data-tool 是工具行自身的稳定锚点。体量后缀与 diff
    统计共用 ToolRow 的 summarySuffix 局部类名,后者还额外带 diffStat 局部类名;选择器在通配符上
    排除 diffStat,只压掉体量后缀、保留 +/− 统计。
    这两个 span 上没有 data-* 属性,唯一抓手是 CSS Module 的局部类名:生成名是 [hash]_[local],
    构建只换 [hash] 前缀、局部名不变就不影响 [class*="_summarySuffix"] / [class*="_diffStat"]。
   本规则特异性 (0,3,0),大于上游 .…_summarySuffix 与 TextShimmer 根 .…_root(display:
   inline-grid)的 (0,1,0),display 不依赖 <style> 的挂载顺序,因此不需要 !important。
   上游改掉工具行结构 / 局部类名 / 把体量后缀从 summarySuffix 挪走时规则整条落空、KB 重新出现,
   由 css-contract.json 的 file-mutation-tool-keys / tool-name-attr / tool-summary-suffix-class /
   tool-diffstat-class / tool-summary-suffix-diffstat / tool-preparing-suffix 六条契约在构建后报失效。 */
[data-tool="edit"] [class*="_summarySuffix"]:not([class*="_diffStat"]),
[data-tool="write"] [class*="_summarySuffix"]:not([class*="_diffStat"]),
[data-tool="apply_patch"] [class*="_summarySuffix"]:not([class*="_diffStat"]) {
  display: none;
}

/* 提问卡片(ask_user_question 的 composer 顶替卡片)的折叠热区:右侧 24px 箭头按钮 → 整条标题栏。
   上游 header 里只有箭头按钮(button[aria-expanded])自己绑了开合 onClick;eyebrow、标题与空白处
   都是纯文本 / 空 flex 间隙,不响应点击。本规则只放大这个按钮的命中区,不改组件与状态:header
   设为定位祖先,箭头按钮钉成 position:static(上游以后即使给它加 position,包含块仍是 header);
   按钮的透明 ::after 绝对定位、inset:0 盖住 header 的 padding box —— 伪元素属于按钮本身,命中即
   派发按钮自己的 click,React 的 setMinimized 照旧翻转;header 里的其余按钮(X 关闭、计时卡的
   「花点时间」)抬到 z-index:1,仍在伪元素之上,关闭 / 继续等待先收到点击。
   锚点:[data-question-key] 只属于这张提问卡片(plan-review 卡片是 data-plan-review-key,且没有
   折叠按钮,不在范围;已定局回复气泡的 toggle 本来就是整宽,也不受影响),section > header 是上游
   渲染结构,button[aria-expanded] 是折叠按钮的稳定语义属性。上游 section 上的 aria-labelledby
   与 autoReject 的 onMouseMove / onFocusCapture / onKeyDownCapture 事件处理器都只是属性,不改
   「根 div > section > header」三层结构,选择器与热区不受影响;契约 pattern 只按 children 链
   校验结构,不限制 section 属性数量。
   代价:标题文字被伪元素覆盖,鼠标不能再选中 / 复制;悬停整条 header 会触发箭头按钮的 :hover 与
   title 提示,这正好是「整条 header 即按钮」的反馈。计时卡上点 header 会让答案输入框失焦、倒计时
   恢复,与点箭头按钮完全一致。
   本组选择器特异性为 (0,1,2) 到 (0,2,4),均高于上游 .…_header 与 .…_iconButton 的
    (0,1,0),不需要 !important。上游改掉 data-question-key / header 结构 / aria-expanded 时规则
   整条落空,由 css-contract.json 的 question-key-attr / question-header-structure /
   question-collapse-expanded 三条契约在构建后报失效。
   已知边界:若上游把 headerActions 或别的中间层改成定位元素,伪元素的包含块会缩小到那一层,
   热区随之变小;当前 header 与 headerActions 都没有定位,按钮自身由本规则显式钉成 static。 */
[data-question-key] > section > header {
  position: relative;
}

[data-question-key] > section > header button[aria-expanded] {
  position: static;
}

[data-question-key] > section > header button[aria-expanded]::after {
  content: "";
  position: absolute;
  inset: 0;
  cursor: pointer;
}

[data-question-key] > section > header button:not([aria-expanded]) {
  position: relative;
  z-index: 1;
}

/* 轮次导航轨道(TurnNavigator,左侧那排轮次刻度)常显:每个刻度悬停显示该轮的用户消息与
   最终回复,点击跳到该轮的用户消息。上游在轨道自己的宽度容器上挂了窄槽位隐藏:
   @container (width<48px){.…_frame{display:none}},主对话变体里另有
   @container (width<74px){.…_frame:is([data-conversation-variant=main] *){display:none}}。
   容器是轨道外层 .…_slot 的内容盒,而 slot 的宽度就是正文两侧那条空档
   max(0px, (100% − var(--dsh-chat-content-width)) / 2):桌面 / 平板档正文停在限宽时空档 52px
   (桌面 / 平板档 dsh-lock-layout 保留限宽;手机粗指针档轨道也被下方媒体块隐藏),
   主对话变体仍落在 74px 以下,整条轨道就消失;这是它唯一的隐藏入口(轮次数 < 2 时组件自己
   返回 null,与宽度无关)。
   规则只把 frame 恢复成 display:block,宽度 / 位置 / 预览都不动:轨道仍在滚动口左缘
   (left:12px、28px 宽),桌面 / 平板档正文列左缘由限宽规则固定在 32px 内边距 + 20px 居中余量
   = 52px(右栏占轨时恒为 52px;左栏收起 / 窗口更宽时列居中,只会更靠右),20px 宽的刻度线与
   正文之间总留出 12px 以上。容器变窄时预览卡跟着 min(300px, 100cqw − 120px) 收缩,不会把
   正文挤出窗口。
   锚点:nav 上只有 CSS Module 的局部类名 frame(生成名 [hash]_frame,构建只换 hash
   前缀),父元素是同一个模块的 slot([hash]_slot)。主选择器 [data-conversation-scroll]
   nav[class*="_frame"] 借会话滚动口限定(上游给 .…_slot 的 sticky 也用同一祖先);再补一条
   [class*="_slot"] > nav[class*="_frame"]:ChatView 自己拥有滚动时轨道不在
   [data-conversation-scroll] 里,这条按父子关系命中,不依赖祖先。
   上游那条 display:none 不带 !important,本规则用 !important 只为不被模块样式重挂时的
   顺序翻盘;两条选择器的特异性 (0,2,1) 也都高于 .…_frame 的 (0,1,0)。
   局部类名改名、nav 改挂到 slot 以外、容器查询改阈值 / 改锚点、或上游不再隐藏轨道时,
   规则整条落空或变成多余的兜底,由 css-contract.json 的 turn-rail-frame-class /
   turn-rail-slot-class / turn-rail-nav-structure / conversation-scroll-attr /
   turn-rail-container-hide 五条契约在构建后报失效。 */
[data-conversation-scroll] nav[class*="_frame"],
[class*="_slot"] > nav[class*="_frame"] {
  display: block !important;
}

/* 手机端轮次按钮的容器:桌面不参与(display:none),只在下面的媒体块里打开。
   turn-controls.ts 只在手机档安装它,所以这条兜底只防「样式在、脚本没装」的残影。 */
[data-turn-controls] {
  display: none;
}

/* 手机 / 平板(粗指针且 ≤1023px):轮次轨道整条看不见,三枚圆角方形按钮接管轮次跳转。
   刻度只有 28px 宽、10px 高、间距 10px,手指要命中 10px 的竖格只能靠猜;三枚按钮
   (上一轮 / 折叠中间步骤 / 下一轮)把「选轮」变成更大的触摸目标。
   轨道只是**看不见**,不是 display:none:刻度由虚拟列表渲染,没有高度就一个刻度都不渲染,
   而按钮正是点这些刻度完成跳转(与桌面点轨道同一条路径,未加载轮次照常翻页)。
   visibility:hidden 同时让轨道不可点、不进 Tab、不进无障碍树,它原来的占位与层级一个不变。
   这一段是横屏手机 / 768–1023 触屏平板的布局:控件容器挂在 ChatView 浮动层(div.frame)
   的第一个子位置,与轨道同层:sticky + 零高,内层竖排贴在滚动口中线(轨道原来的位置),
   不占正文。手机竖屏(<768px、竖屏、粗指针)由下方媒体块改挂输入栏槽位并横排。
   按钮只在媒体条件内显示与安装,细指针与 ≥1024 的触屏设备看到的仍是当前的轨道。
   媒体条件与 rail.ts 的 TOUCH_QUERY 是同一个常量;轨道选择器与上面的常显规则同一组,
   上游改掉 nav[class*="_frame"] 时两条一起落空。
   按钮水平位置:left = (max(32px, (100% − 正文宽) / 2) − 按钮直径) / 2。
   32px 是滚动框左内边距,(100% − 正文宽) / 2 是正文居中后的额外左留白,两者取大就是左侧空档;
   扣掉按钮直径后对半分到两侧,按钮就在空档里水平居中。100% 是绝对定位包含块(ChatView .frame)宽,
   --dsh-chat-content-width 从 Conversation 主体继承(本表只读,不覆盖;未发布时按 680px 兜底)。
   数值(仅横屏 / 平板档):767px 横屏视口(V=760,内容宽 680)空档 40 → left 8px;
   768–1023 粗指针(lock-layout 下内容宽 V−104、空档 52)left 14px(按钮 14..38)。
   上游锚点:data-chat-flow(ChatView 消息列)、div.frame(ChatView 浮动层,契约钉住)、
   --dsh-conversation-viewport-height / --dsh-composer-height(ConversationRoot 在滚动口上
   发布,轨道自己的居中算式也用这两个变量)。 */
@media ${TOUCH_QUERY} {
  [data-conversation-scroll] nav[class*="_frame"],
  [class*="_slot"] > nav[class*="_frame"] {
    visibility: hidden;
  }

  [data-turn-controls] {
    /* 三枚圆角方形按钮的直径与间距:桌面看不到这组控件,粗指针档两处都只读这两个变量,改大小改这里。 */
    --dsh-turn-control-size: 24px;
    --dsh-turn-control-gap: 10px;

    position: sticky;
    top: 0;
    z-index: 7;
    display: block;
    height: 0;
    pointer-events: none;
  }

  [data-turn-controls-stack] {
    position: absolute;
    top: calc((var(--dsh-conversation-viewport-height, 100dvh) - var(--dsh-composer-height, 152px)) / 2);
    left: calc((max(32px, calc((100% - var(--dsh-chat-content-width, 680px)) / 2)) - var(--dsh-turn-control-size)) / 2);
    display: flex;
    flex-direction: column;
    gap: var(--dsh-turn-control-gap);
    transform: translateY(-50%);
    pointer-events: auto;
  }

  [data-turn-controls] button {
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: var(--dsh-turn-control-size);
    height: var(--dsh-turn-control-size);
    padding: 0;
    border: 0;
    border-radius: 6px;
    color: var(--dsw-alias-label-primary);
    background: var(--dsw-alias-button-floating-fill);
    box-shadow: var(--dsw-elevation-panel);
    touch-action: manipulation;
    cursor: pointer;
  }

  /* 图标保持 16px、居中:24px 的圆角方形按钮里四周各留 4px(22px 档四周各留 3px)。 */
  [data-turn-controls] button svg {
    width: 16px;
    height: 16px;
  }

  [data-turn-controls] button:disabled {
    opacity: 0.4;
    cursor: default;
  }

  [data-turn-controls] button:focus-visible {
    outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
    outline-offset: 2px;
  }
}

/* 手机竖屏:三按钮从 ChatView 浮动层搬到输入栏工具行左侧,置于 .tools 内权限 / 计划之后、
   同槽位预设芯片(order 0)与 .trailing 模型之前;
   平时(行内既无计划芯片、也无左槽位其它按钮)在「权限 / 计划右缘到模型左缘」的空档居中:
   居中条件写在行 [class*="_row"] 上——:not(:has(conversation.input.plan button)) 且
   :not(:has(conversation.input.left button:not([data-turn-step])));轮次按钮自己的三枚 button
   都带 data-turn-step,预设等左槽位按钮不带。命中时 .tools 用 flex:1 1 auto 占满 row 中模型
   左侧的剩余宽度,轮次根 [data-turn-controls] 用 margin-inline:auto 吃掉落空在 tools 内
   权限 / 计划之后与 tools 末尾之间的自由空间;tools 末尾到模型左缘之间还剩 row 的 column-gap,
   所以按钮组中心相对空档几何中线偏左 (rowGap − toolsGap) / 2:>560px 两处 gap 都是 12px 无需
   修正,≤560px 时 row gap 12px、tools gap 8px,中心偏左 2px,@container(max-width:560px) 用
   translateX(2px) 精确补回。这里不再使用 absolute 整行居中。计划芯片出现或左槽位出现非
   turn 按钮(预设)时居中条件不命中:tools 回到上游默认 flex 行为,轮次根回左槽位原位
   (position:static、权限 / 计划之后、预设 / 模型之前),margin-inline:auto 与 translateX 都不生效。
   模型选择器仍由上游 observeControlRow 按行子项宽度实测决定是否 compact:居中态下 tools
   变宽且含轮次按钮,实测 320 / 360 / 390 / 430px 触发 compact(仅机器人图标),
   700 / 767px 展开,因此不需要额外覆盖 --dsh-composer-model-* 变量。
   计划模式激活时再把芯片收成仅图标并收紧工具行(见本媒体块末尾),让 320px 也保持单行。
   上游 InputBar 在工具行 .tools 里、权限 / 计划(.modes)之后提供 list slot
   conversation.input.left;client.ts 往该槽位注册一个零布局宿主(display:contents);
   turn-controls.ts 在手机竖屏把按钮根挂进宿主。宿主链全部是 display:contents,根节点
   在竖屏下改回普通文档流,成为 .tools 的横向 flex 项,排在权限 / 计划之后、预设芯片
   (同槽位 order 0,本插件 order -10)与模型(.trailing)之前;桌面不装控制器、宿主
   为空,不影响输入栏布局,其它粗指针档仍用上方媒体块的浮动层竖排方案。
   宽度与退化:24px×3 + 10px×2 = 92px;按钮为 6px 圆角方形,图标 16px 居中。
   输入栏 .row 是 inline-size 容器:行内容宽 ≤345px 时(实测 360px 视口为 321px)按钮缩为
   22px / 间距 4px;390 / 430px 维持 24px / 10px 单行。
   锚点:slot 出口包装 [data-slot="conversation.input.left"] 由 renderer 生成且 display:contents;
   契约钉住该槽位仍是 list / session,且 InputBar 在 .tools 内按 permission → plan → left
   的顺序渲染,并在 trailing / model 之前。
   计划模式部分:PlanModeControl 的按钮是 span._glyph(14px SVG) + 文本节点的直接子级,
   用 font-size:0 / line-height:0 / gap:0 / padding:0 让文字不占宽,按钮固定 28×28、
   aria-label / title / disabled / hover / focus 都是上游原有行为;只选 button,不碰 .wrap 的 .error。
   计划激活(输入栏行 :has 计划槽按钮)时行 column-gap 6px,tools / modes / trailing /
   standardControls gap 4px;@container ≤300px(320px 视口行内容宽 281px)对手机竖屏任意状态
   (计划关闭居中 / 计划开启 / 预设出现)都再收 add / send 28×28、语音 24×24、权限 / 模型按钮
   gap 2px、padding 0 2px 0 4px、图标 14px、箭头 12px、轮次按钮 20px / 间距 2px,保证 320px
   计划关闭居中态也单行(tools 含 add 28 + 权限 34 + 轮次 64 + 两处 gap 8 = 142,tools 占 167;
   trailing 含 compact 模型 34 + 语音 24 + 发送 28 + 两处 gap 8 = 102;142 + row gap 12 + 102 = 256
   ≤281,行高 40px),计划开启同样单行;不写 flex-wrap:nowrap,异常错误文案仍可自然换行。
   计划关闭时 :has 不命中,行距 / 组距仍保持上游 12 / 8(但 ≤300px 窄档的控件收紧不受
   计划状态限制,按上方规则对所有手机竖屏状态生效);计划开启或预设出现时居中条件不命中,
   按钮让位回上面的左槽位原位,计划开启同时把行 / 组间距收紧为 6 / 4px。所有规则都带
   [data-slot="main.conversation"]、行 [class*="_row"] 与槽位限定;特异性均高于对应上游单类
   选择器,无需 !important,插件 <style> 早于上游模块样式也成立。 */
@media ${PHONE_PORTRAIT_QUERY} {
  [data-slot="conversation.input.left"] [data-turn-controls] {
    position: static;
    top: auto;
    z-index: auto;
    display: inline-flex;
    align-items: center;
    flex: none;
    height: auto;
    pointer-events: auto;
  }

  [data-slot="conversation.input.left"] [data-turn-controls-stack] {
    position: static;
    top: auto;
    left: auto;
    flex-direction: row;
    align-items: center;
    transform: none;
  }

  /* 居中态条件:主对话行没有计划芯片,也没有左槽位非轮次按钮(预设等)。 */
  [data-slot="main.conversation"] [class*="_row"]:not(:has([data-slot="conversation.input.plan"] button)):not(:has([data-slot="conversation.input.left"] button:not([data-turn-step]))) [class*="_tools"] {
    flex: 1 1 auto;
    min-width: 0;
  }

  [data-slot="main.conversation"] [class*="_row"]:not(:has([data-slot="conversation.input.plan"] button)):not(:has([data-slot="conversation.input.left"] button:not([data-turn-step]))) [data-slot="conversation.input.left"] [data-turn-controls] {
    margin-inline: auto;
  }

  @container (max-width: 560px) {
    [data-slot="main.conversation"] [class*="_row"]:not(:has([data-slot="conversation.input.plan"] button)):not(:has([data-slot="conversation.input.left"] button:not([data-turn-step]))) [data-slot="conversation.input.left"] [data-turn-controls] {
      transform: translateX(2px);
    }
  }

  @container (max-width: 345px) {
    [data-slot="conversation.input.left"] [data-turn-controls] {
      --dsh-turn-control-size: 22px;
      --dsh-turn-control-gap: 4px;
    }
  }

  /* 计划模式芯片仅图标:保留上游 height:28px / 圆角 / 背景与文字色 / hover / focus / disabled 与
     aria-label / title;font-size:0 与 line-height:0 让直接文本节点零宽,gap:0 / padding:0 /
     width:28px / min-width:0 / justify-content:center 让 14px 图标居中占满 28×28。
     .wrap 的 .error 不在本规则作用域内。 */
  [data-slot="main.conversation"] [data-slot="conversation.input.plan"] button {
    font-size: 0;
    line-height: 0;
    gap: 0;
    padding: 0;
    width: 28px;
    min-width: 0;
    justify-content: center;
  }

  /* 计划模式激活时收紧行 / 组间距;关闭计划时 :has 不命中,行 / 组间距保持上游
     (≤300px 窄档的控件收紧仍按下方规则对任意手机竖屏状态生效)。 */
  [data-slot="main.conversation"] [class*="_row"]:has([data-slot="conversation.input.plan"] button) {
    column-gap: 6px;
  }

  [data-slot="main.conversation"] [class*="_row"]:has([data-slot="conversation.input.plan"] button) :is([class*="_tools"], [class*="_modes"], [class*="_trailing"], [class*="_standardControls"]) {
    gap: 4px;
  }

  /* 320px 极窄档(行内容宽 ≤300px):手机竖屏任意状态都收紧控件,保证 320px 计划关闭居中态
     也能单行,且不引入 nowrap。 */
  @container (max-width: 300px) {
    [data-slot="main.conversation"] [class*="_row"] :is([class*="_add"], [class*="_primary"]) {
      width: 28px;
      height: 28px;
    }

    [data-slot="main.conversation"] [class*="_row"] [data-slot="conversation.input.activity"] button {
      width: 24px;
      height: 24px;
    }

    [data-slot="main.conversation"] [class*="_row"] :is([data-slot="conversation.input.permission"], [data-slot="conversation.input.model"]) button {
      gap: 2px;
      padding: 0 2px 0 4px;
    }

    [data-slot="main.conversation"] [class*="_row"] :is([data-slot="conversation.input.permission"], [data-slot="conversation.input.model"]) button svg {
      width: 14px;
      height: 14px;
    }

    [data-slot="main.conversation"] [class*="_row"] :is([data-slot="conversation.input.permission"], [data-slot="conversation.input.model"]) button [class*="_chevron"] svg,
    [data-slot="main.conversation"] [class*="_row"] :is([data-slot="conversation.input.permission"], [data-slot="conversation.input.model"]) button > svg[class*="_chevron"] {
      width: 12px;
      height: 12px;
    }

    [data-slot="main.conversation"] [class*="_row"] [data-slot="conversation.input.left"] [data-turn-controls] {
      --dsh-turn-control-size: 20px;
      --dsh-turn-control-gap: 2px;
    }
  }
}

/* 用户消息气泡里的插件引用胶囊：胶囊内的标签文字与相邻正文基线对齐。
   上游 PluginReference 渲染 span._chip（title=raw，即「@[数据库连接](dsh-plugin:…)」）>
   Tag（span[data-tone="neutral"]，局部类名 _tag）> span._content（inline-flex; align-items:center;
   gap:4px）> 14px SVG 图标 + 标签文字 span；_chip 自己是 inline-flex; vertical-align:baseline。
   问题出在嵌套 inline-flex 的基线链：inline-flex 的基线取自第一个 flex 项的基线，而图标是
   替换元素（基线 = 底边），于是整枚胶囊的基线落在图标底边，11px/17px 的标签文字比同一行
   14px 正文高 2.5px（无头 Chrome 实测；见 test/chip-baseline.test.mjs）。
   修法是把基线链交还给标签文字：content / Tag / chip 三层都按 baseline 对齐各自的 flex 项
   （每层都只有一个 flex 项时 visual 布局不变；即使按 CSS Box Alignment 的严格读法，显式
   baseline 也让每层的 first baseline 来自文字而不是图标），图标用 align-self:center 退出
   基线对齐、保持上游的垂直居中位置（实测图标中心到标签基线的距离 -4.5px 不变，胶囊仍高
   19px，气泡回到 22px 行高 + 20px 上下 padding 的自然高度；上游图标底边基线把行盒多撑高
   0.5px）。外层胶囊原本就是 vertical-align:baseline，所以与正文的对齐
   不依赖固定像素或字号：气泡字号 14 / 16 / 20px 下实测基线差都是 0px。不改 font-size /
   行高 / padding。不用 vertical-align:middle：它按「行内基线 + x-height/2」摆放整个盒子，
   19px 胶囊实测仍差 0.81px，且差值随字体度量变化、不是真正的基线对齐。
   锚点：气泡根 [data-message-bubble]（UserContent 的 UserMessageBubble）、插件引用胶囊的
   _chip 局部类名与 title^="@["（formatPluginMention 的规范前缀）、Tag 的 [data-tone]、
   _content 局部类名、_content 的直接子 SVG。类名只通配 hash 前缀，不写死构建哈希。
   上游改结构 / 类名 / 前缀或不再用这条 inline-flex 链时规则整条落空（标签退回偏上 2.5px），
   由 css-contract.json 的 message-bubble-attr / plugin-reference-chip-class /
   plugin-reference-content-class / plugin-reference-structure / plugin-mention-prefix /
   tag-tone-attr 六条契约在构建后报失效。 */
[data-message-bubble] [class*="_chip"][title^="@["] {
  align-items: baseline;
}

[data-message-bubble] [class*="_chip"][title^="@["] > [data-tone] {
  align-items: baseline;
}

[data-message-bubble] [class*="_chip"][title^="@["] > [data-tone] > [class*="_content"] {
  align-items: baseline;
}

[data-message-bubble] [class*="_chip"][title^="@["] > [data-tone] > [class*="_content"] > svg {
  align-self: center;
}
`
