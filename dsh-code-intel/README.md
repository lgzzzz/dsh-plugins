# 代码智能（dsh-code-intel）

在 DSH 右栏只读浏览 Go、Rust、JavaScript、TypeScript 与 Python 文件：代码页由 CodeMirror 6 显示，Host 侧的语言服务器提供转到定义、查找引用、悬停提示、文档大纲和已打开文件的诊断。

## 使用

打开右栏文件树里的代码文件，或打开对话文件链接、工具行号链接，会进入代码页签（页签标题取文件名）。支持 `.go`、`.rs`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.ts`、`.tsx`、`.mts`、`.cts`、`.py`、`.pyi`；其他文件继续使用内置预览。

| 操作 | 入口 |
|---|---|
| 转到定义 | 页头按钮；macOS 上 `Cmd+Click`，Windows / Linux 上 `Ctrl+Click`；F12 在浏览器不拦截时生效。多个目标先在编辑器内列出选择 |
| 查找引用 | 页头按钮或 `Shift+F12`（浏览器不拦截时）；底部“引用”面板按文件分组，点击跳转，包含声明 |
| 悬停 | 把鼠标停在标识符上，显示语言服务返回的 Markdown 提示 |
| 大纲 | “更多操作” → “显示大纲”；点击符号跳到它的选择范围 |
| 问题 | “更多操作” → “显示问题”，或底部“问题”页签；显示当前文件收到的诊断，点击跳转 |
| 重新加载 | “更多操作” → “重新加载”；重读文件，不重启语言服务 |
| 重启语言服务 | “更多操作” → “重启语言服务”；语言服务崩溃、缺失或初始化失败后使用 |
| 复制路径 | “更多操作” → “复制路径” |
| 普通预览 | “更多操作” → “用普通预览打开”；把当前代码页换成内置文本预览 |
| 文件树 | 页头最右侧的文件夹切换按钮；文件树由内置的右栏文件插件提供，未安装时只是不显示树 |

跨文件定义和引用跳转会在当前右栏面板打开或聚焦目标标签页，定位到目标行列，并保留来源页签；页签本身就是返回路径。文件树里点文件仍沿用内置预览的替换语义：用目标文件替换当前页。

两个快捷键可能被浏览器用于 DevTools 或其它系统功能；页头按钮和 `Cmd/Ctrl+Click` 始终可用。F12 与 Shift+F12 的浏览器行为不由页面控制。

底部面板、状态栏和菜单的命令都有按钮入口，不依赖悬停。工具栏和面板使用 DSH 主题 token，随浅色/深色主题切换；窄栏与触屏上按钮保留可点击区域。

## 语言服务

语言服务由 Host 启动并按“工作区根目录 + 语言 profile”共享，不在浏览器里运行。一个文件属于哪类语言由扩展名决定：

| Profile | 文件 | 默认服务 | 来源 |
|---|---|---|---|
| `go` | `.go` | `gopls` | 本机 PATH，随后尝试 `~/go/bin/gopls` 等常见位置 |
| `rust` | `.rs` | `rust-analyzer` | 本机 PATH，随后尝试 `~/.cargo/bin/rust-analyzer` 等常见位置 |
| `typescript` | `.js` / `.jsx` / `.mjs` / `.cjs` / `.ts` / `.tsx` / `.mts` / `.cts` | `typescript-language-server` 6.1.0，配 TypeScript 5.9.3 | 随插件安装 |
| `python` | `.py` / `.pyi` | `pyright` 1.1.414（`pyright-langserver`） | 随插件安装 |

Go 和 Rust 需要本机已有相应工具。Rust 常见安装方式是 `rustup component add rust-analyzer`；如果 `rust-analyzer --version` 报未知二进制，先补齐这个组件。没有找到服务时文件仍可阅读，状态栏会显示服务不可用；安装好服务后在“更多操作”里点“重启语言服务”即可重试。

默认只打开文件、修改文件时同步整份文本、接收推送诊断；没有请求补全、重命名、代码操作或格式化。定义和引用只保留能映射回当前会话工作区的文件目标；库文件或工作区外的目标不会打开。

## 配置

修改配置后需要重载插件或重启 DSH Web。配置写在 Web profile 的 `cordis.patch.yml` 中，按 profile 插件行的 id 覆盖；默认值不需要写：

```yaml
- id: dsh-code-intel
  name: dsh-code-intel
  config:
    servers:
      go:
        command: /Users/you/go/bin/gopls
        args: []
        env:
          GOTOOLCHAIN: local
        initializationOptions: {}
      rust:
        command: /Users/you/.cargo/bin/rust-analyzer
      typescript:
        initializationOptions: {}
      python:
        args: ["--stdio"]
    maxFileBytes: 2097152
    maxFileLines: 20000
    requestTimeoutMs: 30000
    serverIdleMs: 600000
