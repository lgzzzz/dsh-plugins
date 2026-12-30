# dsh-early-compaction：提前自动压缩

> **概述**：`dsh-early-compaction` 是纯 Host 插件，把运行中 `compaction-basic` 引擎的自动压缩阈值比例（`thresholdRatio`）固定设为 `0.5`（1M 窗口约 500,000 tokens），让主智能体与子智能体在下一步 `pre-step` 按这个阈值触发原生 pressure 压缩。顶层与显式设置 `thresholdRatio` 的 `modelPolicies` 条目都直接写为 `0.5`，未显式设置的策略继承新顶层值，其他字段原样保留；相对引擎原阈值，上调、下调都生效。它只替换引擎实例上的运行时 `config`，不复制预设、不改磁盘配置、不加第二条压缩调用；停用或卸载时只还原仍归本插件所有的引擎，已生成的压缩 checkpoint 保留。插件没有设置页、配置项或浏览器半部。

## 背景：0.9 的 900K 与 0.5 的 500K

上游 `@deepseek-ai/dsh-compaction-basic`（DSH 0.4.0-rc.1 安装包 `src/config.ts`、`src/index.ts`）在构造 `BasicCompactionEngine` 时用 `resolveConfig()` 解析配置并 `deepFreeze`，其中：

- `thresholdRatio` 默认 `0.9`；
- `headroomTokens` 默认 `32_768`；
- 自动压缩的触发阈值是 `floor(min(W × thresholdRatio, W − headroomTokens))`，`W` 是当前路由模型声明的上下文窗口。

因此上游默认与插件固定值的差别是：

| 窗口 `W` | 上游默认 `0.9` | 本插件固定 `0.5` |
| --- | --- | --- |
| 1,000,000 | 900,000 | 500,000 |
| 200,000 | 167,232 | 100,000 |
| 60,000 | 27,232 | 27,232（被 `W − headroom` 截断） |

`0.5` 不是硬编码的 500K：触发点始终由窗口与 headroom 计算，1M 窗口只是最常被引用的例子。小窗口下 `W − headroomTokens` 可能先成为上限，此时改变比例未必改变实际 token 阈值。

阈值 `0.5` 低于上游默认 `0.9`，因此默认场景下会更早压缩：下一步请求前保留更多空闲窗口，降低走到 provider 溢出或输出上限截断的机会，代价是更早丢失逐字保留的历史细节、摘要请求更频繁。若引擎原本配置了更低的阈值（例如 `0.3`），插件会把它调到 `0.5`，压缩相应更晚、保留更多历史。阈值固定为 `0.5`，没有配置项或设置页可以调整。

## 作用范围与边界

**做：**

- 只改运行中引擎 `config` 上的 `thresholdRatio`：顶层与显式设置 `thresholdRatio` 的 `modelPolicies[].thresholdRatio` 都固定设为 `0.5`；未显式写 `thresholdRatio` 的 `modelPolicy` 不补写字段，由上游按新顶层值继承；其他字段原样保留。相对引擎原阈值，上调、下调都生效（例如 `0.9 → 0.5`、`0.3 → 0.5`）。
- 覆盖所有使用 `compaction-basic` 的 Agent：主智能体、子智能体；共享同一预设 / 引擎的只处理一次，独立挂载引擎的各自处理；包括插件激活时已在运行的 Agent。
- 停用或卸载时，仅当引擎当前 `config` 仍是本插件写入的对象才还原原配置；外部替换过的引擎保留当前配置；不撤销已写入会话日志的压缩 checkpoint。

**不做：**

