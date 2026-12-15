# dsh-code-intel 端到端验证夹具（verifier 所有）

这里不放实现代码，也不复用 `test/host` 里的假服务；所有临时文件只写 `/private/tmp`。
当前阶段只备好夹具与自检；Host 管理器 API 冻结后，再按下面的入口形状接入完整矩阵。

## 文件与运行方式

| 文件 | 作用 |
| --- | --- |
| `fixtures/fake-lsp.mjs` | 独立假 LSP（stdio `Content-Length` 编帧；延迟/取消/崩溃/反向请求/JSONL 日志） |
| `fixtures/language-fixtures.mjs` | 四语言最小工程生成器（Go/Rust/TypeScript/Python），带期望位置与清理 |
| `support/lsp-stdio-client.mjs` | 最小 stdio LSP 客户端（自检假 LSP 用，独立实现编帧） |
| `support/workspace.mjs` | `/private/tmp` 目录创建/清理、只读切换、目录树哈希快照与比较 |
| `support/local-subprocess.mjs` | 测试用本地子进程适配器（`resolveExecutable`/`spawn`，stderr 有界收集，terminate/waitForExit） |
| `support/fake-workspace-files.mjs` | 假 `workspaceFiles`：会话 scope、read/stat/readBytes/changes（轮询帧）/错误码语义 |
| `support/host-session.mjs` | 假 `ClientSession` 收集消息与 waitForDocument/waitForReady/waitForDiagnostics |
| `fixture-selftest.test.mjs` | 夹具自检（不依赖 Host 实现） |
| `real-languages.test.mjs` | Host 级真实语言 E2E（gopls、bundled TSLS、bundled pyright；Rust 显式 skip=BLOCKED） |
| `fake-host-matrix.test.mjs` | Host 级假 LSP 矩阵（初始化排队/取消/崩溃重启/空闲回收/反向请求/applyEdit 拒绝/安全边界/文档共享） |
| `websocket-real.test.mjs` | 真实 `ws` 回归：WebSocketLayer + 真实 upgrade/客户端，send(null) 成功回调、请求与连接层超时 |

```bash
# 夹具自检（之后也会由 test:e2e 入口收集）
node --test test/e2e/fixture-selftest.test.mjs
node --test test/e2e/real-languages.test.mjs
node --test test/e2e/fake-host-matrix.test.mjs
node --test test/e2e/websocket-real.test.mjs
pnpm --filter dsh-code-intel test:e2e

# 手动生成四语言夹具
node test/e2e/fixtures/language-fixtures.mjs                 # 生成→打印→清理
node test/e2e/fixtures/language-fixtures.mjs --keep          # 保留并打印 root
node test/e2e/fixtures/language-fixtures.mjs --readonly --keep
```

`createLanguageFixtures()` / `createTempDir()` 拒绝 `/private/tmp` 之外的路径；
只读树清理前会先恢复权限。不要把它们改成写入仓库或用户目录。

## 假 LSP（`fixtures/fake-lsp.mjs`）

CLI 参数优先于环境变量：

| CLI / 环境变量 | 含义 |
| --- | --- |
| `--log <path>` / `FAKE_LSP_LOG` | 追加 JSONL 日志：`{seq, at, event…}` 或 `{seq, at, dir:'in'|'out', message}`；启动记 `spawn`（含 pid），退出记 `exit` |
| `--init-delay-ms <n>` / `FAKE_LSP_INIT_DELAY_MS` | `initialize` 响应延迟 |
| `--request-delay-ms <n>` / `FAKE_LSP_REQUEST_DELAY_MS` / `FAKE_LSP_DELAY_MS` | 普通请求响应延迟 |
| `--hover-delay-ms <n>` / `FAKE_LSP_HOVER_DELAY_MS` | hover 单独延迟（覆盖通用延迟） |
| `--diagnostics-delay-ms <n>` / `FAKE_LSP_DIAGNOSTICS_DELAY_MS` | 诊断发布延迟 |
| `--fail-init` / `FAKE_LSP_FAIL_INIT` | 初始化回 `-32603` 而不成功 |
| `--crash-on <method[,method]>` / `FAKE_LSP_CRASH_ON` | 收到指定方法时立即 `exit(2)`，不回应；`*` 任意方法 |
| `--crash-after-ms <n>` / `FAKE_LSP_CRASH_AFTER_MS` | 启动后定时崩溃 |
| `--server-requests` / `FAKE_LSP_SERVER_REQUESTS` | `initialized` 后向客户端发 `workspace/configuration` 与 `client/registerCapability` 请求，并在日志记 `server-response` |

