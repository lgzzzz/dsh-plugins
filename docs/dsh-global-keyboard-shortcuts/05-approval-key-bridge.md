# 审批键桥接（`Enter` / `Esc`）

> 本文件是 [dsh-global-keyboard-shortcuts 说明](../dsh-global-keyboard-shortcuts.md) 的第 5 册：审批面板「允许一次 / 拒绝」的焦点无关桥接，它与面板自身、停止序列、提问卡片取消桥之间的归属判定，以及全屏右栏上的 `Esc`（第 5.11 节）。

-----

## 5.9 审批桥接：安装与 `handleApprovalInput`

审批面板（`@deepseek-ai/dsh-client-ui-approval`）不是"可配置命令"，而是自己监听 `keydown` 的 React 组件：它渲染一个 `[data-approval-key]` 根节点，在上面挂 `onKeyDown`，并用 `uiSession.registerPendingInteraction` 把这条待答请求发布给会话状态。面板的处理器只在焦点位于 `[data-approval-key]` 子树内时才作答：

```js
// 审批面板自己的 keydown(精简,原文见 dsh-client-ui-approval/lib/client.js)
if (event.defaultPrevented
  || !event.currentTarget.contains(document.activeElement)
  || element.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null) return
if (event.key !== 'Enter' && event.key !== 'Escape') return
if (event.key === 'Enter' && element.closest('button, a[href], [role="button"]') !== null) return
if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
event.preventDefault()
event.stopPropagation()
if (event.repeat || composing.current || compositionEnded.current || event.nativeEvent.isComposing || event.keyCode === 229) return
answer(event.key === 'Enter' ? 'allowed-once' : 'rejected')
```

它同时用 `registerFixed()` 把 `approval.allow`（`Enter`）与 `approval.reject`（`Esc`）两行只读快捷键登记进固定目录。这两行只承担声明与冲突检查，实际按键处理由本桥接完成。

### 5.9.1 焦点与事件目标

审批面板以一个 overlay 条目注册在 `conversation.composer` 链上：`conversation` 用 `renderSlotChain(..., { overlay: true })` 把它叠在默认 composer 之上，而 overlay 机制会给未被选中的 fallback 加上 `style="display: none"`（`dsh-client-ui-renderer/lib/client.js` 的 `renderChainResult`）。composer 输入框被隐藏后浏览器把焦点退回 `<body>`，于是审批出现期间的按键事实是：

- 这次 `keydown` 的 `event.target` 是 `<body>`；
- 事件不经过审批面板（面板不是 `<body>` 的祖先），面板的 React `onKeyDown` 收不到；
- 面板自己的守卫 `event.currentTarget.contains(document.activeElement)` 也不成立。

此时固定通道给出的 `region` 是 `page`（见 5.9.2 ③）。焦点停在过程卡片上的情形由 5.9.4 的捕获路径处理。

### 5.9.2 `handleApprovalInput` 的判定步骤

```ts
function installApprovalBridge(ctx) {
  ctx.inject(['shortcuts', 'sessions', 'uiSession', 'uiSession:sessionStatus'], (scope) => {
    const shortcuts = scope.shortcuts
    const sessions = scope.sessions
    const uiSession = scope.uiSession
    if (typeof shortcuts.observeFixedInput !== 'function') {
      warn('shortcuts service exposes no observeFixedInput; approval bridge not installed')  // ①
      return
    }
    scope.effect(() => shortcuts.observeFixedInput((input) => {
      if (!isKeydown(input)) return                                                        // ②
      handleApprovalInput(shortcuts, sessions, uiSession, input)
    }), `${name}: approval keys`)
    scope.effect(() => installApprovalCapture(shortcuts, sessions, uiSession),
      `${name}: approval capture`)                                                         // ②′
  })
}

function handleApprovalInput(shortcuts, sessions, uiSession, input) {
  const gesture = input.gesture
  const context = input.context

  if (!approvalEligible(gesture, context)) return                                          // ③
  const rows = shortcuts.fixedCatalog.getSnapshot()
  const outcome = approvalOutcomeFor(rows, gesture, APPROVAL_COMMAND_IDS)                   // ④
  if (outcome === undefined) return
  if (approvalPanelOwnsTarget(context.target)) return                                       // ⑤
  if (fullscreenSidebarShown()) return                                                      // ⑤′

  const approval = presentedApproval(
    mainViewSessionId(sessions.list.getSnapshot()),                                         // ⑥
    uiSession.sessionStatus.getSnapshot(),
  )
  if (approval === undefined) return                                                        // ⑦

  input.consume()                                                                           // ⑧
  approval.answer(outcome).catch((error) => warn(`approval ${approval.key} was not sent:`, error))  // ⑨
}
```

