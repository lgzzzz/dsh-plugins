# 提前自动压缩（dsh-early-compaction）

> **English overview.** Pure Host plugin that makes `compaction-basic` condense conversations at a fixed pressure threshold. It sets the runtime `thresholdRatio` of the running `BasicCompactionEngine` instance to `0.5` — 500,000 tokens on a 1M-token window with the default 32,768 headroom — and sets the same `0.5` on any `modelPolicies` entry that explicitly sets `thresholdRatio`; entries without it keep inheriting the new top-level value, and other fields stay untouched. The original configuration object is never modified, raising and lowering both apply, and the native `agent/pre-step` pressure path is reused. It covers main agents and subagents, including agents already running, and restores the original configuration on disable or uninstall only while the engine still holds the plugin-written config. There is no settings page, configuration item, browser half, or build artifact: add the plugin directory and enable it.

`dsh-early-compaction` 只做一件事：把使用 `compaction-basic` 的会话的自动压缩阈值比例（`thresholdRatio`）固定设为 `0.5`。100 万 token 的窗口下，默认 `0.5` 对应 500,000 tokens 触发；引擎原本更高（例如 `0.9`）会被调低到 `0.5`，原本更低（例如 `0.3`）也会被调到 `0.5`。它不复制 preset、不修改磁盘上的 `compaction-basic` 配置，也不新增第二条压缩逻辑，而是只替换运行中引擎实例上的 `config`，让上游原有的 pressure 路径在新的阈值下工作。插件是纯 Host 插件，没有设置页或配置项。

## 概览

- **改什么**：运行中 `BasicCompactionEngine` 实例的 `thresholdRatio` 固定为 `0.5`。顶层 `thresholdRatio` 和显式设置了 `thresholdRatio` 的 `modelPolicies` 条目都设为 `0.5`；未显式设置的策略保持缺省，由上游按新的顶层值继承。上调、下调都生效；其他字段（`headroomTokens`、`retainTail` / `retainRatio` / `retainTokens`、`quote*`、摘要模型、`auto` 等）原样保留。
- **谁生效**：所有使用 `compaction-basic` 的 Agent，包括主智能体与子智能体；共享同一引擎的多个 Agent 只改一次，各自独立挂载引擎的各自处理。插件激活时扫描已在运行的 Agent，之后跟随 `agent/created` 与 `agent/status`（仅 `running`）。
- **怎么压缩**：仍是上游 `agent/pre-step` 里的同一个 `compactIfNeeded(agent, 'pressure', signal)`；选区、摘要、失败计数与暂停、模型切换检查全部沿用上游。
- **怎么恢复**：停用或卸载时，只有引擎当前的 `config` 仍是本插件写入的那一版才还原原配置；已被外部替换的引擎保留外部配置。已生成的压缩 checkpoint 保留。
- **怎么调**：没有可调入口：阈值固定为 `0.5`，插件没有配置项或设置页。

## 它改了什么

上游 `compaction-basic` 的自动压缩触发点是：

```text
floor(min(W × thresholdRatio, W − headroomTokens))
```

`W` 是路由模型声明的上下文窗口，`headroomTokens` 默认 32,768，`thresholdRatio` 默认 0.9。插件把 `thresholdRatio` 固定设为 `0.5`：

| 上下文窗口 `W` | 上游默认 `0.9` | 本插件固定 `0.5` |
| --- | --- | --- |
| 1,000,000 | 900,000 | 500,000 |
| 200,000 | 167,232 | 100,000 |

阈值随模型窗口缩放，**不是硬编码 500K**；小窗口下公式可能先被 `W − headroomTokens` 截断，此时改变比例未必改变该窗口的实际 token 阈值。

**固定值直接覆盖：**

- 顶层 `thresholdRatio` 设为 `0.5`；
- 显式写了 `thresholdRatio` 的 `modelPolicies` 条目也设为 `0.5`（例如显式 `0.9` 或 `0.2` 都变成 `0.5`）；
- 没有显式 `thresholdRatio` 的 `modelPolicies` 条目不被改写该字段，由上游按新的顶层值继承；
- 相对引擎原阈值，上调、下调都生效：原 `0.9` 变成 `0.5`，原 `0.3` 也变成 `0.5`。其他字段原样保留，原配置对象不被修改。

**兼容性提醒**：插件不检查、也不修改 `retainTail` / `retainRatio` / `retainTokens`。如果 `0.5` 与保留配置冲突（例如 `retainRatio` 不小于阈值，或保留的 token 数不小于触发阈值），上游会在运行期检查时报错，自动压缩告警并跳过本次，模型切换时的压缩会失败；请保证 `compaction-basic` 的保留设置与 `0.5` 兼容。

