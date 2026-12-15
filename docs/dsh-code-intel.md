# dsh-code-intel：右栏 CodeMirror 代码页与 Host 语言服务

> **概述**：在 DSH 右栏用 CodeMirror 6 只读查看 Go、Rust、JavaScript、TypeScript
> 与 Python，并在 Host 管理语言服务的前提下提供转到定义、查找引用、悬停、文档大纲和
> 已打开文件的诊断。浏览器不启动语言服务器；文件读取、监听和语言服务都在 Host，
> 浏览器只通过已认证的语义 WebSocket 通信。代码页之外的文件仍由内置文本预览处理。

-----

## 能力与边界

| | 首版行为 |
|---|---|
| 代码页 | `.go`、`.rs`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.ts`、`.tsx`、`.mts`、`.cts`、`.py`、`.pyi` 由本插件接管；标题取文件名 |
| 定义 | 页头按钮、Cmd/Ctrl+Click、F12（浏览器未拦截时）；多个目标进入编辑器内选择浮层 |
| 引用 | 页头按钮、Shift+F12（浏览器未拦截时）；底部按文件分组，点击跳转，包含声明 |
| 悬停、大纲、问题 | 悬停由 CodeMirror 工具提示显示；大纲和当前文件诊断在底部面板显示 |
| 文件变化 | Host 监听文件；变化后推送完整文本并同步 `didChange`；删除显示空状态，重建后可恢复 |
| 切换预览 | “更多操作”里的“用普通预览打开”调用右栏打开内置 `text` 类型，替换当前页签 |
| 只读 | 编辑器不能修改文档；Host 没有写文件接口，拒绝 `workspace/applyEdit`，不发送写型 LSP 请求 |
| 不做 | 补全、重命名、代码操作、格式化、全工作区诊断、其他语言、C#/Roslyn、智能体工具、会话日志写入 |

内置右栏文本预览仍是所有未接管文件和“普通预览”动作的兜底。内置的
“Enable new file preview”开关只影响内置预览的代码渲染器，本插件不读取它的实例或开关；
被本插件接管的代码页不经过内置预览的渲染器。插件也不修改内置预览的源码、样式或注册。

-----

## 结构

```text
浏览器右栏
  └─ dsh-code-intel tab 类型的页签正文（侧栏 shell、页头、面板、状态栏）
       ├─ CodeMirror 6 只读编辑器模块（显示、悬停、定义、诊断标记）
       └─ 页级 WebSocket 连接管理器（open/close/request/cancel/restart/reload）
                    │  /code-intel/lsp（同源、已认证）
                    ▼
Host
  └─ dsh-code-intel 插件（语言服务管理、文件订阅、语义结果、One WebSocket 路由）
       ├─ @deepseek-ai/dsh-subprocess → gopls / rust-analyzer / bundled TSLS / bundled pyright
       ├─ @deepseek-ai/dsh-api-workspace-files → scopeOf / read / changes
       └─ vscode-jsonrpc → LSP 编帧与请求/通知/反向请求
