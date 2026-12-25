# dsh-performance-context-usage

在输入框下方同时提供三项界面行为：在**性能统计按钮**上追加会话平均首 token 时长（TTFT）、
把**上下文占用读数**从百分比改成 Token 数，以及把**「设置 → 通用设置 → 性能与用量」锁定为
「详细」且不可更改**。TTFT 与上下文控件都挂在 `conversation.composer.dock` 槽（遮蔽上游
`activity` 条目、注册 `dsh-context-meter-tokens` 条目）；设置锁由宿主持续把
`ui-chat.performanceUsage` 写回 `detailed`，浏览器半部禁用对应的设置行。上游产物一行未改，
不写备份，没有配置项。

```text
输入框下方
  [圆环] 300K/500K   [12 轮 34 步 · 2.3秒 · 45.0 tok/s]   [用量]

设置 → 通用设置
  性能与用量   [详细 ▾]   ← 禁用，不能改成「简洁」
```

原来的 `dsh-context-meter-tokens` 已合并到这里并退役为兼容空壳，见
[dsh-context-meter-tokens.md](dsh-context-meter-tokens.md)。

-----

## 它改的是什么

| 位置 | 上游现状 | 本插件 |
|---|---|---|
| 性能统计按钮第一段 | `t("stats.counts", { turns, steps })` → `12 轮 34 步` | 后面追加 ` · 2.3秒`（只追加裸时长，不带标签） |
| 性能统计按钮第二段 | `t("message.tokensPerSecond", { tps })` → `45.0 tok/s` | 不变；两段之间的 `·` 是上游 `reading()` 的样式化分隔符 |
| 「会话统计」气泡 | 标题为 `12 轮 34 步`；正文有 `首 token 平均（TTFT） 2.3秒` 行 | 正文、位置、关闭方式不变；标题值复用 `stats.counts`，因此也带时长 |
| 输入框下方上下文占用读数 | `45%` | `300K/500K`（`formatTokens(usedTokens)/formatTokens(contextWindow)`） |
| 上下文圆环 / 悬停提示 | 圆环 + `上下文已用 45%` | 圆环保留；提示与 `aria-label` 变成 `上下文已用 300K/500K`（沿用 `context.aria` 模板） |
| 点开后的上下文面板 | 标题百分比 + 右侧 `~300K / 500K` + 三行明细 | 结构不变：标题仍百分比，右侧仍精确 Token 数，明细与分段条同款 |
| 设置页「性能与用量」 | 1 个菜单按钮（简洁 / 详细，默认详细） | 按钮禁用并灰掉，菜单不能再打开；宿主持续回写 `performanceUsage = detailed` |

上游 `@deepseek-ai/dsh-client-ui-chat` 的 `ActivityPill` 只在 `useProjection("sessionStats")`
存在且 `steps > 0` 时渲染；`sessionStats` 的 `ttftMs / ttftSteps` 也是 TTFT 的唯一来源。
0.4.0 的 Chat 窗口节点不带 `stepStartTime` / `firstTokenTime`（`AssistantChatData.finalNode`
是 `Omit<AssistantMessageNode, "timing">`，每步 timing 由 trajectory 承担），所以没有从聊天
节点折叠 TTFT 的兜底路径。`ui-chat` 的 `performanceUsage` 取值为 `'compact' | 'detailed'`，
默认 `'detailed'`；`performance-usage` 行以 `order: 30` 注册在
`settings.general.group.display.item` 槽里。

-----

## 怎么做到的

1. **TTFT 遮蔽**：`ctx.slots.inject("conversation.composer.dock", …)` 等槽声明，扫账本找到
   `options.id === "activity"` 且 `component` 不是包装层的条目，按相同 `id` / `order` /
   `locale` 抄下 `inject`，以 `priority - 1` 注册遮蔽项（`src/shadow.ts`）。包装层
   `withTTFTDuration` 把 props 原样透传给 `ActivityPill`，只覆盖 `t` 这一个座位：
   `stats.counts` 的结果后追加 ` · 2.3秒`，其它 key（含输出速度）原样转发（`src/ttft.ts`）。
   `averageTTFT` 只读 `sessionStats` projection：投影存在、数值有限且 `ttftSteps > 0` 时返回
   `max(0, ttftMs) / ttftSteps`，其余情况返回 null、`t` 原样透传。时长格式与上游
   `formatDuration` 逐字一致（`duration.compactSeconds` / `duration.compactMinutes`）。