## 如何工作

1. 插件通过 `agentPresets.serviceFor(agent, 'compaction')` 找到该 Agent 当前生效的压缩服务（preset 隔离域），缺席或返回空值时回退 `agent.ctx.get('compaction')`。这样共享同一预设的 Agent 指向同一个引擎，不同预设各自挂载的引擎彼此独立。
2. 检查服务对象形态：需要 `compactIfNeeded` / `compactNow` 方法，以及带数字 `thresholdRatio` 与数组 `modelPolicies` 的 `config`。形态不符或有未知的 compaction 后端时跳过并告警。
3. 用 `applyThresholdRatio(current)` 基于当前 `config` 构造一个 `thresholdRatio` 为 `0.5` 的新冻结配置对象（连同新的 `modelPolicies` 数组与条目），再整体赋给 `engine.config`。原配置对象保持冻结且不被修改，preset 和磁盘上的配置也不变。
4. 写入后读回 `engine.config` 确认引擎接受了新对象；接受后才记录原始配置与已写入版本，之后同一引擎在 `config` 仍是本插件写入对象时重复同步直接跳过（幂等）。
5. 上游内置的 `agent/pre-step` 监听器下一次运行时从 `this.config` 读到 `0.5`，照常执行原来的 pressure 选区、摘要、失败计数 / 暂停与模型切换检查。压缩仍然只在**下一步**的 `pre-step` 触发；token 估算口径由上游 `tokenMeter` 决定。

若引擎的 `config` 被其它插件后来替换，本插件在下一次同步（通常是该 Agent 下一次进入 `running`）时发现当前值不等于自己写入的版本：丢弃旧记录，以当前配置为新基准重新计算并应用固定 `0.5`。

## 为什么是原生 pressure 语义

- **只改一个输入，不复制流程**：压缩的选区、摘要请求、checkpoint 写入、并发与取消、失败计数与暂停、模型切换时的 pressure 检查都在上游同一个引擎实例里。插件不注册自己的压缩监听器，也不发第二条摘要请求，因此不会出现双重压缩或两套失败策略。
- **不碰其它入口**：不会调用 `context-overflow` 路径，也不会在压缩前修剪工具输出；`/compact` 手动压缩保持原样。
- **不改 preset 和安装文件**：只替换运行中实例的 `config`，没有需要随 DSH 升级重新打的补丁；引擎不匹配时安全跳过，原生压缩照常工作。

## 限制与跳过策略

| 情况 | 行为 |
| --- | --- |
| 找不到 `compaction` 引擎，或引擎不提供 `compactIfNeeded` / `compactNow`、`config` 不可读 | 跳过并告警（每个引擎 / Agent 只告警一次），不改原生压缩 |
| 引擎 `config` 结构不支持（不是对象、`thresholdRatio` 缺失或不在 `(0, 1]`、`modelPolicies` 不是数组、条目不是对象或显式 `thresholdRatio` 非法） | 跳过并告警，保持原配置 |
| `compaction-basic` 的 `auto: false` | 插件不改 `auto`；该模式下上游不注册自动压缩监听，插件无法触发自动压缩 |
| `0.5` 与 `retainTail` 的保留配置冲突 | 插件不检查、不修改 `retain*`；上游在运行期报错或拒绝该次压缩，需保证保留设置与 `0.5` 兼容 |
| 引擎原阈值高于或低于 `0.5` | 直接覆盖顶层与显式策略的 `thresholdRatio` 为 `0.5`；上调、下调都生效 |
| 引擎 `config` 已被其它插件替换 | 停用时不还原，保留外部配置；下一次同步以当前值为新基准重新应用 `0.5` |
| 写入被引擎拒绝或写入后读回不一致 | 告警并保留当前配置 |
| profile 重新组合 / 重挂插件 | 旧实例先按恢复规则还原仍归本插件写入的引擎，新实例再应用固定 `0.5` |
| 停用 / 卸载 | 只还原仍等于本插件写入版本的引擎；不撤销已生成的压缩 checkpoint |
| 窗口与触发时机 | 阈值随窗口缩放；压缩仍只在下一步 `pre-step` 触发；估算口径由上游 `tokenMeter` 决定 |

插件不修改 `headroomTokens`、`retainTail` / `retainRatio` / `retainTokens`、`quoteRatio` / `quoteTokens`、摘要模型等设置，也不改变 `agent/pre-step`、`/compact` 或 overflow 路径。

## 安装与启停

本插件是纯 Host 插件，没有客户端产物，安装时无需构建；直接添加目录并启用即可：