- **① 需要 `uiSession` 与 `uiSession:sessionStatus`。** 判定用到的待答交互全部来自 `uiSession.sessionStatus`；它是 `@deepseek-ai/dsh-client-ui-session-status` 提供的独立服务，**读取它的属性必须在注入列表里单独声明 `'uiSession:sessionStatus'`**，否则 cordis 拒绝该属性读取。`ctx.inject([...])` 在任一服务缺席时不解析，这段逻辑不执行也不抛错；`observeFixedInput` 缺席时告警 `shortcuts service exposes no observeFixedInput; approval bridge not installed` 并放弃安装。
- **② 只认按键。** `type === 'reset'` 的输入（焦点变化、指针按下、组字、模态变化、窗口失焦）直接跳过：审批是单按，没有半完成的序列。
- **②′ 第二条投递路径。** `installApprovalCapture` 在同一作用域里再挂一个 window **捕获阶段** keydown 监听，早于一切目标 / 冒泡处理器。两条路共用同一判定、互斥不双触发：捕获路命中就吞掉事件，固定通道收不到；捕获路放行，固定通道再按 ③～⑨ 判定一次。
- **③ 准入 `approvalEligible`：**
  - `!gesture.repeat`：`event.repeat` 的长按不是新的一次决定；
  - `!gesture.composing`：输入法组字中不接管；
  - `!gesture.defaultPrevented`：已被别人消费过的这一按不接手；
  - `context.modal === null`：模态层（设置等）打开时不动作；
  - `context.region === 'page'`：`region` 是官方固定通道给出的焦点分类，取值为 `terminal` / `editable` / `page`。审批出现时 composer 已被隐藏、焦点退回 `<body>`，正常路径就是 `page`；`editable`（侧栏搜索框、重命名输入框等）与 `terminal` 里的 `Enter` / `Esc` 属于那些控件自己，一律让开。

  修饰键由 `bindingMatches`（第 7 册第 9 节的 A 组判定）判定：修饰键集合须完全相等（顺序无关）、双键和弦一律不匹配，所以 `Shift+Enter` 之类的组合不会命中 `{ code: 'Enter', modifiers: [] }` 这条固定行。
- **④ 读已挂载的固定行 `approvalOutcomeFor`：** `shortcuts.fixedCatalog.getSnapshot()` 里存在 `approval.allow` / `approval.reject`，且物理组合正好是这一按，才判定为 `allowed-once` / `rejected`；审批插件未装载时没有这两行，桥为 no-op。
- **⑤ 面板掌权就让位 `approvalPanelOwnsTarget`：** 目标落在 `[data-approval-key]` 内时不动作，交给面板的 `onKeyDown`。面板有两条不消费的路径会漏到 `window`——目标在输入控件内、`Enter` 落在被聚焦的按钮 / 链接上（保留按钮原生动作）；不判这条让位，`Tab` 到「拒绝」按钮再按 `Enter` 会变成「允许一次」。
- **⑤′ 全屏右栏掌权也让位 `fullscreenSidebarShown`：** 右栏全屏呈现且已展开时，这块浮层盖住整块 composer，待答卡片在屏幕上看不见，这一按归 [第 5.11 节](05-approval-key-bridge.md) 的全屏关栏桥——先关栏，审批留到关栏之后再答。**关栏后的宽限期内（5.11 ⑨）也拒绝作答**：`Esc` 常被按下第二下，那一下不能落在刚露出来的审批上；两条路径各读一次 `recentlyDismissedFullscreenSidebar()`。提问桥（5.10.1）用同一组守卫。若上游改了右栏的呈现标记，`fullscreenSidebarShown()` 这条守卫失效、`Esc` 回到本节表格里的归属（有待答审批时答掉审批），而关栏桥自身也一并退化成 no-op。
- **⑥ 无焦点解析目标 `mainViewSessionId`：** 读 `sessions.list.byId[id].retainedBy.mainView > 0`，即主视图保留的那个会话。持有数不为 1（切换瞬间）时返回 `undefined`，这一按不响应。
- **⑦ 只答"可作答的审批" `presentedApproval` → `asAnswerableApproval`：** 要求这条待答交互同时满足：
  - `kind === 'approval'`：`pendingInteraction` 这个槽位是复用域，提问（`question`）等别的域不归这条桥；
  - `key` 是字符串；
  - `answerable === true`：已经作答、被撤销或被 transport 中止的请求不能再接第二次决定；
  - `answer` 是函数：真身就是官方的 `PendingApproval`（类型 `import type` 自 `@deepseek-ai/dsh-client-ui-approval/client`）。

  任何一条不满足都返回 `undefined`，这一按不消费、不动作。
- **⑧ 先消费，再作答。** `input.consume()` 标记本桥是这一按的 owner：事件不再漏给浏览器（`Esc` 会停止页面加载之类），也不会被停止序列当成"第一下"记下来。
- **⑨ 调用面板按钮的同一个操作。** `approval.answer('allowed-once' | 'rejected')` 正是"允许一次 / 拒绝"两个按钮 `onClick` 里调用的方法，返回给等待中的 Host waterfall。请求一旦定局，`PendingApproval.answerable` 即为假，再调 `answer()` 只会拿到一个 rejected Promise（`settlePendingComposer` 把内部"已定局"错误转成 rejected Promise）；本桥在更早一步的 `asAnswerableApproval` 里就要求 `answerable === true`，所以同一个审批不会收到第二次决定。失败被 `.catch` 捕获并告警 `approval <key> was not sent:`，不冒泡成未处理的 Promise 拒绝。

