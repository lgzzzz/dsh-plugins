# plugin_manager 自动授权（Git 操作需审批例外）

> **概述**：本插件让 `plugin_manager` 的调用不再弹授权卡，但**操作对象是 Git 操作需审批插件
> （`dsh-git-approval-guard`）时仍会让用户确认一次**。它只挂在 `tools/pre-execute` 与
> `approval/request` 两条现有通路上，宿主半部一个文件，没有客户端 UI，也不改任何上游代码。

-----

## 1. 为什么需要一个插件

`plugin_manager` 每次执行前都会先请求把沙箱从当前模式升级到 `danger-full-access`
（`approveEscalation`，见 `@deepseek-ai/dsh-plugin-manager` 的 `src/tools.ts`）。这条
升级请求走的是通用的用户审批链路 `ctx.approval.request(...)`：

- 会话策略是 `approval: 'never'` 时，服务在分发前直接拒绝，谁也放不进来；
- 策略是 `'ask'` 时，才按 `approval/request` 瀑布依次问应答者，第一个返回
  `allowed-once` 的应答者生效，后面的人（包括浏览器里的授权卡）就被短路。

所以"免授权"不是绕开审批，而是**在这条瀑布最前面替用户答一次**。浏览器授权卡的宿主侧
转发监听是普通注册的，本插件用 `{ prepend: true }` 排到它前面——仓库里的
`dsh-float-active-workspaces` 已经在同一条事件上用同一手法做只观察的先手。

## 2. 行为

| `plugin_manager` 调用 | 结果 |
| --- | --- |
| `list_plugins` / `list_bundles` / `list_version_exemptions` | 不弹卡 |
| `set_plugin` / `set_bundle` / `install_bundle` / `remove_bundle`，目标不是 `dsh-git-approval-guard` | 不弹卡 |
| `set_version_exemption`（含 `acceptRisk` 参数） | 不弹卡（版本豁免的**风险接受**仍由工具参数要求用户明确同意，见第 4 节） |
| 任一动作，`target` 或 `approvedBuilds` 命中 `dsh-git-approval-guard` | **恰好一张授权卡**；用户允许后执行，拒绝则调用失败且 profile 不变 |

命中即确认的形态（大小写不敏感的子串匹配）：

```
set_plugin          target = "dsh-git-approval-guard"
set_bundle          target = "dsh-git-approval-guard"
remove_bundle       target = "dsh-git-approval-guard"
install_bundle      target = "/home/<user>/dsh-plugins/dsh-git-approval-guard"
install_bundle      target = "dsh-git-approval-guard@2.5.0"
set_version_exemption target = "dsh-git-approval-guard@0.4.0-alpha.1"
install_bundle      approvedBuilds 里出现 "dsh-git-approval-guard"
```

判定刻意偏保守：只要候选串里出现这个名字就先问人，宁可多弹一次卡。保护名单是
`index.ts` 里的常量 `PROTECTED_TARGETS`，要保护别的插件就改那一行。

## 3. 实现：两条通路，一个标记

1. **`tools/pre-execute`**：先 `await next()` 让上游其它网关表态；只有上游是 `allow`、
   工具名是 `plugin_manager`、且参数命中保护名单时，才把决策换成 `{ kind: 'ask' }`。
   `ask` 的 `reason` 以本插件独占的前缀 `dsh-protected-plugin:` 开头，同时提供
   `displayReason`（中英文）给授权卡。
2. **`approval/request`**（`prepend: true`）：
   - `toolName !== 'plugin_manager'` → 原样 `next()`；
   - `reason` 以 `dsh-protected-plugin:` 开头（就是自己刚发的那张卡）→ 原样 `next()`，
     交给浏览器 / ACP 应答者问人；
   - 其余 `plugin_manager` 的审批（即工具自身的 danger-full-access 升级）→ 直接
     `allowed-once`。

这样受保护调用只问一次：`pre-execute` 的卡问人，用户允许后工具继续，它内部的升级审批
被本插件认领，不再弹第二张。

**为什么不用 reason 里的参数**：`plugin_manager` 的升级 reason 里确实带着
`JSON.stringify(args)`，但那是上游拼给人看的文本。本插件改读 `exec.arguments`
（注册表已解析好的结构化参数），只把 reason 当"自己发的卡"的标记，避免跟着上游文案漂移。

## 4. 边界与失败模式

- **不绕过 `approval: 'never'`**：该策略在分发前拒绝。所以"完全访问 + 从不询问"预设下，
  受保护调用会被**直接拒绝**（无法授权），这是刻意的 fail-closed。
- **没有应答者就拒绝**：headless / 未连接 UI 时 `ask` 得到 `unavailable`，工具以
  `APPROVAL_UNAVAILABLE` 失败，不会静默放行。
- **安装脚本与版本豁免的风险接受不免**：`install_bundle` 的 `approvedBuilds` 与
  `set_version_exemption` 的 `acceptRisk` 是工具参数层面的用户同意，本插件不填、也不替用户填。
- **只约束 `plugin_manager` 这一条路径**：直接编辑 profile 的 `cordis.patch.yml`、改
  `dsh-git-approval-guard` 源码或停用本插件，都不在本插件管辖内。
- **保护判据是子串**：`dsh-git-approval-guard` 这一行将来若并入别的 bundle（目标名变化），需要同步
  `PROTECTED_TARGETS`，否则会漏判。
- **与工作区上浮的小副作用**：`dsh-float-active-workspaces` 也在同一条审批瀑布最前面观察。
  被本插件短路的那次 `plugin_manager` 不算"等用户"，工作区不会上浮；真正弹卡的受保护调用
  仍会照常上浮。
- **停用即恢复原状**：在「设置 → 插件」里关掉本行（或 `set_plugin` 置 `enabled: false`）
  后，`plugin_manager` 回到每次都要授权的行为，无需重启。

## 5. 安装与验证

本插件是普通的本地 bundle（`dsh.bundle.patch`，宿主半部 `index.ts` 由 Node Type Stripping
直载）。安装路径与其它插件相同：

```bash
dsh plugin --profile web add /home/lgzzz/dsh-plugins/dsh-auto-approve-plugin-manager
```

或在会话里让模型调用 `plugin_manager { action: 'install_bundle', target: '<上面的绝对路径>' }`
——这一次安装本身仍会弹一张卡（插件还没生效，这是预期的最后一张"安装卡"）。

验证：

1. `plugin_manager { action: 'list_plugins' }`：不应出现授权卡，直接返回结果；
2. 对 `dsh-git-approval-guard` 发一次无副作用的受保护调用（例如
   `set_version_exemption` 撤销一条不存在的豁免）：应出现**一张**卡，且不再出现第二张；
3. 拒绝那张卡后，调用以 `APPROVAL_REJECTED` 失败，profile 不变。

## 6. 卸载

在「设置 → 插件」里停用或移除本行，或
`dsh plugin --profile web remove dsh-auto-approve-plugin-manager`。卸载只是去掉这两条监听，
不触碰 profile 里其它行，也不修改 `dsh-git-approval-guard` 的任何状态。

## 7. 测试

```bash
cd dsh-auto-approve-plugin-manager
node test/run-all.mjs      # 形状 / 保护目标矩阵 / 审批短路
pnpm typecheck             # tsc --noEmit
```

仓库级 `pnpm check:shape` 也会校验包名、patch id、图标、locale 与 `docs/README.md` 表行。
