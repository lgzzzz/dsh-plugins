# dsh-workspace-session-switcher

两张结构相同、候选不同的浮层：

- **工作区浮层**：按 **`⌘⌥M`（macOS） / `Ctrl+Alt+M`（Windows/Linux）** 弹出，按左侧栏 Workspace 分组的顺序列出工作区；按 `Enter` / 点击一行，**切到那个工作区顺序第一的会话**（工作区里没有会话时才新建）。
- **会话浮层**：按 **`⌘⌥I`（macOS） / `Ctrl+Alt+I`（Windows/Linux）** 弹出，按左侧栏筛选条件为 **单列表 + 最近更新 + 隐藏已归档** 时的会话顺序列出会话；按 `Enter` / 点击一行，**打开那个会话**。

两张浮层都是**每页固定 10 行**：第 1 页是 1–10，第 2 页是 11–20，末页只显示余下的项；`↑` / `↓` 只在当前页内首尾循环，`←` / `→` 翻一整页并保留页内相对位置（目标页不足时落在末项），滚轮一格翻一页；到首页 / 末页继续翻页时停住。`Esc` 关掉；**鼠标点任意一行就是 `Enter`**；遮罩会吃掉点击，点浮层外面不会关闭；同时只开一张（开一张会关掉另一张）。焦点落在右侧栏终端里时两个键同样生效。

-----

## 它做什么

本节按使用者能观察到的现象列出全部行为；每条行为背后的机制见「实现要点」。

### 工作区浮层（`⌘⌥M` / `Ctrl+Alt+M`）

- **候选 = 左侧栏那一份**：读 Workspace 控制器的 `list` 快照。宿主把工作区的持久显示顺序通过 `follow()` 的 `order` 增量送下来，所以手动拖拽、`dsh-float-active-workspaces` 之类的上浮改的正是这一份；浮层照抄顺序、不做自己的排序，也**不截断**——全部工作区都在候选里，只是按窗口显示。
- **固定每页 10 项**：第 1 页是 1–10、第 2 页是 11–20，末页只显示余下的项（23 个工作区时末页是 21–23，不为凑满 10 行而回退起点）。窗口始终从页首切片，行号是全局序号；标题右侧显示「23 个工作区 · 显示 11–20」，一页装得下时退化成「4 个工作区」且底栏不出现翻页提示。
- **`←` / `→` 翻一整页并保留页内位置**：第 1 页第 3 项按 `→` 到第 2 页第 13 项（仍是页内第 3 项），再按 `←` 回第 1 页第 3 项；目标页不足该位置时夹到它的最后一项，后续翻页沿用夹后的新位置。到首页 / 末页继续翻时**停住，不环状回头**。
- **滚轮一格翻一页**：**每一次滚轮事件只看方向，与幅度无关** —— 1px 与 300px 都只翻一页，不会「滚了没反应」也不会「一格跳两三页」。翻页规则与 `←` / `→` 相同（保留页内相对位置），不逐行滑窗口。触控板捏合手势原样放行。
- **`↑` / `↓` 只在当前页内循环**：第 1 页第 10 项再按 `↓` 回到第 1 页第 1 项，第 1 项再按 `↑` 到第 1 页第 10 项，绝不跨页；第 2 页是第 20 项与第 11 项互相循环，末页也在实际存在的项之间循环。
- **浮层开着的时候候选继续跟随**：工作区新增/删除/改序，列表立刻跟着变，选中行按原下标保留（候选变短到装不下这个下标时回到第一行）。
- **当前工作区会被标出来**：读主视图会话的 `retainedBy.mainView`，再按工作区自己的 `sessionIds` 归属映射(`sessions` 服务缺席时就不标)，打开时默认选中它并直接开在它所在的那一页。
- **`Enter` 打开该工作区顺序第一的会话**：先按 `src/sessions.ts` 的 `firstSessionsByWorkspace` 取出每个工作区在左侧栏分组里的第一行会话（空白会话在前、置顶其次、其余按最近更新；归档与 subagent 会话不算），再调 `uiWorkspace.openSession(sessionId)` —— 与点击左侧栏那一行是同一个动作。
- **没有可见会话的工作区退回新建**：账下只有归档会话、只有 subagent 子会话，或根本还没有会话时没有可切的目标，这一按退回 `uiWorkspace.startSession(workspaceId)`（复用该工作区已有的空白会话，没有才真创建一个）。

