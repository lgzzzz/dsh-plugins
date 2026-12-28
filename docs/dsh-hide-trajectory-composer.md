# dsh-hide-trajectory-composer

会话切到「轨迹」视图时，底部那条浮在内容上的消息输入框**整块消失**；切回「对话」或别的视图，
输入框与它让出的下沿空白原样回来，草稿不丢。纯客户端插件：两条 CSS 声明，不改上游产物、
不注册槽位、不订阅状态、不碰 DOM。

-----

## 它做的是什么

| | 行为 |
|---|---|
| 命中条件 | 会话滚动口 `[data-conversation-scroll]` 的视图区里出现轨迹视图的槽位列表项行根 `[data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"]` |
| 隐藏范围 | 输入框座位 `[data-composer-seat]` 整块 `display: none`：输入卡片、待发送队列、工具行与挂在座位里的 dock 项一起消失 |
| 下沿空白 | 滚动口的 `--dsh-composer-height` 同时归零 0px——轨迹视图根按这个变量写的负下边距（`margin-block` 尾部）与账本按 `--dsh-trajectory-bottom-clearance` 让出的下沿空白一起收回，不留一条 152px 的空带 |
| 切回对话 | 行根随当前视图切回而消失，两条规则都不再命中：座位恢复 `display: flex` 并继续 sticky 贴底，滚动口的 `--dsh-composer-height` 恢复为外壳按座位实测高度写入的值（初值 152px） |
| 草稿 | 座位只是隐藏、没有卸载：草稿、附件与队列状态都留在会话输入状态里，切回对话时原文照旧 |
| 不改的东西 | 视图标签行（随时可切回对话）、轨迹视图内部（表格、时间轴、工具栏搜索框）、窗口宽度、滚动位置与字号 |

**已知边界**：待发送队列与座位里的 dock 项随输入框一起隐藏，轨迹页看不到排队消息；在轨迹页按
「聚焦输入框」的快捷键不会把焦点交给隐藏的座位，先切回对话。子智能体会话的轨迹页同样生效
（子会话本来就只读）。

-----

## 为什么是这个方案

0.4.0 的会话外壳里，输入框座位 `[data-composer-seat]` 是滚动口的第二个子节点，靠
`position: sticky; bottom: 0`（`z-index: 9`）贴在滚动口下沿；轨迹视图根是普通 flex 项，
靠 `z-index: 1; flex: 1 1 0; min-height: 0; margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px));
overflow: hidden` 撑满滚动口并延伸到座位下方。也就是说，轨迹页的输入框**压**在表格下沿，
而不是停靠在内容之后。视图根自身不再输出 `data-conversation-composer-overlay`——该标记已在
0.4.0 移除，规则不依赖它。

视图身份由 `conversation.view` 槽的列表项行根给出：槽位渲染器为胜出的注册项输出
`[data-slot-item]`，并把提供方包名写进 `data-plugin`；轨迹包以 id `trajectory` 注册，切到别的
视图时这个行根不存在。行根与出口都是 `display: contents`，本身没有布局盒，但属性选择器仍能
命中，后代选择器照常作用在轨迹视图子树上。

| 方案 | 结论 |
|---|---|
| 改上游会话外壳或轨迹包 | 改的是 npm 产物，升级即丢失；还会连带改掉对话页 |
| 注册 `conversation.composer` 链条目接管输入框 | 链是「替换 / 叠加」语义，overlay 下上游 fallback 仍会渲染；要藏还是得回到样式 |
| 把浮层改回停靠 | 要重做外壳布局与轨迹视图的下沿让白算式，超出「不显示输入框」这个要求 |
| **`:has()` + `display: none`（本实现）** | 一行关系，命中条件恰好是「当前视图是轨迹视图」（槽位行根的 `data-plugin` 为轨迹包名）；装 / 卸就是开 / 关 |

两条声明都带 `!important`：上游的座位显示 / sticky 规则（`.composerSeat { display: flex }` 与
`position: sticky; bottom: 0`）不带 `!important`，而外壳用行内样式把座位高度写进滚动口的
`--dsh-composer-height`，只有 `!important` 才能压过它。即便插件样式先于上游注入，结论也不变
（级联测试专门验证了「插件样式放最前」这一档）。

`:has()` 不是新增前提：DSH Web 的上游会话样式已经在大量使用它。

-----