### 5.9.3 归属判定与让位

审批键与另外几条桥同处 `fixedListeners`，靠"显式让位 + 共享 `consumed` 标志"保证每按恰好一个 owner；审批键自己另有捕获路径，两条路互斥——捕获路命中即吞事件，固定通道根本收不到，未命中则原样放行、由固定通道决定：

| 按下时的情形 | 归属 | 判定依据 |
|---|---|---|
| 焦点在审批面板内（`[data-approval-key]` 子树，含审批详情区、面板上的按钮） | 面板自己 | 面板 `preventDefault()` + `stopPropagation()` 后 window 级固定通道收不到；漏到 `window` 的输入控件 / 聚焦按钮两条路径由 ⑤ 让位 |
| 焦点停在某张**过程卡片**上（工具卡 `div[role="button"][tabindex="0"]` / 轨迹行 `tr[tabindex="0"]`），有待答审批 | 审批桥（**捕获路径**） | 卡片的 React `keydown` 先 `preventDefault()` 再折叠 / 选中；捕获监听在它之前拦下并作答，卡片收不到这一按（见 5.9.4） |
| 焦点在 `<body>`、`page` 区域，有待答审批 | 审批桥（捕获路径先拦，未拦到则由固定通道接手） | 面板收不到（目标不在其子树里）；两路共用同一判定，先命中者作答并消费 |
| 右栏全屏呈现（浮层盖住整块 composer），有待答审批 | 全屏关栏桥（[第 5.11 节](05-approval-key-bridge.md)） | 两条桥各自 `fullscreenSidebarShown()` 让位（5.9.2 ⑤′）：这一按先关栏，审批留到关栏之后再答 |
| 刚用 `Esc` 关掉全屏右栏后的 500ms 内（折叠动画期间又按了一下 / 同一按重复投递），有待答审批 | 全屏关栏桥（继续吞掉） | `recentlyDismissedFullscreenSidebar()` 让位（5.9.2 ⑤′、5.11 ⑨）：这仍是那次关栏的按键，审批不作答 |
| 焦点在 `<body>`、`page` 区域，无待答审批 | 停止序列（`Esc`，内置固定序列 `response.stop`）或无人（`Enter`） | 审批桥在 ⑦ 返回 `undefined`，不消费；`Esc` 进入双按序列 |
| 有待答审批时按 `Esc` | 审批桥（一下即拒绝） | 内置停止监听器（`currentTurn()`）与插件 `resolveStopSession` 都以 `pendingInteraction !== undefined` 为门槛返回"没有可停的轮次"，不消费 |
| 焦点在输入控件（`editable`）/ 终端（`terminal`）/ 模态层（`modal !== null`）之上 | 那个控件自己 | ③ 的 `region` 与 `modal` 门槛否决，审批桥不消费 |
| 焦点在 `<body>`、`page` 区域，有待答提问 | 提问桥 | 提问卡片本身不绑 `Esc`；提问桥用同一条"主视图会话 + `pendingInteraction`"解析出可关闭卡片，先消费再调 `dismiss()` |
| 有待答提问时按 `Esc` | 提问桥（一下即取消卡片） | 停止侧因同一门槛拒绝；审批桥的 `asAnswerableApproval` 要求 `kind === 'approval'`，不接手 |
| 焦点在提问卡片自己的答案文本域（`editable`）里按 `Esc` | 提问桥 | 准入放行 `editable`；归属由 `questionCardOwnsTarget` 收口到本次提问 `key` 的那一张卡片 |
| 焦点在提问卡片之外的文本控件（侧栏搜索框、重命名框）里按 `Esc` | 那个控件自己 | 归属要求 target 落在属性值等于本次提问 `key` 的 `[data-question-key]` / `[data-plan-review-key]` 卡片内；不满足就不动作、不消费 |
| 有待答提问，且 `kind === 'plan-review'`（`exit_plan_mode` 那张 Approve / Request changes 卡片） | 提问桥（同一个 `dismiss()`） | `dismiss()` 正是卡片上「Request changes」按钮调用的那个动词：带工具调用线索时收起面板（`hide`），Host 未命名时把等待拒绝为 `ASK_CANCELLED` 并把 composer 交回给用户写反馈 |
| 从 `ask_user_question` 工具调用行重新打开的**只读 review 卡片**（已定局的提问回看） | 提问桥（同一个 `dismiss()`） | 没有作答通道、没有倒计时，`dismiss()` 就是 `card.remove`；它承载的 `kind` 取决于原来的问题（`question` 或 `plan-review`） |
| 待答交互是审批域（`kind === 'approval'`）而不是提问域 | 审批桥 | 提问桥的收窄要求 `kind` 为 `question` / `plan-review`；审批桥只认 `kind === 'approval'`。一个会话同一时刻只发布一个待答交互，两个域不会同时认领同一按 |