- 纯 Host：没有浏览器半部、设置页或配置项，安装时无需构建产物。
- 不复制、不修改 `standard` 等 preset，不改 profile / 磁盘上的 `compaction-basic` 配置，不修改 DSH 安装目录里的任何文件。
- 不新增监听器或第二条压缩调用；不调用 `compactIfNeeded(..., 'context-overflow', ...)`；不先修剪工具输出。
- 不修改 `headroomTokens`、`retainTail` / `retainRatio` / `retainTokens`、`quoteRatio` / `quoteTokens`、摘要模型、`maxPressureFailures`、`auto` 等设置。
- 不检查、不跳过 `retainTail` 与固定阈值 `0.5` 的冲突。保留配置与 `0.5` 不兼容时，由上游在运行期检查并报错（见[失败与跳过策略](#失败与跳过策略)）；保持两者兼容是 `compaction-basic` 配置责任。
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
- 结构识别（`src/engine.ts`）要求对象自身有 `compactIfNeeded`、`compactNow` 两个函数，`config` 是非数组对象且含数字 `thresholdRatio` 与数组 `modelPolicies`；读取时任何异常都按「不支持」处理。这只是最小轮廓，比例与配置结构的合法性由 `src/threshold.ts` 再检查。
- 新配置由 `src/threshold.ts` 的 `applyThresholdRatio()` 构造：顶层 `thresholdRatio` 固定设为 `TARGET_THRESHOLD_RATIO`（`0.5`），显式 `modelPolicies[i].thresholdRatio` 也设为 `0.5`，未显式设置的条目保持缺省；其余字段通过对象展开原样保留。新顶层对象、新的 `modelPolicies` 数组与其中的新条目都被 `Object.freeze`；原配置及其嵌套对象不被修改，仍是上游冻结的那一份。结构不支持时返回 `undefined`，不产生新配置。
- 写入是 `engine.config = result`，随后读回并确认 `engine.config === result` 才记录原配置与已写入配置。写入抛错或读回不一致都会告警并保留当前引擎配置。
- `original` 保存的是应用前的 `engine.config` 对象引用；`applied` 是本插件写入的对象引用。两者用于幂等与恢复的精确比较。

**契约的脆弱处**：类型层面的 `readonly` 并不保证未来运行时仍允许赋值；上游若改为不可写属性、在构造时捕获 `config`、改变配置字段名或把 pressure 计算搬到别处，插件可能写入失败/跳过，或者写入成功但阈值不再被读取。当前形态由 `contract.json` 静态核对，并由 `test/` 下的引擎对接测试覆盖；升级后需要重新运行这些检查并做手工验证（见[与升级的关系](#与升级的关系)）。

## 覆盖路径、幂等与恢复

### 查找与接入时机

`index.ts` 的 `apply(ctx)`：

1. 注册 `agent/created`（`agent/created` 是 serial 且被 await 的事件；回调内捕获异常只告警，不阻断会话创建）与 `agent/status`（只处理 `status === 'running'`，给外部替换后的修复留入口）。
2. 立即遍历 `ctx.agents.list()`，为插件激活前已在运行的 Agent 补一次同步（来源 `activation-existing`）。枚举失败只告警，后续事件仍会同步。

日志里的来源字段会标明这次同步由什么触发：`activation-existing`、`agent/created` 或 `agent/status running`。

### 幂等与共享引擎

`apply()` 按引擎对象维护记录（原配置与已写入配置）：

- 若当前 `engine.config` 仍是本插件写入的对象，同一引擎重复同步直接返回，不重复写、不重复记日志。共享预设的主智能体与子智能体指向同一引擎时只改一次；独立 preset 各自挂载引擎时各改一次。
- 已记录引擎的 `config` 被外部替换（`engine.config !== applied`）时，旧记录作废，以当前 `config` 为新基准（新的 `original`）重新应用固定 `0.5`。

### 停用 / 卸载时的恢复

`ctx.effect` 的清理函数先移除两个监听器（`agent/created`、`agent/status`），再调用 `restoreAll()`：

- 对每条记录，只有 `engine.config === applied` 时才写回 `original` 并读回确认；恢复成功计数并记日志 `已停用：恢复 N 个 compaction 引擎的原始配置`。
- 已被外部替换的引擎不覆盖，计数并记日志 `停用时检测到 N 个 compaction 引擎的配置已被外部替换，保留当前配置不恢复`。
- 已写入会话日志的压缩 checkpoint 不撤销、不修改；恢复只影响之后的新回合 / 下一次 pressure 检查。正在运行的 Agent 不需要重启。
- 若 profile 重新组合 / 重挂插件（例如改动其它层导致重新装配），旧实例按上述规则还原仍归本插件写入的引擎，新实例再应用固定 `0.5`。

## 失败与跳过策略

| 情况 | 检测位置 | 行为 |
| --- | --- | --- |
| 读取 `agentPresets` 或 `agent.ctx.get('compaction')` 抛错 | `lookupEngine` | 告警一次，跳过该 Agent |
| 找不到 `compaction` 服务 | `lookupEngine` | 告警一次 `跳过 Agent …：未找到 compaction 引擎…`，不处理 |
| 服务不是可识别的 `BasicCompactionEngine` 形态（缺 `compactIfNeeded` / `compactNow`、`config` 不可读或形状不符） | `asCompactionEngine` | 告警一次 `跳过 Agent …：…不是可识别的 BasicCompactionEngine…`，不改原生压缩 |
| 引擎 `config` 不是对象、`thresholdRatio` 缺失或不在 `(0, 1]`、`modelPolicies` 不是数组、条目不是对象或显式 `thresholdRatio` 非法 | `applyThresholdRatio`（返回 `undefined`） | 告警一次并跳过，不写入 |
| `0.5` 与 `retainTail` 的保留配置冲突（`retainRatio` 不小于阈值，或保留 token 数不小于触发阈值） | 上游运行期 `resolveCompactSpec` | 插件不检查、不修改 `retain*`，也不跳过；上游抛 `TargetPressureConfigError`：自动 pressure 告警并跳过本次，模型切换压缩失败。需保证保留设置与 `0.5` 兼容 |
| 引擎原阈值高于或低于 `0.5` | `applyThresholdRatio` | 直接覆盖顶层与显式策略为 `0.5`；上调、下调都生效，不跳过 |
| `engine.config = …` 抛错，或写入后读回 `!== 新配置` | `syncEngine` | 告警并保留当前引擎配置；不记录新应用 |
| `compaction-basic` 的 `auto: false` | 上游行为 | 插件不改 `auto`；该模式下上游构造时不注册自动压缩监听，pressure、模型切换检查与 overflow 恢复都不会自动运行，插件无法触发自动压缩（仅手动 `/compact` 等显式入口可用） |
| 停用时引擎 `config` 已被外部替换 | `restoreAll` | 保留外部配置，不恢复 |
| 日志服务本身抛错 | `info` / `warn` 的 try/catch | 静默忽略，不影响装配与会话创建 |

说明：

- `applyThresholdRatio` 只读不写原配置；跳过路径不会留下半应用的改动。
- 告警按归属对象去重：同一个引擎 / Agent 只告警一次，找不到归属对象时全局只告警一次；枚举 Agent 失败以及清理 / 恢复失败不走这套去重，每次发生都记一条告警。
- `agent/created` 回调内任何异常都被 `syncAgent` / `syncEngine` 捕获并只记告警，不会阻断会话创建。

## 与手动 `/compact`、overflow 及模型切换的区别

| 入口 | 触发者与时点 | 是否看 `thresholdRatio` | 是否先修剪工具输出 | 结果与重试 |
| --- | --- | --- | --- | --- |
| 自动 pressure（本插件固定 `0.5` 作用于此） | 上游 `agent/pre-step`，每次步骤开始前检查；`auto: true` 时注册 | 是：`tokenMeter` 测得已答复历史的压力达到 `resolveTargetPolicy(this.config, target)` 的阈值时压缩 | 否，保留工具结果原文 | 写成一条 checkpoint（摘要 + 按上游规则引用的近期对话）；失败按 `maxPressureFailures` 计数并暂停 |
| 模型切换检查 | 同一 `agent/pre-step`，本步选择的路由与上一条持久路由不同时；`auto: false` 时禁用 | 是：按目标路由的策略与同一 `this.config` 检查；历史必须降到目标阈值以下 | 否 | 失败报 `MODEL_SWITCH_COMPACTION_FAILED` 并保留原请求头，输入留在队列；成功后目标请求才继续 |
| 手动 `/compact`（`dsh-command-compact`） | 用户输入命令；`compactNow()` | 否，低于阈值也可压缩 | 否 | 空闲会话上的显式压缩；不带尾部保留；插件不拦截、不改变其行为 |
| context-overflow 恢复 | provider 确认 `CONTEXT_WINDOW_EXCEEDED` 后由 `agent/request-finish` 触发 | 否，绕过阈值与尾部预算 | 是，挂载了 `dsh-compaction-tool-result-pruner` 时先修剪工具结果 | 压缩所有已答复历史并包含未读工具结果；替换完成后才授权重试；本插件不触发也不修改这条路径 |

要点：

- 本插件**只改阈值**：自己不触发压缩、不写 checkpoint、不调用摘要模型或修剪器。自动 pressure 的选区、摘要、事务与失败策略仍是上游代码。
- 固定 `0.5`：原阈值更高时自动 pressure 更早发生，原阈值更低时更晚；`/compact` 与 overflow 的语义保持原样，overflow 仍是最后的安全网。
- `/compact` 与 overflow 也读取同一个 `this.config`，所以它们使用同一组保留 / 摘要设置（本插件不改这些字段），只有 pressure 与模型切换检查按新阈值判断是否自动触发。

## 验证与测试

### 自动化检查

在仓库根运行：

```sh
pnpm --filter dsh-early-compaction typecheck
pnpm --filter dsh-early-compaction test
pnpm --filter dsh-early-compaction check
pnpm --filter dsh-early-compaction check:css
pnpm check:shape
```

测试文件与覆盖范围：

| 文件 | 覆盖 |
| --- | --- |
| `test/threshold.test.mjs` | `TARGET_THRESHOLD_RATIO` 为 `0.5`、固定 `0.5` 写入（`0.9 → 0.5` 下调、`0.3 → 0.5` 上调）、显式 `modelPolicies` 条目写成 `0.5`、未显式条目继承、retain 冲突照常写入、其他字段与原配置不变、不支持结构返回 `undefined` |
| `test/activation.test.mjs` | 固定 `0.5` 覆盖已运行主 / 子 Agent 与后续 created / running（含从 `0.3` 上调、idle 不处理）、`agentPresets.serviceFor` 优先与根服务回退、共享引擎幂等、清理恢复与外部替换、缺少服务 / 不支持结构与写入异常只告警一次、日志容错 |
| `test/plugin-shape.test.mjs` | Host 导出（`name` / `inject` / `apply`）、`package.json` 的 Host-only 清单 / 脚本 / 依赖、`cordis.patch.yml`、`tsconfig.json`、`contract.json` 的 18 条契约与基础文件存在性 |
| `test/run-all.mjs` | 按文件名顺序运行全部 `*.test.mjs` 并汇总；可传文件名片段只跑指定文件 |

### 手工验证

1. **插件与配置未被改写**：在「设置 → 插件」确认 `dsh-early-compaction` 已启用；查看 `compaction-basic` 所在行的配置，仍显示原阈值（插件只改运行中实例的 `config`，不改 profile / preset）。插件没有设置页或配置项。
2. **Host 日志**：应出现带 `[dsh-early-compaction]` 前缀的记录：
   - 激活：`[dsh-early-compaction] 已激活：目标 thresholdRatio=0.5（固定）；…`
   - 应用：`[dsh-early-compaction] 已应用（来源：activation-existing，Agent …）：thresholdRatio=0.5`（新会话来源为 `agent/created`，已在运行后再次进入 running 为 `agent/status running`）
   - 跳过：`[dsh-early-compaction] 跳过 Agent …：…`
   - 停用：`[dsh-early-compaction] 已停用：恢复 N 个 compaction 引擎的原始配置`
3. **会话日志**：在一个 token 压力已超过 `0.5` 对应阈值的会话里发下一条消息，应在下一步模型请求前看到原生压缩事件：`compaction/start` → `compaction/summary`（包含摘要、被替换区间 `shadowedRange` / `shadowedSeqs` 与 `shadowedTokenCount`）→ `compaction/end`，随后上下文占用 / token 读数下降。主智能体与子智能体都应表现一致。若 `compaction-basic` 原本配置了更低的阈值（例如 `0.3`），启用后阈值变为 `0.5`，压力在 `0.3` 与 `0.5` 之间的会话不应提前压缩。
4. **停用**：停用或卸载插件后，日志出现 `已停用：恢复 N 个 compaction 引擎的原始配置`；之后的新回合恢复原生阈值。已生成的 checkpoint 仍在会话里。

## 与升级的关系

- **依赖范围**：`package.json` 的 `engines.dsh` 声明 `>=0.4.1-alpha.1 <0.4.2-0`；实现按 DSH 0.4.0-rc.1 的 `compaction-basic` 运行时形态编写，并已对照 0.4.1-alpha.1 的运行时复核，不是上游公开 API 的长期保证。`contract.json` 的 18 条契约与 `pnpm --filter dsh-early-compaction check:css` 把关键运行时锚点变成显式校验：`BasicCompactionEngine.config` 是可写实例类字段、构造时 `resolveConfig`、原生 `agent/pre-step` 以 `pressure` 调 `compactIfNeeded`、`compactStepPressure` / `compactPressure` 每次动态读 `this.config`、`thresholdTokens` 公式、`resolveTargetPolicy` 的继承规则、`compaction` 服务键与 `compactIfNeeded` / `compactNow` 抽象契约、`agentPresets.serviceFor` 隔离域、Agent `ctx` / `agents.list()` / `agent/created` / `agent/status` 与 `running` 字面量。上游改名或移除时在 `check:css` 阶段失败，而不是静默失效。`contract.json` 不包含 `retainRatio` 的加载期校验条目。
- **升级 DSH 后**：依次运行 `pnpm --filter dsh-early-compaction typecheck`、`test`、`check:css`、`check:shape`；安装后按上面的手工验证确认 Host 日志有 `已应用`、上下文超过目标阈值时确实出现 `compaction/start`。若引擎形态不再被识别，日志会给出 `跳过 Agent …` 的告警，原生压缩不受影响。
- **没有需要回滚的安装补丁**：本插件不改 DSH 安装文件，也不复制 preset，所以 DSH 升级不会覆盖或残留本插件的改动；唯一可能失效的是运行时 `config` 替换不再被上游读取。若未来上游把 `config` 改成不可写、或 pressure 计算不再读取实例 `this.config`，插件会跳过或无法改变阈值；此时应更新插件适配新形态，而不是修改 DSH 安装目录或 preset 绕过。
- **纯 Host**：安装与升级都不涉及客户端产物或构建步骤，本插件由 Host 直接加载。

## 源码与文档索引

| 路径 | 职责 |
| --- | --- |
| [`index.ts`](../dsh-early-compaction/index.ts) | Host 入口：引擎查找（`agentPresets.serviceFor` / `agent.ctx.get`）、扫描与事件同步、固定写入 `0.5`、安全恢复；日志前缀 `[dsh-early-compaction]` |
| [`src/threshold.ts`](../dsh-early-compaction/src/threshold.ts) | 纯阈值计算：导出 `TARGET_THRESHOLD_RATIO = 0.5` 与 `applyThresholdRatio`，把顶层与显式 `modelPolicies` 条目设为 `0.5`、保留其他字段、冻结新配置；不支持时返回 `undefined` |
| [`src/engine.ts`](../dsh-early-compaction/src/engine.ts) | 运行中 compaction 引擎的最小结构识别 |
| [`test/`](../dsh-early-compaction/test) | `threshold` / `activation` / `plugin-shape` 三组测试与 `run-all.mjs` |
| [`contract.json`](../dsh-early-compaction/contract.json) | 上游运行时契约清单（18 条，`pnpm check:css`） |
| [`README.md`](../dsh-early-compaction/README.md) | 使用者说明：安装、配置边界、验证与限制 |
| [`icon.svg`](../dsh-early-compaction/icon.svg) | 插件图标 |

相关文档：[仓库插件索引](README.md)、[插件作用边界](plugin-scope.md)、[插件挂载与生效](plugin-mounting.md)。
