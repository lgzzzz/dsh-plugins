/**
 * 关闭动画的样式规则：开关左右栏时不做轨道动画、右栏打开 / 关闭不做滑入滑出、
 * 左栏开关不做内容动画、窄屏抽屉式左栏开合不做滑入滑出。
 *
 * 左栏列表的行排序动画是 JS 侧（`Element.prototype.animate`），见同包 `src/motion.ts`；
 * 本文件只处理能用 CSS 关掉的过渡与关键帧动画，每段规则都只改过渡 / 动画本身：稳态布局、
 * 最终位置与稳态样式不动。实测读数、上游锚点与失效契约写在各段规则自身的注释里；锚点清单见
 * 同目录 `css-contract.json`，构建后由 `../scripts/check-css.mjs` 逐条校验。
 */
export const CSS = `
/* 开关左右栏不做轨道动画:正文列的宽度、末端预留与居中位置都由滚动口宽 V 派生,
   上游 AppFrame 只在离散的开关 / 折叠上给 grid-template-columns 挂 300ms 过渡
   (data-animating),过渡期间中心列逐帧变窄,会把中间态一帧一帧写进正文列。实测
   (headless Chrome,1600×1000,右栏 720px):打开右栏时列左缘 332 → 465(面板预留让位
   的那一帧)→ 312 → 332、宽度 913 → 489 连续收窄;关闭右栏反向一遍;左栏收起 / 展开
   也有约「每帧 V 变化量一半」的左右摆动(慢放到 3s 时仍有 5px)。这里把帧自己的过渡
   置为 none:布局一步到位,正文列每帧位置恒为 332、宽度只变一次(实测 913 → 489),
   不再有中间态。
   作用域只有帧本身:左右栏内部的淡入淡出、抽屉的遮罩用各自的元素,照旧播放;右栏面板
   内容的滑入 / 滑出(dockkit 项的 transform)由下面那条单独关掉;窗口缩放不置
   data-animating,行为不变。
   特异性 (0,1,0) 低于上游 .frame[data-animating] 的 (0,2,0),!important 是必需的
   (上游那条不带 !important)。属性改名时本规则整条落空、抖动回来,由 animating-attr
   契约在构建后报失效。 */
[data-animating] {
  transition: none !important;
}

/* 右栏打开 / 关闭不做滑入滑出:面板内容一步到位。
   上游 SidebarRight.module.css 给面板里的三块 dockkit 内容挂了同一组过渡 ——
   [data-dockkit-host="dock"](有标签页时的整块面板)、[data-dockkit-empty](没有标签页时的
   引导页)、[data-dockkit-divider](分栏分隔条):
       transform: translateX(var(--dsh-sidebar-width)); visibility: hidden;
       transition: transform var(--ds-transition-duration-slow) …, visibility 0s linear …;
   面板展开时这三块改成 transform:none / visibility:visible,收起时回到平移 + 隐藏,首次
   展开还叠加一条 @starting-style 的 translateX 起始值。于是右栏打开时内容从窗口右缘外
   滑进来、关闭时滑出去,各 300ms(实测 720px 右栏:transform 逐帧 720 → 696 → 498 →
   219 → 12 → 0,dockkit 的 host 与 empty 都是这样),即使 AppFrame 的列宽过渡已经被上一条
   关掉,这层滑入仍然存在。
   把这三块的 transition 置为 none:transform 与 visibility 直接落到当前状态的声明值,
   展开时内容立刻出现在面板里、收起时立刻移出并隐藏;稳态的位移 / 隐藏仍由上游那两条规则
   决定,本规则不改它们(实测:开 / 关的首帧 transform 就是 none / translateX(720px),
   document.getAnimations() 里不再有 300ms 的 transform 过渡,也没有起始帧的平移)。
   !important 用来压过上游两条规则 —— 关闭态 .…_panel [data-dockkit-host=dock] 是
   (0,2,0)、展开态 .…_panel[data-sidebar-right-open] [data-dockkit-host=dock] 是 (0,3,0),
   两条都不带 !important,而本插件 <style> 在启动期挂载,与模块样式谁先挂上不归本插件掌握。
   作用域限定在 [data-sidebar-right-panel] 面板内:该属性由面板根输出(push / fullscreen),
   dockkit 的 host / empty / divider 属性在右侧栏以外(别的 dockkit 用法、分栏)也出现,
   不能全局关掉。
   面板根属性、三块 dockkit 内容或上游那组过渡改名 / 删除时,规则整条落空、滑入滑出回来,
   由 css-contract.json 的 sidebar-right-panel-attr / sidebar-right-slide-rule / dockkit-attrs
   三条契约在构建后报失效。 */
[data-sidebar-right-panel] [data-dockkit-host="dock"],
[data-sidebar-right-panel] [data-dockkit-empty],
[data-sidebar-right-panel] [data-dockkit-divider] {
  transition: none !important;
}

/* 左栏开关时不做内容动画:展开态的内容淡入(wide-in)、收起时内容先淡出(fading 的
   opacity 过渡)、图标轨道与面板列表的滑入(rail-in / rail-fade-in)一起停掉。
   上游 SidebarRoot.module.css 与 workspace 的模块 CSS 在 prefers-reduced-motion:
   reduce 下对这组元素写的就是 transition:none + animation:none —— sidebar 那条把
   .wide / .fading>* / .railIn 的 iconButton / panelList / footArea / regionArea
   并列进同一个声明块,workspace 的 .wide 也单独 animation:none。这里把同一组声明
   常开,不依赖系统设置。
   三段的来源与实测(headless Chrome,900×1000,真实 GUI):
   - .wide 在展开态挂在左栏根以及 brand / newSessionLabel / panelTitle /
     sectionLabel / iconButton / treeBody 上,动画是 200ms 的 wide-in 淡入;展开一按
     起来,brand / newSessionLabel / panelTitle / sectionLabel / iconButton / treeBody
     六类元素同时起这组淡入。
   - .fading 只在上游把展开态收成图标轨道的 150ms 里挂在根上(COLLAPSE_SETTLE_MS),
     子元素被置为 opacity:0 并带 150ms 的 opacity 过渡;收起一按起来会同时起 4 条
     150ms 的 CSSTransition(logoRow / newSessionRow / scrollRegion / footArea)。
   - .railIn 在轨道内容出现后挂在根上,iconButton / panelList / regionArea /
     footArea 播放 150ms 的 rail-in / rail-fade-in 滑入;收起时另有 5 条 150ms 的
     CSSAnimation。注意这个类在轨道态会一直保留(不只是过渡的那一帧),所以这里只关
     animation、不关 transition —— 轨道按钮自己的悬停过渡照旧。
   选择器用类名片段 [class*="_wide"] 等锚定,与 motion.ts 的 _exits 是同一套写法:
   哈希前缀每版构建都变、局部名不变。作用域限定在左栏槽位里 —— 设置页等其它位置的
   同名局部类不在槽位内,不受影响。只关动画:宽 / 轨道的布局与悬停过渡保持原样。
   上游改掉这三个局部名、或把开关动画改挂到别的类上时规则整条落空、淡入淡出与滑入
   回来,由 css-contract.json 的 sidebar-wide-class / sidebar-content-wide-class /
   sidebar-fading-class / sidebar-rail-in-class / sidebar-reduced-motion-rule 五条
   契约在构建后报失效。 */
[data-slot="sidebar"] [class*="_wide"] {
  animation: none !important;
}

[data-slot="sidebar"] [class*="_fading"] > * {
  animation: none !important;
  transition: none !important;
}

[data-slot="sidebar"] [class*="_railIn"] * {
  animation: none !important;
}

/* 窄屏(<768)的抽屉式左栏:开合不做 transform 滑入滑出,遮罩不做淡入淡出。
   上游 AppFrame 给抽屉列挂 transition:transform 300ms(收起态再加
   visibility 0s linear 300ms)、给遮罩挂 transition:opacity 300ms;抽屉打开时
   列从 translate(-100%) 滑进来、遮罩同时淡入,关闭时反向。上游的
   prefers-reduced-motion 块同样把这两块置为 transition:none。
   这两块都不在左栏槽位里(列是槽位的父节点),所以单独锚:
   - 抽屉列没有稳定属性,用 :has(> [data-slot="sidebar"]) 从子槽位反选 —— 槽位
     包装是 AppFrame 里 renderSlot(sidebar) 的直接子节点,列是帧的直接子节点;
   - 遮罩带 data-sidebar-mask="true"。
   置 none 后 transform / visibility / opacity 直接落到当前状态的声明值:打开时列
   立刻贴到 inset:0、遮罩立刻 opacity:1;收起时列立刻 translate(-100%)、遮罩立刻
   opacity:0。只关过渡,不碰这三条稳态值。
   实测(headless Chrome,600×1000,真实 GUI):未装补丁时打开抽屉,sidebarCol 的
   transform 逐帧 -280 → -278 → -256 → -115 → -22 → 0(300ms)、遮罩 opacity 0 → 1;
   装上后同一次开合的首帧就是稳态(none / 1),document.getAnimations() 里不再有这两条
   CSSTransition。
   上游把抽屉列的结构或遮罩属性改名、或不再用这两条过渡时规则落空、滑入滑出回来,
   由 sidebar-drawer-attr / sidebar-mask-attr / sidebar-drawer-slide-rule /
   sidebar-drawer-mask-transition 四条契约在构建后报失效。 */
[data-sidebar-drawer] > div:has(> [data-slot="sidebar"]),
[data-sidebar-drawer] [data-sidebar-mask] {
  transition: none !important;
}
`
