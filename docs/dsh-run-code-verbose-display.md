# dsh-run-code-verbose-display：run_code 扁平显示

 > **概述**：让 Chat 中的 `run_code` 程序调用行去掉程序头行：描述并入「源代码」行，源代码行与直接子调用行提升到原头行所在层级平铺显示；失败时源代码行仍显示描述，错误信息由子调用行呈现。只影响 `run_code`，不改 `cua_run_code`、其它工具、全局工作步骤模式、轮次折叠与设置。

-----

## 作用范围与边界

| 范围 | 做法 |
| --- | --- |
 | `run_code` 行 | 宿主启动期给上游 `@deepseek-ai/dsh-client-ui-tool` 的 `lib/client.js` 打一处版本化补丁（v3）：`SourceCodeRow` 对 `run_code` 传入 `model.summary`，并把 `errorSummary` 设为 `null`；`ToolCallBranch` 为 `run_code` 在代码分支前插入扁平分支，用 `rows`（不含 `nested`）包住源代码行与直接子调用 |
| 呈现结果 | 不再渲染 `ProgramCallRow` 头行（活动标题、`×N` 计数与描述）；「源代码 · <描述>」成为第一行，直接子调用紧随其后且左缘对齐，无缩进与左侧竖线；原头行的注解（如 Auto-review 徽标）改挂到源代码行 |
| 失败状态 | 失败时不再用错误首行覆盖描述：`run_code` 的 `errorSummary` 为 `null`，摘要槽回落到「源代码 · <描述>」并保留 `ToolRow` 的失败色；`state` 仍为 `error`，根节点 `data-state` 与屏幕阅读器隐藏「失败」文本保留；错误信息由子调用行显示，展开后的输出区不变 |
| 行内部 | 源代码行保留自己的展开 / 收起；子调用仍按原样渲染并保留各自展开、限额（20/24）与更深层嵌套；`run_code` 准备阶段即显示源代码行（`ToolRow` 自行处理不可展开） |
| 其它工具 | `cua_run_code` 继续走 `ProgramCallBranch` / `ProgramCallRow`：保留程序头行、`×N`、描述与缩进；所有非代码工具与 `run_code` 无关；`ProgramCallBranch` 的展开 / 折叠表达式不再被改写 |
| 不在范围 | 轨迹视图、工具结果 / 模型上下文、`dsh-turn-process-display-control` 的设置锁定、profile 的 `ui-chat.transcriptView` |

**已知边界**：上游产物被 DSH 升级替换后，补丁在新进程启动时按新产物重新校验；锚点变化时只告警、不再打补丁，`run_code` 行退回上游形态。停用 / 卸载时只有在文件仍是本插件写下的补丁文本时才从备份恢复；DSH 停机期间移除插件不会执行卸载钩子，需手动用备份恢复或重装上游包。

-----

## 实现

