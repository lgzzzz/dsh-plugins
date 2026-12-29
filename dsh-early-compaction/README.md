# 提前自动压缩（dsh-early-compaction）

> **English overview.** Host and Web plugin that makes `compaction-basic` condense conversations earlier. The Host half lowers the pressure threshold of the running `BasicCompactionEngine` instance to `thresholdRatio: 0.5` by default (500,000 tokens on a 1M-token window with the default 32,768 headroom), keeps the native `agent/pre-step` pressure path, and restores the original configuration on disable or uninstall; presets and saved configuration are not rewritten. It only lowers higher thresholds, keeps an explicitly lower one, and covers main agents and subagents, including agents already running. The browser half adds an **Earlier auto-compaction** item as the first row under Settings → General → Chat experience with a 1–90% percentage field (default 50%); applying writes the Host volatile `thresholdRatio` configuration and takes effect in running engines without a restart.

`dsh-early-compaction` 只做一件事：让使用 `compaction-basic` 的会话在更早的上下文压力下自动压缩。默认把自动压缩的阈值比例从上游的 `0.9` 降到 `0.5`——100 万 token 的窗口下，触发点从 900,000 tokens 提前到 500,000 tokens。它不复制 preset、不修改磁盘上的 `compaction-basic` 配置，也不新增第二条压缩逻辑，而是只替换运行中引擎实例上的 `config`，让上游原有的 pressure 路径在新的阈值下工作。

## 概览

- **改什么**：运行中 `BasicCompactionEngine` 实例的 `thresholdRatio`（默认目标 `0.5`，可在插件配置或设置页改）。只调这一个阈值字段；`headroomTokens`、`retainTail` / `retainRatio` / `retainTokens`、`quote*`、摘要模型、`auto` 等设置不动。
- **谁生效**：所有使用 `compaction-basic` 的 Agent，包括主智能体与子智能体；共享同一引擎的多个 Agent 只改一次，各自独立挂载引擎的各自处理。插件激活时扫描已在运行的 Agent，之后跟随 `agent/created` 与 `agent/status`（仅 `running`）。
- **怎么压缩**：仍是上游 `agent/pre-step` 里的同一个 `compactIfNeeded(agent, 'pressure', signal)`；选区、摘要、失败计数与暂停、模型切换检查全部沿用上游。
- **怎么恢复**：停用或卸载时，只有引擎当前的 `config` 仍是本插件写入的那一版才还原原配置；已生成的压缩 checkpoint 保留。
- **怎么调**：设置 → 通用设置 → 会话偏好（Chat experience）里的「提前自动压缩」按百分比调整（1%–90%，默认 50%，例如 30% 即 `thresholdRatio: 0.3`），点应用后立即作用于运行中的引擎，无需重启；只下调、不上调，引擎原阈值更低时沿用原值。

## 它改了什么

上游 `compaction-basic` 的自动压缩触发点是：

```text
floor(min(W × thresholdRatio, W − headroomTokens))
```

`W` 是路由模型声明的上下文窗口，`headroomTokens` 默认 32,768，`thresholdRatio` 默认 0.9。插件把 `thresholdRatio` 下调到目标值（默认 0.5）后：

| 上下文窗口 `W` | 上游默认 `0.9`（headroom 32,768） | 本插件默认 `0.5` |
| --- | --- | --- |
| 1,000,000 | 900,000 | 500,000 |
| 200,000 | 167,232 | 100,000 |

阈值随模型窗口缩放，**不是硬编码 500K**；窗口很小时公式可能先被 `W − headroomTokens` 截断，此时下调比例未必改变该窗口的实际 token 阈值。

**只下调，不上调：**

- 顶层 `thresholdRatio` 取 `min(原顶层值, 目标值)`；
- 显式写了 `thresholdRatio` 的 `modelPolicies` 条目取 `min(原值, 目标值)`（例如显式 `0.7` 在目标 `0.5` 下也降到 `0.5`）；
- 没有显式 `thresholdRatio` 的 `modelPolicies` 条目不会被写入该字段，由上游按新的顶层值继承；
- 原值已经低于或等于目标值时保持原值（例如原本就是 `0.3` 时不会被抬到 `0.5`）。

