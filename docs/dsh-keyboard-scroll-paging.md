# dsh-keyboard-scroll-paging：消息滚动口翻页补偿

> **概述**：这个插件只接管主对话滚动口的裸 `PageUp` / `PageDown` / `Space`：PageUp/PageDown 按「可见消息带」翻页（滚动口高度 − composer 高度 − 50px 重叠）并直接写入 `scrollTop`（不做缓动），Space 的原生翻页被吞掉。焦点真正落在左栏或右栏自己的滚动口里时，整次让位给原生，滚那一栏；把键盘交给右栏页面（焦点在 pane 容器 / 页签 / 页面空白）时，翻该页自己的内容滚动口，不再落到正文。

-----

## 作用范围与边界

| 键 | 焦点在正文里 | 焦点在别的分栏滚动口里 | 焦点在右栏页面自身 |
|---|---|---|---|
| `PageUp` / `PageDown` | 按可见消息带翻页，保留 50px 重叠，直接到位 | 不接管：原生滚焦点所在的那一栏 | 翻右栏页面的主要内容滚动口（可视面积最大的可滚容器），保留 50px 重叠；页面没有可滚内容时不动任何东西 |
| `Space` | 吞掉，不翻页 | 同上，交给那一栏自己滚 | 不动：仍走原路径（正文的 Space 屏蔽 / 分栏让位） |

**边界**：只在能算出可见消息带（滚动口与 composer 座位标记都在）时生效；输入框、按钮、终端 `.xterm`、模态层与内层可滚动区保持原生；焦点所在分栏没有可滚内容时回退到正文翻页（右栏页面例外：它只认领按键、不回退正文）。真正翻页前会先向滚动口派发一次 `beforematch` 阅读手势，让 Chat 释放消费历史页时保留的锚点——否则长会话中途加载历史后，锚点会把位置写回，PageUp/PageDown 看起来完全滚不动。不注册固定行、不读快捷键目录、不消费任何组合键。

## 文件职责

| 文件 | 职责 |
|---|---|
| `src/chat-paging.ts` | 纯几何决策（可见带步长、边界钳制、Space 屏蔽、内层让位）、直接翻页与 window 捕获监听 |
| `src/rightbar-paging.ts` | 右栏页面解析（Session / pane / 浮动容器）、页面内容滚动口查找（BFS，跳过隐藏子树）、按页面自己的可视高度翻页 |
| `src/capture.ts` | `dsh-shortcut-utils/capture.ts` 的本地入口 |
| `src/client.ts` | 浏览器入口：只装翻页补偿 |

## 上游契约与校验

清单在 [`css-contract.json`](../dsh-keyboard-scroll-paging/css-contract.json)（7 条）：`data-conversation-scroll`（消息滚动口）与 `data-composer-seat`（composer 座位，算可见带用）、带搜索的菜单输出的 `data-menu-popup`（模态打开时让出翻页键），以及右栏页面的 `data-sidebar-right-session` / `data-sidebar-right-open` 与 dockkit 的 `data-dockkit-pane` / `data-dockkit-float`（焦点在右栏页面自身时定位那一页）。构建后由 `pnpm check:css` 校验；任一锚点缺失时翻页补偿、让位判定或右栏翻页静默失效，因此必须显式失败。

## 验证

- 单元：`test/chat-paging.test.mjs` 覆盖纯几何、直接翻页与连按、翻页前的阅读手势派发，以及假 document / window 下的命中、消费与让位；P⑥ 覆盖右栏：pane 容器 / 页签 / 页面空白上翻页面内容、滚动口内让位、短页面不回退正文、终端页让位、浮动页、收起面板与隐藏子树。
- 手工：正文里 PageUp/PageDown 按可见消息带翻页；打开一个足够长的会话，向上翻到顶部触发历史页自动加载，继续按 PageUp / PageDown，位移应继续等于可见带步长；输入框与终端里是原生；焦点在左栏列表 / 右栏文件树时滚那一栏；点右栏页面空白（或按 `⌘⌥K` / `Ctrl+Alt+K` 聚焦右边栏）后按 PageUp/PageDown，右栏页面自己滚动、正文不动。

## 进一步探索

- [键盘接管（固定行与免聚焦桥接）](dsh-keyboard-bridge.md) —— 同一套捕获层判定的固定键与桥接。
- [翻页补偿机制](dsh-keyboard-scroll-paging/01-chat-paging.md) —— 可见带计算、让位判定与失败模式。
- [DSH 插件需求族与作用边界](plugin-scope.md)
