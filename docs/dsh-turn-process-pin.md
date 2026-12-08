# dsh-turn-process-pin：轮次过程锁定

> **概述**：这个插件把已结束轮次的中间过程锁定为展开：向 per-session Chat store 预写「展开」记录，新消息到达或回答结束后，上游的自动折叠不再收这一轮。锁定后标题右侧的展开箭头隐藏，标题保留为「已完成，用时 …」的标签。`⌘⌥.` 折叠键在 [`dsh-turn-process-collapse`](dsh-turn-process-collapse.md)，会跳过带锁的标题。

-----

## 作用范围与边界

| 环节 | 做法 |
|---|---|
| 写记录 | 从标题的 fiber 读 `turnProcess`（`{ spec, setOpen }`）或祖先的 `actions.setTurnProcessOpen`，写入 `{ turn, answerStep, collapsed: false }`；`setOpen` 在 `alwaysOpen` 时是 no-op，故优先走 store 动作 |
| 打标记 | 成功后给标题写 `data-turn-process-locked`（值为本实例 id，卸载时只撤自己加的锁） |
| 锁后表现 | 样式关掉指针交互与 hover、隐藏展开箭头；document 捕获阶段的 `click` 只拦截可信事件 |
| 作用域 | 主会话 `[data-slot="main.conversation"]` 内的 `[data-conversation-scroll]`；槽位标记缺席且全文档只有一个滚动口时才使用它，不锁右栏会话 |
| 失败收敛 | fiber 找不到、写入口缺席或抛错、标题折叠后重试耗尽 → 不锁、移除标记、保留可交互；连续多轮「有可折标题却没锁住」时告警一次 |

**已知边界**：上游把某轮标成不可折（穿插输入 / 无过程内容）时只能靠 `dsh-turn-process-collapse` 的封口收成组头形态；锁标记是两包之间唯一的约定，定义在 `dsh-turn-process-utils`，改名会同时改两边。记录是内存态，刷新即清。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/pin.ts` | 写入记录、打锁标记、样式、点击拦截、巡查与告警 |
| `src/fiber.ts` | 从标题 fiber 读 `turnProcess` 与 `setTurnProcessOpen` |
| `src/client.ts` | 浏览器入口：安装 / 卸载锁定器 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-turn-process-pin/css-contract.json)（18 条）：轮次过程标题、`aria-expanded`、箭头图标与 `chevron` 局部类名、三个计数属性、`turnProcess` / `setOpen` / `setTurnProcessOpen`、`answerStep`、主会话槽位与会话作用域，以及自检读取的平铺过程组锚点（`data-step-process` / `data-group-expanded-mode` / `data-chat-turn`）。

## 验证

- 单元：`pin.test.mjs` 覆盖写入路径降级、标记归属、巡查与停止条件；`fiber.test.mjs` 覆盖 fiber 读取与能力探测。
- 手工：让一个回合正常结束，再发送新消息——该轮过程保持展开、标题右侧箭头消失；若该轮本就不可折，按 `⌘⌥.` 后应收成组头形态。

## 进一步探索

- [轮次过程折叠](dsh-turn-process-collapse.md) —— `⌘⌥.` 折叠桥与封口。
- [dsh-ui-conversation-reading](dsh-ui-conversation-reading.md) —— 过程组展开体平铺（呈现层）。
- [DSH 插件需求族与作用边界](plugin-scope.md)