- 目标：`@deepseek-ai/dsh-client-ui-tool/lib/client.js`
   - `SourceCodeRow`：`title:t(model.titleKey),summary:``,bodyRaw:model.bodyRaw,output:model.output,errorSummary:model.errorSummary,state:model.state` → `summary:toolName===`run_code`?model.summary:``，`errorSummary:toolName===`run_code`?null:model.errorSummary`，末尾带 `/*dsh-run-code-verbose:v3*/`（仅 `run_code`；`cua_run_code` 仍为空摘要并保留失败摘要）。
  - `ToolCallBranch`：在 `children:classifyTool(toolName)===`code`?` 前插入 `toolName===`run_code`?(0,react_jsx_runtime.jsxs)(`div`,{className:ToolCallTree_module_css_default.rows,children:[(0,react_jsx_runtime.jsx)(...DisclosureAccessoryProvider,{accessory:annotations,children:view}),subCallRows]}):`。
- 宿主入口 `index.ts` 静态注入 `clientModules`，在 `ctx.effect` 里调用 `installRunCodeVerbosePatch`：解析 `clientPath`（未登记时 100ms 轮询，最长 15s）→ 读取、纯函数改写、结构校验 → 原子写入原文备份（`.dsh-run-code-verbose.orig`）→ 原子写入补丁 → `clientModules.rebuilt('@deepseek-ai/dsh-client-ui-tool')` 通知页面换模块。
- v1 / v2 → v3 升级：`/*dsh-run-code-verbose:v1*/` 先确认旧表达式完整且唯一并还原为上游 `expanded:programCallsOpen||opened,collapsible:!programCallsOpen`；`/*dsh-run-code-verbose:v2*/` 则把 v2 的 `SourceCodeRow` 段与扁平分支还原成干净锚点。两者都确认无残留标记后重放 v3 补丁并比对结果；升级会刷新原文备份。旧版结构不完整或标记未知时只告警、不写文件。
- 卸载：仅当当前文件等于本插件写下的补丁文本时，用备份恢复原文、删除备份并再次 `rebuilt`；文件被外部更新时不覆盖。
- 失败收敛：产物未登记、读取 / 写入失败、锚点缺失或重复、标记结构不合法都只告警，不写半成品、不阻断插件装载。启动时若发现已打补丁，会用备份重放校验后记录恢复状态；备份缺失或不一致时保持补丁并告警。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 宿主入口：静态注入 `clientModules` 并在 `ctx.effect` 中安装补丁与恢复控制器 |
 | `src/patch.ts` | 纯函数 `patchBundleText` / `validatePatchedText` / 备份路径 / 安装、v1 / v2 → v3 升级与卸载恢复；含轮询、原子写与错误收敛 |
| `contract.json` | 上游锚点契约：`SourceCodeRow` 摘要与失败摘要、`ToolCallBranch` 代码分支（原文或补丁形态）、`run_code` toolview 注册、`DisclosureAccessoryProvider` 与 `rows` 类名 |
 | `test/patch.test.mjs` | 补丁四态、结构校验、v1 / v2 升级与残缺拒绝、备份 / 恢复、轮询超时、外部改写保护与写入失败降级 |
 | `test/upstream.test.mjs` | 对真实安装的 `@deepseek-ai/dsh-client-ui-tool/client` 校验锚点（干净 / v1 / v2 / v3 四态，找不到 DSH 时跳过） |
| `test/run-all.mjs` | 运行全部测试并汇总 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-run-code-verbose-display/contract.json)（5 条）：

- **SourceCodeRow 属性**：`summary` 与 `errorSummary` 的干净 / v2 / v3 形态都接受，完整正则见 [`contract.json`](../dsh-run-code-verbose-display/contract.json)；
- **ToolCallBranch 代码分支**：原文或插入扁平 `run_code` 分支后的形态都接受；
- **run_code toolview 注册**：`run_code` 仍由 `SourceCodeRow` 渲染；
- **注解组件与行容器**：`DisclosureAccessoryProvider` 与 `ToolCallTree_module_css_default.rows` 仍存在。

全仓库共用的 `scripts/check-css.mjs` 在构建后逐条校验；`test/upstream.test.mjs` 直接跑真实产物（已打补丁时用原文备份重放），找不到 DSH 安装目录时跳过。

## 验证

- 单元：`pnpm --filter dsh-run-code-verbose-display test`；上游：`pnpm --filter dsh-run-code-verbose-display check:upstream`；契约：`pnpm --filter dsh-run-code-verbose-display check:css`；形状：`pnpm check:shape`；类型：`pnpm --filter dsh-run-code-verbose-display typecheck`。
- 手工（扁平效果）：在 `detailed` 模式下打开任意含 `run_code` 且有子调用的会话——没有 `子智能体 ×N · 描述` 程序头行；第一行是「源代码 · <描述>」（无描述时只有「源代码」）；源代码行与后续直接子调用左缘对齐、无缩进和左侧竖线；源代码行可单独展开 / 收起；子调用各自正常；无子调用时仍显示源代码行。
- 手工（失败状态）：让某个 `run_code` 的子调用被中止（或直接报错）——源代码行继续显示 `源代码 · <描述>`（保留失败色，不显示 `Error: ...`）；子调用行继续显示错误；源代码行仍具有 `data-state="error"`，屏幕阅读器可读到隐藏的「失败」；展开后的输出区不变。
- 手工（不串改其它行为）：`cua_run_code` 仍显示程序头行、数量 `×N`、描述与缩进；普通工具、轮次分组与设置页正常；轨迹视图不变；停用插件后产物旁备份被删除、文件恢复原文、页面回到旧渲染；重新启用后恢复扁平显示。
- 日志：宿主日志可见 `[dsh-run-code-verbose]` 前缀的成功、升级或失败诊断。

## 进一步探索

- [dsh-compact-change-cards](dsh-compact-change-cards.md) —— 同类的宿主启动期客户端产物补丁与原文备份 / 恢复实现。
- [插件挂载、卸载与生效](plugin-mounting.md) —— 带宿主启动补丁的插件如何被替换、卸载与恢复。
