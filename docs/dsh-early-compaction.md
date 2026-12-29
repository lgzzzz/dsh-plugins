# dsh-early-compaction：提前自动压缩

> **概述**：`dsh-early-compaction` 把运行中 `compaction-basic` 引擎的自动压缩阈值比例（`thresholdRatio`）按「不超过原值」的规则调低（默认目标 `0.5`），让主智能体与子智能体在下一步 `pre-step` 更早触发原生 pressure 压缩。它只替换引擎实例上的运行时 `config`，不复制预设、不改磁盘配置、不加第二条压缩调用；停用或卸载时只还原仍归本插件所有的引擎，已生成的压缩 checkpoint 保留。设置页「提前自动压缩」用百分比写回 Host 的 volatile 配置 `thresholdRatio`，保存后立即重算运行中的引擎；不支持的引擎形态会安全跳过并告警。

## 背景：0.9 的 900K 与 0.5 的 500K

上游 `@deepseek-ai/dsh-compaction-basic`（DSH 0.4.0-rc.1 安装包 `src/config.ts`、`src/index.ts`）在构造 `BasicCompactionEngine` 时用 `resolveConfig()` 解析配置并 `deepFreeze`，其中：

- `thresholdRatio` 默认 `0.9`；
- `headroomTokens` 默认 `32_768`；
- 自动压缩的触发阈值是 `floor(min(W × thresholdRatio, W − headroomTokens))`，`W` 是当前路由模型声明的上下文窗口。

因此 `thresholdRatio: 0.9` 与 `0.5` 的差别是：

| 窗口 `W` | 上游默认 `0.9` | `0.5` |
| --- | --- | --- |
| 1,000,000 | 900,000 | 500,000 |
| 200,000 | 167,232 | 100,000 |
| 60,000 | 27,232（被 `W − headroom` 截断） | 27,232（同样被截断） |

`0.5` 不是硬编码的 500K：触发点始终由窗口与 headroom 计算，1M 窗口只是最常被引用的例子。小窗口下 `W − headroomTokens` 可能先成为上限，此时下调比例未必改变实际 token 阈值。

选择更早压缩的收益是下一步请求前保留更多空闲窗口，降低走到 provider 溢出或输出上限截断的机会；代价是更早丢失逐字保留的历史细节、摘要请求更频繁。设置页允许在 1%–90% 内调整百分比（上限 90% 对应上游默认阈值 `0.9`；配置层仍接受更高到 1.0），让用户按模型窗口自行取舍。

## 作用范围与边界

**做：**

- 只改运行中引擎 `config` 上的 `thresholdRatio`（顶层与显式设置的 `modelPolicies[].thresholdRatio`），默认目标 `0.5`；其他字段原样保留。
- 在引擎原始阈值的基础上只下调：`min(原值, 目标值)`；未显式写 `thresholdRatio` 的 `modelPolicy` 不补写字段，由上游按新顶层值继承；原本已经更低的显式值不会被抬高。
- 覆盖所有使用 `compaction-basic` 的 Agent：主智能体、子智能体；共享同一预设 / 引擎的只处理一次，独立挂载引擎的各自处理；包括插件激活时已在运行的 Agent。
- 通过 Host volatile 配置 `thresholdRatio` 支持设置页即时调整：保存后按保存的原始配置与新目标重算（可减小下调幅度，最多回到原值，不会超过原值）。
- 配置范围：`Config.thresholdRatio` 的 schema 为 `[0.000001, 1]`（默认 `0.5`，volatile；`MIN_THRESHOLD_RATIO = 0.000001`，因此 `0` 在 schema 层就被拒绝，不会持久化）；`apply` 与 `resolveTargetRatio` 仍按 `(0, 1]` 内的有限数字校验。设置页的百分比输入限于 1%–90%（步进 0.1），是配置层的子集。
- 停用或卸载时，仅当引擎当前 `config` 仍是本插件写入的对象才还原原配置；不撤销已写入会话日志的压缩 checkpoint。

**不做：**

