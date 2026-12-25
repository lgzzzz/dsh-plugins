# dsh-disable-ui-animations：禁用界面动画

> **概述**：这个插件关掉与布局、开关相关的动画：开关左右栏时的轨道过渡、右栏打开 / 关闭的滑入滑出、左栏开关时的内容淡入淡出与图标轨道滑入、窄屏抽屉式左栏的开合滑动，以及左栏工作区 / 会话行在顺序变化时的 FLIP 位移与淡入淡出。行的最终顺序、位置与点击行为都不变。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 左右栏轨道 | `[data-animating]` 帧自己的 `grid-template-columns` 过渡置为 `none`，正文列宽度与位置一步到位 |
| 右栏滑入滑出 | 面板里的 dockkit `host` / `empty` / `divider` 过渡置为 `none`，内容一步到位 |
| 左栏开关内容 | 左栏槽位 `[data-slot="sidebar"]` 里，展开态的 `wide-in` 淡入、收起时根上 `fading` 子元素的 opacity 淡出、轨道的 `rail-in` / `rail-fade-in` 滑入都置为 `none`；与上游 `prefers-reduced-motion: reduce` 对同一组元素的声明一致，只是常开 |
| 窄屏抽屉左栏 | 帧带 `data-sidebar-drawer` 时（<768），抽屉列的 `transform` 与遮罩的 `opacity` 过渡置为 `none`，开合一步到位 |
| 左栏行排序 | 包住 `Element.prototype.animate`：目标落在 `[data-slot="sidebar"]` 内、且是 `[data-row-key]` 行或 `…_exits` 退场克隆时，把 `duration` / `delay` / `endDelay` 压成 0；其它元素的动画原样放行 |

**边界**：

- 只改过渡与动画的播放，不改最终布局与稳态样式；上游 `onfinish` 的清理、收起后的图标轨道、抽屉的位移与遮罩透明度都照旧。
- 上游在 `prefers-reduced-motion: reduce` 下本来就会这么做，插件只是不再依赖系统设置；开启后这几类动画在普通设置下也不播放。
- 左栏那条作用域限定在槽位里：同一个 `SidebarRoot` 在别处复用时，同名局部类上的 `wide-in` 照常播放。
- 只关开关动画：轨道按钮自己的悬停 / 焦点过渡、侧栏内容的滚动淡出等不属于「开关」的过渡不受影响；行排序以外的 `AnimatedRows`（设置页等）也不受影响。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-motion.ts` | 四组 `transition` / `animation: none` 规则：轨道、右栏滑入滑出、左栏开关内容、抽屉开合 |
| `src/motion.ts` | `Element.prototype.animate` 的行判定、选项处理与包装 / 还原 |
| `src/client.ts` | 浏览器入口：先装样式，再包原型方法 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-disable-ui-animations/css-contract.json)（20 条）：`data-animating`、右栏面板与 dockkit 的 host / empty / divider 三块属性、左栏 `sidebar` 槽位、`AnimatedRows` 的导出 / 行查询 / `animate` 调用 / `_exits` 退场类名；左栏开关一组另钉 `wide` / `fading` / `railIn` 三个局部类名（`SidebarRoot` 与 workspace 各一条 `wide`）、上游 reduced-motion 的同一组声明，以及抽屉的 `data-sidebar-drawer` / `data-sidebar-mask` / 两条过渡规则。滚动补偿相关的 `strip-scroll` 在 `dsh-global-keyboard-shortcuts`，不在本包。

## 验证

- 单元：`motion.test.mjs` 覆盖行判定、数字 / 对象选项、包装与还原；`css-motion.test.mjs` 断言六段声明都在、锚点齐全且不碰字号 / 宽度。
- 级联：`dsh-lock-layout` 的 `test/cascade.test.mjs` 用上游 `SidebarRoot.module.css` 的真实规则搭出展开态 / 收起态 / 轨道三棵树与一棵槽位外的对照树，断言禁用插件样式时 `animation-name` 是 `wide-in` / `rail-in`、`fading` 子元素有 `opacity` 过渡，启用后都是 `none`，槽位外的 `wide-in` 不受影响；同一 fixture 里抽屉列 / 遮罩的过渡启用后是 `none`，不在抽屉里的同一列样式仍是 `transform`。
- 手工（headless Chrome，真实 GUI）：900×1000 下展开 → 收起，左栏子树在 `document.getAnimations()` 里不再出现 200ms 的 `wide-in`、150ms 的 opacity 过渡与 150ms 的 `rail-in`，内容 `opacity` 仍是 1、行数不变；600×1000 抽屉开合时列与遮罩首帧就是稳态（`transform: none` / `translate(-100%)`、遮罩 `0` / `1`）。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md)
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [dsh-lock-layout](dsh-lock-layout.md) —— 布局宽度与面板形态；窄窗口左栏的手动开关也由它放行。