> 有待答审批时 `Esc` 一下即拒绝，不进入停止序列的双按序列；有待答提问时 `Esc` 取消卡片，`Enter` 仍完全归卡片自己（`Enter` 只出现在卡片的选项 / 字段上，这条桥根本不碰它）。`plan-review` 卡片是例外：它的 `Enter` 归 [第 5.12 节](05-approval-key-bridge.md) 的同意桥。

### 5.9.4 捕获路径：焦点停在过程卡片上（`approvalCaptureOutcome` + `installApprovalCapture`）

固定通道的前提是这一按能冒泡到 `window` 且未被消费。官方通道按"本地控件先裁决，再到 window"的顺序派发（`installKeyboard`），而过程卡片自己就绑了 `Enter` 并且先 `preventDefault()`：

```js
// dsh-client-ui-tool 的执行卡片(精简,原文见该包 lib/client.js)
const toggleFromKeyboard = (event) => {
  if (!expandable || event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()           // ① 先消费
  toggleExpand()                   // ② 再折叠 / 展开
}
// dsh-client-ui-trajectory 的轨迹行(精简)
onKeyDown: (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()           // ① 先消费
  selectRecord(record.cell.index)  // ② 再选中
}
```

"点过一张卡片"这个动作把焦点留在卡片上（`tabindex="0"` 的可聚焦控件点击后保持焦点）。此时按 `Enter`：

- React 的根容器在 window 之下，卡片的处理器先跑，折叠 / 选中已经发生；
- 这一按带着 `defaultPrevented = true` 冒到固定通道，③ 里"已被消费"那一条直接否决，固定通道错过。

捕获阶段早于目标 / 冒泡处理器运行，因此审批桥在 `window` 上再挂一条捕获监听：

```ts
export function approvalCaptureOutcome(rows, gesture, element) {
  const outcome = approvalOutcomeFor(rows, gesture, APPROVAL_COMMAND_IDS)  // ④ 同一个固定行判定
  if (outcome === undefined) return undefined
  const context = captureContext(element)                                  // 同一个区域 / 模态读数
  if (!approvalEligible(gesture, context)) return undefined                // ③ 同一套准入
  return approvalPanelOwnsTarget(context.target) ? undefined : outcome     // ⑤ 同一条让位
}

function installApprovalCapture(shortcuts, sessions, uiSession) {
  if (typeof window === 'undefined') return () => {}
  const onKeydown = (event) => {
    const outcome = approvalCaptureOutcome(
      shortcuts.fixedCatalog.getSnapshot(), captureGesture(event), composedElement(event))
    if (outcome === undefined) return
    if (fullscreenSidebarShown()) return                                   // ⑤′ 同一让位
    const approval = presentedApproval(
      mainViewSessionId(sessions.list.getSnapshot()),
      uiSession.sessionStatus.getSnapshot(),
    )
    if (approval === undefined) return
    event.preventDefault()
    event.stopPropagation()                                                // ⑥ 卡片再也收不到这一按
    approval.answer(outcome).catch((error) => warn(`approval ${approval.key} was not sent:`, error))
  }
  window.addEventListener('keydown', onKeydown, true)
  return () => window.removeEventListener('keydown', onKeydown, true)
}
```

- **③④⑤ 复用同一套判定。** 捕获路不另立规则：固定行预约（④）、准入（③）、面板归属（⑤）全部复用。`captureGesture` 在捕获阶段构造的手势 `defaultPrevented` 恒为 `false`（此时还没有处理器运行），因此能通过 ③ 的"已被消费"门槛。
- **⑤′ 全屏右栏的让位也在两路里。** 捕获路与固定通道路都读同一个 `fullscreenSidebarShown()` 与 `recentlyDismissedFullscreenSidebar()`（5.9.2 ⑤′、5.11 ⑨）：只写在一条路上时，另一条路仍会在浮层下面、或关栏宽限内答掉一个看不见的审批。
- **⑥ 先吞，再答。** `stopPropagation()` 让事件到不了目标，卡片的 React 处理器不执行；`preventDefault()` 拦掉浏览器默认动作。只答不吞时，按一次 `Enter` 会既批准又折叠卡片。
- **两路互斥，不会双答。** 捕获路命中并吞掉事件 → 固定通道收不到；捕获路放行 → 事件照常冒泡，固定通道再决定一次（判定相同）。无论焦点在 `<body>` 还是某张卡片上，每按恰好一个 owner。未命中捕获（例如捕获监听被卸载、或目标区域整体让位）时，固定通道仍是正常投递路径。
- **`src/capture.ts` 提供共用的读数。** 按键落点（`composedElement` / `pressElement`）、原始手势（`captureGesture`）、归属上下文（`captureContext`，含区域与模态）与终端落点判定（`terminalTarget`）都由 `src/capture.ts` 导出；审批桥、页面循环桥、会话导航桥、聚焦输入框桥与聚焦右边栏桥的捕获钩子共用它（各桥的捕获钩子清单见第 7 册第 9 节的源码表）。
- **`suppressFocusRing` 抑制焦点环。** 作答会把键盘交回 composer，应用随即切到键盘模态；`ui-theme` 的 `focus.css` 只在 `html[data-input-modality=pointer]` 下把焦点环设为透明，切到 `keyboard` 后仍处于 `:focus-visible` 的过程卡片会显出边框。两条路都在作答前调用 `suppressFocusRing`（`src/focus-ring.ts`）：给该控件打上官方的 `data-dsh-automatic-focus`（"无环聚焦"标记），焦点不动、边框不画，并在 blur 或 Tab / 方向键导航时按官方同一套规则摘除标记。模态判定仍归应用（测试 I⑫；第 6 册第 8 节第 16、17 条）。
- **让位条件一条不少。** 目标落在 `[data-approval-key]` 内、落在 `input/textarea/select/contenteditable` 或 `.xterm` 内、模态层打开、长按、组字中、别的键、固定行缺席、审批已作答、主视图歧义、审批属于别的会话——都由同一套判定否决，捕获监听既不作答也不吞事件（测试 I⑨、I⑩）。