- 不复制、不修改 `standard` 等 preset，不改 profile / 磁盘上的 `compaction-basic` 配置，不修改 DSH 安装目录里的任何文件。
- 不新增监听器或第二条压缩调用；不调用 `compactIfNeeded(..., 'context-overflow', ...)`；不先修剪工具输出。
- 不修改 `headroomTokens`、`retainTail` / `retainRatio` / `retainTokens`、`quoteRatio` / `quoteTokens`、摘要模型、`maxPressureFailures`、`auto` 等设置。
- 不改变 `/compact` 手动压缩语义，也不改变上游 overflow 恢复语义。
- 不在压缩后撤销 checkpoint，不修改历史会话日志。

## 运行时 config 替换契约

这是本插件与 DSH 之间**唯一的运行时耦合点**，维护和升级时先读这一节。

上游形态（`@deepseek-ai/dsh-compaction-basic` 0.4.0-rc.1）：

1. `BasicCompactionEngine` 构造函数执行 `this.config = resolveConfig(config)`；`ResolvedConfig` 被 `deepFreeze`，类声明中的 `readonly config` 只是 TypeScript 约束，运行时是实例上的普通可写自有属性。
2. `auto: true` 时构造函数注册内置 `agent/pre-step` 监听器。普通路径调用 `this.compactIfNeeded(agent, 'pressure', signal)`；模型切换路径调用 `this.compactPressure(agent, switched, signal, true)`。两者都经 `compactStepPressure` / `compactPressure` 在**每次检查时**重新读取 `this.config`，再经 `resolveTargetPolicy(this.config, target)` 得到目标模型的阈值；`compactIfNeeded` 的 `context-overflow` 分支与 `compactNow()` 同样读取这个 `this.config`。
3. 因此把 `engine.config` 整体替换成一个新的已解析配置对象，下一次 pressure（及模型切换、overflow、`/compact`）检查就会使用新阈值；引擎实例、监听器闭包与所有压缩事务代码都不需要改动。

插件侧约定：

- 不 `import @deepseek-ai/dsh-compaction-basic`，只通过服务对象操作。先查 preset 隔离域 `agentPresets.serviceFor(agent, 'compaction')`（覆盖该 Agent 所在预设 revision 的引擎；共享预设的主 / 子智能体拿同一对象），缺席或返回空值时回退 `agent.ctx.get('compaction')`。
- 结构识别（`src/engine.ts`）要求对象自身有 `compactIfNeeded`、`compactNow` 两个函数，`config` 是非数组对象且含数字 `thresholdRatio` 与数组 `modelPolicies`；读取时任何异常都按「不支持」处理。这只是最小轮廓，真正的比例合法性由 `src/threshold.ts` 再检查。
- 新配置由 `src/threshold.ts` 的 `lowerCompactionThresholds()` 构造：顶层 `nextTop = min(当前顶层值, 目标值)`；显式 `modelPolicies[i].thresholdRatio` 取 `min(原值, 目标值)`，未显式设置的条目保持缺省；其余字段通过对象展开原样保留。新顶层对象、新的 `modelPolicies` 数组与其中的新条目都被 `Object.freeze`；原配置及其嵌套对象不被修改，仍是上游冻结的那一份。
- 写入是 `engine.config = result.config`，随后读回并确认 `engine.config === result.config` 才记录 `{ original, applied }`。写入抛错或读回不一致都会告警并保持原配置。
- `original` 保存的是应用前的 `engine.config` 对象引用；`applied` 是本插件写入的对象引用。两者用于幂等、恢复与 volatile 重算的精确比较。

