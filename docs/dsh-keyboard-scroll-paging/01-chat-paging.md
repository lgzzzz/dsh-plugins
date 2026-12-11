# 消息滚动口的翻页补偿

> 本文件是 [dsh-keyboard-scroll-paging 说明](../dsh-keyboard-scroll-paging.md) 的第 8 册：PageUp/PageDown 按可见消息带翻页、按焦点把翻页交给别的分栏，以及 Space 原生翻页的屏蔽。

-----

## 概述

Chat 的消息滚动口把底部 sticky 的 composer 也算进 `clientHeight`。浏览器原生 PageUp/PageDown 按整个滚动口翻页，而读者实际能看到的消息带只有 `clientHeight - composerHeight`；两者相差 `composerHeight - 原生重叠量`，composer 较高或窗口较矮时每页会跳过明显一段内容。插件在 window 捕获阶段接管落在滚动口内的裸 PageUp/PageDown，按可见消息带重算步长并直接写入 `scrollTop`（不做缓动动画）；Space 的原生翻页直接吞掉。输入框、按钮、终端、模态层与内层可滚动区保持原生。

焦点决定这一次翻页翻哪里：左栏会话列表、右栏文件树 / 过程面板这些分栏各有自己的滚动口，焦点落在里面时插件整次让位，浏览器原生就会滚那一栏，而不是正文。右栏还有一层：把键盘交给页面时焦点常常落在 dockkit 的 pane 容器本身，而页面自己的滚动口是 pane 的后代，原生翻页找不到它；这时插件翻该页自己的内容滚动口，不会落到正文。

-----

## 1. 行为

| 键 | 焦点在消息滚动口内 | 焦点在别的分栏滚动口里 | 焦点在右栏页面自身 | 落在其它位置 |
|---|---|---|---|---|
| `PageUp` / `PageDown` | 按可见消息带翻页，保留 50px 重叠 | 不接管：原生滚焦点所在的那一栏 | 翻右栏页面的主要内容滚动口（可视面积最大的可滚容器），保留 50px 重叠 | 不接管，保持原生 |
| `Space` | 吞掉，不翻页 | 不接管：原生滚焦点所在的那一栏 | 不接管：原路径的正文屏蔽 / 分栏让位不变 | 不接管，保持原生 |

- 只处理**裸键**：带 Shift / Control / Alt / Meta 的组合留给页面、文本选择或输入控件。
- 只处理 `[data-conversation-scroll]` 内的目标；目标为 `<body>` 时用当前焦点或页面上唯一可见的滚动口解析，多栏同时可见且无法判定时不猜。
- 焦点所在的滚动口按 `composedPath()` 由内向外找：`overflow-y` 为 `auto` / `scroll` / `overlay` 且 `scrollHeight > clientHeight` 的第一个容器。链上找不到能滚的容器（短面板、没有可滚内容）时不拦，回退到正文翻页。
- 焦点在可见的右栏 pane 里、但不在任何滚动口上（pane 容器、页签、页面空白）时，按层序找该 pane 里可视面积最大的可滚纵向容器并翻页；找不到可滚内容、已在边界、面板收起或页面里有 `.xterm` 时不消费按键，但也**不回退正文**。
- Space 在 composer、按钮、输入框、下拉、终端、模态层，以及还能滚动的内层滚动区保持原样。
- 命中时只 `preventDefault()`，不 `stopPropagation()`；并在写 `scrollTop` 前向滚动口派发一次 `beforematch` 阅读手势，让 Chat 无论焦点在哪都先打断跟随动画、释放历史页消费留下的锚点（见下文「历史页消费后的锚点」）。
- 连按时每次都从当前位置继续叠加一页，不会从半路重新计算；到达顶部 / 底部后交回原生。

-----

## 2. 步长

```ts
const band = scroller.clientHeight - composer.offsetHeight
const step = Math.max(1, band - 50)
const next = clamp(scroller.scrollTop ± step, 0, scrollHeight - clientHeight)
```

- `50` 是 `PAGE_OVERLAP`：下一页仍能看到上一页最后一段内容。
- 翻页直接写 `scrollTop`，不做缓动、不排帧、不调用 `scrollTo({ behavior: 'smooth' })`；连按即在当前位置继续叠加一页，到底部时钳制到物理底部。
- 到达顶部 / 底部后让位给浏览器处理边界与滚动链；已在边界时 `PageUp` / `PageDown` 不拦原生。
- 1440×900、composer 128px 时，滚动口 824px、可见带 696px、步长 646px。

### 历史页消费后的锚点

Chat 消费一页更早的历史时会保留一个阅读锚点；锚点保留期间，它监听滚动口上的每个滚动事件并把位置写回锚点。插件的翻页在 window 捕获阶段处理：焦点在 `<body>` 时这一按不经过滚动口，焦点在 composer 时 Chat 的 `onIntent` 又主动忽略该 keydown，于是 Chat 从未收到读者手势，锚点一直保留——每次写入都被写回，长会话中途加载历史后 PageUp/PageDown 看起来完全滚不动（该现象已按「长会话 + PageUp 触发历史预置」实测复现）。

因此真正写入 `scrollTop` 之前，插件先向滚动口派发一次非冒泡的 `beforematch`。它是 Chat 阅读手势集合中的事件类型：Chat 收到后会 `stopPreserving()`、打断跟随动画，然后才轮到插件写位置；上游 `dsh-experimental-session-inspector` 也在程序化滚动前用同一方式释放锚点。事件不冒泡，`hidden="until-found"` 行自己的 `beforematch` 监听不会被误触发，也不会引起浏览器查找。只有 `page` 决策会派发；Space、边界、分栏让位与内层滚动让位都不改变 Chat 的锚点状态。

