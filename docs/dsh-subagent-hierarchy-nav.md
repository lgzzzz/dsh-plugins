# dsh-subagent-hierarchy-nav

在**子智能体会话**的会话面板里加两栏：**「主智能体」**按从上到下的上级链列出主智能体与
各级上级，**「同级智能体」**按**父会话面板「子智能体」一栏的同一套顺序**列出同一个父会话下的
全部子智能体（**含当前会话**，那一行标为选中态）；点任一行都把主视图切到那个会话。纯客户端
插件，上游产物一行未改，从 profile 移除即恢复。

> 与它成对的是上游自带的「子智能体」一栏：那一栏往**下**看当前会话的子代理，这一栏往**上**
> 看当前会话的上级、往**旁边**看同级。会话标题栏的血缘面包屑也能回到上级与切到同级，但它
> 只在标题栏；这两栏让人留在面板里就能挑。

-----

## 它加的是什么

两栏都注册在槽位 `conversation.session.panel.section`，排在「改动请求」(100) 之后、
上游「子智能体」(200) 之前，从上往下依次是**上级 → 同级 → 下级**：

| | 主智能体（`id: subagent-parent`，`order: 190`） | 同级智能体（`id: subagent-siblings`，`order: 195`） |
|---|---|---|
| 出现时机 | 当前会话能认出父会话时。根会话没有任何上级，整节渲染为空 | 当前会话能认出父会话**且**该父会话的目录里不止自己一个子会话时；单个子智能体、根会话都整节渲染为空 |
| 内容 | 上级链从上到下的每一级一行 | 同一父会话下的**全部**子智能体一行一个，**含当前会话自己**；不含外部执行（没有本地会话可跳） |
| 排序 | 从上到下按层级 | 与父会话面板「子智能体」一栏**逐行同序**：运行中优先、其中回合开始更晚的更靠前，其余按最近活跃倒序，并列时保持目录顺序（见下） |
| 标题 | 会话标题，列表缺行时退回会话 id | 父会话目录里的创建标签 → 会话标题 → 子智能体名字 → 会话 id |
| 标签 | 链首不加（最顶层主智能体），其余带「上级智能体」 | 第二行只给不是「可继续」的行加：一次性 / 模式未知 |
| 当前会话 | 这一栏只往上，不含当前会话 | 当前会话那一行是**选中态**：行底选中填充 + 选中描边、标题加重、行尾换勾选标记、`aria-current`，且不是按钮（点了不跳走） |
| 点击 | 把主视图切到该会话，与点「子智能体」一行、点标题栏血缘面包屑同一条导航；面板是浮层时随后收起浮层。目标会话打不开时走它自己的错误 / 空状态；只有捕获到同步异常才只在 Console 告警、面板不收起 | 同左（当前会话那一行除外） |
| 行外观 | 本插件自己的行样式，几何照抄原生行 | **直接复用 DSH 原生会话面板行**：只写 `data-session-panel-row` 与 `data-row-part` 标记，行高、内边距、圆角、悬停底色、焦点环与省略号截断全部由 `ui-session-panel` 的样式表给出，与上游「子智能体」一栏同一套 |
| 状态点 | 运行中 `--dsw-alias-state-business-primary`，空闲 `--dsw-alias-state-idle-primary`；会话列表里没有它的行时按空闲显示 | 原生 `StateDot`：运行中 `ongoing`、其余 `idle`；会话列表里没有它的行时按空闲显示 |
| 悬停卡 | 无 | 原生 `conversation.session.panel.details` 工厂，与「子智能体」一栏同一张卡（全名 + 运行状态 · 创建方式） |
| 读屏 | 每行 `aria-label` 是「跳转到 {标题}」，运行中追加「（正在运行）」；状态点与箭头对辅助技术隐藏 | 可点行同上；选中行是「当前会话：{标题}」，运行中追加「（正在运行）」 |

三处取父会话的依据（与上游标题栏的血缘切换器一致），按可信度依次尝试：

1. 当前会话自己的 `subagent` 地址——从子会话打开时由会话历史带上；
2. 任一已持有会话的 `subagentCatalog` 投影里点名本会话——父会话的目录事件；
3. Host 会话列表行上的 `origin: 'subagent'` 与 `parentId`——页面重开后只剩这一条。

三条都不成立就不显示这一栏：不猜一个会跳错的会话。会话列表里查不到某一级时，那一行仍可点，
标题退回会话 id，状态按空闲。向上最多追 16 级，并跳过重复的 id，脏数据成环也不会转圈。

同级同样从这三条认父会话（认到的是**直接**父会话，不往上串），再读该父会话的
`subagentCatalog` 投影逐条取出子会话。父会话的投影不一定是现成的：页面重开后直接落在子
会话里时，这个 Client 可能还没读过它。那一轮同级栏渲染为空，同时经 `ctx.sessions.
refreshProjections(parentId)` 补读一次，读完由会话列表快照带新投影重新渲染。补读每个父会话
只发生一次，失败也不重试——面板不会为空一栏反复打网络请求。

### 行序与父会话面板一致

