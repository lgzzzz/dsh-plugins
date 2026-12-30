# 全局等待队列：工具审批与 Root 密码（dsh-global-approval-queue）

当模型在**本机**或当前选中的 **DSH 远程执行主机**上需要 root / sudo 权限时，由 DSH 在 Web 页面弹出一张显示**完整命令**的模态卡片：需要密码就输入密码，已免密 / 已是 root 就确认一次。只有用户提交或确认之后命令才会真正执行；密码只用于这一次 sudo 验证，不进入模型上下文、会话日志、命令参数或浏览器存储。

同一张全局模态卡也承载 DSH 的**工具审批**（`uiSession.pendingInteractions` 里 `kind: 'approval'` 的项，主会话与子智能体都包括）。审批和 sudo 提示**共用同一个队列**：不管当前浏览哪个会话，只要有待处理项就在当前页面弹出队首，一次一项；答完、拒绝或取消后自动轮到下一项。原会话输入区的审批卡由 `conversation.composer` 上的占位替代，避免同一审批出现两次。

## 功能

- **`sudo_bash` 工具**：需要 root 的命令入口。参数：
  - `description`（必填）：给 UI 看的简短说明；
  - `command`（必填）：实际执行的 bash 命令（**不要**在里面写 `sudo`）；
  - `workdir`（可选）：工作目录，省略时用当前会话目录（远程时用会话选中的主机目录）；
  - `timeoutMs`（可选）：命令超时，**从用户提交 / 确认后开始计**；沿用 shell 执行器的默认值与上限。
