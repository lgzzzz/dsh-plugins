/**
 * 对话区阅读相关的样式规则：轮次导航轨道常显、手机端轨道换成三枚轮次按钮、过程组展开体平铺、
 * 提问卡片整条标题栏可点、编辑 / 写入 / apply_patch 工具行不再显示体量后缀、用户消息气泡里
 * 插件引用胶囊的标签文字与相邻正文基线对齐。
 *
 * 只调整呈现（显示与否、可点击区域、内层限高、手机端按钮外观、行内基线），不改字号与布局宽度：
 * 字号在 `dsh-ui-typography`，宽度与面板在 `dsh-ui-layout-pins`。
 *
 * 锚点清单见同目录 `css-contract.json`，构建后由 `../scripts/check-css.mjs` 逐条校验。
 */
import { TOUCH_QUERY } from './rail.ts'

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

/* 过程组（data-step-process）展开体改为平铺，取消内层限高滚动口。
   上游 ChatGroupSeat 在组根下直接渲染 [data-step-process-body]：.…_body 是
     max-height:min(400px,50vh); overflow-y:auto; scrollbar-gutter:stable
   的内层滚动口；只有 grouped=false（「完全展开」，或详细模式下轮次仍打开 / 延迟收起）时才追加
   .…_expandedBody { scrollbar-gutter:auto; max-height:none; overflow:visible }。
   详细 / 标准 / 简洁模式的分组仍保留限高，展开过程组时内容超过 400px 就要滚内层。
   这里把上游 expandedBody 的三条声明钉在组根的直接子元素 [data-step-process-body] 上
   （展开时可见，收起时由 hidden 属性隐藏）。特异性 (0,2,0) 大于上游 .…_body 的 (0,1,0)，
   不需要 !important。
   限高去掉后 body 不再垂直溢出，useProcessScroll 的 ResizeObserver 会把 edges 归零，
   fadeTop / fadeBottom 不再挂上；展开 / 收起动画期间上游 inline overflow/height 优先，
   本规则不干扰。
   上游 DOM 没有把「工作步骤展示」模式写成属性（transcriptView 只在设置数据里），
   因此这条规则对所有分组模式生效；已经处于 expandedBody 状态的组本来就没有限高，规则幂等。
   锚点消失时规则静默落空，由 css-contract.json 的 step-process-root /
   step-process-body-attr 在构建后报失效。 */
[data-step-process] > [data-step-process-body] {
  max-height: none;
  overflow: visible;
  scrollbar-gutter: auto;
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
   max(0px, (100% − var(--dsh-chat-content-width)) / 2):正文停在限宽时空档 52px,主对话变体
   仍落在 74px 以下,整条轨道就消失;这是它唯一的隐藏入口(轮次数 < 2 时组件自己返回 null,
   与宽度无关)。
   规则只把 frame 恢复成 display:block,宽度 / 位置 / 预览都不动:轨道仍在滚动口左缘
   (left:12px、28px 宽),正文列左缘由限宽规则固定在 32px 内边距 + 20px 居中余量 = 52px
   (右栏占轨时恒为 52px;左栏收起 / 窗口更宽时列居中,只会更靠右),20px 宽的刻度线与正文之间
   总留出 12px 以上。容器变窄时预览卡跟着 min(300px, 100cqw − 120px) 收缩,不会把正文挤出窗口。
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

/* 手机 / 平板(粗指针且 ≤1023px):轮次轨道整条看不见,三枚小圆钮接管轮次跳转。
   刻度只有 28px 宽、10px 高、间距 10px,手指要命中 10px 的竖格只能靠猜;三枚按钮
   (上一轮 / 折叠中间步骤 / 下一轮)把「选轮」变成大方块。
   轨道只是**看不见**,不是 display:none:刻度由虚拟列表渲染,没有高度就一个刻度都不渲染,
   而按钮正是点这些刻度完成跳转(与桌面点轨道同一条路径,未加载轮次照常翻页)。
   visibility:hidden 同时让轨道不可点、不进 Tab、不进无障碍树,它原来的占位与层级一个不变。
   控件容器挂在 ChatView 浮动层(div.frame)的第一个子位置,与轨道同层:sticky + 零高,
   内层竖排贴在滚动口中线(轨道原来的位置),不占正文。按钮只在媒体条件内显示与安装,
   细指针与 ≥1024 的触屏设备看到的仍是当前的轨道。
   媒体条件与 rail.ts 的 TOUCH_QUERY 是同一个常量;轨道选择器与上面的常显规则同一组,
   上游改掉 nav[class*="_frame"] 时两条一起落空。
   上游锚点:data-chat-flow(ChatView 消息列)、div.frame(ChatView 浮动层,契约钉住)、
   --dsh-conversation-viewport-height / --dsh-composer-height(ConversationRoot 在滚动口上
   发布,轨道自己的居中算式也用这两个变量)。 */
@media ${TOUCH_QUERY} {
  [data-conversation-scroll] nav[class*="_frame"],
  [class*="_slot"] > nav[class*="_frame"] {
    visibility: hidden;
  }

  [data-turn-controls] {
    /* 三枚圆钮的直径与间距:桌面看不到这组控件,手机档两处都只读这两个变量,改大小改这里。 */
    --dsh-turn-control-size: 30px;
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
    left: 8px;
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
    border-radius: 100px;
    color: var(--dsw-alias-label-primary);
    background: var(--dsw-alias-button-floating-fill);
    box-shadow: var(--dsw-elevation-panel);
    touch-action: manipulation;
    cursor: pointer;
  }

  /* 图标 16px:30px 的圆钮里四周各留 7px,与外层图标按钮的比例一致。 */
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
