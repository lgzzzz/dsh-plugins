# dsh-context-meter-tokens

把输入框下方的**上下文占用**读数从百分比换成 Token 数：`45%` 变成 `300K/500K`。
只替换文字读数；圆环、点击展开的明细面板、面板里的精确数字与三行构成都保持上游原样。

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

边界：只改 `@deepseek-ai/dsh-client-ui-conversation` 的 `ContextMeter` 一处读数；不拦截
`conversation.composer.dock` 槽、不新增 UI 节点、不改会话事件与投影。其它界面上的用量读数
（例如「用量」按钮）不受影响。**卸载时恢复上游百分比**（见「已知边界」里的停机卸载例外）。

-----

## 怎么做到的

1. 插件挂载时（启动、运行中启用或重组合）用 `clientModules.clientPath('@deepseek-ai/dsh-client-ui-conversation')` 找到
   已构建的 `lib/client.js`；产物还没登记时每 100ms 轮询，最多等 15 秒。
2. 在 `ContextMeter` 里做两处字符串替换（`src/context-meter-patch.ts`）：
   - 把 `` const reading=`${percent}%`; `` 改成
     `` const reading=`${formatTokens(context.usedTokens,t)}/${formatTokens(context.contextWindow,t)}`; ``；
     上游的按钮文字、悬停提示与 `aria-label` 都读 `reading`，因此三处一起变成 Token 数；
   - 把面板标题的百分比槽 `className:ContextMeter_module_css_default.percent,children:reading`
     固定为 `` children:`${percent}%` ``，避免标题与右侧精确数字重复。
3. 干净首次打补丁前把原文写到 `client.js.dsh-context-meter-tokens.orig`；补丁带版本标记
   `dsh-context-meter-tokens:v1`，幂等，已打过时只校验结构不重写。
4. 写完调用 `clientModules.rebuilt('@deepseek-ai/dsh-client-ui-conversation')`，已打开的页面通常经
   浏览器 HMR 换上新模块、无需刷新；HMR 不可用时刷新一次兜底。整个 `ui-conversation` 模块会重载，
   其中本地 UI 状态（例如已打开的上下文面板）会重置。
5. 失败收敛：产物未登记、锚点缺失、结构校验失败、写入失败都只记一条告警且不改上游；
   卸载时仅当文件仍是本插件写下的那一份才用备份恢复并再次 `rebuilt`。

-----

## 上游契约与校验

清单在 [`contract.json`](../dsh-context-meter-tokens/contract.json)（6 条）：

- `context-reading-anchor`：`ContextMeter` 的读数表达式（同时接受上游原写法与补丁后写法）；
- `context-panel-percent-anchor`：面板标题的百分比槽（同上，接受原写法与补丁后写法）；
- `context-format-tokens-anchor`：`function formatTokens(value,t)`，补丁后的读数与面板右侧共用；
- `context-aria-reading-anchor`：悬停提示与 `aria-label` 读取共享读数 `reading`；
- `context-token-locale-templates`：共享字典的 `number.thousand`（K 模板）；
- `context-token-locale-million-template`：共享字典的 `number.million`（M 模板）。

构建后静态校验（找不到 DSH 根时跳过）：

```bash
pnpm --filter dsh-context-meter-tokens check:css
# 真实上游锚点校验（直接对本机安装的 0.3.0-rc.1 产物跑补丁；已打补丁时用备份重放比对）
pnpm --filter dsh-context-meter-tokens check:upstream
```

-----

## 验证

- 单元：`test/patch.test.mjs` 覆盖四态（打上 / 已打 / 锚点缺失 / 结构无效）、写入 / `rebuilt` /
  原文备份 / 卸载恢复、轮询登记与各条失败路径；`test/upstream.test.mjs` 对本机 DSH 安装校验锚点。
- 手工：启用后看输入框下方读数是否为 `已用/总量` 形式（例如 `300K/500K`）；圆环仍在、悬停提示与
  无障碍名称同步为 Token 数；点一下仍打开原有明细面板，标题仍显示百分比、右侧仍是 `~已用 / 总量`。
  DSH 运行时卸载插件后读数回到百分比（停机移除不会恢复，见「已知边界」）。
- DevTools Console：

```js
// 输入框下方 dock 里排在最后的弹层按钮是 ContextMeter（前面是性能 / 用量胶囊，也带 aria-haspopup）
// 它现在应是 Token 数（形如 300K/500K），不再是百分比
[...document.querySelectorAll('[data-composer-dock] button[aria-haspopup="dialog"]')].at(-1)?.textContent
```

-----

## 已知边界

- **补丁改的是已安装的 DSH 客户端产物**：本插件是宿主半部，运行时改写
  `@deepseek-ai/dsh-client-ui-conversation/lib/client.js` 并留下原文备份。上游升级后由本插件在
  下次启动时重新打补丁；如果升级改掉了锚点，`patchBundleText` 返回 `missing`/`invalid`，插件只记告警，
  页面保持上游百分比读数。
- **DSH 停机时卸载不会恢复**：卸载钩子只在 DSH 运行时执行。若在 DSH 停止时从 profile 移除本插件，
  已打补丁的 `client.js` 与 `.orig` 备份会留在上游产物旁；重新启动后不会自动还原，需要重装上游包
  或把 `.orig` 备份覆盖回 `client.js`。
- **百分比仍出现在圆环与面板标题**：圆环是占用比例的图形表示；点开后的明细面板保留上游的
  「`上下文已用 45%` + `~300K / 500K`」形制。本插件只改输入框下方的显式读数与其提示。
- **读数不带 `~`、不封顶**：按要显示的 `300K/500K` 形制，输入框下方与提示不加近似符号 `~`，
  但数值与面板右侧的 `~300K / 500K` 同源（`projectedTokens ?? pressureTokens` 与
  `contextWindow`），仍是估算值；已用超过窗口时会显示如 `520K/500K`，而圆环 / 面板标题仍封顶在 100%。
- **格式沿用上游**：`formatTokens` 对小于 100 的 K/M 值保留一位小数、大于等于 100 取整；
  单位 K / M 由共享字典决定。与面板右侧数字一致，不另外实现一套取整。
- **布局未做浏览器实测**：读数从约 `45%` 变宽到 `300K/500K`，dock 是不换行的单行 flex；桌面宽度下
  预期只是让可收缩的性能 / 用量胶囊更早省略，但极窄窗口、放大字号或长统计文案下的截断 / 溢出
  尚未实际目测。
- **HMR 会重置局部 UI 状态**：换上新模块时 `ui-conversation` 整体重载，已打开的上下文面板会关闭，
  对话内容与输入草稿由宿主状态恢复。

-----

## 挂载与启用

```bash
pnpm install
pnpm --filter dsh-context-meter-tokens test
pnpm --filter dsh-context-meter-tokens typecheck
pnpm --filter dsh-context-meter-tokens check:css
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-context-meter-tokens
```

宿主半部没有客户端 bundle：安装或在「设置 → 插件」里启用后，宿主启动时打补丁并通知 HMR，
已打开的页面通常随 `ui-conversation` 模块重载换成 Token 数；HMR 不可用时刷新一次兜底。
停用或卸载时，若 DSH 正在运行，宿主会立即恢复上游原文并再次通知 HMR；DSH 停机时移除不会自动恢复。
