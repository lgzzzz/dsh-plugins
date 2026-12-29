# dsh-activity-detail-reveal

点开会话面板中任意活动行（后台/前台任务、团队共享任务、子智能体等）的展开按钮后，面板把展开区域
的下沿对齐到滚动口底边上方 3px：有真实的下一条任务行时，对齐的是那条任务行目标块的下沿；没有下
一条任务行时，对齐的是内容块本身。内容放不下时，被点击行停在滚动口顶边下方 3px，内容容器在剩
余高度内独立滚动；目标块或内容下沿仍对齐 3px。纯客户端插件：写面板的 `scrollTop` 和
`[data-activity-content]` 的少量内联样式，收起、切换或卸载时恢复；不改上游产物、类名或 React 状态。

-----

## 它做的是什么

| | 行为 |
|---|---|
| 位置 | 会话面板（`[data-session-panel]`）的任意活动分栏，任意活动行（`[data-activity-row]`：后台/前台任务、团队共享任务、子智能体等）的展开按钮 |
| 触发 | 点某条任务行**展开**内容（`aria-expanded` 从 `false` 变成 `true`）后开始校正；点收起只做收尾与样式恢复、不滚动；点停止按钮、点聊天流里的工具卡片都不触发 |
| 底边对齐 | 有下一条任务行时，目标行下沿固定在滚动口底边上方 3px；没有时，内容块下沿固定在底边上方 3px。为对齐会滚动面板，行随之上移或下移 |
| 目标块 | 只在真实存在下一条任务行时使用；下一条任务行不存在或相邻兄弟不是活动行时，不设目标块、不占位、不留白 |
| 内容装得下 | 内容保持自然高度，不创建内层滚动；只滚动面板把底边对齐到 3px 线 |
| 内容装不下 | 行停在滚动口顶边下方 3px；内容容器高度限制为剩余空间并独立滚动。有目标块时它仍完整显示在内容下方，下沿对齐 3px；没有目标块时内容视口下沿对齐 3px |
| 标题行保护 | 行顶不得高于滚动口顶边下方 3px；内容变高时行随之上移，到达该位置后不再上移 |
| 滚动边界 | 对齐需要继续向上滚但面板已在顶部、行顶已达到 +3px 上限，或浏览器按滚动范围夹住时，底边停在最近可达位置；不插入空白或伪造目标块凑线，日志记录夹逼原因与实际距离 |
| 多展开项 | 每个活动分节可以各展开一行，各自的约束独立保留；只有本次点击的行会被滚动 |
| 收手 | 读者自己滚动（滚轮、触摸、按键）后立即停止自动改面板 `scrollTop`；已应用的约束保留到收起、切换或卸载。内容内滚动由浏览器原生完成，不带动面板 |
| 不碰的东西 | 上游的类名、样式表、React 状态、展开状态、任务观察流、聊天流里工具卡片自己的终端区块；不改任务行 `<li>` 的布局 |

**底边是固定线，不是最小余量**：内容较短时，插件会向上滚面板，让行和目标块/内容下沿一起落到
3px 线上（行因此可能下移）；内容较高时，面板向下滚、行上移；行顶到达滚动口顶边下方 3px 后不再
上移，剩余空间不足的部分改为内容容器内滚动。团队共享任务、后台任务、前台任务、子智能体等所有
活动行使用同一规则。

-----

## 为什么

会话面板是 `max-height` + `overflow-y: auto` 的浮层（上游 `SessionPanel.module.css`）。展开内容
插在活动行下面把面板内容撑高，但上游点开时只改 `expanded` 状态，**不碰面板的滚动位置**：行停在
靠下位置时，新内容会落在可视区外；内容比面板还高时，整块内容既放不下、又会把下方的任务行目标块
顶出滚动口。插件把展开区域滚动到固定底边，并在剩余高度不足时把内容改成一个独立的滚动视口，让
被点行、目标块（如有）和内容视口同时留在面板里。

内容挂载、面板长到最终高度、终端卡片渲染行都需要几帧，所以内容出现后还要继续校正若干帧。

