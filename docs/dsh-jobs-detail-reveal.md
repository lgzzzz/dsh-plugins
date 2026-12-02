# dsh-jobs-detail-reveal

点开「后台任务」里某条命令的输出后，**会话面板自动把这条任务行滚到内容区顶部**：收起它的按钮
（也就是这条行本身）停在面板顶部，命令输出在下面整块露出。纯客户端插件：只改面板元素的
`scrollTop`，不改上游产物、不换类名、不写 React 状态，从 profile 移除即恢复原样。

-----

## 它做的是什么

| | 行为 |
|---|---|
| 位置 | 会话面板（`[data-session-panel]`）的「后台任务」分区，任务行（`[data-job-row]`）的展开按钮 |
| 触发 | 点某条任务行**展开**命令输出（`aria-expanded` 从 `false` 变成 `true`）；点收起、点停止按钮、点聊天流里的工具卡片都不触发 |
| 滚动 | 把那条行顶到面板内容区顶部（留出面板自己的上边框与上内边距），一次到位；内容不够长、滚不到位时停在上限 |
| 不碰的东西 | 上游的类名、样式表、React 状态、展开状态、任务观察流，以及面板的 `max-height`；聊天流里工具卡片自己的终端区块也不碰 |

-----

## 为什么

会话面板是个浮层：`max-height: calc(100dvh − 输入区高度 − 24px)` + `overflow-y: auto`
（上游 `SessionPanel.module.css`）。后台任务的行可以点开命令输出：详情插在行下面，行 + 详情
约 340–380px（输出区自己封顶 288px，再加命令行与提示行）。点开时上游只改 `expanded` 状态，
**不碰面板的滚动位置**——`scrollTop` 还停在原来的地方（一般在顶部）。于是：

- 新插进来的详情落在可视区外面，得自己往下滚才看得到完成的输出；
- 「收起」这件事就是再点一次那条行，而那条行也一起滚出了视野。

把行顶到内容区顶部之后，收起按钮就在顶部，详情在它下面整块露出。

-----

## 时序

一次点击要走三段，缺一段都会定位到错的几何：

| 阶段 | 等什么 | 为什么 |
|---|---|---|
| 1. 等状态落定 | 最多 2 帧，看 `aria-expanded` 是否变成 `"true"` | 点按钮只是翻 React 状态，属性要等这次提交之后才变；这一下也可能是「收起」，那就什么都不做 |
| 2. 等详情挂载 | 最多 90 帧（约 1.5 秒） | 详情要等观察流的第一帧输出到达才渲染（上游 `expanded && view !== undefined`）；等不到就放弃，不在后台空转 |
| 3. 滚动 | 详情已经在页面上 | 行与详情的高度都已就位，一次算出目标位置 |

认下来之后只写一次 `scrollTop`：不挂尺寸观察者、不跟随流式变高重新滚动，读者自己的滚动位置
优先。

-----

## 怎么算的

一个纯函数（[`src/plan.ts`](../dsh-jobs-detail-reveal/src/plan.ts)）：

```text
scrollTop = 行顶 − 面板顶 + 当前 scrollTop − 上边框 − 上内边距     （不小于 0）
```

- 行先换算到面板的滚动内容坐标（视口坐标 → 内容坐标），再减掉上内边距，让行落在内容区起点
  而不是压在面板顶边的圆角上；
- 已经在滚动状态下也成立：当前 `scrollTop` 加回去，目标仍是同一个内容坐标；
- 内容不够长、滚不到位时取 0，浏览器自己会再按 `scrollHeight - clientHeight` 夹一次；
- 面板上内边距从 `getComputedStyle(panel).paddingTop` 读，跟上游样式走。

-----