### 会话浮层（`⌘⌥I` / `Ctrl+Alt+I`）

- **顺序与左侧栏「单列表 + 最近更新 + 隐藏已归档」逐条一致**：候选不是照抄会话目录的 `ids`(那是宿主的目录顺序，含已归档与 subagent 子会话)，而是照上游 `ui-workspace` 的派生链投影：
  1. **单列表**的成员：所有普通会话；`origin: 'subagent'` 的子会话排除；空白会话(“新会话”占位行)只保留主视图当前那一个；
  2. **最近更新**排序：按 `updatedAt` 倒序、同刻按 id 升序；
  3. 当前空白会话提到最前；
  4. **隐藏已归档**：归档会话不出现在候选里(它们仍占排序位置，取消归档就回到原位)；
  5. 渲染分段：空白行 → 置顶行 → 其余，三个分区内部保持上面的相对顺序。
  规则全部落在 `src/sessions.ts` 的纯函数里，逐条对应上游的 `sessionMemberIds` / `orderByRecency` / `pinCurrentBlank` / `sectionMembers`。
- **每行显示**「标题 + 工作区 · 相对时间」：标题用会话的持久标题，空白会话是「新会话」、没有标题的是「未命名」；工作区取账下归属，不属于任何工作区时退回 `cwd` 末段。置顶 / 进行中会以角标出现在标题后面。
- **当前会话会被标出来**：主视图会话(同样是 `retainedBy.mainView`)带「当前」角标，并作为打开时的初始选中行 —— 它排在后面时，浮层直接开在包含它的那一页。
- **`Enter` 与点击左侧栏那一行是同一个操作**：调 `uiWorkspace.openSession(sessionId)`。
- **浮层开着的时候候选继续跟随**：会话新增、标题变化、`updatedAt` 推进、归档 / 置顶集合变化都会让列表重新投影，选中行按原下标保留(候选变短到装不下这个下标时回到第一行)，当前页重新对齐到该下标所在页。
- **没有会话时**照常弹浮层，给出「先在左侧栏新建一个会话」的提示。
- **没有工作区时**照常弹浮层，给出「先在左侧栏添加一个工作区」的提示，`Enter` 不做动作。
- **服务晚到也能补上**：`workspaces` / `sessions` 经 gateway + WebSocket 的远程链路提供，页面刚起来时还不存在；插件照常先占住两个快捷键与两张浮层，服务到位后再接上订阅，候选与「当前」标记随即补上（不需要刷新页面）。
- **焦点在终端里也能开**：焦点落在右侧栏终端(`.xterm`)里时，终端会在自己的 textarea 处理器里 `stopPropagation()`，事件到不了固定通道；插件因此在 window **捕获阶段**另挂一个 `keydown` 监听，在事件进入终端前判定，命中即吞掉这一按(`preventDefault()+stopPropagation()`)再开对应浮层 —— 这一按既不会丢，也不会被 Windows/Linux 的 AltGr 当成字符送进 shell。判定与固定通道共用同一个函数，两条路互斥、一次按键只开一次。
- **macOS 的 `⌘⌥I` 是死键**：Option+I 在 macOS 上组字成 `ˆ`，官方适配器会把这一按的 `key` 读成 `"Dead"`、`composing` 标成 true，固定通道的观察者于是让位。插件另挂一条只认 `key === 'Dead'` 的捕获补偿(与 `dsh-global-keyboard-shortcuts` 对 `⌘⌥N` 的做法同源)，把这一按认领下来开浮层；焦点在 `.xterm` 内时让给终端捕获。`⌘⌥M` 不是死键，但它走的是同一套判定，补偿对两者都生效。

-----

## 安装与启用

