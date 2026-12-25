# dsh-disable-workspace-drag：左侧栏禁用工作区拖动改序

> **概述**：左侧栏的工作区列表原本可以拖动分组行改序，落点会写进宿主保存的工作区顺序。这个插件在 document 捕获阶段取消工作区行的 `dragstart`：拖动不会开始，插入线、落点与写入都不会发生，工作区顺序固定为宿主顺序。会话行与空白「新会话」占位行不动，点击展开、行内按钮、右键菜单与悬停卡片也不受影响。

-----

## 作用范围与边界

| 范围 | 做法 |
|---|---|
| 工作区分组行 | `[data-row-key^="workspace:"]` 的原生 `dragstart` 在 document 捕获阶段被 `preventDefault()`，行组件不会进入拖动状态。 |
| 落点与写入 | 拖动根本没有开始，`dragover` 插入线、`drop` 落点与随后的 `workspaces.insertBefore` 都不会发生。宿主保存的工作区顺序不被改写。 |
| 其它行 | 会话行、空白「新会话」占位行、搜索结果的拖动完全不碰：会话行的复制会话 ID / 拖到右侧栏分栏打开仍可用。 |

**边界**：

- **只挡页面手势**：不调用宿主的顺序接口，也不回写任何持久化状态；别的插件（例如按活动排序）写顺序的路径照常工作。
- **只认拖动**：点击展开 / 收起、行内「新会话」按钮、右键菜单、悬停卡片、重命名与删除都不动。
- **不加视觉**：不改行样式、不给行加标签、不隐藏菜单项。
- **依赖上游锚点**：工作区浏览器把分组行渲染成 `data-row-key="workspace:<key>"`，是否可拖动由该工作区的 `workspace/insertBefore` 访问权决定。锚点改名时 `pnpm check:css` 显式失败，不会静默退化成「又能拖动」。

-----

## 实现

| 文件 | 职责 |
|---|---|
| `src/dom.ts` | `isWorkspaceRowTarget` 判定事件目标是否落在工作区行内；`installWorkspaceDragGuard` 在 document 捕获阶段取消 `dragstart`，并返回移除监听的清理函数 |
| `src/client.ts` | 浏览器入口：在 `ctx.effect` 里安装守卫，插件卸载 / 重新加载时移除并重装 |
| `index.ts` | 宿主半部：空实现 |

选择捕获阶段取消，而不是给行加 `draggable=false`：行由 React 渲染，任何属性补丁都会被下一次渲染覆盖；而 `dragstart` 是浏览器开始拖动的唯一入口，取消它之后拖动状态、插入线与落点计算都不会发生。`stopImmediatePropagation()` 一并挡掉可能挂在后面的同类监听。

只按 `data-row-key` 前缀识别，不按类名或文案：前缀是工作区浏览器给分组行的稳定 key，与语言、分组方式、工作区树 / 单列表布局无关。

-----

## 上游契约与校验

- **工作区行**：`@deepseek-ai/dsh-client-ui-workspace` 的 `src/client/rows/Rows.tsx` 里，分组行的 `data-row-key` 为 `` `workspace:${group.key}` ``；`draggable` 只在 `drag !== undefined` 时为真，而 `drag` 来自该工作区的 `workspace/insertBefore` 访问权。
- **写入路径**：同一包的 `rows/WorkspaceBrowser.tsx` 在落点调用 `insertWorkspaceBefore`；拖动未开始就不会走到这里。
- **契约**：清单在 [`contract.json`](../dsh-disable-workspace-drag/contract.json)（2 条），钉住分组行的 `data-row-key` 前缀与改序访问权标识。`pnpm --filter dsh-disable-workspace-drag check:css` 只跑本包清单。
- **单测**：`test/dom.test.mjs` 覆盖前缀常量、目标判定、守卫的捕获阶段接线、命中时取消与未命中时放行、`dispose` 移除同一条监听。

-----

## 验证

- **单测与构建**：`node test/run-all.mjs` 通过；`tsc --noEmit`、`pnpm build`、`pnpm check` 通过。
- **契约**：`pnpm check:css` 两条命中。
- **运行中的页面**：插件在「设置 → 插件」里显示为启用；刷新页面后，左侧栏的工作区行拖不动，点击仍能展开 / 收起，行内「新会话」按钮与右键菜单照常。会话行仍可拖动复制会话 ID，证明守卫只命中工作区行。

-----

## 进一步探索

- [插件挂载、卸载与生效](plugin-mounting.md) —— 装好后什么时候刷新、改客户端半部后怎样生效。
- [dsh-workspace-session-recency](dsh-workspace-session-recency.md) —— 同一类「取消手动排序」的补丁，作用于会话行与视图选项菜单。
- [dsh-float-active-workspaces](dsh-float-active-workspaces.md) —— 按会话活动自动排工作区；本插件只挡手动拖动，不干预它的顺序写入。