2. **上下文 Token 控件**：同槽注册 `id: "dsh-context-meter-tokens"`、`order: 10`、
   `locale: "conversation"` 的条目（`src/registration.ts`）。组件 `ContextMeter` 读
   `contextPressure` / `contextBreakdown`（标准 `useProjection`），按上游口径算 `percent`、
   已用 / 总量（`src/logic.ts`）；`src/context-meter.tsx` 复刻上游圆环、读数、悬停提示与点击
   面板（`src/panel.ts`），类名带 `dsh-context-meter-tokens__` 前缀，面板与提示经
   `useDocumentPortal()` 挂到文档并用 CSS anchor 定位。文案与单位复用 `conversation` 字典的
   `context.*` 与 `number.thousand` / `number.million`。
3. **隐藏上游 `ContextMeter`**：随 dock 槽生命周期安装一条
   `<style data-plugin="dsh-performance-context-usage">`（`src/styles.ts`）。隐藏规则要求
   `[data-composer-dock]` 里已出现本插件根节点 `[data-dsh-context-meter-tokens]`，
   按 `span[class$="_root"]:not([data-dsh-context-meter-tokens])` 加一条结构后备
   （`button[aria-haspopup="dialog"] svg circle`）隐藏上游；本插件异常不渲染时上游读数仍可见。
4. **设置行锁**：宿主 `index.ts` → `settings-lock.ts` 持续回写
   `ui-chat.performanceUsage = 'detailed'`；浏览器 `src/settings-lock-ui.ts` 在设置页禁用
   `performance-usage` 行的选项菜单按钮（不隐藏行）。结构与边界见下一节。
5. **生命周期**：dock 槽声明后同时注册遮蔽项与上下文条目；源条目换对象时先撤回再重建，源条目
   消失时撤回；槽撤下 / 插件卸载时撤销注册与样式；`ctx.effect` 清理设置行锁（断开
   MutationObserver、清定时器、移除捕获监听与样式、恢复仍连接的按钮）。从未找到过
   `activity` 时，约 1 秒自检窗口后告警一次（`[dsh-performance-context-usage] 未找到 …#activity`），UI 保持
   上游原样。

-----

## 性能与用量锁定（`detailed`）

设置页「性能与用量」固定为「详细」：用户不能改成「简洁」，其它标签页、配置重载或 API 改成
`compact` 也会被宿主写回 `detailed`。

### 宿主：字段级 merge 回写

`index.ts` 的 `apply(ctx)` 调用 `installSettingsLock(ctx)`（`settings-lock.ts`）：

- **触发**：初始检查延迟到当前任务之后（`setTimeout(..., 0)`，等 Loader 稳定）；之后监听
  `settings/document-updated`，只处理 `ns === 'ui-chat'`。事件到达时重置本次触发的重试预算与
  告警状态，再以 **25ms**（`EVENT_DEBOUNCE_MS`）去抖合并；写入与写后验证期间到达的事件视为
  本次写入的自触发并忽略。
- **检查**：`settings.describe()` 找 `ui-chat` 描述符；`performanceUsage` 缺失、非法或不等于
  `detailed`（`needsForcedWrite`）才写。描述符暂时不存在时静默等待后续事件。
- **写入**：`settings.update('ui-chat', { performanceUsage: 'detailed' }, descriptor.revision)`。
  `settings.update` 是字段级 merge，只提交 `performanceUsage`，保留 `linkOpening` 及
  `dsh-turn-process-display-control` 的 `transcriptView` / `collapseTiming` / `foldedReplies` 等其它字段。
  同一时间只有一个在途检查 / 写，期间到达的请求合并成一次补跑。
