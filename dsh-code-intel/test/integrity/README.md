# dsh-code-intel 完整性检查（verifier 所有）

只读静态检查：读取插件包（`package.json`、`cordis.patch.yml`、`index.ts`、`locale/`、
`icon.svg`、`README.md`、`docs/`、`src/`、`lib/client.js`）与已安装的 DSH 路径
（`@deepseek-ai/dsh` 及其 `node_modules`），不调用 `plugin_manager`、不修改 profile、不写文件。

## 运行

```bash
# 人类可读报告
node test/integrity/check.mjs

# 只跑某组 / 某个 id / 详细堆栈 / JSON
node test/integrity/check.mjs --group build
node test/integrity/check.mjs --id externals --verbose
node test/integrity/check.mjs --json

# node:test 入口（package.json test:integrity）
node --test test/integrity/static.test.mjs
pnpm --filter dsh-code-intel test:integrity
```

退出码：CLI 与 `node --test` 在存在 `fail` 时为 1；`skip`、`pending`、`blocked` 不算失败，
但会在输出中写明原因。`--plugin-root` / `--dsh-root` 可覆盖自动探测（环境变量
`DSH_ROOT`、`DSH_INSTALL_DIR`、`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh` 依次尝试）。

## 状态含义

- **PASS**：当前磁盘状态满足断言。
- **FAIL**：破坏契约（清单/文件/构建产物/协议/只读边界/环境依赖缺失等）。
- **SKIP**：缺少尚未构建的产物（例如 `lib/client.js` 未生成）——按提示构建后重跑。
- **PENDING**：实现仍是脚手架（`src/client/shell/apply.tsx` 或 `src/host/index.ts` 含
  `临时脚手架`），对应检查在实现替换后自动启用；不是豁免。
- **BLOCKED**：环境阻塞（当前为 `rust-analyzer` 缺组件 + 真实 Rust E2E 按 lead 决定标记阻塞）。

## 检查清单（22 项）