- **模态卡片**（`shell.overlay` → `document.body` portal）：显示目标（本机 / 远程主机名）、解析后的工作目录、模型给出的用途说明、**逐字显示的完整命令**、当前用户；密码卡片带遮罩输入框、显示 / 隐藏切换、剩余等待时间、尝试次数和上一次 sudo 的错误摘要；确认卡片没有密码框。卡片通过 `useDocumentPortal` 挂到 body，层级高于 DSH Modal 和移动端抽屉；打开后先进入 **1 秒冷却**（首次出现、当前队首直接切换到下一张卡、队列清空后重新出现都统一为 1 秒；首帧还没有截止点时也先锁定；截止点在提交后的 effect 里设置并从那一刻起算；同一张卡持续显示不延长冷却）。冷却期间决定按钮（提交 / 取消、允许 / 拒绝）禁用（呈禁用灰色），`Enter` / `Esc` 作答被拦下；**密码卡的密码输入框与显示 / 隐藏按钮不受冷却限制**，卡片出现时立即自动聚焦到密码输入框，可直接输入密码或切换明文，只有提交 / 取消按钮要等冷却结束（密码卡冷却中不标 `aria-disabled`，其它卡冷却期间整卡标为 `aria-disabled`）。解锁时只是解除冷却期间禁用的控件（决定按钮、记住选项）、恢复正常配色，卡片高度不变。document 捕获阶段只在卡片是文档最后一个模态时处理键盘：冷却结束后 `Enter` 一律同意 / 提交、`Esc` 一律拒绝 / 取消，`Tab` / `Shift+Tab` 始终直接拦下（不移动焦点、不做循环，也不让焦点离开卡片）；带修饰键的 Enter / Esc、长按重复、IME 组合中及 compositionend 后迟到的收尾键、提交中与已被其它处理器消费的键都不作答（迟到的 Enter / Esc / Tab / Space 仍会拦下表单提交、按钮激活与焦点移动的原生默认动作），Space 只拦下按钮 / 复选框 / 折叠区的原生激活（密码框内仍可正常输入字符与空格；按钮鼠标点击在冷却后照常）。密码卡出现时即聚焦密码输入框（冷却期间也可直接输入）；冷却结束后，若焦点不在卡片内其它控件上、且本卡仍是最前台模态，焦点回到主控件（密码卡为输入框、其余为确认按钮；另一模态置顶或用户已把焦点放进卡内时不抢焦点）；所有程序化聚焦均使用 `preventScroll`，不会滚动卡片内部或页面（长内容卡在窄屏下解锁也不会跳动）；关闭后把焦点还给之前的元素（通常是会话输入框）。
- **统一等待队列（审批 + sudo）**：sudo 的确认 / 密码提示、所有会话的 `PendingApproval`（`kind: 'approval'`）与 `kind: 'question'` 且 `intent.kind === 'approval'` 的授权问题（CUA 等）合并；按页面首次发现的顺序只显示队首，底部显示「还有 N 个等待中的请求」。公开的 `uiSession.pendingInteractions` 每会话只暴露最高优先级项；实现只读补齐被同会话 approval-intent question 遮住的工具审批，避免漏项。工具审批卡不设总标题，依次显示**远程主机、工作区、工具名**（所有卡片都不显示「请求来源」标题，只保留标签行；工作区行取不到时省略，工具行始终在最后，工作区行紧邻工具行上方；**远程主机行**只在工具审批且所属会话的 `workingDirectoryHost` 投影非空、审批工具属于绑定执行主机的工具时显示，值为 host id，紧贴在工作区行正上方，本地 / 非绑定工具不显示；没有工作区时远程主机行直接在工具行上方）、本地化原因（`displayReason` 优先，其次 `reason`，缺失时兜底；紧接在工具行之后、命令 / 参数之前）与**完整命令 / 参数**（命令块不设标题；参数区不显示「工具参数」标题，只保留参数行与「（无参数）」提示），以及按钮「允许 / 拒绝」；不显示黄色警告和按键说明。命令来自订阅关联的 `tool/call` 事件，以及 `run_code`（PTC）嵌套子调用的 `tool/ptc-dispatch-start` / `tool/ptc-dispatch` 事件（按 `subCallId` 匹配审批 `callId`，对象参数序列化为 JSON，`tool/ptc-dispatch-start` 优先于 `tool/ptc-dispatch`）：审批请求可能先到、事件稍后追加，实现持续观察 eventSource 直到解析出调用，切换队首 / 卸载时清理订阅；带 `command` 的工具（如 `bash`）与 `terminal_send` 的 `text` 在命令块完整展示（不受截断）；其余顶层参数按 JSON 键顺序直接全部显示，没有折叠区；但顶层 `description` / `sandbox_permissions` / `justification` 是模型附带的审批说明 / 沙箱与理由，`timeoutMs` 是命令执行超时，这些都不显示（嵌套对象里的同名字段保留），过滤后没有剩余参数时整个参数区不渲染。对象 / 数组格式化为缩进 JSON，多行可滚动，非命令值超过 8000 字符截断并标注原长度。损坏 JSON / 非对象回退原始参数，空对象显示「（无参数）」，取不到调用事件时不伪造。所有卡片（sudo / root、工具审批与 approval-intent question）内的文字统一 14px / 22px：标题、次数、说明、警告 / 错误 / 离线提示、工具标签 / 值、工作区 / 远程主机行、标签、参数、命令、密码输入框、显示 / 隐藏按钮、底部信息与决定按钮都一致（层级仍由字重、颜色与等宽字体区分；仅工具审批卡的说明行用主标签色 `--dsw-alias-label-primary` 提高亮度，sudo / root 与 approval-intent question 卡的说明仍用次级标签色）；触屏粗指针也不再给输入框单设 16px。冷却结束后 Enter 一律允许 / 提交、Esc 一律拒绝 / 取消，即使焦点在拒绝按钮、summary、checkbox 或密码输入框上也不会走原生激活（Enter 在 summary 上不会展开风险说明，在 checkbox 上不会勾选）；只是不再显示按键提示。审批没有超时；`allowed-once` 只放行该次调用；拒绝仍触发本仓库的 `dsh-reject-approval-stops-turn`。被 auto-approve 或 `never` 提前决定的审批不会入队；`ask_user_question`、计划确认等非 approval intent 的问题仍由上游处理。
- **工作区与远程主机行**：所有卡片（sudo、工具审批与 approval-intent question）都不显示「请求来源」标题，也不显示主智能体 / 子智能体行、会话标题、代理名或子智能体创建标签。sudo 与 approval-intent question 卡只在用途 / 描述之后显示一行「工作区」，没有工作区归属时不渲染该行；工具审批卡依次显示「远程主机 → 工作区 → 工具」，**「工作区」行紧邻工具行上方**；「远程主机」行位于工作区行正上方，只在工具审批（`approval` 分支）且所属会话的 `workingDirectoryHost` 投影是一个对象、id 为非空字符串，并且审批的 `toolName` 属于绑定执行主机的工具时显示，值为 host id（例如 `ssh-lgz`）。该投影从 retain 会话的 `binding.session.projections.faceOf('workingDirectoryHost')` 读取快照并订阅变化（effect cleanup 释放订阅）；本地（投影为 null / undefined）或投影缺失 / 会话不可用时安全不显示，不影响审批显示与 tool/call 命令读取。绑定工具为字面量 `bash`、`pwsh`、`run_code`、`sudo_bash`、`read`、`write`、`edit`、`apply_patch`、`grep`、`glob`、`read_image`；`terminal_send`、`db_*`、`plugin_manager` 等本地 / 独立工具即使投影非空也不显示。工作区缺失时远程主机行仍紧邻工具行上方；requester 信息缺失但 host 存在时仍显示远程主机行。工作区的值是请求会话（子会话优先父会话）所属 DSH Workspace 的标题（来自 `ctx.workspaces.list` 快照并订阅其变化，工作区重命名或会话归属变化后立即更新）：带 `parentSessionId` 的子会话先取父会话所属工作区，父会话没有归属时再试请求会话本身；不带 `parentSessionId` 时只取请求会话本身；工作区标题为空时用其 `path` 的末段、再退原 `path`；未归组、工作区列表尚未到达或取不到归属时**不渲染该行**，不编造。工具审批与 approval-intent question 的 requester 由客户端从 `sessions.list` 推导，只保留 `sessionId` 与（子会话的）`parentSessionId`（优先 `summary.parentId`，summary 缺席时从父会话的 `subagentCatalog` 定位父会话；catalog 只用于定位父会话，不读取条目里的 name / label 来展示）；`sudo_bash` 的 requester 由宿主从 `exec.agent` 只读取会话 id 与（`origin === 'subagent'` 时的）`parentSession`，不读取会话标题投影、`subagent` identity 投影或 `subagents.namesOf`。会话标题、工作区或相关服务缺席不影响提示本身（只是对应行不显示）。
- **approval-intent question（CUA 等）**：`kind: 'question'` 且 `intent.kind === 'approval'` 的单问题授权（当前 `cua-app-access` / `cua-system-input`，也包括未来同类问题）不再走上游独立卡片，而是进入统一模态队列；保留上游字段：本地化标题（`display.question` 优先，否则 `question`）、描述（`display.detail` / `detail`）、`subject`（图标 + 名称）、warning（CUA 应用授权为「风险提示」标签 + 可展开说明；intent 若前向兼容提供 warning 也显示）、允许按钮文案（`display.approve` 优先，否则 `intent.approve`）、remember 复选框（勾选后写回 `intent.remember` 的持久选项值）、拒绝倒计时（`autoReject` 存在时按钮显示「拒绝 (Ns)」，移动指针 / 聚焦 / 按键会 hold 它）与上游一致的拒绝 / 允许动作。额外显示工作区行（有归属时；不显示主 / 子智能体行、会话标题或代理信息），不添加总标题；CUA system input 没有 subject / warning / remember 时不凭空添加。回答通过 `PendingQuestion.answer({ answers: [{ id, selected: [原值] }] })` 写回，不改变授权策略；非 approval intent（`ask_user_question`、plan-review 等）保持上游。
- **composer 占位**：`dsh-client-ui-approval` 的审批卡、question composer 与 CUA `ApplicationApproval` 仍然存在，但被本插件在 `conversation.composer`（priority -2）用无按钮占位压住；被接管的批准 / approval-intent question 在全局模态队列里显示，回答后占位消失，原输入区恢复。若本插件停用，原卡片自动恢复；非 approval intent 的问题不受影响。
- **免密 / root 分支**：当前 uid 为 0，或 `sudo -n true` 成功时，弹无密码确认卡片（`confirmWithoutPassword: false` 可关掉）。确认卡片会注明是「已是 root」还是「sudo 无需密码」。
- **错误密码重试**：密码错误时 sudo 不会启动命令；卡片自动换成下一次尝试（默认最多 3 次），并显示 sudo 返回的错误。次数耗尽、取消、等待超时、工具调用被取消都不会执行命令。
- **sudo 密码短期缓存**：用户成功输入 sudo 密码后，宿主在内存中按「执行目标（本地 / 远程执行主机）+ 用户」缓存该密码，默认 15 分钟（`passwordCacheTtlMs`，0 关闭，最大 3600000 毫秒）。命中缓存时跳过密码卡与确认卡，直接以 `sudo -S` 传入缓存密码执行；若缓存密码认证失败（如 sudo 提示 `Sorry, try again` / `incorrect password`），立即删除缓存并回落到正常密码卡片流程（attempt 从 1 起并显示上次错误），不执行命令；错误密码、取消、执行失败与需交互终端的失败都不写入缓存。缓存命中不会延长有效期；超时或信号中止且 stderr 没有认证 / 终端错误时才视为认证成功可缓存。root 分支不读写缓存。
- **`bash` 拦截**：`tools/pre-execute` 守卫扫描 `bash` / `bash_persistent` 的命令文本，发现直接调用 `sudo`（含 `env` / `command` / `exec` / `timeout` / `nice` / `xargs` 等包装、`bash -c` / `sh -c` / `eval` / `su -c` 嵌套、`$(…)` / 反引号、`echo … | sh` 与 `find -exec`）就拒绝，并提示模型改用 `sudo_bash`。`echo sudo`、`grep sudo file`、注释、here-doc 正文不会误拦。可用 `redirectBashSudo: false` 关闭。
- **系统提示**：说明需要 root 时用 `sudo_bash`、不要向用户索要密码、不要把密码写进命令；`bash` 拦截之外，也引导把内部调用 sudo 的脚本整段交给 `sudo_bash`。