- **冲突重试**：`SETTINGS_CONFLICT`（或消息含 revision / stale / conflict / 过期）时重新
  `describe()` 取最新 revision 再试；每次触发最多重试 **3 次**（`MAX_RETRIES`，不含首次写入），
  按 **50ms**（`RETRY_BACKOFF_MS`）退避；预算耗尽后告警一次并停止，等下一次事件。
- **写后验证**：写入后重新 `describe()`；若读到的 `performanceUsage` 仍不是 `detailed` 且与写入
  前相同，只告警一次并记下该 revision，避免「写入 → document-updated → 再写」的自激循环；
  若写入期间该字段被其它入口改成另一个非法值，则在预算内按新 revision 重试。
- **卸载**：取消定时器、解绑事件、置 disposed 后不再写；不恢复旧值。
- 没有 `settings` 服务时 `ctx.inject` 不回调，宿主不写；浏览器半部仍会禁用设置行按钮，但
  其它标签页 / API 的改动不会被写回。

### 浏览器：按结构定位并禁用设置行

`src/settings-lock-ui.ts` 不依赖本地化文案或 CSS Module 哈希类名：

- 设置显示分组槽容器：`[data-slot="settings.general.group.display.item"]`；
- 槽的直接 `[data-slot-item]` 子项里，`data-plugin="@deepseek-ai/dsh-client-ui-chat"`（loader
  条目名 = 包名，由渲染器写到每个列表槽项上）的是上游 `ui-chat` 的两行：
  - `transcript-view`：**3 个** `button[aria-haspopup="menu"]`，留给
    `dsh-turn-process-display-control` 的锁，本插件不碰；
  - `performance-usage`：**恰好 1 个** `button[aria-haspopup="menu"]` —— 本插件要锁的行。
- 其它包的行 `data-plugin` 不同（`permission` / `action-cards` / `developer-tools` 等），
  `link-opening` 在 `settings.general.group.interaction.item` 槽，都不命中。一个 display 槽里
  若出现多行 ui-chat 单按钮项，视为结构歧义并跳过该槽，避免误锁。
- 命中后：若菜单已打开（`aria-expanded="true"`）先点一次收起，再设 `disabled`
  （property + attribute）与 `data-dsh-stats-ttft-settings-locked` 标记；注入小样式
  （`cursor: default; opacity: 0.55`）。
- `document` 捕获阶段的 click 监听作为 React 重渲染间隙的兜底（只拦截命中行的按钮及内部子
  节点，其它行放行）；`MutationObserver` 观察整棵文档，按 **16ms**（`SYNC_DELAY_MS`）合并后
  重跑同步（设置页打开 / 重渲染 / 多视图）。
- 卸载时断开观察、清定时器、移除监听与样式；对仍连接的已标记按钮移除 `disabled` 与标记
  （已断开的节点不触碰）。

### 与 `dsh-turn-process-display-control` 并存

两把锁作用在同一个 `ui-chat` 命名空间，但字段不相交：本插件只写 `performanceUsage`，
`dsh-turn-process-display-control` 只写 `transcriptView` / `collapseTiming` / `foldedReplies`。
`settings.update` 的 merge 语义保留双方的字段；同一 revision 上的并发写由 `SETTINGS_CONFLICT`
重试收敛（冲突方重新 `describe()` 后用新 revision 只提交自己的字段）。设置页上本插件只锁
ui-chat 的 1 按钮行，`transcript-view` 的 3 按钮行仍由对方的锁禁用；本插件不 import、不修改
`dsh-turn-process-display-control`。该插件的设置锁细节见
[dsh-turn-process-display-control.md](dsh-turn-process-display-control.md)。

### 怎么确认锁生效

