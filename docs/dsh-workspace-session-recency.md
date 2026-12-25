# dsh-workspace-session-recency：工作区会话按最近更新排序

> **概述**：左侧栏的会话列表原本可以在「手动排序」与「最近更新」之间切换，也可以拖动会话行改序。这个插件把两条入口一起关掉：「视图选项」里不再显示「手动排序」，会话行拖不起来；即使别处留下一份手动顺序，加载时也会被写回最近更新。它只改排序方式，不动分组、归档筛选、置顶与搜索。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 会话排序 | 工作区浏览器的视图 store 固定在 `orderBy: 'updated'`。分组视图、工作区树、单列表三种布局都读同一个字段，因此全部只按最近更新排。 |
| 持久化状态 | 插件加载时若发现 `orderBy !== 'updated'`，立即写回 `'updated'`；store 自己的语义会顺带清空 `sessionOrderByAccount`，旧的手动顺序不会残留。 |
| 会话行拖动 | document 捕获阶段取消 `[data-row-key^="session:"]` 的 `dragstart`：拖动不会开始，落点与落点写入都不会发生。 |
| 「视图选项」菜单 | 菜单里按当前语言的 `orderBy.manual` 文案认出「手动排序」项，`display: none` 隐藏并置 `disabled`、`aria-hidden`；同一张菜单必须同时出现 `orderBy.updated` 文案才动手，避免误伤其它菜单。对它的点击在捕获阶段被吞掉。 |

**边界**：

- **只改排序方式**：分组方式、归档筛选、搜索、行内操作、点击 / 双击重命名都不动。
- **置顶与占位行保持上游行为**：置顶会话仍排在各分组最前（置顶区内按最近更新），空白「新会话」占位行仍留在第一位；插件不给任何行加标签或角标。
- **拖动全部取消**：会话行原本「拖到别处复制会话 ID」与「拖到右侧栏在新分栏打开」两个手势一并失效——`dragstart` 被整体取消，行内没有保留这两个手势。
- **菜单项没有稳定 id**：页面层按当前语言文案识别，文案每次从 locale 现读，语言切换或字典注册后重新扫描；上游改翻译值不影响识别。只有 locale 键或命名空间改名、或菜单项文案不再等于 `t()` 的结果时，页面层才退化为「能看见手动项」，数据层仍会把排序拉回最近更新。
- **数据层依赖单例契约**：工作区包在 `apply` 里把 `viewStore.create` 覆盖成固定返回同一个实例；插件的 `create()` 拿到的才是组件正在用的实例。上游若改成独占工厂，插件跳过数据层；若不再固定单例，接管到的是另一份实例。两种情况页面层仍在，但其它写入路径不再兜底。

-----

## 实现

两层互相兜底：页面层让入口看起来不存在，数据层保证任何漏网写入都回到最近更新。

| 文件 | 职责 |
|---|---|
| `src/enforce.ts` | 订阅视图 store 实例，`orderBy !== 'updated'` 时调用 `setOrderBy('updated', {})` 写回 |
| `src/dom.ts` | 拖动取消、菜单项隐藏与点击吞掉；文案匹配与可用性判定是纯函数 |
| `src/client.ts` | 浏览器入口：先安装页面守卫，再从 slot 注册取 store handle 并跟随重建重新定位，接管失败只告警；跟随 locale 变化重扫菜单 |
| `index.ts` | 宿主半部：空实现 |

数据层的定位方式：`ctx.slots.entries('sidebar.workspaces')` 里带 `store` 的那条是工作区浏览器的注册；`store.create()` 返回它自己创建的实例（工作区包把工厂固定成单例）。实例换了（HMR 重建工作区包）就退订旧实例、订阅新实例；插件卸载时退订全部监听。slot 表还没有注册时先空转，等 `ctx.slots.subscribe` 的回调再接管。

页面层只碰两处上游 DOM：会话行的 `data-row-key` 前缀与菜单的 `role="menu"` / `button[role="menuitem"]`。文案每次扫描、每次点击都按当前语言重新解析，不缓存。隐藏项同时设 `disabled`：上游菜单的方向键遍历只收集 `button:not(:disabled)`，只设 `display: none` 会让焦点停在看不见的项上，方向键遍历因此断在它前面。

-----

## 上游契约与校验

- **视图 store**：`@deepseek-ai/dsh-client-ui-workspace` 的 `src/client/index.ts` 创建 `viewHandle` 与唯一 `viewInstance`，用 `{ ...viewHandle, create: () => viewInstance }` 注册进 `sidebar.workspaces`；`src/client/stores.ts` 的 `setOrderBy` 在切到 `'updated'` 时清空 `sessionOrderByAccount`。
- **菜单文案**：`viewOptions` 菜单在 `src/client/rows/WorkspaceBrowser.tsx` 里用 `t('orderBy.manual')` / `t('orderBy.updated')` 生成两项，locale 命名空间是 `workspace`；菜单项渲染成 `button[role="menuitem"]`，外层是 `[role="menu"]`。
- **会话行**：`src/client/rows/Rows.tsx` 的会话行带 `data-row-key="session:<id>"`，非空白、非归档时 `draggable`。
- **契约**：清单在 [`contract.json`](../dsh-workspace-session-recency/contract.json)（9 条），钉住视图 store 的单例工厂与 `store` 座位、`setOrderBy` 清空手动顺序、两个排序文案键、locale 命名空间、菜单与菜单项的 `role`、会话行 `data-row-key` 前缀。`pnpm --filter dsh-workspace-session-recency check:css` 只跑本包清单；这些锚点被改名时插件会静默退化，这里改为显式失败。
- **单测**：`test/enforce.test.mjs` 覆盖写回与退订，`test/dom.test.mjs` 覆盖文案识别、两个入口判定、隐藏与还原（含 `disabled`），`test/attach.test.mjs` 用 fake Context 覆盖「找 store → 接管 → 重建 → 卸载 → 接管抛错」。

-----

## 验证

- **单测**：`node test/run-all.mjs` 三个文件全过；`tsc --noEmit` 与 `pnpm build` 通过。
- **运行中的页面（只读检查）**：宿主条目 `dsh-workspace-session-recency` 为 active；当前 web 进程返回的首页模块表里包含 `dsh-workspace-session-recency/client.js`；`sidebar.workspaces` 这个 slot 已在页面里声明并由 `ui-workspace` 注册。
- **未做视觉验证**：本次没有可用的浏览器控制，没有在运行页面上打开菜单、用方向键遍历、拖行或检查 `localStorage` 写回。装好后请在真实左栏确认四件事：视图选项里看不到「手动排序」；方向键能从「单列表」直接到「最近更新」；会话行拖不动；从旧版本带过来的手动顺序在刷新后回到最近更新。

-----

## 进一步探索

- [插件挂载、卸载与生效](plugin-mounting.md) —— 装好后什么时候刷新、改客户端半部后怎样生效。
- [dsh-workspace-session-switcher](dsh-workspace-session-switcher.md) —— 同样按「单列表 + 最近更新 + 隐藏已归档」读取会话顺序的浮层。
- [dsh-current-session-highlight](dsh-current-session-highlight.md) —— 同样作用于左栏会话行的补丁；两者改的属性不重叠。
- [dsh-float-active-workspaces](dsh-float-active-workspaces.md) —— 改的是工作区之间的顺序，与本插件改的会话排序互不影响。
