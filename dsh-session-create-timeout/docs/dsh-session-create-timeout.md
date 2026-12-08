# dsh-session-create-timeout

> **概述**：给「新建会话」的创建请求加一个截止时间。Host 不回包时，这次创建按失败结束，
> 上游因此清掉它按工作区缓存的那次卡死尝试，并把失败显示成提示；下一次点击重新发请求，
> 不需要刷新页面。

## 它修的是什么

上游 `ui-workspace` 的 `startSession()` 不是每次新建会话都建一个新会话对象：它在这个工作区里
找一个空白会话复用，找不到才让 Host 建。这条路上有两层「看不到东西」：

- **复用命中**（设计如此）：当前选中的就是那个空白会话时，点「新建会话」选中同一个会话，
  列表不出现新行——这不是故障；
- **创建请求不回包**（本插件修的故障）：`connectBlank()` 把每个工作区「正在连接」的那次尝试
  缓存在自己的 map 里，只在它 settle 的 `finally` 里删除；而 `sessions.create()` 走的是一次
  没有超时的 fetch。Host 一旦在创建途中卡住（会话已经建了一半、响应丢失），这个 Promise
  就永远 pending：之后每次点击都只是 join 同一个 Promise——不发新请求、不报错、不导航、
  没有 toast，直到刷新页面。

缓存的是 Promise 本身，从外面无法作废，唯一能让它结束的办法就是让这次 create 以失败
settle。本插件包住 `ctx.sessions.create`，最多等 `CREATE_TIMEOUT_MS`（1 秒）：

1. 超时后以 `SessionCreateTimeoutError` reject；
2. 上游 `connectBlank` 的 `finally` 清掉这个工作区的缓存；
3. `openWorkspaceSession` 的 catch 走自有 `createFailed` 通道，弹出「创建失败」提示；
4. 下一次点击是一次全新请求。

超时之后 Host 才回包时只记一条告警：那次会话可能已经建好，下一次点击会复用它，不会重复建。

## 边界

- 只包 `sessions.create`（新建会话的唯一入口），不碰 `fork`、`prompt`、`rename`；
- 健康路径零改动：正常创建只需几十毫秒，定时器随即清掉；上限压到 1 秒后，冷启动 / 慢盘 /
  Host 正忙时可能误判——那次创建往往随后仍会成功，插件只记一条告警，下一次点击复用该会话；
- 只处理「创建请求不回包」。复用的空白会话本身不会失败，所以不涉及；
- 上游 `connectBlank` 成功后若导航已被别的导航打断（点了别的会话），上游会静默丢弃这次打开，
  本插件看不到那个决定，仍然可能在会话库里留下一个空白会话——那条路径不在本插件射程内；
- 提示文案由上游 `createFailed` 通道按错误的 `message` 显示，本插件只提供带秒数的一条句子；
- 若上游把 `create` 改名或从客户端服务上移除，本插件安静地不安装（`contract.json` 里有一条
  构建后契约，把这种情况提前变成一次显式失败）。

## 为什么不是改 DSH 本体

DSH 是安装目录里的发布包，改它会被下一次升级覆盖，也不进本仓库的版本控制。本仓库既有做法是
在客户端把上游入口包一层（`dsh-workspace-activity-sort` 就是这样包 `openWorkspace` 的），
所以这里同样只动公开入口 `sessions.create`，不读任何 `private` 字段，也不复制上游的复用逻辑。

## 挂载与验证

```bash
pnpm --filter dsh-session-create-timeout build
dsh plugin --profile web add ./dsh-session-create-timeout
```

验证脚本见仓库根 `.tmp-repro/repro-new-session-wedge.mjs`：扣住一次 `session/create` 的响应后
连点「新建会话」，装插件前连点都被吞掉（请求数不再增长）；装插件后 1 秒出现「创建失败」提示
（`Host 1 秒没有回包…`），再点一次即可正常建出会话——不再需要刷新页面。