## 5.10 审批键桥的归属事实与提问卡片取消桥

| 维度 | 内容 |
|---|---|
| 属主事实 | 固定目录 `shortcuts.fixedCatalog.getSnapshot()` 中的 `approval.allow`（`Enter`）/ `approval.reject`（`Esc`）两行；固定行缺席时为 no-op |
| 目标解析 | 主视图会话已发布的 `pendingInteraction` 收窄为 `PendingApproval` 后调 `answer('allowed-once' / 'rejected')` |
| 按键形状 | 无修饰的 `Enter` / `Esc` **一下**（修饰键集合须完全相等） |
| 准入 / 让位 | `region === 'page'`、`modal === null`、非长按、非组字、未被消费；目标落在 `[data-approval-key]` 内让位给面板；固定行缺席、审批已作答 / 被撤销、主视图歧义、会话不匹配均否决 |
| 投递路径 | window **捕获阶段**监听（先于一切目标 / 冒泡处理器）+ 固定输入通道；两路共用同一判定、互斥不双触发 |
| 运行时 | 固定行，Web 与 Desktop 都安装 |
| 消费时机 | 解析出可作答审批之后（固定通道 `input.consume()`；捕获路 `preventDefault()` + `stopPropagation()`） |
| 失败表现 | `answer()` 拒绝时告警 `approval <key> was not sent:`，不作为未处理的 Promise 拒绝冒泡；`observeFixedInput` 缺席时不安装（告警见 5.9.2 ①） |

### 5.10.1 提问卡片取消桥（第 6 组）：`editable` 的放行与 `dismiss()` 的三种落点

提问桥与审批桥同走一条线：`ctx.inject(['shortcuts', 'sessions', 'uiSession', 'uiSession:sessionStatus'], ...)`；`shortcuts.observeFixedInput` 缺席时告警 `shortcuts service exposes no observeFixedInput; question bridge not installed` 并放弃安装；Web 与 Desktop 都安装（这里没有"可配置绑定"要交给原生键盘桥派发）。卡片本身是 **Web 独有**的客户端特性（`@deepseek-ai/dsh-client-ui-user-questions` 声明 `dsh.client.platform: "web"`）：桌面端没有人发布提问域的 `pendingInteraction`，这条桥在 Desktop 装上也是 no-op。处理顺序：

1. 准入 `questionEscapeEligible`：`Escape`、非长按、非组字、未被消费、无修饰键、`modal === null`、`region !== 'terminal'`；
2. 用主视图会话取到可关闭卡片：`presentedQuestion` → `asDismissableQuestion`（`kind` 为 `question` / `plan-review`、`key` 为字符串、`dismiss` 为函数）；
3. `editable` 收口：`context.region === 'editable'` 时要求 `questionCardOwnsTarget(context.target, question.key)` 成立；
4. 全屏右栏让位：`fullscreenSidebarShown()` 为真、或刚关栏的宽限期内（`recentlyDismissedFullscreenSidebar()`）直接返回。卡片同样是 composer 顶替，浮层盖住后它在屏幕上看不见，这一按归全屏关栏桥（见 [第 5.11 节](05-approval-key-bridge.md)）；关栏之后再按 `Esc` 才取消卡片；
5. `input.consume()`，然后调用 `question.dismiss()`；失败时告警 `question <key> was not cancelled:`（消费不回退）。