```

Host 按 `(workspaceRoot, profile)` 共享语言服务器进程，多个连接、多个页签和多个会话可以
共享同一服务。文档按 URI 只打开一次，通过订阅引用计数决定何时 `didOpen`/`didClose`；
最后一个订阅关闭后进入空闲计时，超过 `serverIdleMs` 后退出服务。服务崩溃或初始化失败
只转为 `failed`，不自动重启；用户的“重启语言服务”发送 `restart`，服务重新初始化后
重新打开仍被订阅的文档。

浏览器侧一个页面共用一条连接。打开的代码页签按地址维护订阅；隐藏页签不保留 CodeMirror
实例，页级状态保留文档、诊断和服务状态，重新激活时重新挂载编辑器与面板。连接断开后按
指数退避重连，重连成功后重新 `open` 仍被订阅的地址，不重放旧请求；旧连接的请求全部按失败
丢弃。页签关闭时释放订阅并清理该页签的状态。未连接或服务不可用时，已加载的代码仍可阅读。

-----

## 入口与右栏导航

Client 在 `src/client/shell/apply.tsx` 注册：

- 词条命名空间 `codeIntel`（`zh` / `en` 键集合相同）；
- 右栏标签类型：`id` 与 `kind` 都为 `dsh-code-intel`，`patterns` 来自共享语言表的
  `CODE_FILE_PATTERNS`，`priority: 'extension'`，`canOpen` 只接受当前会话的文件地址且扩展名命中；
- `sidebar.right.pane.tab` 中以类型 `id` 为 key 的页签正文；
- 页面内容通过标准 `useTabInfo` 和 `renderFactorySlot` 挂载文件树的
  `sidebar.files.navigator` / `sidebar.files.navigator.toggle`，没有文件插件时静默缺省。

因为类型优先级高于内置 `text` 的 `fallback`，现有文件树、对话文件链接和工具行号链接在
没有显式指定 kind 时都会解析到本插件。行号与列号从标签页 `navigation.params` 读取；每次
`openResource` 即使参数相同也会增加 `navigation.revision`，编辑器据此重新定位。

跨文件定义和引用跳转调用页签自己的 `tab.actions.openResource`（不带 replaceTab），保持来源
页签并在当前面板打开或聚焦目标页签。页签内文件树的 `onOpen` 匹配内置预览语义，使用替换
打开；因此树内换文件不留下新页签。切回内置预览使用
`ctx.sidebarRight.openResourceIn(sessionId, address, { kind: 'text', replaceTab: tab.id })`，
因为页签的 `tab.actions.openResource` 不接受显式 kind；该动作只在 `text` 类型仍注册时显示。

-----

## 文件读取与订阅

Host 解析 `dsh-resource://file/session/<sessionId>/<path>` 为会话 scope 与绝对/相对路径：

- `workspaceFiles.scopeOf(sessionId)` 取当前会话的 `workspaceRoot`；文件内容一律通过
  `workspaceFiles.read(scope, path, { offset, limit }, signal)` 分页读取，直到 `eof`。
- `maxFileBytes` / `maxFileLines` 由插件检查；超限、非文本、非普通文件、不存在和读取失败分别
  映射为共享协议的错误码，不把截断文本伪装成完整文档。
- 可用 `workspaceFiles.changes(scope, path, signal)` 监听文件时，变化会重读并发送完整
  `documentChanged` 和 `didChange`（版本递增）。文件变为不存在时发 `fileGone` 并发
  `didClose`；后续可读时重新建立文档。页签或连接关闭时取消监听。
- 可读但位于当前工作区之外的文件仍发送 `document`，但不会进入语言服务，状态为
  `failed` 且错误码 `file-outside-workspace`；编辑器仍可只读显示。
- “重新加载”发送 `reload`；Host 重新读取并发送 `documentChanged`（即使内容未变也重发，
  以便前端确认刷新完成），内容确实变化时同时 `didChange`。它不重启语言服务。

文件文本以完整字符串传送；浏览器和 Host 不共享文件句柄。LSP 位置统一为 0 基行与
UTF-16 代码单元列，语言服务器的位置编码若非 UTF-16 会在初始化后被拒绝。

-----

## 语言 profile 与 LSP

默认 profile：

| id | 语言 | 默认启动 | 文件被打开时的 `languageId` |
|---|---|---|---|
| `go` | Go | `gopls`（PATH；再试常见工具链路径） | `go` |
| `rust` | Rust | `rust-analyzer`（PATH；再试常见工具链路径） | `rust` |
| `typescript` | JS/TS | 随包 `typescript-language-server` 6.1.0 + TypeScript 5.9.3，`--stdio` | `javascript` / `javascriptreact` / `typescript` / `typescriptreact` |
| `python` | Python | 随包 `pyright` 1.1.414（`pyright-langserver`），`--stdio` | `python` |

`servers.<id>` 可覆盖 `command`、`args`、`env` 与 `initializationOptions`；schema 只在 Host
侧校验。浏览器不能提交这些值。Go/Rust 的常见目录回退与 bundled 服务的 Node 入口解析在
Host 启动时完成；随包服务的路径由插件自己的依赖解析，不依赖全局安装。