## 使用流程

1. 模型调用 `sudo_bash({ command: "apt-get install -y nginx", description: "Install nginx" })`。
2. 宿主先做一次只读探测：目标平台、工作目录是否存在、当前 uid / 用户、`sudo` 是否存在、`sudo -n true` 是否成功。探测不输入密码、不执行用户命令。
3. 根据探测结果：
   - 已是 root：确认卡片 → 直接以 bash 执行；
   - sudo 免密 / 凭据在缓存：确认卡片 → `sudo -n` 执行；
   - 需要密码：密码卡片 → `sudo -S` 执行。
4. 用户在卡片上输入 / 确认。Host 在收到提交后才启动命令；命令执行期间卡片已经消失。
5. 密码错误：新建下一张密码卡片（带尝试次数与 sudo 错误摘要）；成功启动的命令以非零退出只是普通命令结果，**不会**被当成密码错误重新询问。
6. 命令输出按 bash 工具风格返回：stdout、`[stderr]` 段、截断提示、`[timed out after …ms]`、`[killed by signal: …]`、`[exit code: N]`。

## 安全边界

- **卡片即授权**：命令、目录和目标在提示创建时快照，用户点按钮执行的就是卡片里完整显示的那条命令；模型无法用聊天消息伪造这张卡片，也无法看到 / 回答它。
- **密码不落盘、不进日志**：密码只存在于内存里的提示回答、等待中的 Promise、一次 sudo 标准输入、浏览器的一次 POST 请求体，以及启用密码缓存时宿主进程内存里的短期缓存（按执行目标 + 用户分键，TTL 到期 / 认证失败 / 插件卸载即清除）里；不写配置、凭据存储、会话日志、localStorage / sessionStorage / IndexedDB，也不提供「记住密码」。停止卡片、提交或超时后浏览器会清空输入状态。
- **密码不进入命令参数**：本地通过 `ctx.shell` 的 `stdin` 传入；远程只在 `host.exec()` 的 `input` 中传入，不进入 argv、命令文本或环境变量。wrapper 先执行 `exec </dev/null`，用户命令的 stdin 是空设备，读不到密码。
- **输出兜底擦除**：返回给模型前会把偶然出现在 stdout / stderr 里的精确密码（长度 ≥ 4）替换为 `[redacted]`；发生擦除时不再给出可能保留原始内容的 spill 文件路径。
- **root 命令不受工作区沙箱限制**：执行 root 命令时向 shell 执行器显式传入 `danger-full-access` 策略（远程执行主机也按同样方式运行）。卡片固定提示用户先核对完整命令。
- **HTTP 约束**：`/root-password-api` 的两个精确路由都依赖 DSH 的会话认证，默认 `auth: 'required'`；处理函数再检查 `peer.principal.kind === 'owner'`，LiveShare 等非 owner 视角一律 403，也看不到待处理命令；另拒绝 `Sec-Fetch-Site` 不是 `same-origin` / `none` 的跨站请求。响应 `cache-control: no-store`、`x-content-type-options: nosniff`；答案请求体上限 16 KiB、读取超时 10 秒。
- **明文 HTTP 警告**：页面经非本机 `http:` 访问时，密码卡片会显示警告；密码会明文过网，建议 HTTPS 或本机地址。
- **明确不防的事**：同一 OS 用户下的其他进程可以读取 DSH 的凭据 / 签名材料，提示通道不是对恶意本机进程的隔离；root 命令本身有读取宿主内存等系统权限；sudo 自己可能缓存时间戳（后续调用可能不再询问密码）；本插件启用密码缓存时，成功输入后的短时间内在同一执行目标 + 同一用户上会直接用缓存密码跳过卡片，缓存过期或认证失败后重新回到卡片流程。

