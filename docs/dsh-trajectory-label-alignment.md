# dsh-trajectory-label-alignment：轨迹页三行泳道标签横向居中

轨迹页顶部时间轴左侧那三行小字「输入 / 模型 / 工具」原来贴着 44px 标签列的右缘排；本插件让
它们在各自那一列里**横向居中**。纯客户端插件：一条 CSS 规则，不改上游产物、不注册槽位、
不订阅状态、不碰 DOM。

-----

## 作用范围与边界

需求族按 `docs/plugin-scope.md` 的四问判定：卸掉后其余功能完好（只影响三行标签的对齐）、
不共享运行时状态（纯样式）、与其它插件无互相牵动、锚点失效只坏这一条——因此单独成包。

| | 行为 |
|---|---|
| 命中条件 | `conversation.view` 槽的轨迹视图列表项行根 `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` 子树里，类名片段为 `_labels` 的标签列 |
| 改什么 | 三行 `span` 从「收缩宽度 + `right: 3px` 贴右缘」改成「拉满整列（`left: 0; right: 0`）+ 内容居中」 |
| 不改什么 | 44px 列宽、三行的纵向位置（7 / 21 / 35px）、字号、颜色、右侧分隔线、时间轴与下方账本表格 |
| 切到别的视图 | 根锚点消失，整条规则不命中，对话等视图里同名的 `_labels` 类不受影响 |
| 卸载 | 样式随 `ctx.effect` 摘掉，三行标签立刻回到上游右对齐 |

**已知边界**：列宽固定 44px。中文「输入 / 模型 / 工具」与英文 `Input / Model / Tools` 都放得下；
更长的本地化词条（例如德语 `Werkzeuge`）在 13px 下宽于 43px 的内容盒，居中后会两侧等量被
时间轴外框裁掉——上游原本只裁左侧。要完整显示需要加宽 44px 泳道列，那会连带挪动右侧时间条，
不在本插件范围内。

-----

## 为什么是这个方案

上游 `TrajectoryTimeline.module.css` 把标签列做成 44px 的定位容器，三行 `span` 是绝对定位：
`right: 3px`、宽度收缩到文字、`display: flex` + `justify-content: flex-end` + `text-align: right`。
横向居中只需把定位框拉满整列再换轴对齐，纵向的 `top` 三条规则完全不用动。

| 方案 | 结论 |
|---|---|
| 改上游轨迹包或 DSH 产物 | 改的是 npm 产物，升级即丢失 |
| 注册槽位重画时间轴 | 时间轴不是槽位；重画等于接管整个 Overview，远超「居中」这个要求 |
| 加宽 44px 标签列再居中 | 会改变时间条起点与列网格，属于另一项需求 |
| **覆盖 span 的横向定位与对齐（本实现）** | 一条规则；特异性 (0,3,1) 高于上游 (0,1,1)，不依赖注入顺序 |

选择器用「轨迹视图行根锚点 + CSS Module 局部类名片段」：`[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]`
由槽位渲染器给 `conversation.view` 的胜出列表项行根输出（`data-plugin` 是提供方包名，轨迹包以 id
`trajectory` 注册；行根与出口都是 `display: contents`，只在轨迹视图为当前选中项时存在）。`_labels`
在会话包与 forge 包里也出现，行根锚点把命中范围锁在轨迹视图子树里。0.4.0 移除了视图根上的
`data-conversation-composer-overlay`，规则不依赖该标记。规则不带 `!important`：本插件的选择器
(0,3,1) 已经压过上游 `.…_labels span` 的 (0,1,1)；上游若开始用 `!important`，`contract.json` 的
反向条目会在构建后显式报失效。

-----

## 文件职责

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-trajectory-label-alignment/src/client.ts) | 浏览器入口：在 `ctx.effect` 里装上样式，插件卸载时摘掉 |
| [`src/css.ts`](../dsh-trajectory-label-alignment/src/css.ts) | 唯一一条规则与它的选择器 / 特异性说明 |
| [`src/runtime.ts`](../dsh-trajectory-label-alignment/src/runtime.ts) | 插件 id（模块表 id、样式 `data-plugin`） |
| [`contract.json`](../dsh-trajectory-label-alignment/contract.json) | 上游契约（6 条，含一条反向） |
| [`index.ts`](../dsh-trajectory-label-alignment/index.ts) | 宿主半部空实现 |

`dsh.client.platform = web`、`immediately: true`：样式在会话渲染前就位；没有 `inject`
（不依赖任何 Cordis 服务）。

-----

## 上游契约与静默失败

`pnpm --filter dsh-trajectory-label-alignment check:css` 在上游改名时显式失败，而不是让居中在页面上
静默失效（选择器落空不报错）：

| 失效的上游事实 | 页面上的表现 |
|---|---|
| 槽位渲染器不再给 list 行根写 `data-plugin`（提供方包名）/ `data-slot-item` | 整条规则不命中，三行标签回到右对齐 |
| 轨迹包不再在 `conversation.view` 槽注册 id 为 `trajectory` 的视图 | 行根锚点不随轨迹视图出现，三行标签回到右对齐 |
| 标签列不再是 `_labels`（类名片段变了） | 选择器落空，居中不生效 |
| span 不再右对齐 / 不再用 `right: 3px` 定位 | 覆盖的前提变了，需重新确认选择器 |
| 上游 span 规则开始带 `!important` | 本插件靠特异性取胜的规则被压过，居中失效 |

-----

## 验证

```powershell
pnpm --filter dsh-trajectory-label-alignment build
pnpm --filter dsh-trajectory-label-alignment typecheck
pnpm --filter dsh-trajectory-label-alignment test        # 样式表 / 产物装配
pnpm --filter dsh-trajectory-label-alignment check:css   # 上游契约（6 条）
```

- **样式表**：只有一条规则、只改横向对齐（纵向位置 / 尺寸 / 字号 / 颜色一律不出现）、不带
  `!important`、选择器必须挂在轨迹视图行根上（防「对话视图的 `_labels` 也被居中」的退化）。
- **产物装配**：把 `lib/client.js` 当浏览器 bundle 加载，断言它在 `ctx.effect` 里装上带
  `data-plugin` 的 `<style>`、内容与样式表一致，并随卸载摘掉。
- **真实页面**：挂进 profile 后打开任一会话 → 切「轨迹」：三行标签在 44px 列内居中；切回
  「对话」：一切照旧。实测（0.4.0-rc.1，13px 字号）三行文字中心 21.5px，标签列中心 22px，
  差 0.5px 来自列右侧的 0.5px 分隔线。

-----

## 与其他插件的关系

与 `dsh-hide-trajectory-composer`（轨迹视图隐藏输入框）同属轨迹视图、互不重叠：那个包只在当前
视图为轨迹视图时隐藏输入框座位，本包只改时间轴标签的横向对齐；两者都依赖同一个槽位行根锚点
`[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]`，各自登记契约。
`dsh-unified-font-sizes` 把轨迹页字号统一到 13px（会加宽这三行文字），本插件只负责它们落在列中央。
