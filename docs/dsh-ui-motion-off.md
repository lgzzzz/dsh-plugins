# dsh-ui-motion-off：关闭动画

> **概述**：这个插件关掉三类与布局相关的动画：开关左右栏时的轨道过渡、右栏打开 / 关闭的滑入滑出，以及左栏工作区 / 会话行在顺序变化时的 FLIP 位移与淡入淡出。行的最终顺序、位置与点击行为都不变。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 左右栏轨道 | `[data-animating]` 帧自己的 `grid-template-columns` 过渡置为 `none`，正文列宽度与位置一步到位 |
| 右栏滑入滑出 | 面板里的 dockkit `host` / `empty` / `divider` 过渡置为 `none`，内容一步到位 |
| 左栏行排序 | 包住 `Element.prototype.animate`：目标落在 `[data-slot="sidebar"]` 内、且是 `[data-row-key]` 行或 `…_exits` 退场克隆时，把 `duration` / `delay` / `endDelay` 压成 0；其它元素的动画原样放行 |

**边界**：只改动画时长与过渡，不改最终布局；上游 `onfinish` 的清理照常执行。`prefers-reduced-motion` 不是前提条件——插件在普通设置下也关闭动画。左栏以外的 `AnimatedRows`（设置页等）不受影响。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-motion.ts` | 轨道过渡与右栏滑入滑出的 `transition: none` 规则 |
| `src/motion.ts` | `Element.prototype.animate` 的行判定、选项处理与包装 / 还原 |
| `src/client.ts` | 浏览器入口：先装样式，再包原型方法 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-ui-motion-off/css-contract.json)（9 条）：`data-animating`、右栏面板与 dockkit 属性、左栏 `sidebar` 槽位、`AnimatedRows` 的导出 / 行查询 / `animate` 调用 / `_exits` 退场类名。滚动补偿相关的 `strip-scroll` 在 `dsh-keyboard-bridge`，不在本包。

## 验证

- 单元：`motion.test.mjs` 覆盖行判定、数字 / 对象选项、包装与还原；`css-motion.test.mjs` 断言两组规则都在且不碰字号 / 宽度。
- 手工：拖拽工作区顺序时行不播放位移动画；开关左右栏时正文列一步到位；右栏开合无滑动过渡。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md)
- [DSH 插件需求族与作用边界](plugin-scope.md)
- [dsh-ui-layout-pins](dsh-ui-layout-pins.md) —— 布局宽度与面板形态。