同级栏照上游 `ui-subagent` 的活动 `subagents` **复算同一套显示顺序**（0.3 起那一栏由
`ctx.sessionPanelActivities` 渲染，`subagentActivities` 给每项算出 `status` / `time`，
会话面板的 `groupActivityItems` 再把它分档排序）：

1. 运行中的（`status: running`）排在前面；组内按这一回合的开始时间
   （`subagentTiming.active.since`）倒序，拿不到时用目录里的创建时间；
2. 已结束的排在后面；组内按最后一回合的结束时间（`subagentTiming.lastTurnEndedAt`）倒序，
   拿不到时：最后一回合正常关闭的用会话最近更新时间，其余取它与目录创建时间中较晚的那个；
3. 两者都相同的保持目录顺序。

运行中的判定也与父会话面板同一份依据：先看会话状态表（`uiSession.sessionStatus`），
再退回会话列表行——目录里的孩子不一定带实时运行位，只用列表行会让两处的分档分叉。
于是「在主智能体面板里点某个子智能体」之后，同级一栏里这一行仍落在它刚才所在的位置，
两处看到的顺序是同一份。

上游那一栏把外部执行也排在同一张表里；这一栏把它们过滤掉不影响其余行的相对次序，
所以过滤后再排，顺序与父会话面板里同一些行逐行相同。上游这一栏只对**顶层列表**排序，
展开的分支用目录原始顺序——从展开的分支里点进子会话时，同级栏按本节规则排，可能与该
分支展开时的行序不同。


-----

## 为什么是这个方案

| 方案 | 结论 |
|---|---|
| 改上游 `ui-subagent` 包，把父会话加进「子智能体」一栏 | 语义拧着：那一栏的契约是「当前会话的子代理」；且改的是 npm 产物，升级即丢失 |
| 只靠标题栏血缘面包屑 | 已有，但不在会话面板里；用户要的是「面板里能看到、点一下就回去」 |
| **新增会话面板分区（本实现）** | 上游槽位本来就为插件分区留了位置；自带标题、可拖动排序、正文为空自动隐藏，不改上游一行 |
| 把同级并进「主智能体」一栏 | 一栏里混两类关系，标签得为每一行再加一次；分成两节后每节标题已经说明关系，也更合面板的拖动排序 |

-----

## 实现文件

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-subagent-hierarchy-nav/src/client.ts) | 浏览器入口：注册字典、挂样式、等分区槽、注册两栏；跳转与补读失败只告警 |
| [`src/component.tsx`](../dsh-subagent-hierarchy-nav/src/component.tsx) | 「主智能体」组件：读标准 props 的 `useSession` / `useSessions`，渲染上级行，点击切主视图 |
| [`src/lineage.ts`](../dsh-subagent-hierarchy-nav/src/lineage.ts) | 纯逻辑：三条取父依据的优先级、逐级向上、成环与深度上限 |
| [`src/siblings-component.tsx`](../dsh-subagent-hierarchy-nav/src/siblings-component.tsx) | 「同级智能体」组件：读标准 props 的 `useSessions` / `useSessionStatus`，用原生面板行标记 + 原生 primitives 渲染同级行，目录未读时催一次补读 |
| [`src/siblings.ts`](../dsh-subagent-hierarchy-nav/src/siblings.ts) | 纯逻辑：认直接父会话、读目录、标出当前会话、排除外部执行 / 重复、按父会话面板的规则排序、标题兜底 |
| [`src/registration.ts`](../dsh-subagent-hierarchy-nav/src/registration.ts) | 槽键 / 两个注册 id / 两句 `order` 与注册选项（纯模块，测试可直接 import） |
| [`src/styles.ts`](../dsh-subagent-hierarchy-nav/src/styles.ts) | 上级栏的行样式 + 同级栏选中行的一条原生行补充规则（挂一张 `<style>`） |
| [`src/locales.ts`](../dsh-subagent-hierarchy-nav/src/locales.ts) | 本插件字典（zh / en），标题按当前语言现取 |
| [`index.ts`](../dsh-subagent-hierarchy-nav/index.ts) | 宿主半部空实现 |
| [`check-css.mjs`](../scripts/check-css.mjs) + [`css-contract.json`](../dsh-subagent-hierarchy-nav/css-contract.json) | 上游分区槽 / 标准 props / 目录投影 / 补读方法 / 导航方法 / 原生行 DOM 契约 / 令牌的静态契约 |

`dsh.client.platform = web`、`immediately: true`：页面加载即挂，不等某个页面打开。
`inject = ['slots', 'locale', 'uiWorkspace', 'uiSession:sessionStatus']`：任一服务缺席时整项
不注册，不会抛出。状态表是硬依赖——同级栏的运行中判定与父会话面板同源；上游 `ui-subagent`
也把它列在 `inject` 里，所以装了会话面板的 web profile 里它一定在。`sessions` 不在这份名单里，
用 `ctx.get('sessions')` 按需取：它只用于补读父会话目录，缺席时只是补读不了，两栏照常显示。

