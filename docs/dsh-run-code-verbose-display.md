# dsh-run-code-verbose-display：run_code 完全展开显示

> **概述**：让 Chat 中的 `run_code` 程序调用行始终呈现「工作步骤展示 → 完全展开（Verbose）」的形态：外层程序调用头行常开且不可折叠，标题行下直接挂载源代码行与子调用行。只影响 `run_code`，不切换全局工作步骤模式，不改其它工具、轮次折叠与分组。

-----

## 作用范围与边界

| 范围 | 做法 |
| --- | --- |
| `run_code` 程序调用行 | 宿主启动期给上游 `@deepseek-ai/dsh-client-ui-tool` 的 `lib/client.js` 打一处版本化补丁，把 `ProgramCallBranch` 的 `expanded` / `collapsible` 表达式对 `run_code` 恒设为展开、不可折叠；渲染结果与 Verbose 的 `programCallsOpen=true` 完全一致 |
| 与 Verbose 的对应 | Verbose 对 `run_code` 行的唯一相关差异就是 `ChatPresentationPolicy.programCallsOpen`；本插件只模拟这一效果，不把 `ui-chat.transcriptView` 改成 `verbose`，因此轮次折叠、步骤分组、思考行、`liveProcessDetail` 等保持原样 |
| 其它工具 | `cua_run_code` 共享 `ProgramCallBranch` 但保持上游折叠行为；所有非 `run_code` 工具行走原表达式 |
| 行内部 | 外层头行无折叠箭头且点击不收起；`SourceCodeRow` 与各子调用行仍保留各自的展开/收起（真实 Verbose 也是如此）；`preparing` 阶段仍不可展开；子调用数量上限（20/24）与原来一致 |
| 不在范围 | 轨迹视图、工具结果/模型上下文、`dsh-turn-process-display-control` 的设置锁定、profile 的 `ui-chat.transcriptView` |

**已知边界**：上游产物被 DSH 升级替换后，补丁在新进程启动时按新产物重新校验；锚点变化时只告警、不再打补丁，`run_code` 行退回上游折叠形态。停用/卸载时只有在文件仍是本插件写下的补丁文本时才从备份恢复；DSH 停机期间移除插件不会执行卸载钩子，需手动用备份恢复或重装上游包。

-----

## 实现

- 目标：`@deepseek-ai/dsh-client-ui-tool/lib/client.js` 中唯一的 `ProgramCallBranch` 展开/折叠表达式：
  - 上游原文：

    ```text
    expanded:programCallsOpen||opened,collapsible:!programCallsOpen
    ```

  - 补丁后：

    ```text
    expanded:programCallsOpen||opened||toolName===`run_code`,collapsible:!(programCallsOpen||toolName===`run_code`)/*dsh-run-code-verbose:v1*/
    ```
- 宿主入口 `index.ts` 静态注入 `clientModules`，在 `ctx.effect` 里调用 `installRunCodeVerbosePatch`：解析 `clientPath`（未登记时 100ms 轮询，最长 15s）→ 读取、纯函数改写、结构校验 → 原子写入原文备份（`.dsh-run-code-verbose.orig`）→ 原子写入补丁 → `clientModules.rebuilt('@deepseek-ai/dsh-client-ui-tool')` 通知页面换模块。
- 卸载：仅当当前文件等于本插件写下的补丁文本时，用备份恢复原文、删除备份并再次 `rebuilt`；文件被外部更新时不覆盖。
- 失败收敛：产物未登记、读取/写入失败、锚点缺失或重复、标记结构不合法都只告警，不写半成品、不阻断插件装载。启动时若发现已打补丁，会用备份重放校验后记录恢复状态；备份缺失或不一致时保持补丁并告警。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `index.ts` | 宿主入口：静态注入 `clientModules` 并在 `ctx.effect` 中安装补丁与恢复控制器 |
| `src/patch.ts` | 纯函数 `patchBundleText` / `validatePatchedText` / 备份路径 / 安装与卸载恢复；含轮询、原子写与错误收敛 |
| `contract.json` | 上游锚点契约：`ProgramCallBranch` 表达式（原文或补丁形态）、`data-program-call`、`programCallsOpen` |
| `test/patch.test.mjs` | 补丁四态、结构校验、备份/恢复、轮询超时、外部改写保护与写入失败降级 |
| `test/upstream.test.mjs` | 对真实安装的 `@deepseek-ai/dsh-client-ui-tool/client` 校验锚点（找不到 DSH 时跳过） |
| `test/run-all.mjs` | 运行全部测试并汇总 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-run-code-verbose-display/contract.json)（3 条）：

- **ProgramCallBranch 表达式**：原文或补丁形态都接受，完整正则见 [`contract.json`](../dsh-run-code-verbose-display/contract.json)；
- **程序调用头行锚点**：`data-program-call`；
- **策略字段**：`dsh-client-ui-chat/lib` 里仍有 `programCallsOpen`。

全仓库共用的 `scripts/check-css.mjs` 在构建后逐条校验；`test/upstream.test.mjs` 直接跑真实产物（已打补丁时用原文备份重放），找不到 DSH 安装目录时跳过。

## 验证

- 单元：`pnpm --filter dsh-run-code-verbose-display test`；上游：`pnpm --filter dsh-run-code-verbose-display check:upstream`；契约：`pnpm --filter dsh-run-code-verbose-display check:css`；形状：`pnpm check:shape`；类型：`pnpm --filter dsh-run-code-verbose-display typecheck`。
- 手工（展开效果）：在 `detailed` 模式下打开任意含 `run_code` 的会话——`run_code` 头行直接展开、无折叠箭头；下方立刻出现「源代码」行与子调用行；点击原头行不再收起；源代码行与各子调用行仍可独立展开；运行中的 `run_code` 在 `preparing` 时不可展开，进入 started 后自动展开；无子调用时仍展开并显示源代码行；`cua_run_code` 与普通工具行保持原折叠行为。
- 手工（不串改其它行为）：设置页「工作步骤展示」仍是「详细」，轮次锁定、过程组、思考行正常；轨迹视图不变；停用插件后产物旁备份被删除、文件恢复原文、页面 `run_code` 行回到折叠状态；重新启用后恢复展开。
- 日志：宿主日志可见 `[dsh-run-code-verbose]` 前缀的成功或失败诊断。

## 进一步探索

- [dsh-compact-change-cards](dsh-compact-change-cards.md) —— 同类的宿主启动期客户端产物补丁与原文备份 / 恢复实现。
- [插件挂载、卸载与生效](plugin-mounting.md) —— 带宿主启动补丁的插件如何被替换、卸载与恢复。