| 组 | id | 检查内容 |
| --- | --- | --- |
| manifest | `manifest.core` | 包名/目录名/version/private/type、description≤80、`engines.dsh` 精确区间、main、exports（`.`/`./client` 以 .js 结尾/`./locale/*.json`/`./icon`）、`dsh.bundle.patch`、`dsh.client.platform=web`、scripts（含 `test/e2e`、`test:integrity` 的显式 glob） |
| manifest | `manifest.files` | `files` 覆盖 index/src/lib/client.js/patch/locale/icon/README/docs 且路径存在；仅缺 `lib/*` 构建产物时 SKIP 说明 |
| manifest | `manifest.patch` | `cordis.patch.yml` 单条 insert、id/name 均 `dsh-code-intel`、仓库内无重复 patch id |
| manifest | `manifest.locales` | en/zh `meta.title`、`meta.description`；`meta.detail` 指向插件内存在文件且 ≤1MiB |
| manifest | `manifest.icon` | icon.svg 非空 ≤256KiB、`<svg>` + viewBox/尺寸、无 `<script>`/外链 |
| manifest | `manifest.deps` | 精确锁定 `typescript@5.9.3`、`typescript-language-server@6.1.0`、`pyright@1.1.414`；CodeMirror 全套、marked/dompurify、vscode-jsonrpc/ws/schemastery、DSH 类型包声明齐全；禁止 Monaco 依赖 |
| manifest | `manifest.imports` | `index.ts` 导出 `name=dsh-code-intel` 并转发 `src/host/index.ts`；src 相对 import 不越界、非白名单 `dsh-*` import 与共享包未声明检查 |
| manifest | `manifest.plugin-shape` | 调根 `scripts/check-plugin-shape.mjs --json`，只过滤本插件的违规项（其它插件的失败单独计数不误伤） |
| build | `build.client-bundle` | `lib/client.js` 存在非空、`node --check` 通过、`__ModuleLoader__.load` 入口 id 为 `dsh-code-intel` |
| build | `build.freshness` | bundle 不旧于 `src/client/**`、`index.ts`、`tsdown.config.mjs`（防忘重建；脚手架阶段 PENDING） |
| build | `build.externals` | 解析 bundle 内 `require("…")`：只允许 `tsdown.client.mjs` 的 PLATFORM_EXTERNALS 与 `dsh.client.external`；禁止 `@deepseek-ai/dsh-client-ui-primitives` 等未声明外链 |
| build | `build.no-monaco` | 依赖、源码、bundle 均无 Monaco 标记（`monaco-editor`/`MonacoEnvironment`/`vs/editor/editor.main`） |
| build | `build.client-features` | 实现完成后：体积 ≥150KiB、`cm-editor`/`cm-content`/EditorView、`sidebar.right.pane.tab`、`sidebarRightTabs`、`data-plugin-css` 与样式注入代码；报告命中的可选槽位标记 |
| build | `build.styles` | 实现完成后：CSS 文件/importer 存在、含 `var(--…)` 令牌、不允许硬编码 `#hex`/`rgb()`/`hsl()` |
| safety | `safety.protocol-readonly` | `src/shared/protocol.ts` 的 `ClientMessage.type` 恰好是 `open/close/request/cancel/restart/reload`，`ClientRequest.kind` 恰好是 `hover/definition/references/documentSymbol`；无 `workspace/applyEdit` 等写方法、无 write 语义 |
| safety | `safety.host-readonly` | Host 源码无文件写 API（writeFile/appendFile/unlink/rename/mkdir/…）、无 `child_process` 旁路、无 HTTP `webServer.register`；写类 LSP 方法只允许出现在明确拒绝语境（含 `applied:false`） |
| safety | `safety.host-ws-auth` | Host 实现完成后：引用 `/code-intel/lsp` 或 `LSP_WS_PATH`、使用 `registerUpgrade`、不把 auth 设 `anonymous`、使用 `workspaceFiles.scopeOf` |
| safety | `safety.no-external-network` | src 中除 w3.org 命名空间外无 http(s)/ws(s) 字面量；bundle 无外链脚本/样式/字体/绝对 WebSocket/fetch/动态 import 外网 |
| docs | `docs.repo-entry` | `docs/README.md` 有 dsh-code-intel 行并链接 `docs/dsh-code-intel.md`（存在非空）；插件 `README.md` 存在非空 |
| environment | `env.dsh` | 找到已安装 `@deepseek-ai/dsh`；版本满足 `engines.dsh`；上游 `dsh-client-ui-sidebar-right` 含 `sidebar.right.pane.tab`、`dsh-host-webserver` 含 `registerUpgrade`、workspace-files/subprocess/slots 包存在 |
| environment | `env.deps-resolved` | 从插件包（link 安装等价解析）实际解析所有运行时/开发依赖与版本；`typescript-language-server`、`pyright-langserver`、`typescript` 入口文件真实存在 |
| environment | `env.lsp-binaries` | `gopls`、`rust-analyzer`、`python3` 实测；当前 `gopls v0.24.0` 与 `Python 3.9.6` 可用，`rust-analyzer` 缺组件 → 整项 BLOCKED |

## 依赖当前阶段的说明

- **构建产物**：`build.client-bundle`/`build.externals`/`build.no-monaco` 在缺 `lib/client.js` 时 SKIP；
  构建完成后才真正校验 bundle。`build.freshness`、`build.client-features`、`build.styles`
  以及 `safety.host-ws-auth` 在脚手架占位期 PENDING，实现落地并 build 后自动转为 PASS/FAIL。
- **当前状态**（2026-12-15 最终验证）：**21 PASS、0 FAIL、0 PENDING、1 BLOCKED**（22 项）。
  构建产物检查（freshness/client-features/styles/host-ws-auth）在实现完成后自动转为 PASS；
  Rust 真实语言端到端仍 BLOCKED（rust-analyzer 缺组件，按既定决定不安装）。
- **不在本组做的事情**：`plugin_manager` 安装结果、profile 行、Client 槽位注册、WebSocket
  认证握手与实际 LSP 往返都在 `test/e2e` 与 task-5 的动态矩阵；静态检查无法替代它们。
  视觉/交互项（渲染、主题、浮层、快捷键、面板）永远无法在没有浏览器控制的环境下验证，
  最终报告单列，不以静态标记或 mock 页面代替。
- 若 Host 后续需要合法的文件写操作或 HTTP 路由（例如状态缓存），先与 lead 确认只读边界
  并同步更新本检查的允许清单，不要绕过检查。
