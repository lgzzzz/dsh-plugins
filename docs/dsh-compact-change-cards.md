# dsh-compact-change-cards：紧凑改动卡片

> **概述**：这个插件管改动卡片的两个呈现细节：关掉 500ms 的悬停浮层；宿主启动时给上游产物打一处带版本标记的原位插入补丁，让单文件改动也按「已编辑 1 个文件 + 文件行」的汇总形制渲染。补丁不删除、不替换上游任何原有字符。

-----

## 作用范围与边界

| 行为 | 做法 |
|---|---|
| 悬停浮层关闭 | 在 `document` 捕获阶段拦下落在卡片内的 `pointerover` 等事件并 `stopPropagation()`，`#root` 上的合成 `onPointerEnter` 收不到，浮层与定时器都不建立；另用 `MutationObserver` 在浮层进入 DOM 的微任务里置 `display:none` 兜底 |
| 单文件汇总形制 | 宿主半部在启动期找到上游改动卡片产物里的 `singleFile` 初始化锚点，在原初始化表达式上原位插入：`=` 后插 `void(`、`;` 前插 `)`、分号后追加 v3 标记，使 `singleFile` 恒为 `undefined`，单文件于是与多文件一样走「已编辑 N 个文件 + 文件行」的汇总形制；补丁只插入字符（0 删除、0 替换原有字符），并具备幂等、失败重试、原文备份、卸载时恢复原产物 |

**边界**：悬停浮层只按 `[data-changed-files]` 限定作用域，卡片外不受影响；浮层是 portal 到 `document.body` 的上游节点，兜底只隐藏、不删除 React 拥有的节点。宿主补丁等 `clientModules` 服务就绪后最多轮询 15s；找不到锚点、产物不可写时只记诊断，不阻断启动。补丁标记带版本（`dsh-changes-single-card:v3`）；已有标记时会先校验 `singleFile` 的原位插入与结构，结构不符返回 `invalid`，不会假装完成。v3 对干净产物只做原位插入，不删除或替换任何原有字符；只有从 v1 / v2 旧补丁升级时才先还原旧补丁删掉的原文，再插入 v3。单文件形制的字段（标题、文件行、`aria-describedby`）若改名，补丁会失效——由契约盯住。

**卸载恢复**：干净首次打补丁时把原文写到客户端产物旁的 `client.js.dsh-changes-single-card.orig`。进程重启后即使内存里没有原文，卸载时也会在文件仍与补丁一致时从备份恢复，并 `rebuilt` 一次让页面换回原版。旧版 v1 / v2 补丁会先把 `singleFile` 行还原成上游写法，再用「重新打补丁后与升级结果完全一致」做回放校验；通过就写备份，失败才告警无法自动恢复。DSH 停机时移除插件不会执行任何卸载钩子。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/hover-gate.ts` | 捕获阶段闸门与 `MutationObserver` 兜底 |
| `src/single-card.ts` | 宿主启动期补丁：定位 `singleFile` 初始化、原位插入 v3 片段、版本标记、结构校验、原子写、原文备份、重读发布、恢复 |
| `index.ts` | 宿主入口：`inject: ['clientModules']` 后安装补丁 |
| `src/client.ts` | 浏览器入口：只装悬停闸门 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-compact-change-cards/contract.json)（8 条）：改动卡片锚点、`singleFile` 初始化、文件行结构与 `aria-describedby` 模板、折叠按钮、悬停打开延迟（500ms）与浮层内容标记。

其中 `single-card-initializer` 用一条正则同时接受「上游原初始化」、旧版 v1 / v2 改写形态和 v3 原位插入形态（`void(<原表达式>)`，原初始化的原有字符全部保留，只多了插入的 `void(` / `)` 与 v3 标记）；上游把 `=== 1` 改成别的判据、或换了变量名时，契约会直接失败，而不是像旧版只检查 `const singleFile=` 那样放过锚点失效。

## 验证

- 单元：`hover-gate.test.mjs` 覆盖归属、消费 / 放行、观察器兜底与卸载；`single-card.test.mjs` 覆盖四态、旧版升级、纯插入断言（原文所有字符仍按原顺序保留）、原文备份与跨「重启」恢复；`upstream.test.mjs` 直接对本机安装的 0.4.1-alpha.1 产物校验锚点（找不到 DSH 时跳过）。
- 上游：`pnpm check:upstream`（等价于 `node --test test/upstream.test.mjs`）与 `pnpm check:css`。
- 手工：指针停在改动文件行上不再出现 diff 浮层；单文件改动卡片显示「已编辑 1 个文件」与文件行，而不是紧凑形态。

## 进一步探索

- [dsh-change-view-layout-defaults](dsh-change-view-layout-defaults.md) —— 打开改动视图时的全屏 / 分栏 / 换行默认。
- [插件挂载、卸载与生效](plugin-mounting.md) —— 带宿主启动补丁的插件如何被替换与恢复。
- [DSH 插件需求族与作用边界](plugin-scope.md)