设置页里的百分比只是目标值：如果引擎原阈值本来就低于目标值（例如 `compaction-basic` 配了 `0.3`，而设置页填 50% 或 90%），实际生效阈值仍是原值 `0.3`，不会被上调。

## 如何工作

1. Host 半部通过 `agentPresets.serviceFor(agent, 'compaction')` 找到该 Agent 当前生效的压缩服务（preset 隔离域），缺席或返回空值时回退 `agent.ctx.get('compaction')`。这样共享同一预设的 Agent 指向同一个引擎，不同预设各自挂载的引擎彼此独立。
2. 检查服务对象形态：需要 `compactIfNeeded` / `compactNow` 方法，以及带数字 `thresholdRatio` 与数组 `modelPolicies` 的 `config`。形态不符或有未知的 compaction 后端时跳过并告警。
3. 基于当前 `config` 构造一个只下调阈值的新冻结配置对象（连同新的 `modelPolicies` 数组与条目），再整体赋给 `engine.config`。原配置对象保持冻结且不被修改，preset 和磁盘上的配置也不变。
4. 写入后读回 `engine.config` 确认引擎接受了新对象；接受后才记录原始配置与已写入版本，之后同一引擎重复同步直接跳过（幂等）。
5. 上游内置的 `agent/pre-step` 监听器下一次运行时从 `this.config` 读到新阈值，照常执行原来的 pressure 选区、摘要、失败计数 / 暂停与模型切换检查。压缩仍然只在**下一步**的 `pre-step` 触发；token 估算口径由上游 `tokenMeter` 决定。

若引擎的 `config` 被其它插件后来替换，本插件在下一次同步（通常是该 Agent 下一次进入 `running`）时发现当前值不等于自己写入的版本：丢弃旧记录，按当前配置重新计算并应用（仍然只下调）。

## 为什么是原生 pressure 语义

- **只改一个输入，不复制流程**：压缩的选区、摘要请求、checkpoint 写入、并发与取消、失败计数与暂停、模型切换时的 pressure 检查都在上游同一个引擎实例里。插件不注册自己的压缩监听器，也不发第二条摘要请求，因此不会出现双重压缩或两套失败策略。
- **不碰其它入口**：不会调用 `context-overflow` 路径，也不会在压缩前修剪工具输出；`/compact` 手动压缩保持原样。
- **不改 preset 和安装文件**：只替换运行中实例的 `config`，没有需要随 DSH 升级重新打的补丁；引擎不匹配时安全跳过，原生压缩照常工作。

## 设置项：提前自动压缩

浏览器半部在「设置 → 通用设置 → 会话偏好（Chat experience）」注册一个设置项：