文档内容标记（不用重启即可切换行为）：

- 诊断：每个独立的 `ERROR` 记号发一条 `severity=1 / source=fake-lsp / code=FAKE001 / message=Fake diagnostics marker` 诊断；无 `ERROR` 时发空数组；`publishDiagnostics` 带 `version`。`didClose` 清空，`didChange` 支持全量与增量并递增版本。
- hover：`%NO_HOVER%` → `null`；`%HOVER_STRING%` 回 MarkedString 字符串；`%HOVER_ARRAY%` 回数组；默认回 `{kind:'markdown'}`；`%NO_RESPONSE%` 永不回应（测 Host 超时/取消）；范围是光标所在标识符。
- definition：`%MULTI_DEF%` 回 2 个 Location；`%LOCATION_LINK%` 回 LocationLink 数组；`%NO_DEFINITION%` 回 `[]`；默认回单个 Location。
- references：`includeDeclaration` 为 true 时多一条；`%MULTI_REF%` 再多一条。
- documentSymbol：固定 `FakeSymbol(12)` + 子节点 `FakeChild(13)`。
- 延迟：`%SLOW_REQUEST%`、`%SLOW_HOVER%`、`%SLOW_DEFINITION%`、`%SLOW_REFERENCES%` 延迟 5000ms，用于取消/超时测试。
- 崩溃：`%CRASH_ON_HOVER%` 在 hover 请求时 `exit(2)`。

日志事件：`spawn`、`exit`、`crash`、`crash-after`、`signal`、`cancel`（含 `pending` 真假）、
`server-response`（含 `method`、`ok`）、`shutdown`、`exit-notification`、`stdin-end`、
`frame-error`、`write-attempt`、`unsupported-request`。所有方法均记入/出消息；
写类方法（`workspace/applyEdit` 等）会额外记 `write-attempt`，断言 Host 从未发送写请求。

## 四语言夹具

`createLanguageFixtures()` 在 `/private/tmp/dsh-code-intel-lang-*` 下生成：

| 语言 | 入口 | 定义/引用/悬停位置 | 大纲关键字 | 预期诊断（error） |
| --- | --- | --- | --- | --- |
| go | `go/main.go` | 调用 `g.Greet("world")` → `func (g Greeter) Greet` | Greeter, Greet, main | `undefined: undefinedHelper` 行 |
| rust | `rust/src/main.rs` | 调用 `g.greet("world")` → `fn greet` | Greeter, greet, main | `let broken: i32 = "not a number";` 类型不匹配 |
| typescript | `typescript/src/main.ts` | 调用 `greet(g, 'world')` → `export function greet` | Greeter, greet | `const broken: number = 'not a number';`（TS2322） |
| python | `python/main.py` | 调用 `g.greet("world")` → `def greet` | Greeter, greet, main | `missing_symbol` 未定义 |

每个条目返回 `mainFile`、`files`、`languageId` 与 `expected`
（`definition.position`、`references.position`、`hover.position`、`outline.includes`、
`diagnostics.line/messageMatches/severity`；位置是 0 基 LSP 位置）。
`setReadOnly()/restoreWritable()/cleanup()` 配套 `snapshotTree/diffSnapshots` 可检查只读边界。

环境事实与阻塞（本轮调研实测）：

- Go：`/Users/lz/go/bin/gopls` v0.24.0 可用；离线夹具无依赖，仍应设置 `GOTOOLCHAIN=local`、
  并把 `GOPATH/GOCACHE` 指到 `/private/tmp` 下。
- TypeScript：由插件依赖的 `typescript-language-server@6.1.0` + `typescript@5.9.3` 启动；
  测试进程用 `process.execPath` 直接跑依赖入口或走 Host profile，不依赖全局 `tsc`。
- Python：随包 `pyright@1.1.414`（`pyright-langserver`）；系统 `python3` 3.9.6 可见。
- Rust：`rust-analyzer` 是缺组件的 rustup shim（`Unknown binary 'rust-analyzer'`）；
  **按 lead 决定不安装、不修工具链，真实 Rust 端到端显式标为 BLOCKED**，夹具保留待解阻。

## Host 测试入口（2026-12-15 已冻结并接入）

`src/host/index.ts` 导出的实际接口（已验证）：