## 文件职责

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-hide-trajectory-composer/src/client.ts) | 浏览器入口：在 `ctx.effect` 里装上样式，插件卸载时摘掉 |
| [`src/css.ts`](../dsh-hide-trajectory-composer/src/css.ts) | 两条规则：轨迹页隐藏座位、滚动口高度归零 |
| [`src/runtime.ts`](../dsh-hide-trajectory-composer/src/runtime.ts) | 插件 id（模块表 id、样式 `data-plugin`） |
| [`contract.json`](../dsh-hide-trajectory-composer/contract.json) | 上游契约（9 条） |
| [`index.ts`](../dsh-hide-trajectory-composer/index.ts) | 宿主半部空实现 |

`dsh.client.platform = web`、`immediately: true`：启动第一阶段就注册，样式在会话渲染前就位；
没有 `inject`（不依赖任何 Cordis 服务）。

-----

## 上游契约与静默失败

`pnpm --filter dsh-hide-trajectory-composer check:css` 在上游改名时显式失败，而不是让隐藏规则在页面上
静默失效（选择器落空不报错）：

| 失效的上游事实 | 页面上的表现 |
|---|---|
| 槽位渲染器不再给 list 行根写 `data-plugin`（提供方包名）/ `data-slot-item` | 选择器找不到轨迹视图行根，隐藏与高度归零都不生效，输入框重新浮在轨迹表格下沿 |
| 轨迹包不再在 `conversation.view` 槽注册 id 为 `trajectory` 的视图 | 列表项行根不再随轨迹视图出现，规则整条不命中 |
| 座位不再输出 `data-composer-seat` | 选择器找不到座位，输入框照常出现 |
| 滚动口不再输出 `data-conversation-scroll` | 选择器前缀落空，隐藏与高度归零都不生效 |
| 座位不再 sticky 贴底（`position: sticky; bottom: 0`） | 轨迹视图靠负下边距延伸到座位下方的前提变了，本插件是否仍然需要要重新评估 |
| 轨迹视图根不再以 `margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px))` 写负下边距 | 归零高度不再收起延伸到输入框下方的那段，需确认是否保留本插件 |
| 座位高度不再写进 `--dsh-composer-height` | 归零与轨迹视图的下沿让白对不上 |
| `--dsh-composer-height` 不再是 `length` / `inherits` 的注册属性 | 归零值与下沿算式的前提变了 |
| 轨迹视图不再按 `--dsh-composer-height` 让出下沿空白 | 归零不再收回空白，需确认是否保留第二条规则 |

-----

## 验证

```powershell
pnpm --filter dsh-hide-trajectory-composer build
pnpm --filter dsh-hide-trajectory-composer typecheck
pnpm --filter dsh-hide-trajectory-composer test        # 样式表 / 产物装配 / 真实浏览器级联
pnpm --filter dsh-hide-trajectory-composer check:css   # 上游契约（9 条）
```

- **样式表**：两条规则都在、都带 `!important`、都挂在 `:has([data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-trajectory"])`
  这个条件上（防「对话页输入框也被藏掉」的退化）。
- **产物装配**：把 `lib/client.js` 当浏览器 bundle 加载，断言它在 `ctx.effect` 里装上带
  `data-plugin` 的 `<style>`、内容与样式表一致，并随卸载摘掉。
- **级联**：从安装产物里抽出会话外壳（座位、视图区、滚动口）与轨迹视图根 / 账本的真实模块规则，
  按 0.4.0 结构在无头 Chrome 里搭对话页与轨迹页两份 fixture（滚动口带行内 `--dsh-composer-height: 152px`、
  sticky 座位、轨迹根负下边距）。断言两份列表项行根的 `data-plugin`（对话为 `ui-chat`、轨迹为轨迹包）、
  上游单独作用时座位 `flex` / sticky、轨迹根负下边距 `-152px`；插件生效后轨迹页座位 `none`、
  高度 0、滚动口 `--dsh-composer-height` 为 `0px`、轨迹根负下边距归零，对话页保持 `flex` / sticky /
  `152px`；以及「插件样式先于上游注入」时结论不变。
- **手工**：挂进 profile 后打开任一会话 → 点「轨迹」：底部输入框消失、表格占满整个滚动口、下沿
  不留空带；点「对话」：输入框回来，未发送的草稿与附件还在。

-----

## 与其他插件的关系

与 `dsh-conversation-reading-aids`（对话区阅读增强）、`dsh-keyboard-paging`（翻页补偿）互不重叠：
前者改对话视图内部呈现，后者只读滚动口与座位高度；本插件只在当前视图为轨迹视图时隐藏座位，
对话页的输入框、快捷键与翻页行为都不变。