- **`editable` 在准入里放行，由卡片归属收口。** 审批桥要求 `context.region === 'page'`，提问桥的准入不设这一条：卡片自己的自由文本答案字段就是一个 `<textarea>`（`region` 正是 `editable`），自由文本问题还会自动聚焦它，而该字段的 `keydown` 只处理 `Enter`。归属判定要求 target 落在 `[data-question-key]` / `[data-plan-review-key]` 卡片内，且该元素自身的属性值恰好等于本次待答提问的 `key`。侧栏搜索框、重命名输入框这些卡片之外的文本控件因此保留自己的 `Esc`；已卸载的旧卡片、或另一次调用的 review 卡片因 key 对不上而匹配失败。
- **全屏右栏优先于卡片。** 第 4 步的守卫与审批桥的 ⑤′ 同一组函数、同一条理由：浮层盖住卡片时 `Esc` 先关栏，不取消一个看不见的请求；关栏宽限内同一个物理按键也不会取消卡片。
- **只调 `dismiss()`，从不调 `answer()`。** `dismiss()` 就是卡片关闭 / 取消按钮调用的同一个公开动词，插件不替用户作答。它的实际结果由上游卡片的形状决定——`kind` 只区分卡片属于哪个域，并不区分"活卡片 / 只读回看"：
  - **提问卡片（`kind === 'question'`）**：带工具调用线索的走 `hide`——只收起面板，请求继续等待、倒计时照跑，`ask_user_question` 的工具调用行能重新打开它；Host 未命名的阻塞式请求没有可返回的调用行，于是把整个等待拒绝为 `ASK_CANCELLED`（按钮自己的标签是「取消」/「放弃整组问题」/「Dismiss all questions」）。
  - **活着的 plan-review 卡片（`kind === 'plan-review'`，`exit_plan_mode` 的 Approve / Request changes）**：`dismiss()` 正是「Request changes（请求修改）」按钮的动词，结果与上面同一套——带工具调用线索时收起面板（计划仍在，可从工具调用行重开），Host 未命名时以 `ASK_CANCELLED` 结束等待并把 composer 交回给用户写反馈。
  - **只读 review 卡片（已定局的提问从它的 `ask_user_question` 工具调用行重新打开，`review !== undefined`）**：它是回看而不是待答，没有作答通道、没有倒计时，`dismiss()` 就是 `card.remove`（移除卡片）。它可以承载 `question` 或 `plan-review` 两种 `kind`，两种情形走的是同一个 `dismiss()`。
- **0.3 起的阻塞提问超时与 CUA 卡片。** 阻塞提问可带 Host 超时（`timeoutMs`），其 `autoReject` 倒计时与 `rejectCountdown` 只由上游卡片/调用方展示；`QuestionComposer` 在 `section` 上挂的 `onMouseMove` / `onFocusCapture` / `onKeyDownCapture` 与 `ApprovalCard` 内层卡片的同组处理器只调用 `hold` 停倒计时，不 `preventDefault()` / `stopPropagation()`，也不改变 `data-question-key` / `data-plan-review-key` / `data-approval-key` 锚点。因此 `Esc` 仍先触发 hold、再照常冒泡到固定通道由提问桥 `dismiss()`（未命名的阻塞请求以 `ASK_CANCELLED` 取消）；CUA 的 `ApplicationApproval` 虽复用 `data-approval-key` 卡片，但待答交互类别是 `question`，`Esc` 归提问桥而不是审批桥——审批桥仍只认 `kind === 'approval'`。

## 5.11 全屏右栏关栏桥（`Esc`）：`src/fullscreen-dismiss.ts`

右栏全屏呈现时盖住整个视口（手动全屏，或窄于 768px 的窗口里展开即自动全屏）。此时面板的两个控件都在它自己的页签行末端：`⌘⌥Enter` 是"切换呈现方式"，折叠按钮要先把手挪过去。关栏桥把裸 `Esc` 接过来做这件事：它在 window **捕获阶段**认领整页的裸 `Esc`，命中即吞掉这一按再折叠右栏。投放路径只有这一条——它不注册固定行、也不开固定观察者。

```ts
// src/fullscreen-dismiss.ts（精简）
export function installFullscreenDismissBridge(ctx) {
  ctx.inject(['sidebarRight'], (scope) => {                                    // ①
    if (typeof window === 'undefined') return                                  // ②
    const sidebar = scope.sidebarRight
    scope.effect(() => {
      const onKeydown = (event) => {
        const gesture = captureGesture(event)
        const owned = fullscreenDismissOwned(sidebar, gesture, captureContext(pressElement(event)))
        if (!owned) {
          if (dismissalFollowUp(gesture)) {                                    // ⑨
            event.preventDefault()
            event.stopImmediatePropagation()
          }
          return                                                               // ③
        }
        event.preventDefault()
        event.stopImmediatePropagation()                                       // ④
        markFullscreenDismissed()                                              // ⑨
        dismissFullscreenSidebar(sidebar)                                      // ⑤
      }
      window.addEventListener('keydown', onKeydown, true)
      return () => window.removeEventListener('keydown', onKeydown, true)
    }, 'dsh-global-keyboard-shortcuts: fullscreen dismiss')
  })
}

function fullscreenDismissOwned(sidebar, gesture, context) {
  if (!fullscreenDismissEligible(gesture, context)) return false               // ⑥
  if (!sidebar.isExpanded()) return false                                      // ⑦
  return fullscreenSidebarShown()                                              // ⑧
}
```