- 在「设置 → 插件」里选择「添加插件」，填本地目录 `/Users/lz/dsh-plugins/dsh-early-compaction` 并启用；
- 或使用 `plugin_manager` 的 `install_bundle` 安装该绝对目录；
- 或命令行：

```sh
dsh plugin --profile web add /Users/lz/dsh-plugins/dsh-early-compaction
```

启用后：

- **立即生效**：装配时已在运行的主 / 子智能体与之后创建的 Agent 都会接入；正在运行的 Agent 无需重启。
- **固定阈值**：运行时固定写入 `thresholdRatio` 为 `0.5`，不可配置。
- **停用 / 卸载**：阈值恢复为原配置（只恢复仍归本插件所有的引擎），不撤销已有 checkpoint；对之后的新回合生效。

修改 Host 源码后，在「设置 → 插件」里重开本插件（或编辑 profile 的 `cordis.patch.yml`）触发重组合即可生效。

## 验证方法

1. **看插件行**：在「设置 → 插件」确认 `dsh-early-compaction` 已启用；`compaction-basic` 行的配置仍显示原阈值（插件不改磁盘 / preset 配置）。插件没有设置页或配置项。
2. **看宿主日志**：启用后应出现带 `[dsh-early-compaction]` 前缀的日志，例如：
   - 激活：`[dsh-early-compaction] 已激活：目标 thresholdRatio=0.5（固定）；…`
   - 应用：`[dsh-early-compaction] 已应用（来源：activation-existing，Agent …）：thresholdRatio=0.5`
   - 停用后：`[dsh-early-compaction] 已停用：恢复 1 个 compaction 引擎的原始配置`
   - 跳过时：`[dsh-early-compaction] 跳过 Agent …：…`
3. **看会话日志**：在上下文压力已超过 `0.5` 对应阈值的会话里发下一条消息，应先出现原生压缩 checkpoint（`compaction/start`，随后摘要与替换记录）再发送模型请求；会话日志里能看到 `compaction/start` 与压缩后的 token 数。主智能体与子智能体同样适用。若 `compaction-basic` 原本配置了更低的阈值（例如 `0.3`），启用后阈值变为 `0.5`，压力在 `0.3` 与 `0.5` 之间的会话不会提前压缩。
4. **看关闭效果**：停用或卸载后，阈值对之后的新回合恢复原生值；已有压缩记录保留。

## 测试命令

```sh
pnpm --filter dsh-early-compaction typecheck
pnpm --filter dsh-early-compaction test
pnpm --filter dsh-early-compaction check
pnpm --filter dsh-early-compaction check:css
pnpm check:shape
```

自动化测试覆盖固定 `0.5` 对 `0.9` 的下调与对 `0.3` 的上调、显式 `modelPolicies` 写入 `0.5` 与未显式条目继承、其他字段保留与原配置只读、retain 冲突不跳过、不支持引擎跳过、运行时 `config` 外部替换与安全恢复、Agent 扫描与事件接入、共享引擎幂等、告警与日志容错，以及 Host-only 包清单、无浏览器导出与 18 条契约。

## 文件结构

| 路径 | 职责 |
| --- | --- |
| `index.ts` | Host 插件入口：导出 `name` / `inject` / `apply`；查找运行中引擎，扫描已有 Agent，监听 `agent/created` 与 `agent/status`，应用固定 `0.5` 并安全恢复配置 |
| `src/threshold.ts` | 纯阈值计算：导出 `TARGET_THRESHOLD_RATIO = 0.5` 与 `applyThresholdRatio`，把顶层与显式 `modelPolicies` 条目设为 `0.5`、保留其他字段、冻结新配置 |
| `src/engine.ts` | 运行中 compaction 引擎的结构识别（`compactIfNeeded` / `compactNow` 与配置轮廓） |
| `test/threshold.test.mjs`、`test/activation.test.mjs`、`test/plugin-shape.test.mjs`、`test/run-all.mjs` | 阈值逻辑、Host 装配与恢复、插件形状 / 契约，以及测试汇总入口 |
| `cordis.patch.yml` | 只插入本插件的挂载行 |
| `contract.json` | 上游运行时契约清单（18 条，`pnpm check:css`） |
| `locale/en.json`、`locale/zh.json` | 插件管理器的标题与说明（纯文本，不设 `meta.detail`，详情页回退到本 README） |
| `icon.svg` | 插件图标：50% 圆环仪表 + 逐级收窄的消息条 |
| `docs/dsh-early-compaction.md` | 指向仓库根维护者文档的指针 |

维护者与排障说明见 [docs/dsh-early-compaction.md](../docs/dsh-early-compaction.md)；仓库插件索引见 [docs/README.md](../docs/README.md)。