先构建浏览器半部，再把包挂进 web profile。

```powershell
# 1) 构建浏览器半部(产物是 lib/client.js)
cd dsh-workspace-session-switcher
pnpm install          # 首次:把 react / react-dom / @types/* 落进仓库根 node_modules
pnpm build            # 或 ../node_modules/.bin/tsdown

# 2) 挂进 web profile
dsh plugin --profile web add C:\Users\LGZ\dsh-plugins\dsh-workspace-session-switcher
```

挂载后不需要刷新浏览器：HMR 重组合后已打开的页面随客户端图加载本插件（`dsh.client.platform=web` + `immediately` 只决定页面启动时的预取）。

-----

## 实现要点

下表是排查入口：每行一个关注点、它的做法，以及做法依赖的上游事实。

| 关注点 | 做法 |
| --- | --- |
| 快捷键 | 注册**两条固定行**(group `application`)：`dsh-workspace-quick-switch.quick-switch` 占 `primary+alt+M`、`dsh-workspace-quick-switch.session-switch` 占 `primary+alt+I`，注册表按平台落成 macOS 的 `⌘⌥M` / `⌘⌥I` 与 Windows/Linux 的 `Ctrl+Alt+M` / `Ctrl+Alt+I`；两条都经 `observeFixedInput` 的固定通道收取按键，带修饰键/重复/组合输入/已消费的输入一律放行；**命中时立刻 `consume()`**(适配器就是 `preventDefault`)—— 固定行只「占住」组合键，上游不会替它消费(`effectiveShortcuts` 把固定行排除在可配置行之外)，不消费的话平台会把同一次 `⌘⌥M` 再执行一遍自己的快捷键（macOS 上顺手把窗口最小化就是这么来的） |
| 终端内的快捷键 | 落在 `.xterm` 里的 keydown 到不了固定通道，所以另挂一个 window **捕获阶段** `keydown` 监听：只对 `closest('.xterm')` 命中的按键出手，判定(`ownedPalette`，两条固定行同一套)与固定通道完全共用，命中即 `preventDefault()+stopPropagation()` 再开对应浮层 —— 两条路互斥、一次按键只开一次 |
| macOS 死键 | Option+I 是死键（`ˆ`），官方适配器的固定通道读数会是 `key: "Dead"` + `composing: true`，观察者因此让位。另挂一条只认 `key === 'Dead'` 的 window 捕获监听（只在 `platform === 'macos'` 时安装），在同一批按键上跑 `ownedPalette`，命中即 `preventDefault()+stopPropagation()` 再开浮层；落点在 `.xterm` 内时让给上面的终端捕获。长按（`repeat`）只吞不动作 |
| 两张浮层互斥 | 打开任一张时先把另一张 `close()`：遮罩与浮层都是全屏层，叠两张只会让人以为按键没生效。候选与选中行各自独立，关闭不清候选 |
| 会话候选 | 会话浮层的候选由 `src/sessions.ts` 投影：单列表成员(`sessionMemberIds` 口径) → `updatedAt` 倒序(`orderByRecency`) → 当前空白会话提前(`pinCurrentBlank`) → 滤掉归档(`archivedFilter: 'default'`) → 空白 / 置顶 / 其余分段(`sectionMembers`)，与左侧栏那三个筛选条件的显示结果逐条对应。归档 / 置顶集合读 Workspace 控制器快照的 `archivedSessionIds` / `pinnedSessionIds`(缺席按空集) |
| 工作区的打开动作 | 确认时先取该工作区顺序第一的会话（`firstSessionsByWorkspace`：按 `sessionIds` 归属筛会话候选的第一条），有就 `uiWorkspace.openSession(sessionId)`；没有（空工作区 / 只有归档或 subagent 会话）才退回 `uiWorkspace.startSession(workspaceId)`。`openSession` 缺席时只告警、不新建 |
| 会话的打开动作 | `uiWorkspace.openSession(sessionId)` —— 与点击左侧栏那一行同一个动词；该动词缺席时只告警、不打开浮层（开一个按 Enter 什么都不做的列表更让人困惑） |
| 浮层 | 两张浮层都注册进 `shell.overlay`(加法式列表槽，工作区 `order: 60` / 会话 `order: 61`)，等 ui-layout 声明该槽后再注册；同一个 `PaletteOverlay` 组件 + 各自一份 `PaletteView` 文案(标题、计数单位、空态、底栏提示)，浮层层 click-through，遮罩与面板吃指针事件（面板因此可点、可滚），面板自己拿焦点 |
| 槽位契约 | 注册的第二个参数必须是**组件本体**(`PaletteOverlay`)，业务 props 只由 `options.inject: () => ({ store, view, t })` 交出来 —— 渲染器对条目做的是 `jsx(entry.component, props)`；`slots.inject` / `slots.register` 还必须以**槽位服务对象本身**为接收者调用(上游用 `this.ctx`，Cordis 服务代理据此把 effect 记到本插件这个 scope 上)，自己 `bind` 到别处会让上游连 `this.ctx` 都读不到 |
| 浮层内的按键 | 本插件在 `document` 捕获阶段接管 `Esc` / `Enter` / `↑` / `↓`（页内循环）与 `←` / `→`（翻一整页并保留页内位置）（只在浮层开着时），所以先于页面上任何本地控件看到按键，并 `preventDefault` + `stopPropagation`；带修饰键的 `←`/`→`（`Ctrl+←`、`⌘←` 这类有主的键）一律放行 |
| 指针 | 浮层根节点 `pointer-events: none`（整层 click-through），只有遮罩与**面板**是 `auto`：面板因此能接点击，每一行是 `<button type="button" onClick>`，点击走 `activate`（先把选中行定到它、再关浮层、最后执行动作，与 `Enter` 同一条路）。遮罩照旧吃指针但不绑定关闭 |
| 滚轮 | `installPaletteWheel` 挂在**浮层根节点**上（`passive: false`）：指针落在面板或遮罩留白都归浮层，避免滚到背后正文上；每次都 `preventDefault()`（模态）。`wheelPixels` 先把像素 / 行 / 页三种 `deltaMode` 折成像素，`wheelStep` **只取方向**（非零即 ±1，不按幅度折算、也不攒余量），所以每一格滚轮固定算一个翻页方向。最后调 `store.turn(direction)` 翻一整页并保留页内相对位置。`ctrlKey` 的捏合手势放行。监听随 `open` 装上、关掉即撤 |
| 分页状态 | 候选在 store 里是**全量**（两个投影函数都不截断），状态只多一个 `offset`（当前页第一行的下标，始终是 `PAGE_SIZE` 的整数倍）；`pageCount` / `pageOffset` / `maxOffset` / `clampOffset` / `windowSlice` 几个纯函数管页数、页首对齐与切片，渲染只取 `windowSlice` 那一段（末页自然只剩余数，不回填凑满）。`move(±1)` 用 `stepIndex` 只在当前页内首尾循环；`turn(±1)` 翻页并把选中行放到目标页的同一页内位置，目标页不足时夹到末项，首页 / 末页停住。`open`、`select`、`sync` 都把页首对齐到选中下标所在页；没有逐行滑窗口的接口 |
| 样式 | 插件自己的 `<style>`（随 fiber 卸载移除），只用主题令牌 `--dsw-*` / `--dsh-*`，不再带字面色回退；类名全部带插件前缀，亮/暗主题自动跟随 |
| 文案 | Client locale（`src/locales.ts` 的 zh / en）：标题、空态、底栏、角标、相对时间与固定行名称都按命名空间取；`workspaceView(t)` / `sessionView(t)` 现算视图文案，`sessionTextsOf(t)` 给候选角标与相对时间，locale 服务缺席时退回简体中文 |
| 组件 | `src/overlay.tsx` 的 `PaletteOverlay`（JSX，自动运行时）；`src/keys.ts` 管六键与滚轮，`src/views.ts` 管文案与 DOM 标记，`src/style.ts` 管样式表，`src/client.ts` 只做装配 |
| 浮层高度 | 两张浮层共用的面板固定 `594px` 高（`height: 594px; max-height: 100%`）：头部 48px 与底栏 40px 不可伸缩，余下 506px 全部给列表；正好是 10 个 48px 候选行、9 个 2px 间距与 8px 列表底边距。每个候选行 `flex: none`，标签 / 副标题 / 索引 / Enter 提示都用显式像素行高，字体回退或中英文差异不能把行撑高；少于 10 项或空态只占满剩余区域、不改变面板高度。短视口由 `max-height` 把面板收住、列表内部滚动，选中行靠 `scrollIntoView({ block: 'nearest' })` 跟随（打开时与每次选中行变化后都补一次）；不再有按视口高度压缩间距和行高的媒体查询 |
| 依赖 | `inject: ['slots', 'shortcuts']` —— 只等这两个，所以两组键与两张浮层从启动起就在；`workspaces` / `sessions` 用**等待子 fiber**(`scope.inject`)接上：服务到位才跑、换实现时先卸载再重跑，缺席就只是空候选（不告警，那不是故障）；`uiWorkspace` 缺席则固定行照旧在、按键不做动作 |