-----

## 怎么算的

几何都用视口坐标表示；滚动口是面板的边框以内、`clientHeight` 覆盖的区域。

```text
行顶下限 = 面板顶 + 上边框 + 3px
底边线   = 面板顶 + 上边框 + clientHeight − 3px

有下一条任务行：
  目标块高度 targetHeight = 下一条任务行的实测高度
  目标块间距 gapBelow     = 下一条任务行顶边 − 内容底边
没有下一条任务行：
  targetHeight = 0
  gapBelow     = 0

行顶到内容顶边的间距 gapAbove = 内容顶边 − 行底边
内容可用高度 maxContent = max(0, 底边线 − targetHeight − gapBelow − (行顶下限 + 行高 + gapAbove))

内容自然高度 natural
内容高度 contentHeight = min(natural, maxContent)
底边 bottomEdge = 内容顶边 + contentHeight + gapBelow + targetHeight
desiredScrollTop = 当前 scrollTop + (bottomEdge − 底边线)
目标 scrollTop = clamp(desiredScrollTop, 0, rowScrollTop)
其中 rowScrollTop = max(0, 行顶 − 面板顶 + 当前 scrollTop − 上边框 − 3px)
```

- `rowScrollTop` 是「把行顶放到滚动口顶边下方 3px」需要的 `scrollTop`；把它作为上限，任何情况下
  都不会把行顶到更高处。内容放得下时，行可以为了对齐底边而下移（`scrollTop` 变小）。
- 有目标块时 `bottomEdge` 是目标行下沿；没有时是内容下沿。`natural > maxContent` 表示内容放不下，
  此时内容高度压到 `maxContent` 并按内容容器内滚动处理；放得下时内容保持自然高度。
- 行高、目标行高、上下间距都从实际矩形量出，不写死 28px 或某个固定边距。
- 写入值先被夹到 `[0, rowScrollTop]`，浏览器再按 `scrollHeight - clientHeight` 夹一次。夹逼有三种
  原因：对齐需要负的 `scrollTop`（面板已在顶部，实际底边高于 3px 线）、对齐会越过行顶上限（行顶
  停在 +3px，实际底边低于 3px 线），或浏览器无法再滚。日志的 `scrollClamped` 记录原因，
  `bottomMargin` 记录实际底边到滚动口底边的距离。

内容**自然高度**：未被插件约束时取内容元素的 `getBoundingClientRect().height`；已经被插件设置
`max-height` 时取内容矩形高度与 `scrollHeight` 加竖向边框两者的较大者，避免为了测量反复清空样式
而打断用户在内容里的滚动位置。判断是否受限留 0.5px 容差，避免在边界值附近反复切换。

-----

## 内层视口与样式

- 只在 `natural > maxContent` 时限制内容：给 `[data-activity-content]` 写内联 `max-height`、
  `overflow-y: auto`、`overscroll-behavior-y: contain`。`max-height` 按元素实际的 `box-sizing`、
  内边距和边框换算成生效高度。
- 内容重新放得下时撤销这三项约束并恢复内容原来的内联值。插件首次改动前保存这些属性的原始内联值
  （原本为空也记录）。
- 不包裹、不移动、不替换 React 管理的节点，不加类名，不改任务行的 `<li>` 内边距或高度；没有
  目标块时也不产生任何空白占位。
- 内容自己带滚动区（例如终端卡片）时，外层只限制内容块总高；内容内部的原有滚动保持原样。
- 收起这一行的点击、同分节切换到另一行、读者滚动或下一次点击触发的清理，以及插件卸载时，插件
  恢复不再展开或已离开文档的内容内联样式。多个活动分节各自展开时分别记录；读者滚走后约束保留
  到这些清理时机。校正窗口结束后插件不持续观察 DOM，节点凭空卸载时旧节点随自身一起消失，插件
  不会改写新节点。

-----

## 时序

一次点击分四段：

