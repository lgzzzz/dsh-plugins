# dsh-jobs-steady-rows：后台任务不闪，正在看的输出不跳

> **概述**：会话面板的「后台任务」里，**跑过 3 秒的行才出现**——几十毫秒就结束的前台命令不再
> 「闪一下就没」，也不会把已结束的行顶上去再弹回来；一条任务**转入已结束**（行从运行中组搬到
> 已结束组）时，如果读者正展开看着它的输出，**输出块停在屏幕原处**。纯客户端插件：只包装
> `ctx.jobs.state` 的快照读取、只写会话面板的 `scrollTop`，不改上游产物、不改 profile、不碰
> React 状态；从 profile 移除即恢复原样。

-----

## 它做的是什么

| | 行为 |
|---|---|
| 门槛 | 正在运行（`running` / `stopping`）的行，**本页第一次见到它起满 3 秒**才进入面板视野；不到 3 秒就结束的命令完全不出现 |
| 已结束的行 | 立即显示，不过门（它们不会闪、不会消失；否则重开页面后已有的已结束行会集体延迟 3 秒） |
| 输出锚定 | 展开着的命令输出块在屏幕上发生位移时，补面板的 `scrollTop`，让它停在原来的位置 |
| 什么时候要补 | 任务转入已结束、行从运行中组搬到已结束组；别的行在输出**上方**出现或消失（又一条 >3 秒的命令插到顶部） |
| 只在看得见时补 | 输出块不在面板可视范围里（读者已经滚开）时不写滚动位置，基线一并丢掉——等他看回来再取新的 |
| 读者优先 | 读者自己滚面板（或别的插件滚）后，基线重设为新位置，插件不再拽镜头 |
| 不碰的东西 | 上游产物与类名、样式表、内联样式、React 状态、行的显示顺序、模型侧的 job 语义（超时转后台 / `job_output` / `job_kill`）、profile |

「跑过 3 秒」是 `src/constants.ts` 里的一个常量（`HOLD_MS`）：改值只需改这里并重建客户端产物。

-----

## 为什么

两个上游事实叠在一起：

1. **前台命令会先登记成 job、完成后再删掉。** bash 工具为了「超时转后台」把每一次前台调用都登记成
   job（`dsh-tool-bash/src/index.ts` 里进入 `startJob` 的那条路径），调用结束后 `registry.remove`
   把记录删掉。于是它在 roster 里存在的时间就是命令本身的运行时间。
2. **面板直接镜像 roster。** 客户端 jobs 服务每 100ms（`observeFlushMs`）推一帧全量快照，后台任务
   分区读的就是它（`hooks: { jobs: ctx.jobs.state }`）。行存在就渲染，行被删掉就消失；整节在没有任何
   行时连标题一起隐藏。

合起来：一条跑 200ms 的命令会出现一帧行、随后消失，把下面已结束的行顶下去再弹回来。门槛把这一闪
挡在视野之外——**几十毫秒到几秒的调用不再打扰阅读**。

输出锚定对应另一个结构事实：上游按「运行中 → 已结束」两组渲染行，一条任务 settle 后，同一个 jobId
的 `<li>` 在**另一组里重新挂载**，展开的详情连同输出块整体搬家，而面板不会跟着调整滚动位置。

-----

## 时序（输出锚定）

| 阶段 | 做什么 | 为什么 |
|---|---|---|
| 1. 观察 | `MutationObserver` 盯整页 `childList + subtree`，合并到下一帧处理 | 行插入 / 删除 / 搬家都在结构变化里；一帧只量一次 |
| 2. 找锚点 | `[data-session-panel]` → `[data-jobs-section]` → 带 `aria-expanded="true"` 且落在 `[data-job-row]` 里的按钮 → 它所在 `li` 里的 `[data-terminal]` | 分区里还有别的 `aria-expanded`（「已结束 N」分组开关、折叠控件），必须按行认 |
| 3. 补 | 输出块顶边相对上一次移动了多少，就把面板 `scrollTop` 加多少；输出块不在面板可视范围里时跳过并丢掉基线 | 视口位置 = 内容偏移 − `scrollTop`；补回同样的量，输出块回到屏幕原处；读者已经滚开时补，等于把镜头硬拽回去 |
| 4. 让位 | 面板的 `scroll` 事件把基线重置成当前位置 | 读者自己滚、或 `dsh-jobs-detail-reveal` 展开后滚动校正，都算新基线，不硬拽 |
| 5. 收手 | 没有展开的输出、输出块不在布局里、面板不可见时不量也不写；卸载时断开观察器并取消待处理的帧 | 不空转、不往不在页面上的节点写值 |

节点重建不影响：记的是**坐标**不是元素；行搬家后在新 DOM 里重新找到输出块接着比。展开按钮的
`aria-label`（含命令文本）作为身份：文案不变 = 同一行换了位置（要补），文案变了 = 换了一行展开
（重新取基线，不补）。

-----

## 怎么算的

一个纯函数（[`src/plan.ts`](../dsh-jobs-steady-rows/src/plan.ts)）：

```text
delta      = 这次量到的输出块顶边 − 上一次量到的顶边
目标 scrollTop = 夹紧(scrollTop + delta, 0, scrollHeight − clientHeight)

delta 小于 1px          → 不写
夹紧后等于当前 scrollTop → 不写（已经顶到边界，补不动）
面板不可滚动            → 不写
```

写完之后重新量一次再记基线：写入可能被浏览器夹到边界，不重新量的话下一帧会把没补上的部分再补一遍，
变成来回抖。

-----