- **① 只依赖 `sidebarRight`。** 本桥不注册固定行、也不读快捷键目录，`ctx.inject` 的依赖列表里没有 `shortcuts`；右栏插件没挂时注入不解析，这段逻辑不运行。缺 `window`（非 DOM 环境）时不登记 effect。
- **③ 未命中就不动**：不吞事件、不动作，这一按原样交给当地控件与固定通道——唯一例外是宽限内的裸 `Esc`（⑨）：它仍归那次关栏，继续吞掉。
- **④ 先吞，再动作。** `stopImmediatePropagation()` 同时停掉同一节点（window 捕获）上后注册的监听和到目标 / 冒泡阶段的路：本地控件收不到，本插件其他捕获钩子收不到，固定通道里的两条停止序列也收不到 —— 所以全屏期间 `Esc` 凑不成"连按两下停止"。`preventDefault()` 拦掉浏览器默认动作。本桥因此排在 `apply()` 的最前面：它必须先于本插件的审批、提问等捕获钩子登记，`stopImmediatePropagation()` 才挡得住它们（见 `src/client.ts`）。
- **⑤ 关栏动词。** `sidebarRight.toggleExpanded()` 就是面板自带折叠按钮调的那个服务动词（`sidebar.right.toggle` 命令的 `run()` 走的也是它）：展开即折叠，`openWithPaneFocus` 在折叠时不搬焦点。它只折叠呈现、不重置记录的模式，所以再次展开仍回到全屏 —— 与点那个按钮逐字相同。
- **⑥ 准入 `fullscreenDismissEligible`：** 裸 `Esc`、首次、未消费、无修饰键、`modal === null`、`region !== 'terminal'`，且 `editable` 只在目标**不在** `[data-sidebar-right-session]` 内时放行。两半理由：终端与模态各自有 `Esc` 的语义（与停止桥、审批桥、提问桥同一批门槛）；右栏自己的文本控件也有 —— 终端页签的重命名输入框就在它自己的 `keydown` 里用 `Esc` 取消重命名，而它自己的 `stopPropagation()` 挡不住 window 捕获阶段的这条监听。
- **⑦⑧ 防陈旧标记的一对。** ⑦ 服务面确认右栏仍在展开态，⑧ 在 DOM 上找 `[data-sidebar-right-panel="fullscreen"][data-sidebar-right-open]`：呈现方式与开合状态落在同一个元素上，两个标记同时成立才算全屏面板（手动全屏与窄窗口自动全屏都带它）。两者不一致时（例如面板正在卸载）不动作 —— 否则 `toggleExpanded()` 在折叠态下的"展开"语义会被误触发。
- **⑨ 关栏宽限（`DISMISS_GRACE_MS = 500`）：这一按不只属于第一次 `keydown`。** 面板有折叠动画，用户常在看起来没反应时再按一下；浏览器也可能把同一按重复投递一次。关栏成功后的一小段时间里，裸 `Esc` 仍归这次关栏：本桥继续 `preventDefault()` + `stopImmediatePropagation()` 把它吞掉，不做动作。宽限内的 `Esc` 也不进审批 / 提问 / 停止三条桥的判定——它们各自读同一个 `recentlyDismissedFullscreenSidebar()` 让位，否则第二下会落到刚露出来的审批卡片上，表现成"按 `Esc` 关右侧栏却把 dsh 发起的授权拒掉"。`Enter`（允许一次）与带修饰键的组合不受影响；终端与模态层也保留自己的 `Esc`（它们不是「刚露出来的待答交互」）；宽限过期后 `Esc` 恢复原有归属。时刻记录在 `markFullscreenDismissed()`，测试可用显式时刻推进或 `resetFullscreenDismissed()` 复位。
- **它压住另外两条 `Esc` 桥。** 待答审批与提问卡片都是 composer 顶替，浮层盖住整块 composer 后**在屏幕上看不见**。两条桥因此各加一条 `fullscreenSidebarShown()` 守卫（5.9.2 ⑤′、5.10.1 第 4 步）：面板全屏时不在这一按上作答；关栏宽限内再加一条 `recentlyDismissedFullscreenSidebar()` 守卫（⑨）。审批桥的捕获监听与本桥挂在同一个节点、同一阶段，`stopPropagation()` 挡不住对方（它只挡别的节点）——这正是本桥改用 `stopImmediatePropagation()` 并排在最前面的原因。
- **Web 与 Desktop 都安装。** 停止序列、审批键与提问卡片取消在两端都由 DOM 固定通道驱动（`installKeyboard` 的 `fixed?.()` 在 native 分支返回之前执行），这条捕获监听在两端都够得着；`Esc` 不是可配置绑定，不存在"原生桥再派发一次"的问题（与分屏桥、全屏 / 关页免聚焦回退的 Desktop 边界不同）。
- **不注册固定行。** 裸 `Esc` 早已被上游 `response.stop` 与 `approval.reject` 两条固定行预约；本桥只在「全屏 + 展开」这一个状态下抢先用掉它，不改那份预约表，也不在快捷键设置里多出一行。

-----

## 5.12 计划评审的 `Enter` 同意桥（`src/plan-review-keys.ts`）

plan 模式里 `exit_plan_mode` 把计划交给用户审批：提问包把这条请求识别成 `plan-review` 意图，用 `[data-plan-review-key]` 的决定卡片顶替 composer（「同意执行」/「要求修改」两个按钮）。卡片组件本身没有 `keydown`，两个按钮各自绑 `onClick`；composer 被顶替后焦点退回 `<body>`，裸 `Enter` 没有 owner，用户只能把鼠标移到「同意执行」上。