宿主半部是空实现(没有 `dsh.client` 之外的东西需要宿主做)，所以**改客户端代码必须重建 `lib/client.js`**。重建后宿主按产物 stat 轮询发布新的 revision，已打开的页面自动替换本插件（状态重置），不需要刷新或重启；详见[插件挂载、卸载与生效](plugin-mounting.md)。

-----

## 验证

验证分构建期的契约校验与运行期的测试两层。

```bash
cd dsh-workspace-session-switcher
pnpm typecheck                 # tsc --noEmit
pnpm check:css                 # 上游槽位 / 主题令牌契约校验(--dsh-root / $DSH_ROOT 可指定 DSH 根)
node test/run-all.mjs          # 六个测试文件(spawn 被沙箱拒时逐个跑,见下)
```

`pnpm check:css`（即 `node ../scripts/check-css.mjs`，不挂在 `pnpm build` 上）逐条校验浮层注册进的 `shell.overlay` 槽、
注入样式消费的 `--dsw-*` / `--dsh-*` 令牌，清单在 [`css-contract.json`](../dsh-workspace-session-switcher/css-contract.json)：
上游改名 / 删 token 时**校验即失败**，不会让浮层静默不显示或掉到兜底色。

| 测试文件 | 覆盖 |
| --- | --- |
| `test/palette.test.mjs` | 纯状态：候选投影（全量、顺序照抄、当前标记）、下标收敛、**页内首尾循环（不跨页）**、**分页（页数 / 页首 / 最大页首 / 页首对齐 / 末页切片）**、**store 分页（`turn` 保留页内位置、目标页不足时夹到末项并沿用新位置、`↑`/`↓` 页内循环、首尾页停住、打开与同步对齐所在页、不足两页不动）**、store 写入与批量通知 |
| `test/sessions.test.mjs` | 会话候选投影：**单列表成员**（subagent 排除、空白只留当前）、**最近更新排序**（同刻按 id、不改入参）、**当前空白会话提前**、**分段渲染**（空白 → 置顶 → 其余，归档的置顶不算置顶）、**端到端投影 = 左侧栏「单列表 + 最近更新 + 隐藏已归档」**、**每个工作区顺序第一的会话**（工作区浮层确认的目标；空白/置顶/归档/subagent 与重复归属的口径）、显示标题与工作区标签（cwd 末段回退）、相对时间、初始选中行与空输入 |
| `test/keys.test.mjs` | 按键解码：**六个键**（`Esc`/`Enter`/`↑`/`↓`/`←`/`→`）归浮层，带修饰键/组合中/已消费/长按确认都放行；**两组键**的平台键帽与识别（macOS 认 `⌘⌥M` / `⌘⌥I` 且不认 `Ctrl+Alt+…`，Windows/Linux 反之；`M` 与 `I` 两组互不串台） |
| `test/overlay.test.mjs` | 浮层渲染（真 React）：**指针与滚轮（面板吃指针、行是 `onClick` 按钮、`wheelStep` 只看方向 —— 1px 与 300px 都只算一个方向、行/页模式同样、捏合放行、卸载撤监听）**、候选行、第二行、`aria-*`、「当前」角标、`installPaletteKeys` 的接管范围、**分页渲染（每页 10 行、全局序号、`显示 1–10` / `显示 11–20` / `显示 21–25` 文案、末页 21–23、翻页保留页内位置并在目标页不足时夹到末项、首尾页停住、装得下时报总数且无翻页提示）**、**高度策略（594px 固定面板、48px 不可压缩候选行、显式像素行高、列表与空态占满剩余空间、短视口保留滚动、无压缩媒体查询、顶部内边距仍让开标题栏）**、**选中行滚进可见区（按选中行的 DOM id 查找、`block: 'nearest'`、找不到时静默）**、**会话浮层用同一组件换一份文案与候选（根标记 / 标题 / 计数单位 / 底栏提示 / 角标 / 独立行 id 前缀 / 空态）**、**两张浮层各挂一份按键监听、只认自己那个 store** |
| `test/install.test.mjs` | 装配：**两条固定行**注册(`macOS` 落成 `⌘⌥M` / `⌘⌥I`、`Windows` 落成 `Ctrl+Alt+M` / `Ctrl+Alt+I`)、**两张浮层**注册进 `shell.overlay`、候选跟随快照、**按键到 `openSession`（工作区顺序第一的会话）与空工作区退回 `startSession` 的端到端**、**命中时消费这次按键（别的组合键、已消费输入、固定行被挤掉时都不消费）**、上游缺席时的降级、**工作区/会话服务晚到后补上读数**、**终端内的捕获拦截(各平台只认自己那一组、非 `.xterm` 目标/别的键/长按/组字/固定行被挤掉都放行不吞、没有 `window` 时静默、卸载后监听撤掉)**、**←/→ 端到端翻页(第 2 页、末页只余下的项、末页停住、回退整页)**、**`↑`/`↓` 端到端页内循环(第 10 项与第 1 项互绕、小末页内循环、不跨页)**、**翻页保留页内位置**、**会话浮层端到端(`Ctrl+Alt+I` 打开、顺序=空白→置顶→最近更新、subagent 与归档不在候选、`Enter` 走 `openSession`、归档集合变化立刻生效、当前会话换了之后初始选中行跟着走、两张浮层互斥)**、**会话浮层的翻页与第 11 行命中**、**macOS 的 `⌘⌥I` 与死键补偿(`composing` 的读数让位、`Dead` 那一按被认领并吞掉、卸载撤掉监听)**、卸载清理 |
| `test/artifact-client.test.mjs` | 产物：`lib/client.js` 的模块 id / 插件名 / `inject`、只向模块表要 `react`、**两条固定行 + 两张浮层**、装配后端到端可用、命中时同样消费按键、**产物里的固定分页与翻页位置保留（漏掉分页逻辑的产物会退回旧连续窗口）**、**终端内的 ⌘⌥M 在产物里同样开浮层并吞掉事件**、**产物里的会话浮层候选顺序与 `Enter → openSession`**、**产物里的 macOS 死键补偿** |

