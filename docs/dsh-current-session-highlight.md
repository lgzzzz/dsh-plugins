# dsh-current-session-highlight：左栏当前会话高亮

> **概述**：上游左栏给「正在使用的会话」只加一层与鼠标悬停完全同值的底色，选中态和划过的行看起来一模一样。这个插件只改一件事：把选中行的底色换成品牌色浅底（浅色 24% / 深色 36%），字重、字号、行高、内边距、边框、布局与行的行为一律不动。底色是品牌色与左栏底色令牌 `--dsw-specific-sidebar-fill` 混出的实色，所以选中行自身的颜色在 Windows / Linux / macOS 上一致（行所在列在 macOS 窗口态仍是半透明 tint，行与周围的色差仍会略变）。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 左栏会话行（分组视图 / 单列表视图） | 命中 `aria-selected="true"` 的 `[data-row-key^="session:"]` 行：`background-color` 换成品牌色 24% 与 `--dsw-specific-sidebar-fill` 混出的实色 |
| 搜索视图里的命中结果 | 同一套视觉：`[class*="_searchTree"]` 的 `role="tree"` 下的直接子行里 `aria-selected="true"` 的那条（搜索结果行没有 `data-row-key`） |
| 深色主题 | `body[data-ds-dark-theme]` 下把底色百分比提到 36%（品牌令牌随主题从 deepseek-500 rgb(65,118,230) 换成 deepseek-400 rgb(122,170,255)，`--dsw-specific-sidebar-fill` 换成 neutral-bluish-900 rgb(27,27,28)，不写死颜色） |

**边界**：