本桥把裸 `Enter` 接成「同意执行」，走与按钮 `onClick` 完全相同的那条作答路径：

```ts
// src/plan-review-keys.ts（精简）
const onKeydown = (event) => {
  const target = pressElement(event)
  if (!planApproveEligible(captureGesture(event), captureContext(target))) return      // ①
  if (planCardOwnsPress(target)) return                                                 // ②
  if (fullscreenSidebarShown()) return                                                  // ③
  const pending = presentedPlanReview(mainViewSessionId(sessions.list.getSnapshot()),   // ④
    uiSession.sessionStatus.getSnapshot())
  if (pending === undefined) return
  const approval = planApprovalOf(pending)
  if (approval === undefined) return
  const snapshot = pending.snapshot()
  if (snapshot.closed || snapshot.channel === 'none') return                            // ⑤
  event.preventDefault()
  event.stopPropagation()                                                               // ⑥
  suppressFocusRing(target)
  pending.answer({ answers: [{ id: approval.questionId, selected: [approval.label] }] }) // ⑦
    .then(() => { if (snapshot.channel !== 'rpc') return; void pending.dismiss()... })
    .catch((error) => warn(`plan review ${pending.key} was not approved:`, error))
}
```

- **① 准入 `planApproveEligible`：** 裸 `Enter`（无 `Ctrl` / `Alt` / `Shift` / `Meta`）、首次、未组字、`modal === null`，且 `region === 'page'`。`editable`（侧栏搜索框、重命名框）与 `terminal` 保留自己的 `Enter`，与审批桥、停止桥、提问桥同一批门槛。
- **② 让位 `planCardOwnsPress`：** 目标落在 `[data-plan-review-key]` 卡片**内部**的可激活元素上（「同意执行」「要求修改」两个按钮、卡片头部「查看全文」按钮、将来若有文本控件）时，这一按归那个控件：按钮原生点击、文本控件输入。只让位卡片内部的控件，与审批桥 5.9.2 ⑤ 同一取舍。
- **③ 全屏右栏浮层：** 右栏全屏呈现且展开时盖住整块 composer，卡片在屏幕上看不见，这一按归 [第 5.11 节](05-approval-key-bridge.md) 的关栏桥（`fullscreenSidebarShown()`）。`Enter` 不触发关栏，因此不读关栏宽限。
- **④ 解析 `presentedPlanReview`：** 先按 `mainViewSessionId` 找到主视图会话，再把它的 `pendingInteraction` 收窄成计划评审——要求 `kind === 'plan-review'`、`key` 为字符串、`answer` 与 `snapshot` 都是函数、`questions` 是数组，且单题满足 `planReviewOf` 的同一条件（`intent.kind === 'plan-review'`、带 `detail`、单选、`intent.approve` 确实是自己选项之一）。不满足就不动作、不消费。
- **⑤ 没有作答通道不抢这一按：** waterfall 还没挂上（`channel === 'none'`）或卡片已关闭时，`answer()` 只会拿到 rejected Promise；本桥让这一按照常无主，等下一次再按。`rpc`（问题被继续、答案经 Remote 送回）照常作答。
- **⑥ 先吞再作答：** 捕获监听在一切本地控件之前，因此焦点停在过程卡片上时，卡片自己的 `keydown`（会先 `preventDefault()` 再折叠）收不到这一按；浏览器默认动作也被拦掉。作答会把键盘交回 composer，拿走按键的控件不留下焦点环（`suppressFocusRing`）。
- **⑦ 与按钮逐字相同：** 回填 `{ id, selected: [approve] }` 正是面板 `decide(review.approve.label)` 发出的答案；被继续（`rpc`）的请求与面板一样在作答后 `dismiss()` 收掉面板。作答失败只告警（`plan review <key> was not approved:`），不冒泡成未处理的 Promise 拒绝。
- **投递路径只有捕获这一条。** 不注册固定行——`Enter` 已被上游 `approval.allow` 固定行预约，而那是审批域的行（plan review 不是审批域，`answer()` 也不需要审批决定）；也不开固定观察者——固定通道在 window 冒泡末端，过程卡片先消费的按键到不了，且焦点在按钮上时原生点击与固定通道会各动作一次。捕获监听在 Node 侧（没有 `window`）不登记任何 effect。
- **与审批桥不重叠。** 一个会话同一时刻只发布一个待答交互；审批桥的 `asAnswerableApproval` 只认 `kind === 'approval'`，本桥只认 `plan-review`。
- **让位的代价。** 焦点停在页面上其它按钮（侧栏工具按钮等）上时，裸 `Enter` 仍会被本桥拿去批准计划，而不是激活那个按钮；这与审批桥一致（它同样只让位面板内部）。要激活那些按钮，先 `Tab` 把焦点移到计划卡片按钮上再按 `Enter`（此时让位给按钮），或者直接用鼠标。
