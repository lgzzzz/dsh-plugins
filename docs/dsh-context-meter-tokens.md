# dsh-context-meter-tokens

把输入框下方的**上下文占用**读数从百分比换成 Token 数：`45%` 变成 `300K/500K`。
纯客户端插件：在 `conversation.composer.dock` 槽里渲染同款的圆环控件与读数，并用一条样式
隐藏上游 `ContextMeter`；不改 DSH 安装产物，也不写备份文件。

```text
输入框下方
  [圆环] 300K/500K        ← 本插件把这里的「45%」换成「已用/总量」

点开后（不变）
  上下文已用 45%   ~300K / 500K
  ▬▬▬▬▬▬▬▬▬▬
  系统提示词  ~20K
  工具定义    ~80K
  对话消息    ~200K
```

-----

## 作用范围与边界

| 位置 | 上游现状 | 本插件 |
|---|---|---|
| 输入框下方读数 | `45%` | `300K/500K`（`formatTokens(usedTokens)/formatTokens(contextWindow)`） |
| 占用圆环 | 按 `percent` 画弧 | 不变（仍是占用比例的图形，不含文字） |
| 悬停提示 / `aria-label` | `上下文已用 45%` | `上下文已用 300K/500K`（沿用 `context.aria` 模板） |
| 点开后的面板标题 | `上下文已用 45%`，右侧 `~300K / 500K` | 不变：标题仍显示百分比，右侧仍显示精确 Token 数，避免重复 |
| 面板里的系统提示词 / 工具定义 / 对话消息明细 | Token 数 | 不变 |
| 数值口径 | `projectedTokens ?? pressureTokens` 与 `contextWindow` | 不变：与面板右侧的 `~300K / 500K` 用同一个 `formatTokens` 与同一对字段 |

边界：只替换输入框下方的上下文占用控件；不新增配置项、不改会话事件与投影。其它界面上的
用量读数（例如「用量」按钮）不受影响。**停用或卸载时撤销自己的注册与样式，上游读数立即恢复。**

-----

## 怎么做到的

上游的 `ContextMeter` 不是槽位条目，而是 `InputBar` 直接渲染在
`conversation.composer.dock` 槽之后的内部组件，因此不能像 `dsh-stats-ttft` 那样按 id 遮蔽
槽位条目。本插件做的是同一类「纯客户端、不改产物」的替换：

1. **注册 dock 条目**：`ctx.slots.inject('conversation.composer.dock', ...)`，槽声明后注册
   `id: 'dsh-context-meter-tokens'`、`order: 10`（排在性能 / 用量两个胶囊之后）、
   `locale: 'conversation'` 的条目（`src/client.tsx`）。
2. **读投影**：条目是 session 作用域，标准 props 带 `useProjection`；组件读
   `contextPressure` 与 `contextBreakdown`，按上游口径算 `percent`、已用 / 总量（`src/logic.ts`）。
3. **渲染同款控件**：`src/context-meter.tsx` 复刻上游 `ContextMeter` 的圆环、读数、悬停提示与
   点击面板（`src/panel.ts`），类名全部换成插件前缀；面板与提示经 `useDocumentPortal()` 挂到
   文档并用 CSS anchor 定位。文案与 Token 单位复用 `conversation` 字典的 `context.*` 与共享
   `number.thousand` / `number.million`。
4. **隐藏上游**：随槽生命周期安装一条 `<style>`（`src/styles.ts`）：
   `[data-composer-dock]:has(> [data-dsh-context-meter-tokens]) > span[class$="_root"]:not([data-dsh-context-meter-tokens])`
   加一条按结构识别的后备规则。隐藏只在本插件根节点已经渲染时生效，且排除自身；本插件异常
   不渲染时上游读数仍可见。
5. **生命周期**：`slots.inject` 的回调同时安装样式、注册条目，并返回撤销两者的清理函数；
   槽撤下或插件卸载时，上游 `ContextMeter` 立刻恢复显示，不重载 `ui-conversation` 模块。
6. **失败收敛**：拿不到 `slots` 时不注册；投影缺分子或容量时组件返回 `null`（与上游一致）。

-----

## 上游契约与校验

清单在 [`contract.json`](../dsh-context-meter-tokens/contract.json)（19 条），逐条对 DSH 安装产物
做静态校验（找不到 DSH 根时跳过）：

```bash
pnpm --filter dsh-context-meter-tokens check:css
```

覆盖：

- `conversation.composer.dock` 槽键、`renderSlot` 出口与 `data-composer-dock` 标记；
- 上游 `ContextMeter` 的根类名 `_root`、`trigger` 类名与圆环按钮结构（隐藏规则的锚点）；
- 会话字典 `context.aria` / `context.used` / `context.system` / `context.tools` / `context.messages`
  与共享字典 `number.thousand` / `number.million`；