## 实现文件

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-jobs-detail-reveal/src/client.ts) | 浏览器入口：`ctx.effect` 里装 / 卸行为 |
| [`src/anchors.ts`](../dsh-jobs-detail-reveal/src/anchors.ts) | 锚点与定位：面板、任务行、行内展开按钮、确认详情已挂载（含「详情不是行的 nextElementSibling」这条结构事实） |
| [`src/plan.ts`](../dsh-jobs-detail-reveal/src/plan.ts) | 纯计算：滚动目标 |
| [`src/reveal.ts`](../dsh-jobs-detail-reveal/src/reveal.ts) | 时序与副作用：点击捕获、按帧等待、写 `scrollTop` |
| [`index.ts`](../dsh-jobs-detail-reveal/index.ts) | 宿主半部空实现 |
| [`check-css.mjs`](../scripts/check-css.mjs) + [`css-contract.json`](../dsh-jobs-detail-reveal/css-contract.json) | 面板滚动口 / 行 / 展开按钮 / 终端卡片的静态契约（6 条） |

`dsh.client.platform = web`、`immediately: true`：页面加载即挂，早于任何会话面板挂载；监听挂在
`window` 上，会话切换导致面板重挂也不丢。

-----

## 契约与静默失败

`pnpm --filter dsh-jobs-detail-reveal check:css` 在上游改名时显式失败，而不是让行为在页面上静默
失效：

| 失效的上游事实 | 页面上的表现 |
|---|---|
| 面板根不再打 `data-session-panel` | 找不到滚动口，点开详情后仍要自己往下滚 |
| 面板不再是 `overflow-y: auto` 的滚动口 | 改 `scrollTop` 没有效果 |
| 任务行不再打 `data-job-row` | 找不到要顶到顶部的行，滚动不触发 |
| 行内展开按钮不再带 `aria-expanded` | 认不出开合，滚动不触发 |
| 「收起」不再是点这一行（`row.collapseAria` 移走） | 把行顶到顶部失去前提：收起按钮不在行里了 |
| 详情里不再有 `[data-terminal]` | 认不出详情是否挂载，等待循环到点放弃 |

-----

## 挂载与验证

```powershell
pnpm --filter dsh-jobs-detail-reveal build
pnpm --filter dsh-jobs-detail-reveal typecheck
pnpm --filter dsh-jobs-detail-reveal test        # 纯计算 / 锚点识别 / 完整时序（替身 window）
pnpm --filter dsh-jobs-detail-reveal check:css   # 上游契约（6 条）
```

仓库存放与挂载：

```powershell
./add-plugins.ps1                     # 仓库里所有带 dsh.bundle 的 dsh-* 目录一起挂
```


挂载后不需要重启 `dsh web`：profile 开着 HMR，已打开的页面会收到客户端插件图更新。要确认行为，
在会话面板里点开一条**已有输出**的后台任务行：

1. 那条行应停在面板顶部（面板上方的分区随之滚出视野），收起它的按钮就在顶部；
2. 命令输出在行下面整块露出；输出超过面板可用高度时，面板自己的滚动条仍然负责剩下那段；
3. 再点一次那条行：详情收起，滚动位置不动（不反向滚回原处）。

-----

## 已知边界

- **只在打开的那一下滚动**：之后不观察尺寸、不改滚动位置——读者自己的阅读位置优先；运行中的
  任务继续出字时不会把视图拽回行顶。
- **详情比面板高时仍要在面板里滚**：面板高度由上游 `max-height` 决定，插件不改；输出区自身
  封顶 288px，极矮的窗口里仍可能要滚一下才能看到末尾。
- **内容不够长时不保证贴顶**：行顶到内容区起点需要面板有足够的滚动余量；余量不足时停在上限。
- **收起不做反向滚动**：详情收起后不把面板滚回原来的位置。上游本来就没有这个动作，读者随时可以
  自己滚。
- **不接管「已结束」列表的折叠 / 清空**：那些操作只是让详情消失，插件没有状态要还原。
- **与其它面板插件无耦合**：`dsh-ui-layout-pins` 固定面板宽度与基准限高、`dsh-today-token-usage`
  增加分区，都只是改变面板内容，本插件按实测几何计算，不需要知道它们的存在。
- **多装一次不会出错**：后装的那一个与先装的写同一个 `scrollTop`；正常通过 profile 挂载只装一次。