语言服务通过 `ctx.subprocess` 的管道启动，命令不经过 shell；`stdin`/`stdout` 交给
`vscode-jsonrpc` 流连接，`stderr` 以有界收集保留供诊断。初始化时只声明实际支持的客户端
能力（完整文档同步、悬停、定义、引用、文档符号、推送式诊断、工作区配置和进度），并处理
`workspace/configuration`、`client/registerCapability`、`window/workDoneProgress/create`、
`workspace/workspaceFolders` 等服务端请求；`workspace/applyEdit` 始终返回未应用。
不声明 pull 诊断或工作区诊断。不发送文件监听注册对应的 `didChangeWatchedFiles` 通知，
依赖服务自身的文件监听与打开的文档同步。

进程复用、初始化合并、请求排队/取消、空闲退出、崩溃处理和显式重启都在 Host。异常退出
使所有挂起请求以 `server-crashed` 失败，并向仍在订阅的连接发送 `serverStatus`；
页面可继续阅读，直到用户重启服务。浏览器永远拿不到可执行文件路径或原始 LSP 方法。

-----

## 语义协议

共享类型定义在 [`src/shared/protocol.ts`](../dsh-code-intel/src/shared/protocol.ts)。
传输是 JSON WebSocket 文本帧，路由 `/code-intel/lsp`，使用 DSH WebServer 的认证升级；
不设置匿名访问。客户端连接错误时的认证失败在浏览器只能表现为握手失败，因此界面提供重连
与刷新提示，不猜测具体认证原因。

| 方向 | 消息 | 用途 |
|---|---|---|
| Client → Host | `open` / `close` | 订阅或释放一个会话文件地址 |
| Client → Host | `request` + `id` | `hover`、`definition`、`references`、`documentSymbol` 语义请求 |
| Client → Host | `cancel` + `id` | 取消仍在途的请求 |
| Client → Host | `reload` / `restart` | 重读文件 / 重启该工作区与 profile 的语言服务 |
| Host → Client | `response` | 按 id 回传结果或结构化错误 |
| Host → Client | `document` / `documentChanged` / `fileError` / `fileGone` | 文档读取和文件状态 |
| Host → Client | `diagnostics` | 当前打开文件的诊断替换或清空 |
| Host → Client | `serverStatus` | 服务状态、能力、错误与进度摘要 |

Host 校验消息结构、地址 scope、位置范围、数量上限与消息大小；每连接维护请求表和取消
令牌。请求结果的目标若不能映射回当前会话的工作区（例如外部库路径或非文件 URI）会被过滤；
结果去重并设上限，界面显示截断状态。诊断只对当前打开的文档发送；相关位置尽量映射为会话
地址。悬停统一成 Markdown，客户端再用 `marked` + `DOMPurify` 清理，链接不导航；正文中的
HTML、脚本和事件属性不会进入 DOM。定义、引用和大纲的 snippet 只在读取成功时出现。

-----

## 浏览器侧

页签正文由 shell 页头（路径、转到定义、引用、更多操作、重新加载、语言服务状态）和 CodeMirror
编辑器、底部面板及状态栏组成；页头另有文件树开关。更多操作菜单提供大纲、问题、重新加载、
重启语言服务、复制路径和普通预览。服务未 ready、能力不支持、编辑器未就绪或没有可用光标时，
命令显示禁用原因；这些判定在 `src/client/shell/commands.ts` 的纯函数中。

编辑器模块在 `src/client/editor`：

- CodeMirror 6 用 `EditorState.readOnly` 与 `EditorView.editable(false)` 保持只读，同时保留
  选择、复制、搜索、折叠和键盘焦点；按语言标识静态加载 Go、Rust、JavaScript/TypeScript、
  Python 语法。
- 语法配色复用 DSH 主题的 `--shiki-token-*` 变量，界面用 `--dsw-alias-*` 等主题 token；
  不写死主题颜色，不覆盖内置预览的全局 `.cm-*` 规则。
- 悬停通过 CodeMirror `hoverTooltip` 发语义请求，使用请求序号与 AbortController 丢弃过期
  结果；Markdown 经 `marked` 后由 `DOMPurify` 清理。定义由 Cmd/Ctrl+Click 或 F12 触发，
  多个目标在编辑器内选择；单目标直接交给 shell 打开。诊断用 `@codemirror/lint` 的
  `setDiagnostics` 标记，问题面板读取同一组数据。导航用 1 基行/列换算后定位并短暂行高亮。
