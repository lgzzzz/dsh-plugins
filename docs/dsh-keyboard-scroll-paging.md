# dsh-keyboard-scroll-paging：消息滚动口翻页补偿

> **概述**：这个插件只接管主对话滚动口的裸 `PageUp` / `PageDown` / `Space`：PageUp/PageDown 按「可见消息带」翻页（滚动口高度 − composer 高度 − 50px 重叠）并直接写入 `scrollTop`（不做缓动），Space 的原生翻页被吞掉。焦点真正落在左栏或右栏自己的滚动口里时，整次让位给原生，滚那一栏。

-----

## 作用范围与边界

| 键 | 焦点在正文里 | 焦点在别的分栏滚动口里 |
|---|---|---|
| `PageUp` / `PageDown` | 按可见消息带翻页，保留 50px 重叠，直接到位 | 不接管：原生滚焦点所在的那一栏 |
| `Space` | 吞掉，不翻页 | 同上，交给那一栏自己滚 |

**边界**：只在能算出可见消息带（滚动口与 composer 座位标记都在）时生效；输入框、按钮、终端 `.xterm`、模态层与内层可滚动区保持原生；焦点所在分栏没有可滚内容时回退到正文翻页。真正翻页前会先向滚动口派发一次 `beforematch` 阅读手势，让 Chat 释放消费历史页时保留的锚点——否则长会话中途加载历史后，锚点会把位置写回，PageUp/PageDown 看起来完全滚不动。不注册固定行、不读快捷键目录、不消费任何组合键。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/chat-paging.ts` | 纯几何决策（可见带步长、边界钳制、Space 屏蔽、内层让位）、直接翻页与 window 捕获监听 |
| `src/capture.ts` | `dsh-shortcut-utils/capture.ts` 的本地入口 |
| `src/client.ts` | 浏览器入口：只装翻页补偿 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-keyboard-scroll-paging/css-contract.json)（3 条）：`data-conversation-scroll`（消息滚动口）与 `data-composer-seat`（composer 座位，算可见带用），以及带搜索的菜单输出的 `data-menu-popup`（模态打开时让出翻页键）。构建后由 `pnpm check:css` 校验；任一锚点缺失时翻页补偿或让位判定静默失效，因此必须显式失败。

## 验证

- 单元：`test/chat-paging.test.mjs` 覆盖纯几何、直接翻页与连按、翻页前的阅读手势派发，以及假 document / window 下的命中、消费与让位。
- 手工：正文里 PageUp/PageDown 按可见消息带翻页；打开一个足够长的会话，向上翻到顶部触发历史页自动加载，继续按 PageUp / PageDown，位移应继续等于可见带步长；输入框与终端里是原生；焦点在左栏列表 / 右栏文件树时滚那一栏。

## 进一步探索

- [键盘接管（固定行与免聚焦桥接）](dsh-keyboard-bridge.md) —— 同一套捕获层判定的固定键与桥接。
- [翻页补偿机制](dsh-keyboard-scroll-paging/01-chat-paging.md) —— 可见带计算、让位判定与失败模式。
- [DSH 插件需求族与作用边界](plugin-scope.md)
