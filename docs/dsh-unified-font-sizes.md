# dsh-unified-font-sizes：统一界面字号 14px（轨迹页 13px）

> **概述**：这个插件把 Web UI 里分散在几十个 CSS Module 的字号统一到 14px：右栏预览 / 文档 / 计划、对话卡片、触发条、后台任务区、子智能体会话树、过程组成员区、改动文件卡片、侧栏时间戳、命令结果行、授权卡小字与会话面板整棵子树，以及 forge 的「本地变更」「变更请求」两页。轨迹视图（事件账本表格 / 时间轴 / 工具栏）按用户指定固定为 13px，不跟随应用字号，事件列左侧的两个徽标（「第 N 轮」与种类标签「用户 / 工具 / 助手」）也含在内。除字号外，本插件只额外动轨迹页事件列的三处布局（列宽、单元格左内边距、轮次标签行高）来让两个放大的徽标互不重叠；其余区域只改 `font-size`，行高、字重、字体族与颜色保持上游。

-----

## 作用范围与边界

| 区域 | 锚点 / 做法 |
|---|---|
| 右栏预览与文档 | `[data-textpreview-body]`、`[data-document-markdown]`、`[data-plan-preview]`、`[data-plan-card]`；代码块令牌与表格字号一并跟随 14px |
| 对话卡片 | `[data-chat-flow-kind]`、`[data-tool]`、`[data-sample]`、`[data-changed-files="true"]`、`[data-step-process-content]`、`[data-slot="conversation.chat.commandview"]` |
| 会话面板 | `[data-session-panel]` 自身与整棵子树、面板行详情 `[data-session-panel-details]` |
| 其它零散区域 | `[data-session-panel-activities="background-jobs"]`、`[role="tree"][aria-label="子智能体会话"]`、`[data-turn-trigger]`、`[data-approval-key]`、`[class*="_time"]` |
| 轨迹视图 | `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` 自身与整棵子树：工具栏、时间轴刻度、轮次 / 分组标题、账本表头与单元格、代码片段、详情标题，以及事件列左侧的「第 N 轮」轮次标签与种类标签，统一 **13px（固定值，不跟随应用字号）**；事件列宽与单元格左内边距同步加宽（见下） |
| forge 两页 | `[data-forge-changes]` / `[data-forge-panel]` 自身与整棵子树（`font-14.ts`） |

**边界**：轨迹视图的锚点是 `conversation.view` 槽的列表项行根——`[data-slot-item]` 与提供方包名 `data-plugin="@deepseek-ai/dsh-client-ui-trajectory"` 由槽位渲染器输出，行根与出口都是 `display: contents`，只在轨迹视图为当前选中项时挂载（轨迹包以 id `trajectory` 注册）。0.4.0 起视图根不再输出 `data-conversation-composer-overlay`（该标记已移除），规则不依赖它。轮次标签与种类标签现在同一条中心线（垂直居中）；水平方向轮次标签在「事件列左缘 ↔ 种类标签左缘」之间左右等距居中（区间宽档 78px、窄档 58px），留白随轮次位数变窄（按「轮次最多 999 轮」算，中文一位 9.25px、两位 5.35px、三位 2px）。字号随主题的 `--dsh-content-font-size` 变化（默认 14px）；侧栏时间戳与轨迹视图固定 13px、不跟随。上游模块样式与插件 `<style>` 的挂载顺序不归插件掌握，因此规则一律带 `!important`，并在契约里用 `forbid` 钉住「上游也开始用 `!important` 钉字号」这类会翻盘的退化——真发生时校验失败，需要重新核对特异性。portal 到 `document.body` 的浮层（右键菜单、tooltip）不在作用域内。轨迹页的时间轴是密集图表：刻度从上游 10px 提到 13px 后会变宽、按上游的截断规则显示；表格行高、行数与滚动不变，长文本照旧省略号截断。

**轨迹页的两个徽标与事件列**：「第 N 轮」是压在事件列左上角的覆盖层小标签（上游 8px/10px、`max-width: 64px`），种类标签「用户 / 助手 / 工具」是贴右缘的窄徽标（上游 10px、`max-width: 72px`），两者共用同一条事件列。13px 后最宽分别到 74px（64 + 左右 padding 5）与 84px（72 + 左右 padding 5 + 1px 边框），上游按 8px/10px 留的 84px（中文）/ 122px 事件列装不下，必然互相压盖；轮次标签的 13px 字形也会顶出原本 12px 的底色。插件因此同时改这几处：

