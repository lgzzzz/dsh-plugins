# dsh-session-query-any：会话搜索跨工作区

> **概述**：上游会话查询工具只认调用方会话的 `cwd`，跨工作区的会话既搜不到也读不了。这个插件在宿主启动时改写上游编译产物里的 cwd 判定与守卫，让 `session_search`、`session_event_*`、`session_trace` 覆盖全部会话（包括调用方没有工作区的情况）；工具名、参数、分页与错误码保持原样。

-----

## 作用范围与边界

| 改写点 | 上游原行为 | 补丁后 |
|---|---|---|
| `executeSessionSearch()` 的 `sessionFilters.push({ kind: 'cwd', values: [cwd] })` | 跨会话搜索只返回与调用方 cwd 完全相同的会话 | 不再按 cwd 收窄 |
| `filterSessions()` 里的 `{ kind: 'cwd', values: [cwd] }` 子句 | `authorizeTarget()` 与 `authorizeSessionIds()` 用它在「按 id 读取」时判授权，取不到记录即未授权 | 只按 id 匹配，不再要求同 cwd |
| `headerAuthorized()` 的相等判定 | 取到记录后还要 `header.cwd === caller.header.cwd` | 恒为真 |
| `authorizeTarget()` / `authorizeSessionIds()` / `executeSessionSearch()` 开头的 `cwd === void 0` 守卫 | 调用方没有工作区时直接拒绝读取或搜索 | 删除守卫，没有 cwd 也按 id / 全库继续 |
| 工具描述与系统提示词 | 「in the caller workspace」「workspace-scoped」 | 改为「across every workspace」「cover every workspace」 |

**边界**：只改「范围」，不改「能力」——`session_send_message` 的 subagent 目标限制、归档会话拒绝、分页上限、`searchTimeoutMs` 与全部 `SESSION_QUERY_*` 错误码都不受影响。补丁作用在安装目录的编译产物上，所有会话共享。

**锚点检查**：八个锚点（搜索过滤 1、cwd 子句 2、header 判定 1、三处守卫各 1、两处文案各 1）逐个统计出现次数；必选锚点次数不符就整份放弃，不写半套补丁。写入前还会校验结果里不再残留 `kind: "cwd"`、`cwd === void 0`，且 `headerAuthorized()` 已改为恒真。补丁标记带版本（`dsh-session-query-any:v2`）；旧版无版本补丁会就地升级并补上守卫，但在写回前校验升级结果。

**卸载恢复**：干净首次打补丁时把原文写到上游产物旁的 `index.js.dsh-session-query-any.orig`。之后即使进程重启、内存里没有原文，卸载时也会在文件仍与补丁一致时从备份恢复；人工改过或上游升级覆盖后不会被误还原。旧版补丁会先按已知改写反向还原干净原文，并用「重新打补丁后与升级结果完全一致」做回放校验；通过就写备份，还原或回放不通过才告警无法自动恢复。DSH 停机时移除插件不会执行任何卸载钩子，需重装上游包或手动恢复。

**生效时机**：补丁写的是磁盘文件，而模块在首次挂载时可能已经导入。**首次打上补丁后要再启动一次** DSH 才运行新代码；旧版补丁升级同样要再启动一次。之后每次启动若上游是干净的（升级、重装），本插件重新打上，同样需要下一次启动生效。

## 为什么必须改源码

上游 `@deepseek-ai/dsh-tool-session-query` 的 `Config` 只有 `maxSearchResults` 与 `searchTimeoutMs`（生成的 `docs/config-catalog` 是穷尽清单），cwd 限制写在函数体里，没有配置开关；同名的历史版本（如 `0.2.3-alpha.1`）同样带 `kind: "cwd"` 过滤，所以也不能靠降版本绕开。

**替代方案对比**：在 profile 里另注册同名工具实现，能避免改安装目录，但要复制五个工具的 schema、结果渲染与分页逻辑，且上游升级后要跟着改；改服务层（包一层 `ctx.sessionQuery`）则会影响 Web UI 搜索等所有消费者，无法按调用方收窄。本插件选改写产物，是为了让模型看到的工具契约完全不变。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/patch.ts` | 纯函数补丁：八个锚点、四态结果、次数与结构校验、版本标记、旧版升级 |
| `index.ts` | 宿主入口：解析上游产物路径、原子写、原文备份、`ctx.effect` 挂载卸载恢复 |
| `test/patch.test.mjs` | 锚点改写、两处 cwd 子句、部分漂移放弃、结构校验、旧版升级、幂等 |
| `test/install.test.mjs` | 原文备份、跨「重启」恢复、旧版升级与失败路径 |
| `test/upstream.test.mjs` | 直接对本机安装的 0.3.0-rc.1 产物校验锚点（找不到 DSH 时跳过） |

## 失败与诊断

任何一步失败都只记一条告警、不动上游，插件挂载本身不会因为产物不可写而失败。诊断前缀是 `[dsh-session-query-any]`。

| 条件 | 诊断 | 结果 |
|---|---|---|
| 解析不到上游包 | `找不到 @deepseek-ai/dsh-tool-session-query 的安装位置` | 不启用 |
| 产物里缺必选锚点，或命中次数不符 | `未打补丁：锚点 … 命中 N 处，应为 M 处` | 整份放弃，不留半套补丁 |
| 有标记但结构校验失败 | `未打补丁：补丁结构校验失败 …` | 不写文件，保留现状 |
| 磁盘上已有完整标记 | `跨工作区补丁已在 … 上，跳过` | 视为已生效 |
| 已有标记但没有原文备份 | `补丁已生效，但原文备份不存在 …` | 不写文件；卸载无法自动恢复 |
| 写入失败 | `写入 … 失败` | 不启用 |

产物路径按 `DSH_INSTALL_DIR`、`process.argv[1]` 所在目录、`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh` 的顺序尝试解析。

## 验证

- 单元：`node test/run-all.mjs`（`patch` / `install` / `upstream` 三组，覆盖四态、次数不符、部分漂移、旧版升级、备份恢复与真实上游）。
- 上游：`pnpm check:upstream`（等价于 `node --test test/upstream.test.mjs`）；DSH 升级后先跑它。
- 实机（DSH 0.3.0-rc.1）：重启后系统提示词变成 `Search results are cursor-free and cover every workspace.`；`session_search` 一条查询返回 35 条命中，横跨 `lz-gds-order`、`lz-code` 与 `dsh-plugins` 三个 cwd；`session_event_read` 能直接读其他工作区会话的 `seq 0`，此前报未授权。

**已知症状**：候选结果多到需要翻页时，本会话自己的写入会推进索引世代，搜索报 `session history changed while paging; retry the complete search call`。加 `event_types` 等过滤收窄结果，或重试整次调用即可——与 cwd 补丁无关，是上游「分页不是稳定快照」的既定行为。

## 进一步探索

- [插件挂载、卸载与生效](plugin-mounting.md) —— 带宿主启动补丁的插件如何被替换与恢复。
- [dsh-changes-card-presentation](dsh-changes-card-presentation.md) —— 同一个「启动期改写上游产物」模式的另一个实例。
- [DSH 插件需求族与作用边界](plugin-scope.md) —— 这类补丁插件的定位。
