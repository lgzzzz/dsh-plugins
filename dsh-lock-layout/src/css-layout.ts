/**
 * 布局固定的样式规则：左右栏与正文宽度不可拖、右栏文件列表 280px、右栏标签 100px、
 * 主对话正文最大宽度与占位探针、会话面板常开 / 固定宽高 / 停靠与层级、宽窗口下左栏收起按钮隐藏。
 *
 * 这些规则彼此共用同一套派生量（正文宽度 ↔ 面板探针 ↔ 348px 预留 ↔ 40px 净空），所以留在
 * 同一个包里；拆开会让其中一条改了而另一条没跟上，页面上表现为面板忽然不停止或正文多出空档。
 *
 * 与其它 UI 补丁包之间按「selector + property」不重叠分配：同一属性只允许一个包声明。
 * 上游模块样式的注入顺序不归本插件掌握，平局一律靠 `!important` 或更高特异性解决。
 *
 * 锚点清单见同目录 `css-contract.json`，构建后由 `../scripts/check-css.mjs` 逐条校验。
 */
export const CSS = `
/* 左右栏宽度固定为上游默认值(左栏 280px;右栏首次打开时视口的 45%,下限 300px),且不能拖动改宽。
   两栏的「改宽」只有一个入口:AppFrame 的两条拖动柄 —— 8px 宽、无可见样式、只带
   data-side="sidebar" / data-side="rightbar",宽度偏好经它们的 pointer 手势写进 layout store
   (左栏 setSidebar、右栏 setRightbar)。把这两种取值的柄 display:none 掉,写入路径随之消失,
   两栏只剩上游自己算的默认值;toggleSidebar 只写 0 或 280,不是拖动改宽,仍然可用。
   data-side 的其它取值(tooltip / popover 的 left|right|top|bottom、对话宽度柄的 left|right)
   不叫 sidebar / rightbar,不会撞车;柄只在可拖的状态下挂载(左栏收起 / 抽屉 / 折叠屏居中时没有
   左柄,右栏折叠 / 全屏时没有右柄),这些状态规则无事可做。收起后的 56px 图标轨道、窄屏抽屉、
   折叠屏居中侧栏、右栏折叠与全屏都由上游渲染条件与 data-* 决定,不经过拖动柄。
   上游 .…_handle 没有声明 display,本选择器与它特异性相同((0,1,0)),!important 只为不被模块
   样式重新挂载时的顺序翻盘。柄上的 data-side 消失或改名时规则整条落空、两栏恢复可拖动,由
   css-contract.json 的 layout-drag-handle / layout-handle-side-values 两条契约在构建后报失效。 */
[data-side="sidebar"],
[data-side="rightbar"] {
  display: none !important;
}

/* 左栏的收起按钮:宽窗口只在左栏已经收起时(56px 图标轨道 / 抽屉关闭)保留为「打开侧边栏」
   入口,展开态隐藏;窄窗口(<1024)展开态保留为「收起侧边栏」入口。收起方向在宽窗口由
   src/sidebar.ts 的守卫禁掉(宽窗口展开态的 toggleSidebar 是空操作),隐藏按钮同时去掉
   「收起侧边栏」的提示与快捷键键帽;窄窗口由守卫放行,按钮与遮罩 / Esc 都能关。
   按钮根带 data-sidebar-toggle;收起标记 data-sidebar-collapsed 在 AppFrame 的帧元素上,只在
   sidebarCollapsed 时输出,是侧栏子树的祖先 —— 宽窗口展开时属性缺席,第二条规则落空,按钮保持
   display:none;收起时按上游 .…_iconButton 的 inline-flex 显示。窄窗口那条与隐藏规则同特异性,
   写在它后面,靠书写顺序胜出;三条都用 !important,不依赖本插件 <style> 与模块样式的挂载顺序。
   断点取上游 AppFrame 的自动收起断点(帧宽 <1024;Web 端帧即视口,用媒体查询等价表达)。
   按钮锚点或收起标记改名时规则整条落空、收起按钮重新出现在宽窗口展开态,由 css-contract.json
   的 sidebar-toggle-attr / sidebar-collapsed-attr 两条契约在构建后报失效。 */
[data-sidebar-toggle] {
  display: none !important;
}

[data-sidebar-collapsed] [data-sidebar-toggle] {
  display: inline-flex !important;
}

/* 窄窗口展开态保留收起按钮:与上游自动收起同一个 1024 断点,由 src/sidebar.ts 的守卫放行
   收起动作。媒体查询按视口宽度判定,与本插件只跑 Web 端(帧即视口)的前提一致。 */
@media (width < 1024px) {
  [data-sidebar-toggle] {
    display: inline-flex !important;
  }
}

/* 右栏文件列表(workspace navigator)宽度不可调整:隐藏左缘那条既是拖动入口也是键盘入口的分隔条。
   宽度偏好只有一个写入者 —— 分隔条自己的手势(指针拖动、方向键 ±20px、Home 最窄 / End 最宽),
   都挂在这条 8px 宽、绝对定位、带 role="separator" 与 data-files-navigator-resize 的分隔条上。
   隐藏它以后两个入口一起失效,文件列表停在下一条规则给出的 280px;窄行仍按上游 navigatorGeometry
   的钳制收缩(并排 ≥560px 时至多行宽 − 336px,悬浮 400–560px 时至多行宽 − 120px)。它只在
   「预览旁」的 push / overlay 两种布局渲染,铺满(fill)、files 页与 <768px 的全屏视口本来就没有
   它;本规则只拿掉调节入口,不碰内联的 --files-navigator-width。
   上游 .…_separator 没有声明 display,本选择器与它特异性相同((0,1,0)),!important 只为不被
   模块样式重新挂载时的顺序翻盘。分隔条改挂到别处或属性改名时规则整条落空、文件列表恢复可拖动,
   由 css-contract.json 的 files-navigator-resize-attr 契约在构建后报失效。 */
[data-files-navigator-resize] {
  display: none !important;
}

/* 右栏文件列表的默认宽度 280px。上游把宽度偏好放在每块面板的 store 里
   (DEFAULT_NAVIGATOR_WIDTH = 260),渲染成 aside 上的内联 --files-navigator-width;分隔条隐藏后
   偏好再无写入者,列表就停在 260。这里不改 store,只在 push / overlay 两种布局里把 aside 的绘制
   宽度改成 280px,并用 max-width 复刻上游 navigatorGeometry 的收窄规则:并排(push,行宽 ≥ 560)
   最多 行宽 − 336(卡片左右各 8px 外边距 + 预览至少 320px);悬浮(overlay,400 ≤ 行宽 < 560)
   最多 行宽 − 120(至少露出 120px 正文)。max-width 的 100% 是内容行(.content)的宽度,与
   上游 navigatorGeometry 读到的 rowWidth 同源,所以行宽 560 时列表是 224px、616px 起才到
   280px,不会把预览挤破。
   两条都只在视口 ≥ 768px 时生效:上游在 < 768px 把 navigator 改成铺满整行的绝对定位,插件的
   宽度不能把它重新缩窄;fill(行宽 < 400)与 files 页没有 data-files-navigator-mode,也落不到
   这两条上。内联偏好仍是 260,本规则只影响绘制、不写回 store;上游将来改成 grid 轨道或别的
   DOM 时规则会静默落空,由 css-contract.json 的 files-navigator-mode /
   files-navigator-mode-values / files-navigator-clamp 三条契约在构建后报失效。 */
@media (width >= 768px) {
  [data-files-navigator-mode="push"],
  [data-files-navigator-mode="overlay"] {
    width: 280px !important;
  }

  [data-files-navigator-mode="push"] {
    max-width: calc(100% - 336px);
  }

  [data-files-navigator-mode="overlay"] {
    max-width: calc(100% - 120px);
  }
}

/* 右栏 tab 固定 100px 宽 */
[data-dockkit-tab][role="tab"] {
  box-sizing: border-box;
  min-width: 100px;
  max-width: 100px;
}

/* 主对话正文列最大宽度 =「左边栏开启、右栏关闭、会话面板打开」时的宽度,由整个窗口宽度
   减去该状态下其余元素的宽度动态算出:
     100vw − 左栏 280 − 会话面板预留 348(40 净空 + 8 边距 + 300 面板)
           − 正文列左缘 52(32 滚动框内边距 + 20 居中余量)− 滚动条 5
           (--dsh-scrollbar-width)− 2(滚动框的 2px 偏移)
   宽度变量覆盖与宽度把手隐藏只在 ≥768 生效(下面两条规则都在 @media (width >= 768px) 里);
   <768 分档:手机竖屏(<768、竖屏、粗指针)由文件末尾的「手机竖屏全宽」块只把 clearance
   降到 8px、ChatView .scroll 的 padding-inline 覆盖为 8px,正文与输入卡同为 V − 16px
   (仍不覆盖宽度变量,680/712px 上限保留,767px 仍为 680/712px);其余 <768(横屏手机、
   细指针窄窗)不覆盖宽度变量、不藏把手,交回上游宽度轴:
   clamp(680px, 列宽 × 0.64, 880px)(用户拖过则取 --dsh-chat-user-width),正文宽
   --dsh-chat-content-width 直接取解析值;输入卡宽 = 正文 + 32px,滚动框左右 32px /
   输入区左右 16px 内边距也沿用上游;正文受内容盒(V − 64)限制时按铺满处理。
   ≥1024 保持 100vw − 687 上限;左栏参考宽度按 AppFrame 的 SIDEBAR_AUTO_COLLAPSE(1024)取:
   ≥1024 取 280(本插件已把它钉在 280),768–1023 时上游自动收起左栏、参考值取 0,面板预留
   同时归零。窄窗口(768–1023)里左栏与面板让出的宽度还给正文:尾部空档只剩 52px,停靠探针
   回报 0px、面板 hidden,正文取 V − 104px(V 是滚动口 clientWidth,计数包含末端预留的
   padding),左右各留 52px。窗口放回 ≥1024 时两段一起复原,面板按 pinned 偏好自动回到
   docked。
   正文列实际宽度取 min(最大宽度, 滚动口宽 V − 104):右栏占轨把中心列压窄时正文跟着收窄;
   滚动口比参考状态宽(左栏收起 / 窗口更宽)时正文停在最大宽度,多余空间留在两侧,不随左栏收起
   继续变宽。窗口极窄、最大宽度或 V − 104 算成负数时,max-width 失效为 none,正文按内容框铺开
   (兜底)。--dsh-conversation-viewport-width 由上游 ConversationWidthControls 持续发布,未发布
   时按 1040px 估算。
   **停靠探针与正文宽度**:上游探针宽度 = max(尾部空档 − 348 + 1px, reserve-room),
   reserve-room 由 reserve-max = V − 正文宽 − 32 与面板请求的 348 比较得出,尾部空档
   = (V − 正文宽) / 2 + 末端 inset / 2。正文停在本规则的最大宽度时 reserve-max = 368px
   (左栏收起时 648px)≥ 348,探针回报 1px、面板 docked;右栏占轨或窄窗口(768–1023)把正文
   放到 V − 104 时 reserve-max = 72px、尾部空档 52px,探针两项都算 0、面板 hidden;左栏收起
   释放的空间大于右栏时正文仍可停在最大宽度,但尾部空档不足 348px、reserve-max 也低于 348,
   探针同样回报 0。所以面板是否停靠只由正文宽度与预留空间决定,没有单独的右栏开关:右栏一占轨,
   正文要么退到 V − 104,要么尾部空档不足以停靠面板;右栏关闭、正文回到最大宽度,探针恢复、
   面板重新 docked。窗口 ≥1024 时面板才可能停靠;768–1023 的窄窗口、<768 手机竖屏档与其余
   <768 设备都凑不出 348px 可报(手机竖屏 clearance 8px 只会让 reserve-max 再小 8px)。
   居中:正文列沿用上游 .column 的 margin: 0 auto(本插件不改成左对齐),最大宽度留下多余空间时
   列在聊天框里居中;输入卡片宽度为正文 + 32px(每侧宽 16px),两者始终同轴。左缘 52 =
   滚动框 32 + 居中余量 20 在内容框恰为正文 + 40px 的状态(参考态 / 右栏占轨)成立;左栏收起、
   正文停在最大宽度时列在聊天框里居中,释放出的左栏宽度留在左侧空白区。
   两条宽度变量仍用 !important 压过内联与模块样式,且只在 ≥768 生效;作用域限定
   main.conversation,嵌入的侧边对话(.embeddedBody)保持自己的宽度。上游 40 / 8 / 300、
   SIDEBAR_DEFAULT、SIDEBAR_AUTO_COLLAPSE、--dsh-scrollbar-width、滚动框 32px 内边距 /
   2px 偏移、reserve 公式、探针 >= 1px 判定、两个宽度变量或默认 pinned 改名/改值时,规则会
   静默退化;由 css-contract.json 的 main-slot / content-attr / content-variant-attr /
   main-conversation-variant / width-handle-attr / viewport-width-var / viewport-width-published /
   resolved-width-declared / content-width-alias / chat-scroll-side-padding / chat-scroll-class /
   chat-column-class / chat-column-flow-structure / chat-scroll-margin / panel-clear / panel-edge /
   panel-min-width / sidebar-default / sidebar-auto-collapse / scrollbar-width-var /
   composer-side-clearance / reserve-rule / reserve-max-formula / reserve-room-step / probe-measure /
   presentation-docked / panel-docked-attr / pinned-default 28 条契约在构建后报失效。 */
@media (width >= 768px) {
  [data-slot="main.conversation"] [data-conversation-content] {
    --dsh-chat-ref-sidebar: 280px;
    /* 面板在正文末端申请的排版预留;768–1023 的窄窗口归零(见下面的窄窗口规则)。 */
    --dsh-chat-panel-reserve: 348px;
    --dsh-chat-content-cap: calc(
      100vw - var(--dsh-chat-ref-sidebar) - var(--dsh-chat-panel-reserve) - 52px
        - var(--dsh-scrollbar-width, 5px) - 2px
    );
    --dsh-chat-content-width-resolved: min(
      var(--dsh-chat-content-cap),
      calc(var(--dsh-conversation-viewport-width, 1040px) - 104px)
    ) !important;
    --dsh-chat-content-width: var(--dsh-chat-content-width-resolved) !important;
  }
}

/* 窄窗口(768–1023):左栏自动收起、其内容整体消失,面板预留跟着归零,会话面板不再参与排版。
   正文上限里也去掉了 348,min(上限, V − 104) 恒取 V − 104;参考左栏一并取 0 —— 上限此时
   不约束宽度,留着 280 反而会把正文压到 W − 339。 */
@media (width >= 768px) and (width < 1024px) {
  [data-slot="main.conversation"] [data-conversation-content] {
    --dsh-chat-ref-sidebar: 0px;
    --dsh-chat-panel-reserve: 0px;
  }
}

/* 宽度不可调整:隐藏正文列左右两条 10px 的宽度拖动条(指针拖动与把手上的滚轮滚动一并消失)。
   只在 ≥768 隐藏;<768 手机竖屏档不隐藏把手(窄内容盒下上游算式给出 0 宽),其余 <768 交回
   上游宽度轴,也不藏把手。
   上游 .widthHandle 没有声明 display,本选择器特异性更高,!important 只为不被模块样式
   重新挂载时的顺序翻盘。 */
@media (width >= 768px) {
  [data-slot="main.conversation"] [data-width-handle] {
    display: none !important;
  }
}

/* 会话面板开关隐藏(仅 >=1024 的停靠档):会话标题栏最左侧那个按钮(上游注册 id
   session-panel,渲染成带 data-session-panel-toggle 的 Button)。面板是否显示由 pinned
   偏好(localStorage dsh.sessionPanel.pinned,默认 true)与停靠探针共同决定,而这是唯一的
   关闭入口;隐藏它以后 pinned 偏好不会再被关掉。
   只把按钮 display:none:按钮仍在 DOM 里,React 的事件绑定与 aria-* 不变,本插件启动期的
   兜底(见 src/pin.ts)可以在它上面派发一次 click 把历史上关掉的面板重新打开。
   窄窗口与手机(<1024)不隐藏:那一档面板本来就停靠不了(探针恒为 0px),开关是唯一入口,
   点击只会开 / 关上游浮层,不会把 pinned 偏好写掉。见下面的窄窗口规则。
   按钮属性改名或改挂到别处时规则整条落空、开关重新出现、面板又能被关掉,由 css-contract.json
   的 session-panel-toggle-attr / session-panel-toggle-expanded / session-panel-toggle-disabled
   契约在构建后报失效。 */
@media (min-width: 1024px) {
  [data-session-panel-toggle] {
    display: none !important;
  }
}

/* 窄窗口与手机(<1024,与停靠判定同一档):这一档正文铺满滚动口、没有 348px 的尾部空档,
   停靠探针恒为 0px(见上面 768–1023 的正文规则、<768 手机竖屏留白规则、其余 <768 交回上游,
   以及 test/cascade.test.mjs 的窄视口断言),上游
   presentationOf 因此走 overlay 分支,开关只开 / 关浮层,pinned 偏好保持不变。
   开始页 hero 选项行里的 forge「新建工作树」芯片不显示:手机上没有分支选择与工作树工作流的
   可用空间。芯片档比面板档窄,取手机宽度(<=767,与上游窄标题栏、左栏抽屉同档),768–1023 的
   窄桌面窗口仍然显示;同一行的「团队协作」芯片由 dsh-new-session-team-mode 在同一个断点隐藏。
   data-forge-worktree 是 forge 芯片根上的标记;改名或改挂时规则落空、芯片重新出现在手机端,
   由 css-contract.json 的 forge-worktree-attr 契约在构建后报失效。 */
@media (max-width: 767px) {
  [data-forge-worktree] {
    display: none !important;
  }
}

/* 停靠面板固定 300px。上游 .panel 的宽度是 clamp(300px, 尾部空档 − 40px − 8px, 360px):
   尾部空档更宽时会长到 360px,而本插件的 348px 预留让停靠时的尾部空档恰为 348px,clamp 本来
   就落在 300px;这条规则把停靠态钉成 300px,避免上游 clamp / 尾部空档变化时面板悄悄变宽。
   只选 docked:浮层仍是上游的 min(280px, 100% − 16px)。
   data-session-panel="docked" 由上游 presentationOf 产出;属性或取值改名时规则落空、面板恢复
   上游 clamp 宽度,由 css-contract.json 的 panel-docked-attr 契约在构建后报失效。 */
[data-session-panel='docked'] {
  width: 300px !important;
}

/* 停靠面板的高度只跟滚动口走,不随输入框的实测高度变化。上游 .panel 的 max-height 是
   calc(滚动口高 − --dsh-composer-height − 24px):输入框长到多行、或出现排队 / 附件等停靠卡时,
   ConversationRoot 的座位观察者把 --dsh-composer-height 改大,面板就跟着变矮、内容重排并多出
   内部滚动。停靠态的面板不遮挡输入框,所以这里把上限放回「滚动口 − 24px」,让面板延伸到输入卡
   右侧的空白区:输入卡宽 = 正文 + 32px,右缘在面板左缘之左 24px(面板左缘 = 正文列 + 40px
   净空);24px = 面板距滚动口顶 12px + 底部 12px,与上游的上下留白一致。
   双写锚点把特异性抬到 (0,2,0),压过上游 .panel 的 (0,1,0),不用 !important:内联声明本来就
   胜过非 !important 的作者规则,其它在面板上写内联 max-height 的插件因此照常生效。
   只选 docked:浮层(280px 宽、压在正文上)会盖住输入卡右端(含发送按钮),保持上游「止于输入框
   区域上方」;本插件隐藏开关并把 pinned 补写成 true 之后,浮层本来也不会出现。
   上游算式或 24px 留白变化时本规则与上游脱钩,由 css-contract.json 的
   panel-max-height-formula / viewport-height-var 两条契约在构建后报失效。 */
[data-session-panel='docked'][data-session-panel='docked'] {
  max-height: calc(var(--dsh-conversation-viewport-height, 100dvh) - 24px);
}

/* 上面那条让面板底边落到输入框座位所在的高度,座位必须让开:座位(composerSeat)与侧边层
   同为 z-index 9,座位在 DOM 里更靠后,平局时座位在上,它整块的渐变底色会把面板左下角那一条
   盖住(实测 1600×1000、座位 130px 高时是 12px 宽的一条)。只在侧边层里确实停靠着一块面板时
   把侧边层抬到 10:输入框向上弹出的菜单都 portal 到 document.body,不在这套叠放里;回到底部
   控件(8)与轮次导航轨道(7)仍在下面。抬上来盖住的只是座位右侧那段没有内容的渐变。
   侧边层标记 data-chat-aside 改名时规则落空、面板下半截重新被座位盖住,由 css-contract.json
   的 chat-aside-attr 契约在构建后报失效。 */
[data-chat-aside]:has([data-session-panel='docked']) {
  z-index: 10;
}

/* 手机竖屏全宽正文与输入卡(仅 <768px、竖屏、粗指针):
   上游手机档的宽度瓶颈是两处固定留白 —— ChatView .scroll 的
   padding: 16px calc(var(--dsh-composer-side-clearance) + 16px)(clearance 16px → 左右各 32px)
   与 InputBar .root 的 padding: 0 var(--dsh-composer-side-clearance) 4px(左右各 16px)。
   这里只在主对话 [data-conversation-content][data-conversation-variant="main"] 上把 clearance
   降到 8px,并把 ChatView .scroll 的 padding-inline 覆盖为 8px(保留 padding-block:16px 不变);
   于是消息列与输入卡同为 V − 16px(V 是滚动口宽,390px 视口 + 5px 滚动条 + 2px 偏移 = 383 →
   367px),左右各 8px。**不覆盖** --dsh-chat-content-width-resolved / --dsh-chat-content-width:
   680/712px 上限保留,所以 767px 视口仍是 680/712px,≥768 桌面/平板、窄而细指针的 <768 窗口、
   以及横屏手机(<768 粗指针)全部保持原样(媒体条件三个子句缺一不可)。
   ChatView .scroll 用 [class*="_scroll"]:has(> [data-chat-flow][class*="_column"]) 定位:
   流水线里的 [data-step-process-body] 也直接包着 [data-chat-flow](过程组内容),但它不是
   _scroll 且子级不是 _column;InputBar 编辑器的 .scroll 也没有 _column 子级,两条都不会误伤。
   局部类名只换 [hash] 前缀、_scroll / _column 不变,由 css-contract.json 的
   chat-scroll-class / chat-column-class / chat-column-flow-structure 契约钉住。
   影响与边界:
   - --dsh-composer-side-clearance 还被 composer 栈卡片(QueueDock / TodoPanel / GoalBar /
     WorktreeProgress 的宽度)以及接管卡片(ApprovalPanel / QuestionComposer / PlanReviewPanel 的
     左右 padding = clearance + 16px)读取:它们一起从 32px/319px 变成 24px/335px,与输入卡
     (367px)保持各自原有的内缩关系;实测无横向溢出(scrollWidth = 视口宽)。
   - 轮次按钮(dsh-conversation-reading-aids)在手机竖屏已改挂 InputBar 的
     conversation.input.right 槽位,横排在权限 / 计划与模型之间,不再占用左右留白,也不会与
     加宽后的正文列重叠;其它粗指针档(横屏手机、768–1023 触屏平板)仍由该插件在左侧空档竖排,
     位置读 --dsh-chat-content-width 与 32px 下限,不在本媒体块作用域内,本包不改其规则。
   - 标题栏 padding(20/28)、开始页 HeroShell 24px 内边距、toBottom 按钮(仍带 clearance+16=24px
     右内边距)未在手机竖屏块里改动;滚动条的 5px 槽与 2px margin-right 仍使可见右留白比左多 7px。
   - 宽度把手在手机竖屏仍保留上游规则(不隐藏),但上游算式在窄内容盒下给它 0 宽度,不会重新变成
     可拖目标。
   - 媒体查询用 (width < 768px) 与桌面块 (width >= 768px) 精确互补,避免 767–768 小数缩放空档;
     它是视口宽度而非设备类型,桌面窄窗仍是细指针,不会命中 (pointer: coarse)。
   同块还让最终回复下方的操作栏整行居中,见媒体块内 action 规则前的说明。 */
@media (width < 768px) and (orientation: portrait) and (pointer: coarse) {
  [data-slot="main.conversation"] [data-conversation-content][data-conversation-variant="main"] {
    --dsh-composer-side-clearance: 8px !important;
  }

  [data-slot="main.conversation"] [data-conversation-scroll]
    [class*="_scroll"]:has(> [data-chat-flow][class*="_column"]) {
    padding-inline: 8px !important;
  }

  /* 最终回复下方操作栏整行居中(复制 / 赞 / 踩 / 朗读 / 分支 + 用量 / 时间标签):
     上游结构:TurnTailNodeView 的根 [data-turn-tail](display:flex;flex-direction:column)
     直接包着 MessageIconActions 的 [data-clock="end"] 行(.actions:display:flex;align-items:center;
     gap:8px;height:calc(28px + --dsh-content-font-delta));TurnTailNodeView 自己的 .actions 另加
     margin-left:-6px,把 28px 命中区向左伸出 6px,让 16px 图标与正文左缘光学对齐。行内依次是
     复制、插槽追加的赞 / 踩(feedback)、朗读(read-aloud)、分支,以及 .endInfo 里的用量药丸与
     末尾时间标签(timeEnd,00:40 这类 HH:mm);.endInfo 自带 margin-left:8px,与行内 gap 8px 叠加。
     主对话手机竖屏下把整行水平居中:justify-content:center;margin-left:0 取消 -6px 光学偏移
     (否则整行仍比正文列中心偏左 3px);flex-wrap:wrap + height:auto + min-height 保持单行时
     28px 高度,窄到需要换行时每行仍居中;.endInfo 的 margin-left 归零,避免它独自换到下一行时
     被左边距推偏 4px。不碰按钮 / 图标的尺寸、字号、点击区域与事件;桌面、横屏手机、细指针窄窗
     及 embedded 侧边对话不命中媒体块或 [data-slot="main.conversation"] 作用域。锚点或局部类名
     改名时规则落空,由 css-contract.json 的 turn-tail-attr / turn-tail-actions-child /
     message-icon-actions-clock / message-icon-actions-end-info-class 四条契约在构建后报失效。 */
  [data-slot="main.conversation"] [data-turn-tail] > [data-clock="end"] {
    justify-content: center !important;
    flex-wrap: wrap !important;
    height: auto !important;
    min-height: calc(28px + var(--dsh-content-font-delta, 0px));
    margin-left: 0 !important;
  }

  [data-slot="main.conversation"] [data-turn-tail] > [data-clock="end"] > [class*="_endInfo"] {
    margin-left: 0 !important;
  }
}
`