- `createCodeIntelHost({ subprocess, workspaceFiles, config?, logger?, launchRuntime?, shutdownTimeoutMs?, watchPollMs? }) -> CodeIntelHost`
- `CodeIntelHost`：`open(session, address)`、`close`、`reload`、`restart`、
  `request(session, address, ClientRequest, AbortSignal): Promise<RequestResult>`、
  `attach/detach`、`shutdown(): Promise<void>`（幂等）。
- `session`：`{ id: number; send(HostMessage): void; isOpen(): boolean }`；假 session 见
  `support/host-session.mjs`。
- 配置：`servers.<go|rust|typescript|python>.{command,args,env,initializationOptions}`
  （args 给出即整体替换默认参数）、`serverIdleMs/requestTimeoutMs/maxFileBytes/maxFileLines`。
- 地址：`dsh-resource://file/session/<sessionId>/<path>`；`workspaceFiles.scopeOf(sessionId)`
  返回 `{ sessionId, workspaceRoot }`，`read/stat/changes` 语义见
  `support/fake-workspace-files.mjs`。
- `apply(ctx, config)` 另行注册 `/code-intel/lsp` 升级路由（`ctx.webServer.registerUpgrade`），
  供 task-5 做路由/`apply` 验证；`WebSocketLayer` 要求 `peer.principal.kind === 'owner'`。

真实语言 E2E 采用上述 `createCodeIntelHost` + `LocalSubprocess` + `FakeWorkspaceFiles`：
`workspaceFiles.scopeOf` 只暴露 `/private/tmp` 夹具根，不开放任意路径；所有子进程、缓存与
夹具都落在 `/private/tmp`。Go 测试把 `HOME/GOPATH/GOCACHE/GOMODCACHE` 指到 `/private/tmp`
独立目录（gopls 会写 `$HOME/Library/Caches/gopls`，且需离线 `GOTOOLCHAIN=local`/`GOPROXY=off`）。

当前结果（`pnpm --filter dsh-code-intel test:e2e`）：

- 共 16 tests：15 pass / 0 fail / 1 skipped；
- 夹具自检 5/5；Host 假 LSP 矩阵 6/6；真实 ws 回归 1/1；真实语言 Go(gopls) / TypeScript(bundled TSLS) / Python(bundled pyright) 各 1 项通过（覆盖 ready、诊断、定义、引用、悬停、大纲、只读快照、外部文件修改后 `documentChanged`+诊断更新、TS 额外验证 `reload` 与删除后 `fileGone`、`shutdown` 无残留进程）；
- Rust 1 项 **BLOCKED**（显式 skip）：`rust-analyzer` 仍是缺组件 rustup shim，不安装/不修工具链。

## 后续接入的矩阵（task-5 等 Host/Editor/Shell 完成后执行）

- **假 LSP 端到端**：初始化排队与未初始化前请求；多订阅/多连接共享同一 URI 只发一次
  `didOpen`，全关才 `didClose`；`didChange` 版本；取消；崩溃与 pending 失败；显式 restart；
  空闲回收；超时；未知/畸形帧；`workspace/applyEdit` 拒绝；反向请求应答；大小/路径/符号链接/
  跨会话越界；只读快照（`snapshotTree/diffSnapshots`）。
- **真实语言**：经 Host manager + 假 workspaceFiles 打开四语言夹具，断言
  definition/references/hover/documentSymbol/diagnostics 的目标行与内容（用 `expected`），
  设置离线与超时；Rust 记 BLOCKED。
- **已装路由**：lead 执行 `install_bundle` 并给回执后，用当前 session workspace 内的 TS/JS
  文件（例如插件自身 `src/**/*.ts`）走 `/code-intel/lsp` 的真实 WS（同源 cookie；无 cookie/错
  cookie 被 DSH 拒绝）；不开放任意路径、不另起替代服务。
- **注册检查**：Host 行（`cordis_inspect` Config.listConfigs）、Client boot payload 与
  `plugins/??dsh-code-intel/client.js`、`Slots` 中 `sidebar.right.pane.tab` 等 occupant。
- **UI 项**（无法验证，报告单列）：CodeMirror 实际渲染/高亮/折叠、hover 浮层与 DOMPurify
  呈现、多目标定义选择浮层、F12/Cmd-Click 交互、References/Outline/Problems 面板、诊断
  波浪线、主题/窄栏/触屏、文件树入口与普通预览切换、tab 图标/详情页渲染。没有浏览器控制，
  不 mock 页面、不截图、不启替代服务。