| 阶段 | 等什么 | 为什么 |
|---|---|---|
| 1. 等状态落定 | 最多 2 帧，看 `aria-expanded` 是否变成 `"true"` | 点按钮只翻 React 状态，属性要等这次提交之后才变；这一下也可能是收起，收起没有要露出的内容 |
| 2. 等内容挂载 | 最多 90 帧（约 1.5 秒） | 展开内容要等这次提交和内容槽准备完成（例如后台任务的观察流）；等不到就放弃，不在后台空转 |
| 3. 校正 | 内容出现后最多校正 90 帧（约 1.5 秒）：量行、内容与目标行 → 计算并设置内容视口 → 写面板 `scrollTop`；连续 3 帧几何不变就收手 | 内容挂载时终端卡片可能还没渲染、面板可能还在长高、运行中的任务还在出内容 |
| 4. 收手 | 读者自己滚 / 内容收起 / 行被卸载 / 插件卸载 | 读者自己的滚动位置优先；收起或卸载时恢复样式 |

校正窗口结束后，插件不持续观察行搬家或面板尺寸变化；已经应用的约束和面板位置保持到下一次收起
点击、读者滚动触发的清理或插件卸载。若上游在这之后整体替换了展开内容节点，新节点不会自动重新
施加约束。

-----

## 实现文件

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-activity-detail-reveal/src/client.ts) | 浏览器入口：在 `ctx.effect` 里装/卸行为；调试开关打开时接入日志 |
| [`src/anchors.ts`](../dsh-activity-detail-reveal/src/anchors.ts) | 锚点与定位：面板、任务行、行内展开按钮、内容容器、相邻任务行 `nextActivityRowOf`（含「内容不是行的 nextElementSibling」这条结构事实） |
| [`src/plan.ts`](../dsh-activity-detail-reveal/src/plan.ts) | 纯计算：行顶定位 `rowScrollTop` + 底边对齐、内容是否受限和内容视口高度的规划 `planReveal` |
| [`src/reveal.ts`](../dsh-activity-detail-reveal/src/reveal.ts) | 时序与副作用：点击捕获、按帧等待与校正、测量、应用/恢复内容内联样式、写面板 `scrollTop`、日志回调 |
| [`index.ts`](../dsh-activity-detail-reveal/index.ts) | 宿主半部空实现 |
| [`check-css.mjs`](../scripts/check-css.mjs) + [`css-contract.json`](../dsh-activity-detail-reveal/css-contract.json) | 面板滚动口 / 行 / 行内展开按钮结构 / 展开内容容器的静态契约（6 条） |

`dsh.client.platform = web`、`immediately: true`：页面加载即挂，早于任何会话面板挂载；监听挂在
`window` 上，会话切换导致面板重挂也不丢。

-----

## 契约与静默失败

`pnpm --filter dsh-activity-detail-reveal check:css` 在上游改名时显式失败，而不是让行为在页面上
静默失效：

| 失效的上游事实 | 页面上的表现 |
|---|---|
| 面板根不再打 `data-session-panel` | 找不到滚动口，展开后不会自动对齐 |
| 面板不再是 `overflow-y: auto` 的滚动口 | 改 `scrollTop` 没有效果，展开内容仍会留在视口外 |
| 活动行不再打 `data-activity-row` | 找不到被点的是哪一行，定位不触发 |
| 行内展开按钮不再带 `aria-expanded` | 认不出开合，滚动不触发 |
| 开合按钮不再是这一行的直接子元素 | 认不出「点开的是哪一行」，等待与校正落空 |
| 展开后不再有 `[data-activity-content]` 容器 | 认不出内容是否挂载，等待循环到点放弃 |

目标块依赖「展开项的相邻兄弟是活动行」这一列表结构；找不到符合条件的目标行时，插件按没有目标块
处理，对齐内容下沿，不预留空白，也不会阻塞展开。

-----

## 调试日志

正常情况下插件不输出日志。页面安装时如果读到
`localStorage['dsh-activity-detail-reveal:debug'] === '1'`，会把结构化事件交给
`console.debug('[dsh-activity-detail-reveal] ' + JSON.stringify(event))`；设置后刷新页面或等
HMR 重新安装插件生效。