## 支持范围与限制

- 只覆盖 **sudo / root 密码**：本机与 DSH 远程执行主机（`ctx.execHosts`）。**不覆盖** SSH 登录密码、在 bash 里直接运行 `ssh` 的密码 / 私钥口令、`su` / `doas`。
- 目标必须是 POSIX 系统，有 `/usr/bin/env`、`bash` 与 `sudo`；Windows 执行主机在探测阶段直接拒绝。
- sudo 必须接受从标准输入读取一行密码（`sudo -S`）。需要键盘交互、Touch ID / 生物识别、OTP / MFA 或 `requiretty` 的 sudo 配置无法完成，会明确报错且不重试密码。
- 不支持交互式命令、后台任务、root 交互 shell / TTY；用户命令的 stdin 固定为空设备。
- `bash` 拦截是**静态尽力而为**：变量拼出的命令、脚本文件内部调用的 sudo、无法解码的载荷、`sudoedit` 等不会命中。系统提示会引导模型把这类脚本整段交给 `sudo_bash`。
- 没有 `webServer` 时插件不激活（`inject = ['tools', 'webServer']`），避免出现注册了工具却没有密码输入通道的死路。没有本地 `shell` 服务时远程模式仍可用，本地调用会报错。
- `sudo_bash` 提示只存在内存；Host 重启或插件卸载时等待中的提示会失败，命令不执行。提示超时（默认 3 分钟）后卡片从页面消失，工具返回超时错误。审批没有超时：只有用户作答，或请求方自己取消 / 被中止，才会离开队列。
- **密码缓存范围**：只按「执行目标 + 用户」命中，切换执行主机或用户都会重新弹卡片；TTL 从成功输入时起算，命中缓存不续期；默认 15 分钟，可配置 `passwordCacheTtlMs`（0 关闭，上限 1 小时）。缓存仅在宿主进程内存中，Host 重启 / 插件卸载即失效；认证失败会立即清除对应条目。
- 所有会话的 sudo 提示与工具审批共用一条全局队列：每个页面按本页首次发现的顺序一次显示一项，底部提示还有几个等待；多个浏览器 / 标签页都能看到同一批待处理项，先回答者生效，其余标签页随 pending 消失而撤下卡片。队首一直没人处理时，后面的 sudo / 审批也会跟着等待。没有 owner 页面时没有人看到提示（sudo 等超时，审批等有 owner 作答）。
- `uiSession.pendingInteractions` 每个会话只暴露最高优先级的一项：审批被同会话的提问 / 计划确认挡住，或同会话同时有多条审批时，未暴露的那条要等前一项处理完才进入本队列。