- 未激活的代码页签不保留编辑器实例；页级 store 保留文档、诊断与服务状态，业务订阅以
  页签生命周期为准。诊断和文档由 Host 推送持续更新，不因页签隐藏而重启服务。重新激活
  页签时编辑器会重新挂载，光标、滚动位置和引用/大纲/问题面板的当前展开状态属于组件
  实例状态，不保留；文档、诊断和服务能力直接从 store 恢复。

F12、Shift+F12 可能被浏览器保留给 DevTools 等；页头按钮和 Cmd/Ctrl+Click 是可靠入口。
文件树 Factory 是可选插件，缺少它时页头按钮和树都不占位，代码页仍可从文件链接进入。

-----

## 只读与安全边界

- 浏览器没有任意命令/参数/环境配置入口；Client 只能发语义请求，语言服务选择与配置来自
  Host 的 profile 配置。
- Host 没有写文件或保存接口，不注册 HTTP 写路由；所有 LSP `workspace/applyEdit` 被拒绝，
  插件不发送编辑、重命名、格式化或代码操作请求。
- 文件内容和监听来自 `workspaceFiles`，地址仅接受会话文件 scope；目标不能映射到当前工作区
  时不打开。认证沿用 DSH WebServer 的升级准入与同源 cookie。
- 这是接口层的只读保证。本地语言服务器仍以当前用户权限运行，可能写自己的索引/缓存
  （例如 gopls 缓存、rust-analyzer 目标目录）；本插件不对子进程做文件系统沙箱。

-----

## 测试与验证

本机最终验证（2026-12-15，DSH 0.3.0-rc.1，Node 24.22）：

| 命令 | 覆盖 | 结果 |
|---|---|---|
| `pnpm --filter dsh-code-intel typecheck` | Host、Client 与测试类型检查 | 通过 |
| `pnpm --filter dsh-code-intel build` | Client bundle、共享 CSS/模块注入器 | 通过（1.45 MB） |
| `pnpm --filter dsh-code-intel test` | Host 假 LSP 与 Client 纯逻辑/编辑器纯函数 | 97/97 通过（Host 31 + Client 66） |
| `pnpm --filter dsh-code-intel test:e2e` | 独立假 LSP/Host 矩阵、真实语言服务、真实 WebSocket 与已安装路由 | 15 通过，1 跳过（Rust） |
| `pnpm --filter dsh-code-intel test:integrity` | bundle、清单、只读/安全、环境静态检查 | 21 通过，1 跳过（rust-analyzer 不可用） |
| `pnpm check` / `node scripts/check-plugin-shape.mjs` | bundle 语法与仓库插件形状 | 通过 |

真实语言服务的 Host 级 E2E 通过 gopls v0.24.0、随包 `typescript-language-server` 6.1.0 + TypeScript 5.9.3 与随包 `pyright` 1.1.414：打开/就绪、诊断、定义、引用、悬停、大纲、外部修改后的 `documentChanged` 与诊断更新、只读快照和 `shutdown` 后无残留进程均通过。Rust 真实 E2E 因本机 rust-analyzer 组件缺失而明确跳过；Host 会把这类不可用归类为 `server-not-found` 并保留文件阅读。

安装态验证通过：插件已安装在 web profile；Host 配置行与客户端 `sidebar.right.pane.tab` 注册均已出现。无 cookie 的 HTTP 与 WebSocket 请求返回 401；带同源 cookie 的已安装 `/code-intel/lsp` 能打开当前会话的 TypeScript 文件，完成 `document`/`serverStatus.ready`/`documentSymbol`/悬停/定义请求，DSH 进程保持存活。真实 `ws` 发送成功回调的 `null` 处理有独立回归测试覆盖。