- 打开「设置 → 通用设置」：「性能与用量」的下拉按钮变灰不可点，点击不弹菜单；
- 在另一标签页或通过配置重载把 `ui-chat.performanceUsage` 改成 `compact`，宿主收到
  `settings/document-updated` 后会写回 `detailed`；
- DevTools：

```js
// 设置页里带本插件锁定标记的按钮（应只有 performance-usage 那一行）
[...document.querySelectorAll('[data-dsh-stats-ttft-settings-locked]')]
  .map(el => el.textContent?.trim())
```

- 自动化：`test/settings-lock.test.mjs`（宿主回写 / 冲突 / 去抖 / dispose / 与三字段锁并存）与
  `test/settings-lock-ui.test.mjs`（只锁 performance-usage、click 边界、菜单收起、重渲染、
  歧义跳过、卸载恢复、不误伤三按钮锁）。

-----

## 上游契约与校验

清单在 [`contract.json`](../dsh-performance-context-usage/contract.json)（49 条）：原 `dsh-performance-context-usage`
16 条 + 原 `dsh-context-meter-tokens` 19 条（其中 `dock-slot` / `dock-render` 两条与前者重复，
合并为一条）去重后 33 条，再加 16 条设置锁定锚点。逐条对 DSH 安装产物做静态校验：

```bash
pnpm --filter dsh-performance-context-usage check:css
```

覆盖：

- **TTFT**：`conversation.composer.dock` 槽与 `renderSlot` 出口、`activity` 注册 id/order、
  同 id 遮蔽规则与渲染期读取条目 `component`、`stats.counts` 键与调用、`reading(counts, speed)`、
  两个时长单位与上游取整规则、`sessionStats` 的 `ttftMs` / `ttftSteps`、`useProjection`
  标准 prop、`ActivityPill` 仅在 `sessionStats` 存在且 `steps > 0` 时渲染。
- **上下文占用**：`data-composer-dock` 标记、上游 `ContextMeter` 根类名 / `trigger` /
  `aria-haspopup="dialog"` / 圆环 `svg circle`、`context.*` 字典键、共享字典
  `number.thousand` / `number.million`、`formatTokens` 取整、`contextOccupancy` 的
  `projectedTokens ?? pressureTokens`、`contextPressure` / `contextBreakdown` 投影键与
  `useDocumentPortal` 标准 prop。
- **设置锁定**：`ui-chat` 命名空间（`CHAT_SETTINGS_NAMESPACE`）、`PERFORMANCE_USAGE_MODES`
  两个取值与 `DEFAULT_PERFORMANCE_USAGE = detailed`、`ChatSettingsFields.performanceUsage`
  的 schema / default、`performance-usage` 行注册（id / order 30）、`PreferenceRow` 与它的
  `button[aria-haspopup="menu"]`、`settings.general.group.display.item` 槽渲染、列表槽项的
  `data-slot-item` 与 `data-plugin` 标记、`ui-chat` 模块 id 与渲染器 `data-plugin` 取 loader
  条目名（包名）的规则、`settings/document-updated` 事件、`settings.update(ns, patch,
  expectedRevision)` 签名、`mergeLayers(current, input)` 合并语义与 `SETTINGS_CONFLICT`。

任一条改名或改走别的路径时 `check:css` 显式失败：TTFT / 上下文读数会静默消失或格式分叉，
或设置锁失效 / 误伤。运行时若隐藏规则落空，可能同时出现两个上下文读数；文档与测试都以此
为前提。

-----

## 验证

```bash
pnpm --filter dsh-performance-context-usage typecheck
pnpm --filter dsh-performance-context-usage build      # 生成测试读取的 lib/client.js
pnpm --filter dsh-performance-context-usage test
pnpm --filter dsh-performance-context-usage check      # node --check 产物与宿主入口
pnpm --filter dsh-performance-context-usage check:css
```

自动化覆盖（7 个测试文件）：

- `test/ttft.test.mjs`：`averageTTFT` 的平均值、投影缺席 / `ttftSteps === 0` / 非有限值 / 负值；
  `formatDuration` 的秒级与分钟级取整；`withDuration` 只改写 `stats.counts` 且只追加纯时长。