-----

## 3. 让位边界

以下情况不接管，事件原样交给浏览器或更近的滚动容器：

- 目标在 `.xterm` 内、模态 / 菜单 / 列表框中，或事件已被更早的处理器消费、正在输入法组合中；
- PageUp/PageDown 的目标是 `select`、`input`、`textarea`、`combobox`、`slider`、`spinbutton` 等自己有翻页语义的控件；
- Space 的目标是 `button`、`input`、`textarea`、`select`、`summary`、`video` / `audio`、`contenteditable` 或带对应 `role` 的控件；
- 目标与滚动口之间有一个还能沿该方向滚动的元素（过程组 body、代码块、长草稿输入框）：内层先滚，内层到边界后的下一次按键再交给外层；
- 焦点落在消息滚动口之外、且那里有一个还能滚的容器（左栏会话列表、右栏文件树 / 过程面板、弹层里的长列表）：整次交给原生，由浏览器滚焦点所在的那一栏，正文不动；
- 焦点在可见的右栏 pane 里、但不在任何滚动口上（pane 容器、页签、页面空白）：**接管**这一按，按层序找该 pane 里可视面积最大的可滚纵向容器并翻页；找不到可滚内容、已在边界、面板收起或页面里有 `.xterm` 时不消费按键，但不回退正文。焦点已经落在右栏自己的滚动口里时仍走上一条，整次交给原生；
- 滚动口里没有 `[data-composer-seat]`、composer 高度为 0，或可见带不为正：算不出补偿，保持原生；
- 多栏同时可见、目标与焦点都不在任何一个滚动口内：不猜归属。

-----

## 4. 失败模式与 DOM 契约

| 情况 | 行为 |
|---|---|
| `[data-conversation-scroll]` 消失或改名 | 找不到消息滚动口，翻页补偿退化为 no-op；原生 PageUp/PageDown 的越界与 Space 翻页回来 |
| `[data-composer-seat]` 消失或改名 | 算不出 composer 高度，退化为 no-op |
| composer 高度为 0 / 可见带 ≤ 0 | 不接管，保持原生 |
| 多个滚动口同时可见且无法从焦点判定 | 不接管，避免滚错栏 |
| 左栏 / 右栏分栏滚动口改名或换结构 | 不依赖具名选择器：按焦点链上的 `overflow-y` 与可滚范围判定；判定不到时退回正文翻页，不会报错 |
| `data-sidebar-right-session` 消失或改名 | 认不出右栏页面；焦点在 pane 容器上时退回正文翻页，右栏页面不动 |
| `data-sidebar-right-open` 消失或改名 | 分不清停靠面板是否展开；展开面板里的页面也会被判成不可见，右栏翻页不再生效（仍不会落到正文） |
| `data-dockkit-pane` / `data-dockkit-float` 消失或改名 | 定位不到页面容器；焦点在右栏页面自身时的翻页退回正文 |
| 右栏页面没有可滚内容、已在边界，或页面是终端 | 认领这一按但不消费、不滚动，正文不动 |
| 长会话中途加载历史后 PageUp/PageDown 不动 | 翻页前派发 `beforematch` 释放 Chat 的阅读锚点；若未来 Chat 移除该阅读手势，最坏退化回锚点写回，不会滚错 |
| 插件卸载 | window 捕获监听随 scope 释放，不再拦截任何键 |

`css-contract.json` 的 `conversation-scroll` / `composer-seat` / `sidebar-right-session` / `sidebar-right-open` / `dockkit-pane` / `dockkit-float` 六条契约在构建后校验这些锚点；锚点缺失时 `../scripts/check-css.mjs` 显式失败并写明退化后果。

左栏的分栏滚动口刻意不进 `css-contract.json`：它按结构读数判定，没有可 grep 的名字；上游把左栏换成别的容器时最坏退化成「焦点在分栏里也翻正文」，不误滚。

-----

## 5. 验证

```bash
node test/chat-paging.test.mjs   # 几何决策 + 直接翻页 + window 捕获行为
pnpm test                        # 全部测试
node ../scripts/check-css.mjs    # DOM 锚点契约
```

手测：打开一个有足够历史的消息滚动口，焦点放在消息区，按 PageDown / PageUp，滚动位移应等于 `滚动口高度 - composer 高度 - 50`；位移应立即到位（无缓动），连按应在当前位置继续叠加一页并在底部钳制；在消息区按 Space 不应滚动；在 composer 内按 Space 应正常输入空格。

历史加载：换一个足够长的会话，焦点留在 `<body>` 或 composer（即不点正文行），向上按 PageUp 直到触发历史页自动加载；加载完成后继续按 PageUp / PageDown，位移应继续等于可见带步长，不应停在原位。只在消息里点击行、让焦点经过滚动口时正常，不说明已修好——本插件就是在焦点不经过滚动口时补发阅读手势。

再看焦点归属：把焦点点到左栏一条会话行（左栏有可滚内容时）按 PageDown / PageUp / Space → 左栏自己滚动、正文不动；展开右栏并打开「工作区文件」，把焦点点到文件树里再按同一组键 → 文件树滚动、正文不动；焦点回到消息区 → 又按可见消息带翻正文。

最后看右栏页面自身：展开右栏，点右栏页面的空白处（或按 `⌘⌥K` / `Ctrl+Alt+K` 聚焦右边栏），焦点会落在 dockkit 的 pane 容器上；按 PageDown / PageUp → 该页自己的内容（过程面板、文件树、预览等）按可视高度翻页，正文不动；页面没有可滚内容时按键不动任何东西，正文也不动；终端页与焦点已在页面内滚动口（文件树行、代码块）时保持原生。