## 实现文件

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-jobs-steady-rows/src/client.ts) | 浏览器入口：`ctx.effect` 里装 3 秒门与输出锚定，各自随卸载复原 |
| [`src/constants.ts`](../dsh-jobs-steady-rows/src/constants.ts) | 门槛 `HOLD_MS`（3000ms）与锚定阈值 `PIN_EPSILON_PX`（1px） |
| [`src/gate.ts`](../dsh-jobs-steady-rows/src/gate.ts) | 纯计算：按「本页第一次见到」滤掉没满门槛的运行中行，给出下一个到期时刻 |
| [`src/roster.ts`](../dsh-jobs-steady-rows/src/roster.ts) | 包装 `ctx.jobs.state` 的 `getSnapshot` / `subscribe`：同版本快照身份稳定、单个定时器等最早到期、退订与复原 |
| [`src/anchors.ts`](../dsh-jobs-steady-rows/src/anchors.ts) | 锚点与查询：面板、分区、行、展开按钮、输出块；以及「这条 mutation 落在输出块内部」的判定 |
| [`src/plan.ts`](../dsh-jobs-steady-rows/src/plan.ts) | 纯几何：要写入的目标 `scrollTop` |
| [`src/pin.ts`](../dsh-jobs-steady-rows/src/pin.ts) | 时序与副作用：观察、按帧测量、写 `scrollTop`、读者一滚就重设基线 |
| [`index.ts`](../dsh-jobs-steady-rows/index.ts) | 宿主半部空实现 |
| [`contract.json`](../dsh-jobs-steady-rows/contract.json) | 上游契约（12 条，见下） |

门控之所以要包 `ctx.jobs.state` 而不是替换对象：分区与面板标题上的「运行中」圆点读的都是这一个
对象，覆盖它的两个方法就够了；包装后任何已经拿到这个对象的消费者读到的都是过滤后的快照。

-----

## 上游契约与校验

清单在 [`contract.json`](../dsh-jobs-steady-rows/contract.json)（12 条）：

| 类别 | 钉住的事实 | 失效时的表现 |
|---|---|---|
| 数据层（`dsh-api-job-controller/lib`） | 服务把 roster 模型挂在 `state` 上；模型对外暴露 `getSnapshot()` / `subscribe(listener)`；roster 是「整组替换」的帧 | 门控挂不上去：瞬时命令照旧闪、到期也不会自己叫醒订阅者 |
| 分区（`dsh-client-ui-jobs/lib`） | 分区与圆点读 `ctx.jobs.state`；`running` 仍是「正在运行」；分区根 `data-jobs-section`；行身 `data-job-row`；行内展开按钮带 `aria-expanded`；详情里的输出块是 `[data-terminal]` | 包装影响不到面板，或找不到要钉的输出块 |
| 滚动口（`dsh-client-ui-session-panel/lib`） | 面板根 `data-session-panel` 且是 `overflow-y: auto` 的滚动口 | 改 `scrollTop` 没有效果，输出照样跳 |

`pnpm --filter dsh-jobs-steady-rows check:css` 逐条 grep 安装产物；上游改名时显式失败，而不是让行为
在页面上静默失效。

-----

## 已知残留

- **跑过 3 秒的前台命令完成时整行消失**：上游会把记录删掉、不会转成「已结束」，所以此刻没有可锚定
  的输出块；正展开看着它时，输出会随行一起消失。
- **人工点「停止」的行**在 `stopping` 期间没有停止按钮，收尾换位时仍可能短暂移动（上游分组行为）。
- **与 `dsh-jobs-detail-reveal` 的校正窗口**：展开后约 1.5 秒内它在逐帧写 `scrollTop`；如果任务恰好
  在这段时间里 settle，两边会各写一次。实际频率很低（要在展开后 1.5 秒内结束），验收时留意。
- **面板内容不够高、本来就不能滚动**时无从补偿。
- **整个分区从「空」变「非空」**仍会推动排在它后面的分区（今日 Token 用量 310、流量 320）。

-----

## 挂载与验证

```powershell
pnpm --filter dsh-jobs-steady-rows build
pnpm --filter dsh-jobs-steady-rows typecheck
pnpm --filter dsh-jobs-steady-rows test        # 纯计算 / 数据层 / 几何 / 完整时序 / 产物装载
pnpm --filter dsh-jobs-steady-rows check:css   # 上游契约（12 条）
```

仓库存放与挂载：

```powershell
./add-plugins.ps1                     # 仓库里所有带 dsh.bundle 的 dsh-* 目录一起挂
```

挂载后不需要重启 `dsh web`：profile 开着 HMR，已打开的页面会收到客户端插件图更新。要确认行为：

1. 连跑几条瞬时命令（`ls`、`git status`）：后台任务分区不出现新的行，已结束行的位置不动；
2. 跑一条 `sleep 5`（前台）：大约 3 秒时才出现一行，5 秒结束时它消失，已结束行不被顶动；
3. 起一条后台任务并展开它的输出，让它自然结束：行搬到「已结束」组，输出块停在屏幕原处；
4. 保持某条已结束任务的输出展开，再跑一条 >3 秒的命令：新行插到运行中组顶部，展开的输出不移动；
5. 展开输出后用滚轮自己滚：插件不再动滚动位置；
6. 在「设置 → 插件」里关掉本插件：旧行为（瞬时命令闪现、settle 后输出跟着行跳）恢复。

-----

## 进一步探索

- [dsh-jobs-detail-reveal](dsh-jobs-detail-reveal.md) —— 点开命令详情时把输出整块滚进可视区（同一个面板滚动口的另一种用法）。
- [DSH 插件需求族与作用边界](plugin-scope.md) —— 为什么「3 秒门 + 输出锚定」算一个需求族。
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— `data-*` 锚点为什么比哈希类名可靠。