事件类型有 `click`、`frame`、`skip`、`settle`、`restore`、`relax`。`frame` 记录
`rowTop` / `rowInset` / `rowMinInset`、`contentNatural` / `contentHeight` / `contentLimit`、
`target`（`next-row` 或 `content`）与 `targetTop` / `targetBottom`、`bottomMargin` / `aligned`、
`constrained`、滚动前后的值以及 `scrollClamped`（`scroll-top` / `row-top-limit` /
`browser-limit` / `null`）；`settle` 记录 `reason`（`stable` / `adjust-limit` / `collapsed` /
`row-gone` / `wait-timeout` / `user-scroll` / `replaced` / `disposed`）、帧数与稳定计数；
`restore` / `relax` 记录恢复或解除约束的行与原因。它不参与布局决策，也不包含凭据或会话正文。
测试注入同一个日志回调，把日志直接打印到标准输出。

-----

## 挂载与验证

```bash
pnpm --filter dsh-activity-detail-reveal build
pnpm --filter dsh-activity-detail-reveal typecheck
pnpm --filter dsh-activity-detail-reveal test        # 纯计算 / 锚点识别 / 完整时序（替身 window）
pnpm --filter dsh-activity-detail-reveal check:css   # 上游契约（6 条）
```

仓库挂载：

```powershell
./add-plugins.ps1                     # 仓库里所有带 dsh.bundle 的 dsh-* 目录一起挂
```

挂载后不需要重启 `dsh web`：profile 开着 HMR，已打开的页面会收到客户端插件图更新。验证以日志和
DOM 度量为准，不使用截图。在会话面板里展开活动行后检查：

1. **有下一条任务行的短内容**：目标行下沿在滚动口底边上方 3px；如果目标行原本在更高处，面板会
   向上滚、行随之下移。行顶仍不低于滚动口顶边下方 3px。
2. **最后一行短内容**：没有空白目标块，也没有额外高度；内容下沿在滚动口底边上方 3px。
3. **长内容**：被点行顶边停在滚动口顶边下方 3px；内容容器出现内层滚动，可在其中滚动看完内容。
   有下一条任务行时它仍完整显示在内容下方、下沿距底边 3px；没有时内容视口下沿距底边 3px。
4. **内容内滚动**：滚轮或触摸滚动内容时，内容 `scrollTop` 变化，而面板 `scrollTop`、行和目标行
   的位置不变。
5. **读者滚面板**：自动调整立即停止；已经应用的内层视口约束保留到收起或切换。
6. **收起、切换和卸载**：内容元素上的内联样式恢复原值；没有目标块时不会出现额外的行高或空白。
7. **滚动边界**：需要向上滚而面板已到顶部时，底边停在高于 3px 线的位置；触及行顶上限或浏览器
   滚动范围时也停在最近可达位置。日志中的 `bottomMargin` 与 `scrollClamped` 应能解释实际结果。
8. 控制台没有插件异常。

真实页面可用上面的调试开关只采集 `console.debug` 与元素矩形/计算样式来核对，不需要截图；也可以
直接阅读 `test` 输出的几何与决策日志。两种方式检查的是同一组量。

-----

## 与 `dsh-job-sections` 同开

两个插件都写 `[data-session-panel]` 的 `scrollTop`：本插件只在点开后的校正窗口里滚动，把底边对齐
到 3px 线，并在 `window` 的滚轮/触摸/按键事件上停手；`dsh-job-sections` 只在结构变化（行搬家、
上方插入行）时补滚动，让展开的输出停在屏幕原处，并监听面板滚动重置它的基线。校正窗口内行搬家
时，本插件下一帧按最新几何重新对齐；窗口结束后由 `dsh-job-sections` 按它的规则保持输出位置。
同时启用时应观察最终滚动位置是否稳定、有没有来回抖动，以及目标行/内容底边是否仍满足上述断言。
校正窗口结束后本插件不再重新施加内容视口约束，行节点被整体重建时约束会随节点消失。