- `test/shadow.test.mjs`：遮蔽账本状态机（安装 / 保持 / 替换 / 撤回 / 嵌套对账）与注册选项。
- `test/logic.test.mjs`：上下文占用口径、Token 格式化、读数拼接、标题拆分与面板分段。
- `test/panel.test.mjs`：面板服务端渲染的百分比标题、精确 Token 数字与三行明细。
- `test/settings-lock.test.mjs`：宿主回写（只 merge `performanceUsage`、保留其它字段、带
  revision）、`document-updated`、冲突重试与上限、去抖、写后未生效不自激、dispose，以及与
  turn-process-control 三字段锁的并存收敛。
- `test/settings-lock-ui.test.mjs`：只锁 ui-chat 单菜单按钮的 `performance-usage` 行；不误伤
  transcript-view 三按钮 / permission / action-cards / developer-tools / link-opening；
  click 捕获边界、菜单先收起、重渲染重标记、多视图、歧义跳过、缺 DOM API 降级与卸载恢复。
- `test/artifact-client.test.mjs`：加载单一 `lib/client.js`，验证遮蔽注册、上下文条目与样式、
  设置行锁同时装配；渲染 TTFT 按钮读数与上下文 `300K/500K`；源项消失撤回、卸载清理。

手工 / DevTools：

```js
// 性能按钮读数里有没有裸时长（形如 2.3秒 / 2分5秒）
document.querySelector('[data-composer-stat="activity"]')?.textContent

// 上下文读数与可访问名称
const meter = document.querySelector('[data-dsh-context-meter-tokens] button')
meter?.textContent
meter?.getAttribute('aria-label')

// 确认同时只有一个可见的上下文 meter（上游那一个应被隐藏）
[...document.querySelectorAll('[data-composer-dock] > span')]
  .filter(el => getComputedStyle(el).display !== 'none')
  .map(el => el.textContent)
```

- 第一条返回没有时长 → 先在 Console 找 `[dsh-performance-context-usage]` 的告警：「遮蔽 activity 失败」是注册
  被拒，「未找到 …#activity」是上游条目始终没出现；再跑 `check:css` 对照 `contract.json` 核对
  上游锚点。刚重启过 Host、页面还没收到更新时，刷新一次兜底。
- 第一条有时长、但点开气泡后读数是 `0秒` 或缺失 → 看 TTFT 样本是否存在（`ttftSteps > 0`）；
  没有记录到首 token 的步骤不会让按钮显示 0。
- 输入框下方没有 `300K/500K` 或出现两个上下文读数 → 看 `[data-dsh-context-meter-tokens]` 是否
  渲染、`[data-composer-dock]:has(...)` 的隐藏规则是否命中；`check:css` 的上游结构锚点给出提示。

-----

## 作用域与不受影响的部分

| | 结果 |
|---|---|
| 详细模式的性能按钮 | 第一段后追加裸时长（如 `12 轮 34 步 · 2.3秒 · 45.0 tok/s`） |
| 窄宽度被省略时的悬停提示 | 完整读数同样包含该时长 |
| 点击性能按钮 / `aria-label` | 时长进入可访问名称；点击照旧打开「会话统计」 |
| 会话统计气泡 | 正文行、位置、Escape 与外点关闭都不变；标题值同样带上该时长 |
| 输入框下方的上下文占用 | 圆环 + `300K/500K`；点击打开原有的百分比标题 + 精确数字面板 |
| 上游 `ContextMeter` | 仍在 DOM 中但被隐藏（不产生可见副作用）；本插件不渲染时它仍可见 |
| 「性能与用量」设置行 | 行仍显示，仅选项按钮禁用；不能改成「简洁」 |
| `transcript-view` 三按钮锁 | 由 `dsh-turn-process-display-control` 管理，本插件不碰 |
| 简洁模式 | 设置被锁为详细，正常路径不可达；若绕过宿主锁（例如没有 settings 服务），上游简洁模式渲染不受本插件影响 |
| 用量按钮（`usage`） | 不受影响：只遮蔽 `activity` 那一格 |
| 其它插件 / 上游产物 | 一行未改；移除本插件后回到原读数，设置行恢复可编辑 |