**契约的脆弱处**：类型层面的 `readonly` 并不保证未来运行时仍允许赋值；上游若改为不可写属性、在构造时捕获 `config`、改变配置字段名或把 pressure 计算搬到别处，插件可能写入失败/跳过，或者写入成功但阈值不再被读取。当前形态由 `contract.json` 静态核对，并由 `test/` 下的引擎对接测试覆盖；升级后需要重新运行这些检查并做手工验证（见[与升级的关系](#与升级的关系)）。

## 覆盖路径、幂等与恢复

### 查找与接入时机

`index.ts` 的 `apply()`：

1. 解析目标比例（`thresholdRatio` 为 volatile 引用时读其当前值；省略或 `undefined` 用默认 `0.5`）。非法（不是 `(0, 1]` 内的有限数字、配置不是对象、读取 volatile 引用抛错）时直接抛错，插件激活失败，不注册监听、不处理任何 Agent。
2. 注册 `agent/created`（`agent/created` 是 serial 且被 await 的事件；回调内捕获异常只告警，不阻断会话创建）与 `agent/status`（只处理 `status === 'running'`，给外部替换后的修复留入口）。
3. 监听 `loader/volatile-update`，处理设置页 / 配置写回引起的 `thresholdRatio` 变化。
4. 立即遍历 `ctx.agents.list()`，为插件激活前已在运行的 Agent 补一次同步（来源 `activation-existing`）。枚举失败只告警，后续事件仍会同步。

日志里的来源字段会标明这次同步由什么触发：`activation-existing`、`agent/created`、`agent/status running` 或 `loader/volatile-update`。

### 幂等与共享引擎

`apply()` 按引擎对象维护 `records: Map<engine, { original, applied }>`：

- 若 `engine.config === record.applied`，同一引擎重复同步直接返回，不重复写、不重复记日志。共享预设的主智能体与子智能体指向同一引擎时只改一次；独立 preset 各自挂载引擎时各改一次。
- 已记录引擎的 `config` 被外部替换（`engine.config !== record.applied`）时，旧记录作废，以当前 `config` 为新基准重新计算 `min(当前值, 目标值)`；若当前值已不高于目标值则不写回、不重新记录，并记一条「配置已被外部替换」的信息日志。`loader/volatile-update` 的重算路径做同样的外部替换判断。

### 停用 / 卸载时的恢复

`ctx.effect` 的清理函数先移除三个监听器（`agent/created`、`agent/status`、`loader/volatile-update`），再调用 `restoreAll()`：

- 对每条记录，只有 `engine.config === record.applied` 时才写回 `record.original` 并读回确认；恢复成功计数并记日志 `已停用：恢复 N 个 compaction 引擎的原始配置`。
- 已被外部替换的引擎不覆盖，计数并记日志 `停用时检测到 N 个 compaction 引擎的配置已被外部替换，保留当前配置不恢复`。
- 已写入会话日志的压缩 checkpoint 不撤销、不修改；恢复只影响之后的新回合 / 下一次 pressure 检查。正在运行的 Agent 不需要重启。
- 若 profile 重新组合 / 重挂插件（例如改动其它层导致重新装配），旧实例按上述规则还原仍归本插件写入的引擎，新实例再按配置应用。只修改 `thresholdRatio` 走 volatile 路径，不重挂插件，而是由 `loader/volatile-update` 在原实例内重算（见下节）。

## 设置项与 volatile 配置更新

浏览器半部在「设置 → 通用设置 → 会话偏好（Chat experience）」注册设置项：

- 槽 `settings.general.group.display.item`，id `early-compaction`，order -10（会话偏好组第一项；现有 permission 行为 0，因此 -10 排在其前），locale 命名空间 `dsh-early-compaction`。
- 注册方式（`src/client.ts`）：`configForms.get('dsh-early-compaction')` 取得本插件 entry 的配置表单，`configForms.whileServed(['dsh-early-compaction'], () => slots.inject(SETTINGS_SLOT, () => slots.register(...)))` 只在 Host 确实提供该配置命名空间时把设置行注入槽位；Host 不提供时整行不注册。locale 字典经 `ctx.locale.register(NS, { zh, en })` 注册，随客户端插件卸载清理。非浏览器环境（没有 `window` / `document`）直接返回。
- 界面（`src/settings.tsx`）：左侧文本列显示标题与说明，右侧是百分比数字输入框（`type="number"`、`min=1`、`max=90`、`step=0.1`、`placeholder="50"`，标签「自动压缩阈值（百分比，1–90）」，带 `%` 单位）和「应用」按钮；表单通过 `useSyncExternalStore` 订阅 `form.getSnapshot()`。输入非法、与当前值在 0.1 精度下相同、保存中或只读时「应用」禁用；输入框按 Enter 也会应用（输入法组合中除外）。上限 90% 对应上游默认 `thresholdRatio: 0.9`：本插件只下调、不上调，UI 不提供高于 90% 的目标；配置层仍允许到 1.0（100%）。
- 说明（`src/client-locales.ts`、`src/settings-model.ts`）：设置行只有一行说明，模板为 `目标 {percent}%，{window} 窗口约 {tokens} tokens 触发；只下调、不上调`，例如 50% 时显示 `目标 50%，1M 窗口约 500K tokens 触发；只下调、不上调`（末尾无句号）。该说明只在点「应用」并接受后随保存值更新（30% 时 `tokens` 变为 300K，窗口仍为 1M）。估算复现上游公式 `Math.floor(Math.min(contextWindow * ratio, contextWindow - headroomTokens))`，固定使用 1,000,000 窗口与 32,768 headroom，不读取当前会话 / 模型的实际窗口。实际生效阈值仍按上文规则取 `min(引擎原阈值, 目标值)`，与说明行展示的目标百分比估算分开。
- 百分比换算：输入 `p`（设置页限定 1–90，步进 0.1）对应 `thresholdRatio = p / 100`（最多 8 位小数、抹平浮点噪声）；50% → 0.5，30% → 0.3，55.5% → 0.555。显示时比例乘 100，按 1 位小数展示（整数不带 `.0`）。Host 配置字段的 schema 接受 `[0.000001, 1]`；例如通过 profile 写了 0.005（0.5%）或 0.95（95%），Host 侧仍按该目标读取，设置页会显示该当前值并提示超出 1%–90% 范围，需改到范围内才能在此应用。
- 保存：点「应用」调用 `form.set('thresholdRatio', percentToThresholdRatio(percent))`；按钮在等待时显示「正在保存…」，接受后显示「已保存」约 2.5 秒；表单拒绝或抛错时显示「保存失败，请重试」且不改输入框内容。配置值由配置表单持久化到 profile；停用或卸载后，设置项与它施加的阈值覆盖一起消失，但写回的值仍留在 profile 里。
- 不可用 / 只读：快照 `status === 'unavailable'` 或 `ready` 但 `value.thresholdRatio` 不是合法数字时，只渲染标题与「设置暂不可用」；`writable === false` 时显示「当前设置只读，无法在此修改」并禁用输入与按钮。输入错误分别显示「请输入 1 到 90 之间的数字」与「阈值需在 1% 到 90% 之间」。

Host 侧（`index.ts`）把 `Config.thresholdRatio` 声明为 `.volatile()`，收到 `loader/volatile-update` 后：

1. 用 `resolveTargetRatio(config)` 重新读取引用；新值与当前 `targetRatio` 相同则直接返回；新值非法时只告警（`忽略非法的 thresholdRatio 配置更新…`），继续使用上一次有效值，不抛出。
2. 记日志 `检测到 thresholdRatio 配置更新为 <值>，重新计算已有引擎并扫描 Agent`，然后 `syncAll('loader/volatile-update')`：
   - 先对仍归本插件写入的引擎，以保存的 `original` 与新目标重算：新目标更小则进一步下调；新目标更大则减少下调幅度，最多回到 `original`；不再需要下调时恢复 `original` 并删除记录（日志 `已恢复原始压缩配置（目标 thresholdRatio=… 不再需要下调，来源：loader/volatile-update）`）；
   - 再重新扫描 `ctx.agents.list()`，同步新出现的 Agent。
3. 若新目标会触发 `retainTail` 的保留冲突（`retainRatio` 不小于阈值或生效保留使用显式 `retainTokens`），只告警一次，保持引擎当前配置不变（不会为了绕过冲突把阈值抬回去）。
4. 该路径不会重新挂载插件，因此已在运行的 Agent 与引擎立即使用新目标。

**「只下调不上调」的准确含义**：相对引擎的原始配置，本插件永远不会把阈值调到高于原值；在设置页把百分比调大只是减小下调幅度，最多回到原值。例如原顶层 `0.9`：目标 0.5 时生效 `0.5`，改成 0.8 时生效 `0.8`，改成 0.9 时恢复 `0.9` 并删除记录。

显式 `modelPolicies` 条目同样遵守这条规则：显式 `0.7` 在目标 `0.5` 下降到 `0.5`，显式 `0.2` 保持 `0.2`，未显式设置的条目继续由上游按新的顶层值继承。

**配置入口**：DSH 0.4.0 的插件详情页不会为 volatile `Config` 自动渲染通用配置表单，本插件只提供「设置 → 通用设置 → 会话偏好」里的设置行。需要绕过设置行时，在 profile 的 `cordis.patch.yml` 覆盖本插件挂载行的 `thresholdRatio`（schema 范围 `[0.000001, 1]`）；其生效时机跟随 profile 的重新组合 / 重启。设置行的 `form.set` 则走 Host volatile 原地更新。

## 失败与跳过策略

| 情况 | 检测位置 | 行为 |
| --- | --- | --- |
| 插件配置的 `thresholdRatio` 不在 schema 范围 `[0.000001, 1]`（例如 `0`） | `Config` schema（Loader / 配置表单校验） | 配置校验失败，不会持久化或激活；`0` 在 schema 层被拒绝 |
| 绕过 schema 直接调用时配置不是对象、`thresholdRatio` 不是 `(0, 1]` 内的有限数字、激活时读取 volatile 引用抛错 | `apply()` 的 `resolveTargetRatio` | 激活抛错，不注册监听；错误带 `[dsh-early-compaction]` 前缀 |
| volatile 更新后的值非法 | `loader/volatile-update` 回调 | 每次非法更新都告警 `忽略非法的 thresholdRatio 配置更新，保留上一次有效值 <ratio>：…`，继续用上一次有效值；不影响当前引擎 |
| 读取 `agentPresets` 或 `agent.ctx.get('compaction')` 抛错 | `lookupEngine` | 告警一次（按 Agent + code 去重），跳过该 Agent |
| 找不到 `compaction` 服务 | `lookupEngine` | 告警一次 `跳过 Agent …：未找到 compaction 引擎…`，不处理 |
| 服务不是可识别的 `BasicCompactionEngine` 形态（缺 `compactIfNeeded` / `compactNow`、`config` 不可读或形状不符） | `asCompactionEngine` | 告警一次 `跳过 Agent …：compaction 服务不是可识别的 BasicCompactionEngine…`，不改原生压缩 |
| 引擎 `config` 不是对象、缺数字 `thresholdRatio`、`thresholdRatio` 越界、`modelPolicies` 不是数组或条目格式非法、`retainRatio` 与 `retainTokens` 同时设置等 | `lowerCompactionThresholds`（`unsupported-config`） | 告警一次（按引擎 + code 去重）并跳过，不写入 |
| 本次确实需要下调阈值，且生效的 `retainTail` 保留使用显式 `retainTokens`（顶层或某个 `modelPolicy` 显式 / 继承） | `lowerCompactionThresholds`（`retain-tokens-unverified`） | 在 `changed` 判定之后、写回之前保守跳过整个引擎并告警一次：不知道模型窗口，无法确认 `retainTokens <` 下调后阈值对应的 `thresholdTokens`（上游运行期 `resolveCompactSpec` 会因此报错），因此既不修改 `retainTokens` 也不下调阈值；`retainTail: false` 不检查；若阈值本就无需下调，仍返回 `unchanged` 而不是跳过 |
| 本次确实需要下调阈值，且生效的 `retainTail` 保留使用 `retainRatio >=` 下调后的 `thresholdRatio` | `lowerCompactionThresholds`（`retain-ratio-conflict`） | 跳过整个引擎并告警一次；不修改 `retainRatio`，也不把阈值抬回去。顶层与每个 `modelPolicy` 的生效配置都检查：`policy.retainTail` 未显式设置时继承顶层；保留方式先看 `retainTokens`，其次 `retainRatio`，否则继承顶层；顶层默认 `retainRatio` 是 `0.16` |
| 当前阈值已经全部不高于目标值（顶层与显式策略的 `min` 都没变化） | `lowerCompactionThresholds`（`unchanged`） | 不写入、不记录；`loader/volatile-update` 重算时会恢复 `original` 并删除记录 |
| `engine.config = …` 抛错，或写入后读回 `!== 新配置` | `syncEngine` / `recomputeRecords` | 告警并保持原配置；不记录已应用 |
| `compaction-basic` 的 `auto: false` | 上游行为 | 插件不改 `auto`；该模式下上游构造时不注册自动压缩监听，pressure、模型切换检查与 overflow 恢复都不会自动运行，插件无法触发自动压缩（仅手动 `/compact` 等显式入口可用） |
| 停用时引擎 `config` 已被外部替换 | `restoreAll` | 保留外部配置，不恢复 |
| 日志服务本身抛错 | `info` / `warn` 的 try/catch | 静默忽略，不影响装配与会话创建 |
| 设置页快照不可用、只读、保存被拒绝 | `src/settings.tsx` | 不可用时只显示「设置暂不可用」；只读时禁用控件；保存失败显示「保存失败，请重试」，不修改快照 |

说明：

- `lowerCompactionThresholds` 只读不写原配置；跳过路径不会留下半应用的改动。
- 按引擎 / Agent 的跳过、不支持结构等告警通过 `WeakMap<owner, Set<code>>` 去重（同类只告警一次）；找不到归属对象时按 code 全局去重。`recomputeRecords` 的读写失败与非法 volatile 更新不走这套去重，每次发生都记一条告警。
- `agent/created` 回调内任何异常都被 `syncAgent` / `syncEngine` 捕获并只记告警，不会阻断会话创建。

## 与手动 `/compact`、overflow 及模型切换的区别

| 入口 | 触发者与时点 | 是否看 `thresholdRatio` | 是否先修剪工具输出 | 结果与重试 |
| --- | --- | --- | --- | --- |
| 自动 pressure（本插件下调的阈值作用于此） | 上游 `agent/pre-step`，每次步骤开始前检查；`auto: true` 时注册 | 是：`tokenMeter` 测得已答复历史的压力达到 `resolveTargetPolicy(this.config, target)` 的阈值时压缩 | 否，保留工具结果原文 | 写成一条 checkpoint（摘要 + 按上游规则引用的近期对话）；失败按 `maxPressureFailures` 计数并暂停 |
| 模型切换检查 | 同一 `agent/pre-step`，本步选择的路由与上一条持久路由不同时；`auto: false` 时禁用 | 是：按目标路由的策略与同一 `this.config` 检查；历史必须降到目标阈值以下 | 否 | 失败报 `MODEL_SWITCH_COMPACTION_FAILED` 并保留原请求头，输入留在队列；成功后目标请求才继续 |
| 手动 `/compact`（`dsh-command-compact`） | 用户输入命令；`compactNow()` | 否，低于阈值也可压缩 | 否 | 空闲会话上的显式压缩；不带尾部保留；插件不拦截、不改变其行为 |
| context-overflow 恢复 | provider 确认 `CONTEXT_WINDOW_EXCEEDED` 后由 `agent/request-finish` 触发 | 否，绕过阈值与尾部预算 | 是，挂载了 `dsh-compaction-tool-result-pruner` 时先修剪工具结果 | 压缩所有已答复历史并包含未读工具结果；替换完成后才授权重试；本插件不触发也不修改这条路径 |

要点：

- 本插件**只改阈值**：自己不触发压缩、不写 checkpoint、不调用摘要模型或修剪器。自动 pressure 的选区、摘要、事务与失败策略仍是上游代码。
- 下调阈值会让自动 pressure 更早发生，因而更少走到 `/compact` 或 overflow；但 `/compact` 与 overflow 的语义保持原样，overflow 仍是最后的安全网。
- `/compact` 与 overflow 也读取同一个 `this.config`，所以它们使用同一组保留 / 摘要设置（本插件不改这些字段），只有 pressure 与模型切换检查按新阈值判断是否自动触发。

## 验证与测试

### 自动化检查

在仓库根运行：

```sh
pnpm --filter dsh-early-compaction build
pnpm --filter dsh-early-compaction typecheck
pnpm --filter dsh-early-compaction test
pnpm --filter dsh-early-compaction check
pnpm --filter dsh-early-compaction check:css
pnpm check:shape
```

测试文件与覆盖范围：

| 文件 | 覆盖 |
| --- | --- |
| `test/threshold.test.mjs` | `resolveTargetRatio`（默认 0.5、volatile 引用、plain number、非法比例）、`Config` 默认值与 volatile 元数据与下界、阈值 `min` 下调、显式更低值保留、`modelPolicies` 继承、`retainTail` / `retainRatio` 冲突跳过、`retainTail` + 显式 `retainTokens` 的 `retain-tokens-unverified` 保守跳过（顶层与 `modelPolicies` 显式 / 继承、`retainTail: false` 不检查、无需下调时仍 `unchanged`）、不支持结构跳过 |
| `test/activation.test.mjs` | 激活时扫描已运行主 / 子 Agent、`agentPresets.serviceFor` 优先与根服务回退、`agent/created` 与 `agent/status`（仅 running）、共享引擎幂等、清理恢复与外部替换、`loader/volatile-update` 重算（含 0.5 → 0.7 → 1 → 0.3、非法值、重新扫描、retain 冲突保留上次有效配置）、容错与告警去重 |
| `test/plugin-shape.test.mjs` | 包名 / 导出 / `package.json` 清单与脚本、patch、tsconfig、`contract.json` 的 21 条契约与基础文件存在性 |
| `test/client.test.mjs` | 百分比换算往返（UI 范围 1–90 的 0.1 步进）、`validatePercent` / `parsePercentInput`、`formatPercent` / `samePercent`、阈值估算公式与 `formatTokens`、快照取值、中英文文案键集合与占位符（含“只下调 / 不上调”与 1–90 范围）、设置行 order -10；`lib/client.js` 存在时还会经 `window.__ModuleLoader__` 做产物加载、导出与注册冒烟测试（不存在则跳过） |
| `test/run-all.mjs` | 按文件名顺序运行全部 `*.test.mjs` 并汇总；可传文件名片段只跑指定文件 |

### 手工验证

1. **插件与配置未被改写**：在「设置 → 插件」确认 `dsh-early-compaction` 已启用；查看 `compaction-basic` 所在行的配置，仍显示原阈值（插件只改运行中实例的 `config`，不改 profile / preset）。
2. **Host 日志**：应出现带 `[dsh-early-compaction]` 前缀的记录：
   - 激活：`[dsh-early-compaction] 已激活：目标 thresholdRatio=0.5（只下调、不上调）；复用原生 pressure 自动压缩，覆盖已存在及后续创建的主/子智能体`
   - 应用：`[dsh-early-compaction] 已应用（来源：activation-existing，Agent …）：thresholdRatio 0.9 -> 0.5`（新会话来源为 `agent/created`，已在运行后再次进入 running 为 `agent/status running`）
   - 跳过：`[dsh-early-compaction] 跳过 Agent …：…` 或 `跳过已有 Agent 的压缩引擎：…`
   - 停用：`[dsh-early-compaction] 已停用：恢复 N 个 compaction 引擎的原始配置`
3. **设置项**：打开 设置 → 通用设置 → 会话偏好，第一项（order -10）应看到「提前自动压缩」；输入框默认 50%，说明显示 `目标 50%，1M 窗口约 500K tokens 触发；只下调、不上调`（末尾无句号）。改成 30% 并点「应用」显示「已保存」后，说明更新为 `目标 30%，1M 窗口约 300K tokens 触发；只下调、不上调`，Host 日志出现 `检测到 thresholdRatio 配置更新为 0.3，重新计算已有引擎并扫描 Agent` 与 `已应用（来源：loader/volatile-update，已有引擎）：thresholdRatio 0.9 -> 0.3`，无需重启。改成 90% 并应用后，日志出现 `已恢复原始压缩配置（目标 thresholdRatio=0.9 不再需要下调，来源：loader/volatile-update）`，引擎恢复为原始配置对象。
4. **会话日志**：在一个 token 压力已超过目标阈值的会话里发下一条消息，应在下一步模型请求前看到原生压缩事件：`compaction/start` → `compaction/summary`（包含摘要、被替换区间 `shadowedRange` / `shadowedSeqs` 与 `shadowedTokenCount`）→ `compaction/end`，随后上下文占用 / token 读数下降。主智能体与子智能体都应表现一致。
5. **停用**：停用或卸载插件后，日志出现 `已停用：恢复 N 个 compaction 引擎的原始配置`；设置项消失；之后的新回合恢复原生阈值。已生成的 checkpoint 仍在会话里。

## 与升级的关系

- **依赖范围**：`package.json` 的 `engines.dsh` 声明 `>=0.4.0-alpha.1 <0.4.1-0`；实现按 DSH 0.4.0-rc.1 的 `compaction-basic` 运行时形态编写，不是上游公开 API 的长期保证。`contract.json` 的 21 条契约与 `pnpm --filter dsh-early-compaction check:css` 把关键运行时锚点变成显式校验：`BasicCompactionEngine.config` 是可写实例类字段、构造时 `resolveConfig`、原生 `agent/pre-step` 以 `pressure` 调 `compactIfNeeded`、`compactStepPressure` / `compactPressure` 每次动态读 `this.config`、`thresholdTokens` 公式、`resolveTargetPolicy` 的继承规则与 `retainRatio < thresholdRatio` 加载期校验、`compaction` 服务键与 `compactIfNeeded` / `compactNow` 抽象契约、`agentPresets.serviceFor` 隔离域、Agent `ctx` / `agents.list()` / `agent/created` / `agent/status` 与 `running` 字面量，以及 Loader 的 `loader/volatile-update` 事件与 volatile-only 提交派发。上游改名或移除时在构建后检查阶段失败，而不是静默失效。
- **升级 DSH 后**：依次运行 `pnpm --filter dsh-early-compaction build`（若客户端产物需要）、`typecheck`、`test`、`check:css`、`check:shape`；安装后按上面的手工验证确认 Host 日志有 `已应用`、设置项可写回、上下文超过目标阈值时确实出现 `compaction/start`。若引擎形态不再被识别，日志会给出 `跳过 Agent …` 的告警，原生压缩不受影响。
- **没有需要回滚的安装补丁**：本插件不改 DSH 安装文件，也不复制 preset，所以 DSH 升级不会覆盖或残留本插件的改动；唯一可能失效的是运行时 `config` 替换不再被上游读取。若未来上游把 `config` 改成不可写、或 pressure 计算不再读取实例 `this.config`，插件会跳过或无法改变阈值；此时应更新插件适配新形态，而不是修改 DSH 安装目录或 preset 绕过。
- **设置页与客户端**：浏览器半部需要先 `pnpm --filter dsh-early-compaction build` 生成客户端 bundle；升级后若设置项不出现，先确认构建产物与 `dsh.client` 装配。

## 源码与文档索引

| 路径 | 职责 |
| --- | --- |
| [`index.ts`](../dsh-early-compaction/index.ts) | Host 入口：配置校验、引擎查找（`agentPresets.serviceFor` / `agent.ctx.get`）、扫描与事件同步、`loader/volatile-update` 重算、安全恢复；日志前缀 `[dsh-early-compaction]` |
| [`src/threshold.ts`](../dsh-early-compaction/src/threshold.ts) | 纯阈值计算：`resolveTargetRatio`（支持 volatile 引用）、`lowerCompactionThresholds`（`min` 下调、`modelPolicies`、`retainTail` 冲突、冻结新配置） |
| [`src/engine.ts`](../dsh-early-compaction/src/engine.ts) | 运行中 compaction 引擎的最小结构识别 |
| [`src/client.ts`](../dsh-early-compaction/src/client.ts) | 浏览器半部入口：注册 locale 字典、经 `configForms.whileServed` + `slots.inject` / `slots.register` 注册设置行 |
| [`src/settings.tsx`](../dsh-early-compaction/src/settings.tsx) / [`src/settings-model.ts`](../dsh-early-compaction/src/settings-model.ts) | 设置行组件（输入、应用、错误 / 只读 / 已保存状态）与纯逻辑（百分比换算、校验、原生阈值估算、token 格式） |
| [`src/client-locales.ts`](../dsh-early-compaction/src/client-locales.ts) / [`src/settings.module.css`](../dsh-early-compaction/src/settings.module.css) | 设置行中英文文案与主题令牌样式 |
| [`src/css-modules.d.ts`](../dsh-early-compaction/src/css-modules.d.ts) | `*.module.css` 的 TypeScript 声明 |
| [`tsdown.config.mjs`](../dsh-early-compaction/tsdown.config.mjs) | 客户端构建配置，产出 `lib/client.js` 与 `lib/client.js.map`（两者已列入 `package.json` 的 `files`） |
| [`test/`](../dsh-early-compaction/test) | `threshold` / `activation` / `plugin-shape` / `client` 四组测试与 `run-all.mjs` |
| [`contract.json`](../dsh-early-compaction/contract.json) | 上游运行时契约清单（21 条，`pnpm check:css`） |
| [`README.md`](../dsh-early-compaction/README.md) | 使用者说明：安装、配置、设置项、验证与限制 |
| [`icon.svg`](../dsh-early-compaction/icon.svg) | 插件图标（50% 圆环仪表 + 逐级收窄的三条消息条，绿色渐变） |

相关文档：[仓库插件索引](README.md)、[插件作用边界](plugin-scope.md)、[插件挂载与生效](plugin-mounting.md)。