`test/run-all.mjs` 用 `spawnSync` 逐个跑；受限沙箱里 spawn 会被拒（EPERM），此时直接：

```bash
node test/palette.test.mjs && node test/sessions.test.mjs && node test/keys.test.mjs \
  && node test/overlay.test.mjs && node test/install.test.mjs && node test/artifact-client.test.mjs
```

-----

## 边界

以下限制来自设计取舍或上游事实，不是缺陷。

- **默认绑定按平台落成**：两条固定行声明的是逻辑组合 `primary+alt+M` / `primary+alt+I`，注册表按设备平台规范化成生效的物理绑定 —— macOS 上是 `⌘⌥M` / `⌘⌥I`，Windows 与 Linux 上是 `Ctrl+Alt+M` / `Ctrl+Alt+I`。「两个修饰键 + 普通键」在 `web:windows` / `web:macos` 档案下合法；固定行又不走可配置命令的 Web 允许表(`isWebBindingAllowed`)，`registerFixed` 只做键码规范化与校验，所以 Linux 上同样注册成功。按键与其它命令的冲突由快捷键服务按固定行规则裁决（固定行先拿到这一按），快捷键目录里能看到这一行。
- **组合键归插件所有，不会落到平台那一层**：固定行命中时插件自己 `consume()`(`preventDefault`)，所以 `⌘⌥M` 只开浮层 —— 不会连带触发平台/浏览器自己的同名快捷键(典型就是 macOS 上 `⌘M` 的最小化窗口)；`uiWorkspace` 缺席、浮层开不了的时候也照样消费，否则这一按照样会被平台拿走（终端内的捕获路径同理：先吞再开，开不出来也不把这一按还给平台）。反过来，别的组合键(含 `⌘M` 本身)一律不消费，系统与浏览器的快捷键照旧生效。
- **不做搜索过滤、不做拖拽排序、不切换工作区归属**：工作区浮层只负责「选一个工作区，打开它顺序第一的会话（没有会话才新建）」，会话浮层只负责「选一个会话，打开它」——不改标题、不归档、不置顶。
- **会话浮层只覆盖那一个筛选组合，工作区浮层的「顺序第一」也取自它**：顺序按「单列表 + 最近更新 + 隐藏已归档」投影，**不跟随**左侧栏当前的视图选项 —— 用户在左侧栏切到「按工作区树 / 手动排序 / 显示已归档」时，浮层仍是这一套顺序，工作区浮层按 `Enter` 打开的也是这一套里的第一条。理由是这个组合是默认视图，也是「排好序的一次性列表」最有用的一种；跟随视图选项意味着浮层要复制上游整套视图状态（含浏览器本地持久化的手工排序），那是另一个插件的体量。
- **会话浮层不折叠**：会话行在左侧栏受「每分组 5 行 + 展开更多」的水位线限制，浮层不受限 —— 它列出全部可见会话，靠滚轮 / `←` / `→` 翻页浏览。
- **每页 10 行、不做虚拟滚动**：一页只渲染该页最多 10 行（`windowSlice` 切当前页），不是把几十行塞进一个滚动列表；候选再多也是翻页，没有跳页输入。末页只显示余下的项，不为凑满 10 行而回退起点。
- **滚轮按页翻，一格一页**：滚轮改变的是「看到哪一页」——第 1 页滚一格到第 2 页（11–20），不会逐行移动窗口，也不会因为一格 120px 就跳两三页；反过来，一格只报 1~5px 的设备（部分鼠标的平滑滚动）同样算一个方向，不会「滚了没反应」。到首页 / 末页停住、不环状回头。
- **滚轮保留选中行的页内相对位置**：翻到目标页时，与 `←` / `→` 一样选中同页内位置的那一项；目标页不足时夹到末项，下一条 `Enter` 就落在翻页后的选中行。`↑` / `↓` 与点击仍只在当前页内改选中行。
- **滚轮归浮层，不漏到背后**：浮层是模态的，指针在面板或遮罩留白上都一样 —— 滚轮一律被浮层吃下，哪怕已经翻到头，也不会把背后的正文滚走。触控板捏合（Chrome 报成 `ctrlKey + wheel`）是浏览器缩放手势，原样放行。
- **矮窗口里列表仍可能内部滚动**：面板设计高度为 594px；视口可用高度低于它时，`max-height: 100%` 把面板收住，列表内部滚动兜底；翻页或移动后的选中行会自动滚进可见区，第 10 行仍然可达。
- **点浮层外面不关闭**：遮罩(`.dsh-workspace-quick-switch-backdrop`)吃指针事件，但没有绑定关闭动作，所以只有 `Esc` 能关；点击某一行反而等同确认。
- **鼠标划过不改选中行**：悬停只给高亮，`Enter` 永远落在键盘/点击选中的那一行；点击某一行直接就是 `Enter` 的效果。