## 配置

在 profile 的 `cordis.patch.yml` 里给 `dsh-global-approval-queue` 行配置：

```yaml
- id: dsh-global-approval-queue
  name: dsh-global-approval-queue
  config:
    promptTimeoutMs: 180000        # 等待用户输入的最长时间（1000–3600000）
    maxPasswordAttempts: 3         # 错误密码最多重试次数（1–10）
    passwordCacheTtlMs: 900000     # 成功输入后同主机同用户免输 sudo 密码的缓存时长（0–3600000 毫秒，0 关闭）
    confirmWithoutPassword: true   # root / sudo 免密时仍弹确认卡片
    redirectBashSudo: true         # 拦截 bash 工具里直接调用的 sudo
```

省略项取默认值；非法的范围 / 类型会让插件加载时报错。

## 安装与生效

本插件属于 `dsh-plugins` 仓库；Host 半部由 Node 直接加载 `index.ts`，浏览器半部需要先构建：

```bash
pnpm install
pnpm --dir dsh-global-approval-queue build   # 产出 lib/client.js
```

然后在 **设置 → 插件** 里添加本目录（或用 `plugin_manager { action: "install_bundle", target: "/Users/lz/dsh-plugins/dsh-global-approval-queue" }`）。安装后在 **设置 → 插件** 可见「全局审批队列」卡片；已打开的页面由客户端 HMR 接收新的 `lib/client.js`（`dsh web` 的 dev watcher 需在运行，否则刷新一次页面）。

