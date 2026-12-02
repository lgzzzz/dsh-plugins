# dsh-ui-layout-pins：布局固定

> **概述**：这个插件把 Web UI 的布局固定在作者设定的形态：左右栏、右栏文件列表与主对话正文都不能拖动改宽；右栏标签固定 100px；会话面板默认常开、固定 300px 宽、高度只随滚动口；左栏只允许因窗口变窄自动收起。装上后这些行为一起生效，从 profile 卸下即全部回到上游默认。

-----

## 作用范围与边界

| 范围 | 行为 |
|---|---|
| 左右栏宽度 | 隐藏 `AppFrame` 的两条列宽拖动柄（`[data-side="sidebar"]` / `[data-side="rightbar"]`），两栏停在上游默认宽度（左栏 280px，右栏首次打开时视口的 45%），指针不能改宽 |
| 右栏文件列表 | 隐藏 `[data-files-navigator-resize]` 分隔条；「预览旁」的 push / overlay 布局绘制 280px，窄行按上游 `navigatorGeometry` 收窄 |
| 右栏标签 | `[data-dockkit-tab][role="tab"]` 固定 100px 宽 |
| 主对话正文 | 最大宽度 = 左栏开启、右栏关闭、会话面板打开时的宽度（`100vw − 280 − 348 − 52 − 5 − 2`；视口 <1024 时参考左栏取 0）；实际宽取 `min(最大宽度, 滚动口宽 − 104px)`；隐藏正文两侧 10px 宽度把手 |
| 会话面板 | 隐藏标题栏的面板开关；停靠探针由正文宽度派生，面板常开、300px 宽、高度 = 滚动口 − 24px（不随输入框变矮）；承载面板的侧边层抬到 `z-index: 10`；启动期补写 `pinned` 偏好并对历史上关掉的面板补点一次开关 |
| 左栏收起 | 包住布局的 `toggleSidebar`：展开态的手动收起（按钮 / 快捷键 / 抽屉遮罩 / Esc）一律不生效，收起态仍可展开；展开态隐藏收起按钮；同时清空上游 `sidebar.left.toggle` 的官方绑定 |
| 变更文件列表 | 「本地变更」「变更请求」左侧文件树隐藏分隔条、绘制 280px（与工具栏透镜列同步） |

**已知边界**：窄窗口（<768px）右栏走全屏、没有文件列表分隔条与拖动柄；折叠屏居中侧栏、左栏 56px 图标轨道等状态由上游渲染条件决定，插件在这些状态下无事可做。正文限宽依赖「左栏 280 / 面板预留 348 / 左缘 52 / 滚动条 5 / 2px 偏移」这一组上游常量，任何一项改名或改值都会让正文与面板的 40px 净空漂移（由契约在构建后报失效）。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/css-layout.ts` | 全部布局规则：拖动柄、文件列表、右栏标签、正文限宽与把手、面板开关 / 探针 / 宽度 / 高度 / 层级、左栏收起按钮 |
| `src/pin.ts` | 会话面板常开的启动期兜底：补写 `pinned`、巡查探针并补点一次开关 |
| `src/sidebar.ts` | 左栏「只展开、不收起」的 `toggleSidebar` 守卫（控制器与私有动作表各包一层） |
| `src/remove-sidebar-toggle.ts` | 把上游 `sidebar.left.toggle` 的官方绑定写成显式未绑定 |
| `src/tree-fixed.ts` | 「本地变更」「变更请求」文件列表 280px 与隐藏分隔条 |
| `src/client.ts` | 浏览器入口：样式先装，再挂四条运行时行为 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-ui-layout-pins/css-contract.json)（51 条）：`data-*` 属性、`role` / `aria-label` 文案、CSS 变量、槽位键、拖动柄取值、正文宽度 / 面板停靠算式、`toggleSidebar` 动作表、`pinned` 存储键、`forge-tree-*` 与 `tree-separator-*`。构建后跑 `pnpm check:css`（`../scripts/check-css.mjs` 按本包清单逐条 grep 上游产物）。

## 验证

- 单元：`pin` / `sidebar` / `tree-fixed` / `remove-sidebar-toggle` 覆盖偏好补写、守卫两个类、样式安装与解绑。
- 浏览器级联：`test/cascade.test.mjs` 在无头 Chrome 里按线上顺序（插件在前、上游在后）验证正文限宽的三段取值、探针 1px / 0px 翻转、面板限高与 `z-index`；找不到 DSH / Chrome 时跳过，`DSH_CSS_STRICT=1` 时跳过即失败。
- 手工：两栏与文件列表拖不动；窄窗口左栏自动收起、变宽自动展开；会话面板常开且高度不随输入框变化；展开态没有「收起侧边栏」按钮。

## 进一步探索

- [DSH 插件需求族与作用边界](plugin-scope.md) —— 一个插件一个需求族的判定规则。
- [DSH 组件 CSS 架构](dsh-css-architecture.md) —— 插件 `<style>` 与上游模块样式的注入顺序、特异性与令牌。
- [dsh-ui-typography](dsh-ui-typography.md) —— 同一批 UI 补丁里的字号部分。
- [dsh-keyboard-bridge](dsh-keyboard-bridge.md) —— 快捷键接管；左栏开关的官方绑定已由本包清空。