- 注册信息：槽 `settings.general.group.display.item`，id `early-compaction`，order -10（会话偏好组第一项；现有 permission 行为 0），locale 命名空间 `dsh-early-compaction`。只有 Host 确实提供本插件的配置命名空间时设置行才出现（`configForms.whileServed`）；Host 不提供时整行不注册。
- 界面：标题、说明、百分比输入框（`type="number"`，`min=1`、`max=90`、`step=0.1`，默认/占位 `50`，标签「自动压缩阈值（百分比，1–90）」）与「应用」按钮。输入非法、未改动、保存中或只读时「应用」禁用；输入框按 Enter 也会应用（输入法组合中除外）。
- 说明：设置行只有一行说明，显示简化文案 `目标 {percent}%，{window} 窗口约 {tokens} tokens 触发；只下调、不上调`，例如 50% 时为 `目标 50%，1M 窗口约 500K tokens 触发；只下调、不上调`（末尾无句号，以 `src/client-locales.ts` 为准；保存 30% 后 `tokens` 变为 300K）。估算固定按 1M 窗口与默认 32,768 headroom 的原生公式计算，不读取当前会话模型的窗口；实际生效阈值仍按 `min(引擎原阈值, 目标值)` 计算。
- 换算：写回 `thresholdRatio = 百分比 / 100`（抹平浮点噪声），例如 50% → `0.5`、30% → `0.3`、55.5% → `0.555`。设置页只接受 1–90% 的百分比（上限 90% 对应上游默认阈值 `0.9`，因为只下调、不上调）；Host 配置字段的范围见下节。
- 保存：点「应用」调用配置表单的 `set('thresholdRatio', …)`，成功显示「已保存」，失败显示「保存失败，请重试」，不修改本地快照。保存后 Host 收到 `loader/volatile-update` 并立即重算运行中引擎，无需重启，也无需重新挂载插件。
- 只读 / 不可用：配置只读时显示「当前设置只读，无法在此修改」并禁用控件；配置快照不可用或缺少合法 `thresholdRatio` 时显示「设置暂不可用」。
- 停用或卸载插件后，设置项与它施加的阈值覆盖一起消失；写入的配置值仍保留在 profile 里，重新启用后继续作为继承值使用。

## 配置示例

默认配置等价于：

```yaml
- id: dsh-early-compaction
  name: dsh-early-compaction
  config:
    thresholdRatio: 0.5
```

`thresholdRatio` 的 schema 范围是 `[0.000001, 1]`（`apply` 另按 `(0, 1]` 内的有限数字校验），不写时为 `0.5`；`0` 在 schema 层就被拒绝，不会保存。不合法的配置会给出带 `[dsh-early-compaction]` 前缀的错误，同时不注册任何监听或会话处理。设置页只提供 1%–90%（步进 0.1）。通过 profile 写了 1%–90% 之外但仍在配置范围内的值时，Host 侧仍按 `min(引擎原阈值, 目标值)` 计算（目标高于原阈值时不会上调）；设置页会按当前值显示并提示超出范围，需要改到 1%–90% 才能在此应用。

调整阈值的入口有两个：上面的设置项改百分比，或在 profile 的 `cordis.patch.yml` 里覆盖本插件挂载行的 `thresholdRatio`（配置层范围 `[0.000001, 1]`，修改 profile 后按 profile 的重新组合 / 重启生效）。两处写的是同一个 Host volatile 配置 `thresholdRatio`。设置项保存会原地更新并触发 `loader/volatile-update` 重算运行中的引擎，不需要重启或重新挂载插件；若 profile 重新组合 / 重挂插件，旧实例按恢复规则还原，新实例再按配置应用。DSH 0.4.0 的插件详情页不会为 volatile `Config` 自动渲染通用配置表单，因此本插件不提供「设置 → 插件」里的配置编辑入口；在设置页把百分比调大只是减小下调幅度，最多回到引擎的原始阈值。

## 限制与跳过策略