- 只改背景色：字色（含归档行的 `label-caption`）、字重、字号、行高、内边距、边框、圆角、悬停时时间戳与操作按钮的显隐、行的点击 / 双击重命名 / 拖拽 / 键盘行为都不动，也不新增 DOM 节点或事件监听。
- **不画左缘色条**：行的 `border-inline` 本来就有 3px 宽的透明边框（`--dsh-sidebar-paint-inset`），把起始侧颜色改实就有一条 3px 品牌色条。按令牌算，这条满饱和的品牌色对列底约 4.05:1、对 24% 的选中底约 3.02:1，与焦点环同档，属于「会盖过会话本身」的强度，所以不用它（这是按对比度做的判断，未做视觉验证）。插件现在不声明任何 `border-*` / `padding` / 尺寸。
- **标题不加粗**：选中态靠底色浓度区分即可；加粗会改变长标题的省略号截断位置，切换会话时标题宽度会跟着变。
- 不依赖 `!important`：行选择器由 `data-row-key` 前缀、`aria-selected` 与 `role` 三个属性选择器组成 `(0,3,0)`，严格压过上游选中态与悬停态的 `(0,2,0)`；插件 `<style>` 在 head 里的先后顺序不影响结果（本仓库另两个样式补丁包实测插件样式排在模块样式之前）。
- **底色与左栏底色混成实色，保证选中行自身三端同色**：三端的左栏底座不一样——Web 与桌面端 Windows / Linux 的左栏列直接铺不透明的 `--dsw-specific-sidebar-fill`（`AppFrame` 的 `.sidebarCol`）；macOS 桌面端窗口态同一列改铺带 vibrancy 的半透明 tint（`--dsw-specific-sidebar-tint` + 上下两道 wash），全屏时才落回 `--dsw-specific-sidebar-fill`，开启「降低透明度」时又变成 90% 的 fill；窄屏抽屉在 macOS 上也回落到不透明的 fill（底座的四类取值见 `AppFrame.module.css`）。半透明底（与 `transparent` 混）叠在随模糊内容变化的 tint 上，同一个 24% 品牌色会得到平台相关的合成色。写成 `color-mix(in srgb, 品牌色 N%, var(--dsw-specific-sidebar-fill))` 之后，声明值只由调色板令牌决定（主题切换时两个令牌一起变），**选中行自身**的计算色三端一致，也不需要任何平台分支。代价是 macOS 桌面端这一行不再透出 vibrancy——用「选中行是一块实色」换行色一致；上游的拖动预览（`.dragPreview`）本来就用同一个 `--dsw-specific-sidebar-fill` 做不透明底。注意这只保证行自己的颜色：行所在列在 macOS 窗口态仍是半透明 tint，加上列顶的蓝色 wash 恰好压在列表上部（当前会话常在这里），行与周围的色差仍会随平台与窗口状态略有出入。
- **只改底色的代价**：行内文字颜色不变，但底色变深会压低这一行内部各元素的对比度（按令牌算，选中底 `#cddaf6` / `#3d4e6e` 对各类文字）：10px 时间戳 3.55:1 → 2.64:1（深色 8.06 → 3.89）、归档标题 2.04 → 1.52（深色 4.64 → 2.24）、6px 状态点 2.18 → 1.63（深色 7.55 → 3.65），标题本身仍有 13.48:1（深色 7.95）。选中底色与列底的对比度是 1.34:1（深色 2.07），对悬停底是 1.21:1（深色 1.65），是悬停的数倍但没有达到 3:1——浅底要做到 3:1 需要约 80% 品牌色（`#6690ea`），那已经是实心蓝块而不是浅底了。这是「用底色而非色条 / 字重」的固有取舍。
- `color-mix` 是上游调色板自己就在用的能力（`design-platform.css` 里大量使用），不需要额外兜底；万一浏览器不支持，该声明被丢弃，退化成上游原样，不会把行画坏。
- 只覆盖会话行与搜索结果行；工作区分组行（`data-row-key="workspace:"`）、溢出提示行、新建会话占位行以及右栏的会话相关面板都没有选中态，本插件不介入。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-highlight.ts` | 两段样式规则（浅色 / 深色底色）与用到的选择器常量 |
| `src/client.ts` | 浏览器入口：`installStyleTag` 装上样式，卸载时移除 |
| `index.ts` | 宿主半部：空实现（插件没有宿主行为） |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-current-session-highlight/css-contract.json)（12 条）：会话行的 `data-row-key` / `aria-selected` / `role="treeitem"`、上游那两条与悬停同值的选中底色（会话行与搜索结果行各一条）与悬停底色 `_sessionRow:hover`、搜索树的 `searchTree` 类名与 `role="tree"`、品牌色令牌 `--dsw-alias-state-business-primary`、左栏底色令牌 `--dsw-specific-sidebar-fill`（三端同色的前提）与深色主题标记 `data-ds-dark-theme`；另有一条反向契约 `no-important-selected`：上游哪天给选中态钉上 `!important`，本插件靠特异性取胜的前提就不成立，构建后直接报出来，而不是在页面上静默失效。

`pnpm --filter dsh-current-session-highlight check:css` 只跑本包清单。

## 验证

- 单元：`css-highlight.test.mjs` 断言两段规则、四个选择器锚点、两档百分比都在，底色混的是 `--dsw-specific-sidebar-fill` 且不含 `transparent`（计算色不随底座变化），整段样式只有 `background-color` 一条声明——不碰字重 / 字号 / 行高 / 字色 / 尺寸 / 内边距 / 外边距 / 边框 / `display`，不带 `!important`。
- 级联：`specificity.test.mjs` 从本机安装的 `dsh-client-ui-workspace` 构建产物里读出上游真实选择器文本，按 CSS 特异性规则算三元组，断言本插件的行 / 搜索结果行选择器 `(0,3,0)` 严格大于上游选中态与悬停态的 `(0,2,0)`；本机没装 DSH 时跳过（`DSH_CSS_STRICT=1` 改为失败）。
- **未做视觉验证**：本次改动没有可用的浏览器控制，未截图、未在运行中的页面上量 `getComputedStyle`。装好后请在实际左栏确认两件事：选中行与悬停行的区别是否够明显、深浅两套主题下的浓度是否都合适。三端一致性只由「实色混合只取调色板令牌」保证，没有在 macOS 桌面端的 vibrancy、macOS「降低透明度」与 Windows / Linux 的不透明底座上实测过合成结果；行内时间戳 / 归档标题 / 状态点的对比度下降也只有算式，没有肉眼确认。

## 进一步探索

- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 哈希类名、`data-*` 锚点与插件 `<style>` 的注册路径。
- [DSH 插件需求族与作用边界](plugin-scope.md) —— 为什么「选中态高亮」单独成包。
- [插件挂载、卸载与生效](plugin-mounting.md) —— 装好后什么时候刷新、改样式后怎样生效。
- [dsh-unified-font-sizes](dsh-unified-font-sizes.md) —— 同样作用于左栏会话行的字号补丁；两者改的属性不重叠。