-----

## 已知边界

- **按钮上没有标签**：只显示 `2.3秒` 这样的裸时长；平均值的语义由气泡正文的 TTFT 行提供。
  这是刻意的显示取舍，不是漏写。
- **气泡标题会重复**：上游把同一段 `stats.counts` 同时用作按钮第一段和气泡标题值，因此气泡标题
  也会显示时长；正文的 TTFT 行保持原样。
- **全会话平均**：显示的是 `ttftMs / ttftSteps`，不是最近一轮，也不是逐轮值。
- **没有样本就不追加**：`ttftSteps === 0` 或 `sessionStats` 投影缺席时不追加时长、不显示
  `0秒`；上游此时也不渲染 `ActivityPill`。窗口节点没有 `stepStartTime` / `firstTokenTime`，
  没有窗口折叠的兜底。有样本但平均为 0 时仍显示 `0秒`。
- **分隔符样式**：追加的中间分隔是纯文本 ` · `，与上游 `.sep` 的颜色/间距略有差异；本插件不向
  DOM 注入节点。
- **上游改名**：`stats.counts`、两个时长单位、`activity` 注册、投影字段、标准 props 等任一变化时，
  `check:css` 在构建后显式失败；运行时找不到注册只告警一次，读数保持原样。
- **隐藏规则依赖上游 DOM 结构**：上游 `ContextMeter` 根节点是 `span` 且 CSS Module 类名以
  `_root` 结尾，按钮是 `span` 的直接子元素并带圆环 `svg circle`。升级改掉这些结构时隐藏规则
  可能落空（两个读数并存），由 `contract.json` 的校验提前报警。上游 `ContextMeter` 仍会挂载
  并参与渲染，只是被隐藏。
- **语音输入展开时**：`conversation.input.activity` 激活时上游 `InputBar` 会隐藏 `ContextMeter`，
  但 dock 槽照常渲染，本插件条目仍在 dock 显示；这是与上游的一处显示差异。
- **悬停提示为轻量实现**：不加载上游 `Tooltip` 组件，改用插件自己的提示元素与同样文案、
  约 200ms 延迟、`Portal` 到文档；定位拟合比上游 Tooltip 简单，极窄视口下可能贴边。
- **百分比仍出现在圆环与面板标题**：圆环是占用比例的图形表示；点开后的明细面板保留上游的
  「`上下文已用 45%` + `~300K / 500K`」形制。本插件只改输入框下方的显式读数与其提示。
- **读数不带 `~`、不封顶**：输入框下方与提示不加近似符号 `~`，但数值与面板右侧的
  `~300K / 500K` 同源，仍是估算值；已用超过窗口时会显示如 `520K/500K`，而圆环 / 面板标题仍
  封顶在 100%。
- **格式沿用上游**：`formatTokens` 对小于 100 的 K/M 值保留一位小数、大于等于 100 取整；
  单位 K / M 由共享字典决定。与面板右侧数字一致，不另外实现一套取整。
- **布局未做浏览器实测**：读数从约 `45%` 变宽到 `300K/500K`，dock 是不换行的单行 flex；桌面
  宽度下预期只是让可收缩的性能 / 用量胶囊更早省略，但极窄窗口、放大字号或长统计文案下的
  截断 / 溢出尚未实际目测。
- **插件 HMR 会重置局部状态**：本插件自己的组件重载时，已打开的上下文面板会关闭；上游
  `ui-conversation` 模块不再因本插件而重载。