| 情况 | 行为 |
| --- | --- |
| 插件配置 `thresholdRatio` 不在 `[0.000001, 1]`（例如 `0`） | schema 层拒绝保存 / 配置校验失败；绕过 schema 直接调用 `apply` 时抛出带 `[dsh-early-compaction]` 前缀的错误，不注册监听 |
| 找不到 `compaction` 引擎，或引擎不提供 `compactIfNeeded` / `compactNow`、`config` 不是可识别的已解析配置 | 跳过并告警（每个引擎同类问题一次），不改原生压缩 |
| 引擎 `config` 结构不支持（缺数字 `thresholdRatio`、`modelPolicies` 不是数组、比例越界等） | 跳过并告警，保持原配置 |
| `compaction-basic` 的 `auto: false` | 插件不改 `auto`；该模式下上游不注册自动压缩监听，插件无法触发自动压缩 |
| 本次需要下调，且 `retainTail: true`、生效的 `retainRatio >=` 下调后的 `thresholdRatio`（顶层或某个 `modelPolicy` 生效值） | 跳过整个引擎并告警，避免构造上游加载期校验会拒绝的无效配置；保留比例与阈值都不偷偷改 |
| 本次需要下调，且生效的 `retainTail` 保留使用显式 `retainTokens`（顶层或某个 `modelPolicy`，含继承；`retainTail: false` 不检查） | 保守跳过整个引擎并告警：窗口大小未知，无法确认 `retainTokens` 仍低于下调后的阈值，避免运行期配置报错；不改 `retainTokens`；阈值本就无需下调时仍按「无变化」处理 |
| 原阈值已经低于或等于目标值 | 不写入、不记录（`unchanged`）；原本更早的阈值保留 |
| 引擎 `config` 已被其它插件替换 | 停用时不还原，保留外部配置；下一次同步基于当前值重新计算 |
| 写入被引擎拒绝或写入后读回不一致 | 告警并保持原配置 |
| 设置页只读 / 快照不可用 | 显示只读或不可用文案并禁用控件，不写配置 |
| 通过设置修改 `thresholdRatio` | volatile 配置原地更新，`loader/volatile-update` 重算已记录的引擎并重新扫描 Agent；正在运行的 Agent 无需重启 |
| profile 重新组合 / 重挂插件 | 旧实例先按恢复规则还原仍归本插件写入的引擎，新实例再按配置应用 |
| 停用 / 卸载 | 只还原仍等于本插件写入版本的引擎；不撤销已生成的压缩 checkpoint |
| 窗口与触发时机 | 阈值随窗口缩放；压缩仍只在下一步 `pre-step` 触发；估算口径由上游 `tokenMeter` 决定 |

插件不修改 `headroomTokens`、`retainTail` / `retainRatio` / `retainTokens`、`quoteRatio` / `quoteTokens`、摘要模型等设置，也不改变 `agent/pre-step`、`/compact` 或 overflow 路径。

## 安装与启停

本插件包含浏览器半部，安装前先构建客户端产物（产出 `lib/client.js` 与 source map；两者已列入 `package.json` 的 `files`，按目录打包或安装时会保留）：

```sh
pnpm --filter dsh-early-compaction build
```

然后在「设置 → 插件」里选择「添加插件」，填本地目录 `/Users/lz/dsh-plugins/dsh-early-compaction` 并启用；也可以用 `plugin_manager` 的 `install_bundle` 安装该绝对目录，或命令行：

```sh
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-early-compaction
```

启用后：

- **立即生效**：装配时已在运行的主 / 子智能体与之后创建的 Agent 都会接入；正在运行的 Agent 无需重启。
- **调整阈值**：在插件配置里改 `thresholdRatio`，或在设置页「提前自动压缩」里改百分比并应用；后者立即作用于运行中的引擎。
- **停用 / 卸载**：阈值恢复为原配置（只恢复仍归本插件所有的引擎），设置项消失，不撤销已有 checkpoint；对之后的新回合生效。配置值仍保留在 profile。

修改 Host 或客户端源码后需要重新构建并让 profile 重新组合；`web` profile 默认启用 HMR。

## 验证方法

1. **看插件行**：在「设置 → 插件」确认 `dsh-early-compaction` 已启用；`compaction-basic` 行的配置仍显示原阈值（插件不改磁盘 / preset 配置）。
2. **看宿主日志**：启用后应出现带 `[dsh-early-compaction]` 前缀的日志，例如：
   - `[dsh-early-compaction] 已激活：目标 thresholdRatio=0.5（只下调、不上调）；复用原生 pressure 自动压缩，覆盖已存在及后续创建的主/子智能体`
   - `[dsh-early-compaction] 已应用（来源：activation-existing，Agent …）：thresholdRatio 0.9 -> 0.5`
   - 停用后：`[dsh-early-compaction] 已停用：恢复 1 个 compaction 引擎的原始配置`
   - 跳过时：`[dsh-early-compaction] 跳过 Agent …：…`