本仓库没有可用的浏览器控制工具，因此 UI 的实际渲染、键盘分布和明暗主题切换只能通过
构建特征、纯函数测试、宿主/插槽注册检查和协议探针间接覆盖；需要在已打开的页面中人工
确认的交互项在交付报告中单列。测试使用 `/private/tmp` 下可清理的夹具；当前会话工作区
无法直接打开 `/private/tmp` 文件，真实语言服务的 Host 级验证通过测试 harness 注入
scope，安装后的 WebSocket 路由则用工作区内的 TypeScript 文件覆盖。

-----

## 已知限制

- 诊断只覆盖当前打开的文件；没有全工作区或解决方案级诊断。
- 只支持表内扩展名和四个 profile；C#/Roslyn、跨语言跳转和其他语言不在首版内。
- 静默忽略语言服务器对工作区外文件的定义/引用目标；不提供外部库浏览器。
- 工作区根变化不迁移活动连接；刷新页面或重新打开后按新根建连。
- 重启服务后诊断和进行中的请求重新开始；不会自动重放旧请求。
- 服务端的完整初始化可能在大型项目上耗时，状态栏只显示进度摘要；失败后需要手动重启。
- 浏览器可能拦截 F12/Shift+F12；快捷键是补充，页头按钮与 Cmd/Ctrl+Click 始终是入口。
- 文件树来自另一插件且可被用户关闭或不存在；没有它时不影响代码页的核心功能。
- 页签隐藏时编辑器实例销毁；重新激活后光标、滚动位置和引用/大纲/问题面板的展开状态会
  重置。文档、诊断、服务状态和订阅仍保留，不需要重新读取文件或重启语言服务。

-----

## 文件职责

### Host

| 文件 | 职责 |
|---|---|
| [`index.ts`](../dsh-code-intel/index.ts) | 插件入口；导出 `name`，转发 Host 的 `inject` / `Config` / `apply` |
| [`src/host/index.ts`](../dsh-code-intel/src/host/index.ts) | Host 装配；创建管理器与 WebSocket 层，注册 `/code-intel/lsp`，提供 `createCodeIntelHost` |
| [`src/host/config.ts`](../dsh-code-intel/src/host/config.ts) | schemastery 配置 schema、默认值与归一（含 `servers` 覆盖与数值上限） |
| [`src/host/profiles.ts`](../dsh-code-intel/src/host/profiles.ts) | 四种 profile 的命令/参数/环境/initializationOptions 解析，PATH 与常见目录查找，随包脚本定位 |
| [`src/host/host.ts`](../dsh-code-intel/src/host/host.ts) | 语言服务管理器：进程共享、初始化、排队、文档/诊断、请求、空闲、崩溃、重启与订阅生命周期 |
| [`src/host/lsp-process.ts`](../dsh-code-intel/src/host/lsp-process.ts) | 子进程 + `vscode-jsonrpc` 流连接；LSP 请求/通知、服务端请求处理、取消、退出收敛 |
| [`src/host/workspace.ts`](../dsh-code-intel/src/host/workspace.ts) | 会话地址解析/构造、工作区包含判断、`workspaceFiles` 分页读取与单行片段 |
| [`src/host/normalize.ts`](../dsh-code-intel/src/host/normalize.ts) | 定义/引用/悬停/大纲/诊断的归一、过滤、上限与 UTF-16 范围校验 |
| [`src/host/connection.ts`](../dsh-code-intel/src/host/connection.ts) | 单连接的语义协议校验、请求表/取消/超时、心跳与断连清理 |
| [`src/host/websocket.ts`](../dsh-code-intel/src/host/websocket.ts) | 精确路径 `/code-intel/lsp` 的已认证升级路由、owner 校验、WS 握手与连接注册 |
| [`src/host/contracts.ts`](../dsh-code-intel/src/host/contracts.ts) | 自定义 Host/WS 服务的最小结构；`errors.ts` 做错误码映射 |

### Client