- `formatTokens` 取整表达式与 `contextOccupancy` 的 `projectedTokens ?? pressureTokens` 口径；
- `contextPressure` / `contextBreakdown` 投影键与渲染器的 `useDocumentPortal` 标准 props。

任一条改名或改路径时 `check:css` 显式失败；运行时若隐藏规则落空，可能同时出现两个读数，
文档与测试都以此为前提。

-----

## 验证

- 构建与单元：`pnpm --filter dsh-context-meter-tokens build`；`test/logic.test.mjs` 覆盖占用口径、
  Token 格式化、读数拼接、标题拆分与分段；`test/panel.test.mjs` 用服务端渲染覆盖面板的百分比
  标题、精确数字与三行明细；`test/artifact-client.test.mjs` 加载 `lib/client.js`，覆盖注册选项、
  样式安装 / 清理、卸载撤销与控件渲染。
- 手工：启用后看输入框下方读数是否为 `已用/总量` 形式（例如 `300K/500K`）；圆环仍在、悬停提示
  与无障碍名称同步为 Token 数；点一下仍打开原有面板，标题仍显示百分比、右侧仍是 `~已用 / 总量`。
  停用插件后读数回到百分比，页面无需刷新。
- DevTools Console：

```js
// 本插件控件的读数与可访问名称
const meter = document.querySelector('[data-dsh-context-meter-tokens] button')
meter?.textContent
meter?.getAttribute('aria-label')

// 确认同时只有一个可见的 meter（上游那一个应被隐藏）
[...document.querySelectorAll('[data-composer-dock] > span')]
  .filter(el => getComputedStyle(el).display !== 'none')
  .map(el => el.textContent)
```

-----

## 已知边界

- **隐藏规则依赖上游 DOM 结构**：上游 `ContextMeter` 根节点是 `span` 且 CSS Module 类名以
  `_root` 结尾，按钮是 `span` 的直接子元素并带圆环 `svg circle`。升级改掉这些结构时隐藏规则
  可能落空（两个读数并存），由 `contract.json` 的校验提前报警。上游 `ContextMeter` 仍会挂载
  并参与渲染，只是被隐藏；它不产生可见副作用。
- **语音输入展开时**：`conversation.input.activity` 激活时上游 `InputBar` 会隐藏 `ContextMeter`，
  但 dock 槽照常渲染，本插件条目仍在 dock 显示；这是与上游的一处显示差异。
- **悬停提示为轻量实现**：不加载上游 `Tooltip` 组件，改用插件自己的提示元素与同样文案、
  约 200ms 延迟、`Portal` 到文档；定位拟合比上游 Tooltip 简单，极窄视口下可能贴边。
- **百分比仍出现在圆环与面板标题**：圆环是占用比例的图形表示；点开后的明细面板保留上游的
  「`上下文已用 45%` + `~300K / 500K`」形制。本插件只改输入框下方的显式读数与其提示。
- **读数不带 `~`、不封顶**：按要显示的 `300K/500K` 形制，输入框下方与提示不加近似符号 `~`，
  但数值与面板右侧的 `~300K / 500K` 同源，仍是估算值；已用超过窗口时会显示如 `520K/500K`，
  而圆环 / 面板标题仍封顶在 100%。
- **格式沿用上游**：`formatTokens` 对小于 100 的 K/M 值保留一位小数、大于等于 100 取整；
  单位 K / M 由共享字典决定。与面板右侧数字一致，不另外实现一套取整。
- **布局未做浏览器实测**：读数从约 `45%` 变宽到 `300K/500K`，dock 是不换行的单行 flex；桌面
  宽度下预期只是让可收缩的性能 / 用量胶囊更早省略，但极窄窗口、放大字号或长统计文案下的
  截断 / 溢出尚未实际目测。
- **插件 HMR 会重置局部状态**：本插件自己的组件重载时，已打开的上下文面板会关闭；上游
  `ui-conversation` 模块不再因本插件而重载。

-----

## 挂载与启用

```bash
pnpm install
pnpm --filter dsh-context-meter-tokens build
pnpm --filter dsh-context-meter-tokens test
pnpm --filter dsh-context-meter-tokens typecheck
pnpm --filter dsh-context-meter-tokens check:css
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-context-meter-tokens
```

宿主半部只有空实现；客户端半部由 `dsh.client.platform=web` + `immediately` 注册进浏览器 roster。
安装或启用后，已打开的页面经客户端 HMR 加载插件（页面若在挂载前就开着且没收到更新，刷新一次兜底）。
停用或卸载时，宿主与客户端 HMR 撤销该条目、移除样式，上游百分比读数立即恢复。