3. **看设置项**：设置 → 通用设置 → 会话偏好第一项出现「提前自动压缩」，输入框默认 50%，说明显示「目标 50%，1M 窗口约 500K tokens 触发；只下调、不上调」（末尾无句号）；改成 30% 并点「应用」显示「已保存」后，说明更新为「目标 30%，1M 窗口约 300K tokens 触发；只下调、不上调」，Host 日志出现 `检测到 thresholdRatio 配置更新为 0.3，重新计算已有引擎并扫描 Agent`，新阈值立即用于运行中的引擎，无需重启。改成 90% 并应用后应恢复到原始阈值。
4. **看会话日志**：在上下文已超过目标阈值的会话里发下一条消息，应先出现原生压缩 checkpoint（`compaction/start`，随后摘要与替换记录）再发送模型请求；会话日志里能看到 `compaction/start` 与压缩后的 token 数。主智能体与子智能体同样适用。
5. **看关闭效果**：停用或卸载后，设置项消失，阈值对之后的新回合恢复原生值；已有压缩记录保留。

## 测试命令

```sh
pnpm --filter dsh-early-compaction build
pnpm --filter dsh-early-compaction typecheck
pnpm --filter dsh-early-compaction test
pnpm --filter dsh-early-compaction check
pnpm --filter dsh-early-compaction check:css
pnpm check:shape
```

自动化测试覆盖阈值下调与显式更低值保留、`modelPolicies` 继承、`retainTail` 的 `retainRatio` 冲突与显式 `retainTokens` 保守跳过、不支持引擎跳过、运行时 `config` 替换与安全恢复、Agent 扫描与事件接入、volatile 配置更新与恢复，以及设置项百分比换算（1%–90%）、阈值估算与文案；`lib/client.js` 存在时 `test/client.test.mjs` 还会做一次产物加载与导出冒烟测试。

## 文件结构

| 路径 | 职责 |
| --- | --- |
| `index.ts` | Host 插件入口：导出 `name` / `inject` / `Config` / `apply`；按 `agentPresets` 服务查找引擎，扫描已有 Agent，监听 `agent/created` 与 `agent/status`，应用并安全恢复配置 |
| `src/threshold.ts` | 纯阈值计算：校验目标比例、`min` 下调规则、`modelPolicies` 继承与显式值保留、`retainTail` 冲突跳过、冻结新配置 |
| `src/engine.ts` | 运行中 compaction 引擎的结构识别（`compactIfNeeded` / `compactNow` 与配置轮廓） |
| `src/client.ts` | 浏览器半部入口：注册 locale 与「提前自动压缩」设置行，只在 Host 提供配置命名空间时出现 |
| `src/settings.tsx`、`src/settings-model.ts`、`src/client-locales.ts`、`src/settings.module.css` | 设置行组件、百分比换算 / 校验 / 阈值估算、中英文文案与样式 |
| `src/css-modules.d.ts` | `*.module.css` 的 TypeScript 声明 |
| `tsdown.config.mjs` | 浏览器半部构建配置（`pnpm --filter dsh-early-compaction build` 产出 `lib/client.js` 与 `lib/client.js.map`，已列入 `files`） |
| `test/threshold.test.mjs`、`test/activation.test.mjs`、`test/plugin-shape.test.mjs`、`test/client.test.mjs` | 阈值逻辑、Host 装配与恢复、插件形状 / 契约，以及设置逻辑与客户端产物冒烟测试 |
| `cordis.patch.yml` | 只插入本插件的挂载行 |
| `contract.json` | 上游运行时契约清单（21 条，`pnpm check:css`） |
| `locale/en.json`、`locale/zh.json` | 插件管理器的标题与说明（纯文本，不设 `meta.detail`，详情页回退到本 README） |
| `icon.svg` | 插件图标：50% 圆环仪表 + 逐级收窄的消息条 |
| `docs/dsh-early-compaction.md` | 指向仓库根维护者文档的指针 |

维护者与排障说明见 [docs/dsh-early-compaction.md](../docs/dsh-early-compaction.md)；仓库插件索引见 [docs/README.md](../docs/README.md)。