```

| 字段 | 作用 |
|---|---|
| `servers` | 只接受 `go`、`rust`、`typescript`、`python` 四个键，每个键可覆盖下列字段 |
| `servers.<id>.command` | 替换默认可执行程序；例如指向非 PATH 中的 `gopls` |
| `servers.<id>.args` | 完整替换传给服务的参数列表。省略时为 Go / Rust 的 `[]`、TypeScript / Python 的 `["--stdio"]`。未覆盖 `command` 的随包服务仍由插件自己的 Node 脚本启动，`args` 作用于脚本之后；覆盖 `command` 时直接作用于该命令 |
| `servers.<id>.env` | 合并进子进程环境；子进程仍会移除 DSH 的密钥型环境变量，然后再应用这里显式给出的值 |
| `servers.<id>.initializationOptions` | 传给 LSP `initialize` 的选项；部分服务也会在 `workspace/configuration` 请求中收到它 |
| `maxFileBytes` | 单个文件可接收的字节上限，默认 2 MiB |
| `maxFileLines` | 单个文件可接收的行数上限，默认 20000 |
| `requestTimeoutMs` | 初始化与语义请求的超时，默认 30 秒 |
| `serverIdleMs` | 语言服务在没有任何打开文件后保留多久再退出，默认 10 分钟 |

浏览器只发送语义请求（打开/关闭、悬停、定义、引用、大纲等），不能提交命令、参数或环境变量；服务端路径和环境配置只来自 profile 资源。TypeScript 和 Python 版本固定随插件分发，不读取全局 `typescript` 或 `pyright`。

## 只读与安全边界

- 代码页只读：CodeMirror 禁止修改文档，Host 没有写文件或保存文件的接口，也不接受 `workspace/applyEdit`。插件不发送任何修改文件的 LSP 请求。
- 浏览器不能指定语言服务器命令或参数。文件内容由 DSH 的 `workspaceFiles` 读取和监听；Host 只接受当前会话的 `dsh-resource://file/session/...` 地址。
- 只有位于当前会话工作区内的文件才会进入语言服务。可由会话地址读到的外部文件仍可只读显示，但不挂语言服务。
- WebSocket 使用 DSH 的已认证升级链路；请求带来源与凭据校验，不提供匿名入口。
- 语言服务本身是当前用户权限下的本地子进程，可能为自己的索引或缓存写入文件（例如 `gopls` 缓存、`rust-analyzer` 目标目录）。本插件的只读保证针对它暴露的读写接口，不是对本地语言服务器文件访问权限的沙箱。

## 已知限制

- 只对当前打开的文件请求并显示语言服务诊断；没有全工作区或“解决方案”级诊断。
- 只支持上表列出的扩展名与四个 profile。其他语言、C#/Roslyn、多语言混合项目中的跨语言跳转不在首版内。
- 语言服务不支持的能力会在界面中禁用。每次重启语言服务后诊断和初始化进度重新建立。
- 工作区根目录变化不会自动迁移现有连接；刷新页面或重新打开代码页后按新根连接。
- 隐藏的代码页签会保留文档、诊断和服务订阅，但重新激活时编辑器会重新挂载，光标、滚动位置和底部面板的展开状态不保留。
- 服务端初始化和大型项目索引可能需要时间，状态栏会显示启动/初始化状态和服务进度。服务崩溃或初始化失败后不会无限自动重启，需要点“重启语言服务”。
- 内置文本预览的 “Enable new file preview” 选项只作用于内置预览。被代码页接管的文件不经过它；切回普通预览后，该选项才决定内置预览用 CodeMirror 还是旧渲染器。代码页使用插件自己的 CodeMirror 6，不读取或修改内置预览的实例。
- 细长符号或极端 Unicode 列位置按 UTF-16 代码单元处理；当前协议和语言服务均按 UTF-16 协商。

## 实现与开发

Host 半部管理语言服务器、文件读取/监听、会话地址和 `/code-intel/lsp` WebSocket；Client 半部只持有 CodeMirror 视图、连接、页签和面板，并只对 DSH 包做类型导入。共享的语义协议位于 [`src/shared/protocol.ts`](src/shared/protocol.ts)，语言映射位于 [`src/shared/languages.ts`](src/shared/languages.ts)。各模块职责、协议和已验证范围见仓库文档 [`docs/dsh-code-intel.md`](../docs/dsh-code-intel.md)。

本地开发命令（在仓库根执行）：

```sh
pnpm install
pnpm --filter dsh-code-intel typecheck
pnpm --filter dsh-code-intel build
pnpm --filter dsh-code-intel test
pnpm --filter dsh-code-intel test:e2e
pnpm --filter dsh-code-intel test:integrity
pnpm --filter dsh-code-intel check
```

要试用本地插件，可在 Plugins 的 **Add plugin** 中填插件目录的绝对路径，或在仓库中使用 `dsh plugin --profile web add <目录>`。插件不需要单独的构建步骤之外的安装脚本；Go/Rust 服务仍需另行安装。

第三方依赖：CodeMirror 6（MIT）、TypeScript（Apache-2.0）、typescript-language-server（MIT）、Pyright（MIT）、marked（MIT）、DOMPurify（Apache-2.0 / MPL-2.0 双许可）和 `vscode-jsonrpc`（MIT）。