卸载 / 关闭插件后，`sudo_bash` 工具、`/root-password-api` 路由与 bash 守卫一并撤回；会话日志不受影响。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `index.ts` | Host 入口：配置、提示表、密码缓存、执行器、工具、HTTP 路由、守卫与系统提示 |
| `src/protocol.ts` | 宿主 / 浏览器共用的提示视图与 API 常量 |
| `src/host/config.ts` | 配置 schema 与默认值 |
| `src/host/password-cache.ts` | 宿主内存 sudo 密码短期缓存：按执行目标 + 用户分键、TTL 过期与定时器清理、卸载销毁 |
| `src/host/prompts.ts` | 内存提示表：等待、回答、校验、超时、取消、卸载 |
| `src/host/http.ts` | `/root-password-api/pending` 与 `/answer`（owner-only、同源、no-store） |
| `src/host/executor.ts` | 本地 `ctx.shell` 与远程 `ctx.execHosts` 适配、wrapper、防密码泄漏 |
| `src/host/tool.ts` | `sudo_bash` 工具：确认 / 密码重试、缓存命中直跑与失效回落流程 |
| `src/host/requester.ts` | 从 `exec.agent` 只取请求会话 id 与（仅子会话的）父会话 id，供解析工作区行；不读取会话标题或代理信息 |
| `src/host/guard.ts`、`src/host/shell-scan.ts` | bash sudo 拦截与轻量 shell 词法扫描 |
| `src/client/index.ts` | 注册字典、样式、`shell.overlay` 卡片（注入待处理交互、会话列表与工作区列表）与 `conversation.composer` 审批占位 |
| `src/client/PromptCard.tsx` | 合并队列队首、工具审批 / approval-intent question / sudo 模态卡、焦点 / 键盘 / 倒计时、工作区 / 远程主机行与参数展示接线 |
| `src/client/approval-guard.ts` | 每张卡统一 1 秒冷却（首帧无截止点即锁定）、Enter / Esc / Tab 键位判定、Space 激活目标分类与前台模态判定（纯逻辑） |
| `src/client/ApprovalArguments.tsx` | 审批卡的参数区：全部顶层参数直接显示、命令去重、空参数与截断提示 |
| `src/client/queue.ts` | 审批类交互收集（含隐藏 domain 补齐）、排序、作答去重、请求会话与工作区推导、tool/call 与 PTC 子调用事件订阅、参数格式化（含隐藏顶层键过滤，纯逻辑） |
| `src/client/ApprovalQueuePlaceholder.tsx` | 替换会话输入区原审批卡的无按钮占位 |
| `src/client/model.ts` | 浏览器纯逻辑（排序、剩余时间、回答体、明文判定） |
| `src/client/style.ts`、`src/client/locale.ts` | 主题令牌样式与 zh / en 文案 |
| `test/` | 单元测试：提示表、HTTP、扫描器、执行适配、工具流程、客户端纯逻辑、装配与产物 |

## 测试

```bash
pnpm --dir dsh-global-approval-queue test      # 需要先构建 lib/client.js（plugin 装配测试会读它）
pnpm --dir dsh-global-approval-queue typecheck
pnpm --dir dsh-global-approval-queue check
```

测试不使用真实 sudo 或真实密码：执行器用假实现驱动提示表，HTTP 用本机临时端口，wrapper 测试在临时子进程里运行真实 bash（无 root 权限）。

## 需要用户本人验证的部分

自动化测试覆盖不了真实 sudo 密码的输入体验与真实远程执行主机。安装后请在 Web 页面：

1. 让模型用 `sudo_bash` 执行一条需要密码的命令（例如 `id -u`），确认卡片出现、完整显示命令 / 目录 / 目标，错误密码能重试，正确密码后输出正常；在会话记录里搜索密码应找不到。
2. 让模型用 `bash` 执行 `sudo id`，确认被拦截并引导到 `sudo_bash`。
3. 选一个已配置的 SSH 执行主机重复一次，确认卡片显示远程主机名与目录。
4. 验证取消、等待超时（临时调小 `promptTimeoutMs`）、多标签页同时提交与 root / 免密确认卡片。
5. 验证 sudo 密码短期缓存：输入一次正确密码后 15 分钟内，在同一执行主机 + 同一用户再次执行 `sudo_bash` 应不弹卡片直接执行；切换执行主机或用户、等待过期或设置 `passwordCacheTtlMs: 0` 后应重新弹密码卡片；认证失败（例如在外部改了密码）后应立即清除缓存、回到密码卡片并保留上次错误。