- **设置行锚点依赖 ui-chat 的行结构**：`data-plugin="@deepseek-ai/dsh-client-ui-chat"` 的槽项里
  恰好 1 个菜单按钮的是 `performance-usage`（3 个的是 `transcript-view`）。若上游新增另一行
  同样是 ui-chat 的单个菜单按钮，本插件会跳过该槽（不误锁，但也不再锁住性能与用量）；
  `contract.json` 的 `performance-usage-row` / `preference-row` 等锚点会先行失败提醒。
- **宿主锁依赖 `settings` 服务与 `settings.update` 的 merge 语义**：没有 `settings` 服务时只有
  浏览器禁用，其它标签页 / API 的改动不会被写回；`contract.json` 钉住 `settings.update` /
  `mergeLayers` / `SETTINGS_CONFLICT` 锚点。
- **锁定不恢复旧值**：它不会把 `performanceUsage` 写回用户之前选择的「简洁」；卸载后当前值
  保持 `detailed`（用户可以再手动改）。若外部改动恰在本插件写入成功与写后验证之间发生，
  验证会按「写入未生效」记下该 revision，等下一次 `settings/document-updated` 再试；不会
  自激循环。
- **与 `dsh-turn-process-display-control` 同命名空间**：两把锁只提交各自的字段，靠 merge 与 revision
  冲突重试收敛；若其中一方在冲突预算耗尽后停止，需等下一次设置变更事件再试。本插件不改动
  该插件的代码或其三按钮行。

-----

## 挂载与启用

```bash
pnpm install
pnpm --filter dsh-performance-context-usage build
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-performance-context-usage
```

挂载后不需要重启 `dsh web` 或刷新页面：HMR 重组合后已打开的页面随客户端图加载本插件（页面的
`__DSH_BOOT__` 里能看到 `dsh-performance-context-usage` 条目）。页面若在挂载前就开着且没有收到更新，刷新一次
兜底；只有 DSH 升级后仍停在旧 release 的页面才必须刷新。构建后的静态契约校验：

```bash
pnpm --filter dsh-performance-context-usage check:css
# 或指定 DSH 根
node scripts/check-css.mjs --manifest dsh-performance-context-usage/contract.json --dsh-root /opt/homebrew/lib/node_modules
```

恢复原读数：从 profile 移除本包（在「设置 → 插件」里卸载，或
`dsh plugin --profile web remove dsh-performance-context-usage`）；HMR 会移除插件的行并清理，页面不需要刷新。
此时「性能与用量」设置行恢复可编辑。

### 退役的旧壳 `dsh-context-meter-tokens`

上下文 Token 数功能已合并到本插件；旧包已退役为兼容空壳（保留目录 / `package.json` /
`cordis.patch.yml` 是为了不断开已有 profile 链接，不再注册任何槽位、样式或界面元素）。如果
profile 里仍挂着旧壳，它不影响本插件，但建议在「设置 → 插件」卸载，或：

```bash
dsh plugin --profile web remove dsh-context-meter-tokens
```

卸载旧壳不需要重装或改动 `dsh-performance-context-usage`，也不影响 TTFT、上下文 Token 数与设置锁；页面若
仍显示旧壳的插件条目，刷新一次即可。旧壳说明见
[dsh-context-meter-tokens.md](dsh-context-meter-tokens.md)。本仓库不改 `~/.dsh` 里的 profile；
上述移除由用户在 profile 侧手动完成。

-----

## 进一步探索

- [仓库文档索引](README.md) —— 构建、挂载与全部插件的入口。
- [`dsh-context-meter-tokens.md`](dsh-context-meter-tokens.md) —— 退役空壳说明与手动卸载步骤。
- [`dsh-turn-process-display-control.md`](dsh-turn-process-display-control.md) —— 同一 `ui-chat` 命名空间里的
  三字段设置锁与 `transcript-view` 行；两把锁的并存在本页「性能与用量锁定」里说明。
- [`dsh.client.inject` 完整说明](dsh-client-inject.md) —— 客户端半部的加载顺序与服务注入边界。
- [DSH 插件五种「名字」](plugin-naming.md) —— 包名、patch id/name、导出 name 的分工。