| 文件 | 职责 |
|---|---|
| [`src/client/index.tsx`](../dsh-code-intel/src/client/index.tsx) | 浏览器入口，转发 shell 的 `inject` / `apply` |
| [`src/client/shell/apply.tsx`](../dsh-code-intel/src/client/shell/apply.tsx) | 词条、标签类型、正文插槽注册；创建页级连接管理器；普通预览切换 |
| [`src/client/shell/connection.ts`](../dsh-code-intel/src/client/shell/connection.ts) | 浏览器页级 WebSocket、订阅引用计数、重连、请求/取消、Host 帧解析与 store |
| [`src/client/shell/CodeIntelBody.tsx`](../dsh-code-intel/src/client/shell/CodeIntelBody.tsx) | 页签主体：页头、编辑器、面板、状态栏、banner、导航与快捷键 |
| [`src/client/shell/{Header,MoreMenu,Panel,StatusBar,Icons}.tsx`](../dsh-code-intel/src/client/shell/Header.tsx) | 页头工具、菜单、引用/大纲/问题面板、状态栏与自绘图标 |
| [`src/client/shell/{commands,logic}.ts`](../dsh-code-intel/src/client/shell/commands.ts) | 命令可用性、引用分组、导航换算、错误映射、Shift+F12 判定等纯逻辑 |
| [`src/client/shell/CodeIntel.module.css`](../dsh-code-intel/src/client/shell/CodeIntel.module.css) | 页签布局、页头/菜单/面板/状态栏、文件树 fill、窄栏与触控样式（仅 DSH token） |
| [`src/client/locale.ts`](../dsh-code-intel/src/client/locale.ts) | `codeIntel` 中英词条；错误码、状态、菜单、面板与编辑器搜索短语 |
| [`src/client/contracts.ts`](../dsh-code-intel/src/client/contracts.ts) | shell 与编辑器之间的冻结 props、handle、导航与词条接口 |
| [`src/client/editor/CodeEditor.tsx`](../dsh-code-intel/src/client/editor/CodeEditor.tsx) | CodeMirror 的 React 包装；ref 句柄、短暂提示与定义选择器 |
| [`src/client/editor/editor-core.ts`](../dsh-code-intel/src/client/editor/editor-core.ts) | 只读 EditorView 生命周期、文档增量、导航/高亮、悬停与定义请求、诊断同步 |
| [`src/client/editor/editor-state.ts`](../dsh-code-intel/src/client/editor/editor-state.ts) | CodeMirror 扩展、语法高亮器、行高亮 StateField、短语/属性 Compartment |
| [`src/client/editor/{position,document-diff,diagnostics,definition,hover-markdown}.ts`](../dsh-code-intel/src/client/editor/position.ts) | 位置换算、最小文档差异、诊断/定义归一、悬停 Markdown 清洗 |
| [`src/client/editor/{language,language-mode,keymap,labels}.ts`](../dsh-code-intel/src/client/editor/language.ts) | 语言包静态加载、语言标识切换、只读 keymap 过滤、搜索短语适配 |
| [`src/client/editor/DefinitionPicker.tsx`](../dsh-code-intel/src/client/editor/DefinitionPicker.tsx) | 多目标定义浮层（portal、固定定位、键盘与 ARIA） |
| [`src/client/editor/CodeViewer.module.css`](../dsh-code-intel/src/client/editor/CodeViewer.module.css) | 限定在容器内的 CodeMirror/搜索/诊断/tooltip/选择器主题 |

### 共享、测试与文档

- [`src/shared/protocol.ts`](../dsh-code-intel/src/shared/protocol.ts) / [`src/shared/languages.ts`](../dsh-code-intel/src/shared/languages.ts)：两端共享的语义消息、错误码、结果结构与扩展名/profile 映射。
- `test/host/`：假子进程、假 workspaceFiles、假 LSP 与 Host 生命周期/协议/归一测试；`test/client/editor/` 与 `test/client/shell/`：纯逻辑与产物装配测试。
- `test/e2e/`：独立假 LSP、语言 fixture 生成器、stdio 客户端与真实语言服务 harness；`test/integrity/`：bundle、清单、只读、安全与文档静态检查。
- [`README.md`](../dsh-code-intel/README.md)、[`docs/DETAIL.md`](../dsh-code-intel/docs/DETAIL.md)、[`docs/DETAIL.zh.md`](../dsh-code-intel/docs/DETAIL.zh.md)、[`docs/preview.svg`](../dsh-code-intel/docs/preview.svg)、[`icon.svg`](../dsh-code-intel/icon.svg) 与 `locale/` 提供使用说明、详情图、图标和中英文展示元数据。