| 改动 | 值 | 依据 |
|---|---|---|
| 轮次标签行高与垂直位置 | 行高 10px → 16px（底色 12px → 18px）；`top: 0` → `top: 50%` + `translateY(-50%)` | 13px 字形落回自己的底色；上游把轮次标签钉在行顶、种类标签却在行内居中，13px 后两者中心线差 5.5px，居中后共线（行高 30px、标签 18px，上下各 6px） |
| 轮次标签水平位置 | `left: 0` + `right: calc(100% - 78px)`（窄档 58px）+ 左右 `margin: auto`，宽度 `max-content` | 绝对定位的 left / width / right 都非 auto 时，两个 auto margin 取相等值（CSS 2.1 §10.3.7），于是徽标在「事件列左缘 ↔ 种类标签左缘」之间左右等距居中；区间右端取种类标签左缘，是因为它贴左内边距、位置固定 |
| 宽档事件列（容器 >620px） | 中文 135px = 78 + 53 + 4；其它语言 166px = 78 + 84 + 4 | 种类标签从内容盒左缘起排（不再像上游那样右对齐）；78px 区间 = 最宽 chip 74px（「第 999 轮」）+ 两侧各 2px 最小留白，列宽 = 78 + 最宽种类标签 + 4 |
| 窄档事件列（容器 ≤620px） | 82px = 58 + 20 + 4 | 上游此时显示 `#N` + 19px 图标，58px 区间让 `#N` 在左缘与图标之间居中（`#1` 两侧 16.2px、`#999` 8.3px、`#9999` 4.5px） |

实测左右留白（事件列左缘到徽标左缘 = 徽标右缘到种类标签左缘）：中文一位轮次 9.25px、两位 5.35px、三位 2px；其它语言一位 10.5px、三位 2.7px（英文 `Turn 123` 的 chip 72.6px）。标签右缘到内容列左缘的空白：中文典型 14px、最宽三字标签行 0.6px。窄档 `#1` 两侧 16.2px、`#999` 8.3px、`#9999` 4.5px（窄档区间只有 58px，比宽档紧）。**为什么把种类标签改成左对齐**：一是居中区间的右端要固定 —— 上游右对齐时左缘随标签宽度漂移（用户 96.1px、上下文 82.6px），「居中」的目标就不稳；二是右对齐时短标签会把间距拉到 30px 以上、长标签只剩 8px，同一个视图里间距随种类漂移。两档以 620px 为界与上游容器查询互补：容器查询不带名字，读到的是上游 `tablePane` 这个查询容器，与上游自己那条 `(width<=620px)` 同一个，不受容器名构建哈希影响。**代价**是内容列变窄：中文 −51px、其它语言 −44px（事件列 84→135、122→166；1313px 宽的表格实测内容列 1229 → 1178px），表格行高与行数不变。上游改断点、两个宽度上限（`turnLabelFull` 64px / `kindTagLabel` 72px）、徽标尺寸或事件列类名时，由 `trajectory-container-breakpoint`、`turn-label-width-cap`、`kind-tag-width-cap`、`compact-kind-slot`、`compact-turn-label-cap`、`event-column-class`、`kind-slot-class` 与既有的三条徽标契约在构建后报失效。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-typography.ts` | 全部字号规则（根 + 全部后代、`!important`），轨迹页公共锚点 `TRAJECTORY_VIEW_ANCHOR`，以及轨迹页事件列宽 / 左内边距 / 轮次标签行高三处轨道改动 |
| `src/font-14.ts` | forge「本地变更」「变更请求」两页的 14px 覆盖与生效标记 |
| `src/client.ts` | 浏览器入口：两条样式表都挂上，卸载时各自移除 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-unified-font-sizes/css-contract.json)（59 条）：锚点属性、`role` / `aria-label` 的中英文文案、CSS 令牌、槽位键、轨迹视图列表项行根与视图注册、反向 `!important` 契约，以及轨迹页轨道算式依赖的容器断点、两个宽度上限与三个类名片段。构建后由 `pnpm check:css` 逐条校验。

## 验证

- 单元：`css-typography.test.mjs` 断言覆盖锚点齐全、轨迹页锚点为槽位行根 `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` 且不再依赖已移除的 `data-conversation-composer-overlay`、轨迹页两个徽标不再被排除在 13px 之外、两档轨道数值（82 / 58、166 / 135、`width: auto`、78）与轮次标签行高 / 区间居中（left 0 + right calc + 左右 auto margin）都在，且不越界改其它布局；`font-14` 的安装 / 卸载标记由旧包测试沿用（随本包迁移）。
- 浏览器级联：`dsh-lock-layout/test/cascade.test.mjs` 会把四包样式合成一份，用上游真实 Markdown / 工具行 / 轨道 / 右栏 / 面板规则验证 14px、KB 后缀隐藏等计算值。
- 手工：右栏预览、计划卡片、后台任务、会话面板、授权卡、命令结果行、变更两页均为 14px；轨迹页（工具栏 / 时间轴刻度 / 轮次与分组标题 / 账本表头与单元格 / 代码片段 / 详情标题 / 「第 N 轮」与种类标签）统一 13px，轮次标签底色高 18px、字形不溢出、与种类标签同一条中心线，两个徽标在宽档与窄档都不重叠，表格不出现横向滚动；改动文件卡片的 KB 后缀消失而 +/− 统计保留。

## 进一步探索

- [DSH 插件需求族与作用边界](plugin-scope.md)
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 为什么平局要靠特异性或 `!important`。
- [dsh-lock-layout](dsh-lock-layout.md) —— 同一批补丁里与字号同时调整的布局。