同级栏用的 `StateDot` / `HoverCard` / `HoverCardGroup` / `Icon*` 来自
`@deepseek-ai/dsh-client-ui-primitives/client`。这个包在平台外部化基线里（运行时由 Web 外壳
提供，不进本插件产物），只作为 devDependency 参与类型检查。

-----

## 契约与静默失败

`pnpm --filter dsh-subagent-hierarchy-nav check:css` 在上游改名时显式失败，而不是让这一栏在页面上
静默消失或点了没反应：

| 失效的上游事实 | 页面上的表现 |
|---|---|
| 分区槽 `conversation.session.panel.section` 不再声明 / 渲染 | 整栏消失 |
| 标准 props 不再提供 `useSessions` | 算不出上级链与同级，两节都渲染为空 |
| 父会话的 `subagentCatalog` 投影改名 / 消失 | 「同级智能体」一栏永远为空而静默消失，「主智能体」不受影响 |
| `sessions.refreshProjections` 改名 | 补读不到父会话目录，同级要等用户先打开过父会话才可能出现 |
| 标准 props 不再提供 `useSessionStatus` | 拿不到实时运行位，运行中分档退回列表行，顺序与父会话面板可能不一致 |
| `subagentTiming` 投影改名 | 运行中的同级只能按创建时间排，与父会话面板的顺序不再一致 |
| 上游活动 id `subagents`、`subagentActivities` 或 `groupActivityItems` 改名 / 移除 | 两处顺序的规则需要重新核对（`check:css` 会显式失败提醒） |
| `uiWorkspace.openSession` 改名 | 行还在，点了不跳转 |
| `--dsw-*` 令牌改名 | 状态点、悬停 / 按下底色、焦点环静默失效 |

## 验证

```powershell
pnpm --filter dsh-subagent-hierarchy-nav build
pnpm --filter dsh-subagent-hierarchy-nav typecheck
pnpm --filter dsh-subagent-hierarchy-nav test        # 纯逻辑 + 产物装配
pnpm --filter dsh-subagent-hierarchy-nav check:css   # 上游契约
```

产物测试把 `lib/client.js` 当成浏览器里的独立 bundle 加载，断言两栏的注册与组件在
根会话 / 一级 / 多级 / 列表缺行 / 目录投影兜底时的元素树与点击动作，以及同级栏
含当前会话、当前行带选中标记、顺序与父会话面板一致、目录未读时催读父会话一次。

排序契约在 `test/siblings.test.mjs` 里用一份**独立复刻**的上游活动分档（`subagentActivities` + `groupActivityItems`）逐条对拍：
运行状态翻转、状态表比列表行新、运行中按回合开始时间排、新行落位，每种输入都要求两处
给出同一行序。上游规则一旦改动，这条对拍与 `check:css` 的活动 / 分档锚点一起提醒。

同级行的间距与原生行对齐靠的是「`body` 只有一个、且直接挂在行下」这条结构约束：原生样式表
用 `>` 定位 `body`，`body` 自己又是 `display: flex; gap: 8px; height: 28px`。多套一层
`body` 会让 `gap` 与行高各叠加一次，状态点与标题右移 8px、上下各溢出——行看着像自己一栏、
而不是同一个面板里的行。产物测试钉住了这条结构（`body` 的部件清单正好是 `icon` + `lines`）。

## 已知边界

- 只处理「从子会话往上 / 往旁边看」：根会话、以及本机认不出父会话的孤立会话，两栏都不显示。
- 同级只覆盖**同一个直接父会话**下的兄弟：父会话本身、叔伯与堂兄弟都不列。要看那一级，
  先用「主智能体」一栏跳上去。
- 父会话目录里记为外部执行的子智能体不列：它没有本地会话可跳转，列出来只会点了没反应。
- 上级会话若不在当前 Client 的会话列表里（比如已归档且未被保留），行标题显示它的会话 id。
- 同级行的标题优先取父会话目录里的创建标签，所以同一个会话在「子智能体」一栏与这里可能
  显示不同的字面：那边用创建标签与名字拼两行，这里只有一行。
- 跳转是**主视图切换**，不在右栏打开。要在右栏并排看上级会话，从左栏把该会话行**拖进右栏**
  （标题栏血缘面包屑与左栏点击都只切主视图）。
- **回到子会话没有左侧栏入口**：会话列表与会话搜索都不列 `origin === 'subagent'` 的子会话，
  标题栏血缘面包屑只向上（根会话上不渲染）。常规做法是在上级会话的面板「子智能体」一栏点它；
  另一种是先把子会话开在右栏，回来时从右栏点。这是 Product 的既有行为，不是本插件造成的，
  但这一栏让「切走」更常用，所以写在这里。
- 点击后当前会话的对话被替换，页面焦点随按钮卸载还给文档；键盘用户用面板开关（或会话列表）
  继续操作。
- 跳转本身是同步的：目标会话打不开时不会抛错，用户看到的是该会话自己的错误 / 空状态。
  代码里捕获的只是极端的同步异常（比如导航服务已销毁），那时只在 Console 告警、面板不收起。
