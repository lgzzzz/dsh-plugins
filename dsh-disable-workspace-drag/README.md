# dsh-disable-workspace-drag

左侧栏的工作区行拖不动：工作区顺序固定为宿主顺序，不能手动拖动改序。

- 工作区分组行的原生拖动在 document 捕获阶段被取消，拖动不会开始，插入线、落点与
  `insertBefore` 写入都不会发生；
- 会话行与空白「新会话」占位行不动：会话行拖动仍可复制会话 ID / 拖到右侧栏分栏打开；
- 点击展开、行内按钮、右键菜单、悬停卡片与键盘操作都不受影响。

## 实现

- `src/dom.ts`：`[data-row-key^="workspace:"]` 的 `dragstart` 取消；目标判定是纯函数。
- `src/client.ts`：浏览器入口，在 `ctx.effect` 里安装守卫，卸载时移除。
- `index.ts`：宿主半部空实现。

上游事实见 [`contract.json`](contract.json)：工作区分组行的 `data-row-key` 前缀与
`workspace/insertBefore` 访问权。锚点被改名时 `pnpm check:css` 显式失败，而不是在页面上
静默退化。

## 边界

- 只挡左侧栏工作区行的拖动改序，不改宿主的持久化顺序，也不改「活动排序」类插件的顺序写入。
- 不隐藏任何菜单项、不加标签、不改样式。
- 实现依赖工作区浏览器把分组行渲染成 `data-row-key="workspace:<key>"`；建议安装后刷新一次页面
  确认工作区行拖不动。
