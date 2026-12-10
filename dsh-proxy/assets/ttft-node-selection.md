<!-- 仅用户触发：插件把本技能注册为 modelInvocable: false、userInvocable: true，
     因此它不进入模型目录，模型也无法用 skill 工具加载；唯一入口是用户消息里的
     /ttft-node-selection。改成对模型可见会让每个会话的目录都带上它。 -->

# 按真实请求选出口节点

## 这份技能解决什么问题

「哪个节点最快」不能用 TCP 握手延迟回答。握手只证明连得上，而真正决定体验的是：从本机发出请求，经这个节点到 API 拿到第一个字，一共多久。同一个节点对 A 服务可能很快、对 B 服务可能很慢，因为差异在网络路径和对端的接入位置，不在节点本身。

本技能给出的做法是：**给每个候选节点开一个独立的本地 socks 入站，让同一份真实请求分别经不同节点发出，按首字节耗时排序。** 一个 curl 进程就能量，不需要造轮子搭压测框架。

候选里还包括一个 **直连（`direct`）基线**：不经过任何节点、从本机直接发出同一个请求。某些 API 直连比所有节点都快，
没有这条基线就会在「节点都能通」时误选一个绕远路的出口；反过来，直连被重置或超时也说明该服务必须走节点。

本技能固定服务两个 API 提供方：**OpenCode Go** 和 **Command Code**，不扩展其它服务。两者的端点、模型 id 和鉴权头见下文「两个目标端点」。

它不预设任何节点或代理订阅：候选集合每次从插件当前导入的全部节点生成，正文与脚本都不写死
出口名（tag）、节点名、订阅 id 或订阅名。换节点、换订阅、增删订阅之后重跑同一命令即可，不用改本技能。

配套脚本 `scripts/ttft.mjs` 已经实现了整套流程，正常情况直接跑它。正文里的相对路径都相对于
本技能的基准目录（DSH 加载技能时给出该目录）；从别处调用时先 `cd` 过去。

## 先判断是否适用

四条同时成立才值得做：

- 目标 API 需要代理（域名在分流规则里指向节点）；
- 候选节点（含直连）在 2 个以上，且想按「实际快慢」而非地理位置挑；
- 目标是流式接口（`stream: true`），或至少能拿到可计时的首字节；
- 手上已有能用的凭据，且愿意为测量花掉几次真实调用。

不适用：只想知道节点通不通（用 `proxy_latency_test`）；HTTP 非流式接口（`time_starttransfer` 含完整响应生成时间，排出来的是吞吐不是 TTFT）；没有真实 key（拿 401 计时毫无意义）。

## 节点与订阅无关

- **节点无关**：候选就是 `~/.dsh/proxy/config.generated.json` 里的全部 outbound（含内置 `direct`），正文与脚本都不点名任何出口；`--nodes` 只是可选的缩减条件，不写就测全部。
- **订阅无关**：脚本不读订阅记录，也不按 `subscriptionId` 过滤。节点来自哪份代理订阅不影响测量与排序；新增或删除订阅后，重跑同一命令就会覆盖新库存。
- **出口名怎么拿**：需要缩候选时，从 `proxy_routing_read` 的 `exits` 或 `proxy_nodes_list` 的 `nodes[].tag` 取当前出口名，不要凭记忆写；规则里的 `out` 也只能写这些出口名。

## 前置条件

| 依赖 | 检查方式 | 缺失时怎么办 |
| --- | --- | --- |
| `xray` 可执行文件 | `which xray` | `brew install xray` |
| 插件已导入节点并选中过一个 | `proxy_status` 显示 `nodeCount > 0` | 先导入订阅 |
| 带凭据的节点定义 | `~/.dsh/proxy/config.generated.json` 存在 | 启动一次内核（面板点启动）即生成 |
| API 凭据 | `~/.dsh/.credentials.yaml` 的 `refs` 里有对应 key | 在 DSH 里配置该 provider |
| `curl` | 系统自带 | — |

**凭据只在 `~/.dsh/proxy/config.generated.json` 里**，这是插件启动内核时写下的完整配置，节点条目带 uuid/password。不要去订阅 URL 里重新解析，也不要把它复制进工作区。

## 两个目标端点

技能只测下面两个提供方，端点和 DSH 的 provider 配置（`~/.dsh/profiles/web/cordis.patch.yml` 里的 `opencode-go`、`command-code`）保持一致。两者都走 **Anthropic Messages 协议**，不是 `/chat/completions`。

| 服务 | 完整端点 | model | 必需请求头 |
| --- | --- | --- | --- |
| OpenCode Go | `https://opencode.ai/inference/go/anthropic/v1/messages` | `deepseek-v4.1-flash` | `x-api-key: $OPENCODE_GO_API_KEY`、`anthropic-version: 2023-06-01`、`x-opencode-session: <每次唯一>` |
| Command Code | `https://api.commandcode.ai/provider/v1/messages` | `deepseek/deepseek-v4.1-flash` | `x-api-key: $COMMAND_CODE_API_KEY`、`anthropic-version: 2023-06-01` |

- `url` 是完整端点（provider 的 `baseURL` 后面补 `/v1/messages`），不是 base URL。
- OpenCode 缺 `x-opencode-session` 会直接返回 `400 MissingSessionID`，该出口的样本全部作废；脚本每次请求都生成新值。
- 请求体是 `{ model, max_tokens, stream: true, messages }`；Anthropic 协议里 `max_tokens` 必填。
- DSH 里这两个 provider 的 `baseURL` 或协议若有变化，先同步 `scripts/ttft.mjs` 的 `TARGETS`，再改本表，否则量到的不是真实调用走的链路。

## 测量

### 跑脚本

以下命令都在本技能的基准目录下执行：

```bash
# 全量：候选是插件当前全部节点，不需要知道它们来自哪份订阅
node scripts/ttft.mjs --provider opencode,commandcode --rounds 2 --mode cold,warm --budget 120 --connect-timeout 5

# 缩候选：出口名从 proxy_routing_read 的 exits 里取，逗号分隔
node scripts/ttft.mjs --provider opencode,commandcode \
  --nodes <出口名1>,<出口名2>,direct \
  --rounds 2 --mode cold --budget 60
```

示例里的 `<出口名…>` 是占位符，换成当前真实 tag；直接照抄会因为没有匹配的出口而报错。
省略 `--nodes` 时连 `direct` 一起测；只想复核直连基线就写 `--nodes direct`。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `--nodes` | 全部 | 出口名（tag）逗号分隔，可写 `direct`；省略表示插件当前导入的全部节点加 `direct`（跨所有订阅） |
| `--provider` | `opencode,commandcode` | `opencode` / `commandcode`，可逗号分隔只跑其中一个 |
| `--rounds` | `2` | 每个出口的轮数，取 1–3；3 是上限，脚本拒绝更大的值 |
| `--mode` | `cold` | `cold`（每次新建连接）/ `warm`（复用连接）/ `both` |
| `--budget` | `180` | 每个 provider 的墙钟预算（秒）；用尽后不再发起新请求，已发出的跑完 |
| `--concurrency` | `4` | 同一轮内并发探测的出口数；只影响快慢，不影响排序 |
| `--port` | `11800` | 第一个本地 socks 入站的端口，按节点顺序递增 |
| `--connect-timeout` | `5` | 单个请求建立连接（DNS + TCP + TLS）的秒数上限；超时即放弃该出口，后续轮次和模式都不再探测 |

输出是每个 provider × 每种模式一张表，按中位数升序：中位 / p90 / 最差 / 成功次数 / 失败原因。成功次数前的 `*` 表示该出口样本少于轮数（预算截断或中途被放弃）。

### 控制完成时间

以单个 provider 计，默认参数下一次全量扫描（一次 30 多个出口、其中十几个建连失败）实测 **41 秒**；默认会跑两个 provider，`--mode both` 再约翻倍。三个旋钮按这个顺序动，轮数上限为 3：

1. **先缩候选**。`--nodes` 只给真正想比的出口，比调轮次省得多：3 个出口 × 3 轮 ≈ 10 秒。
2. **再调 `--rounds`**。`2` 足够把「明显的慢」筛掉，决赛圈用 `3`；`1` 只适合确认「通不通」，排序不可信。本技能把轮数封在 3：加轮只是线性拉长耗时，分不出胜负就换个时间窗口重测。
3. **`--budget` 兜底**。它不改变已发请求，只保证到点不再开新请求——收尾最多被一个在飞的请求拖住（其 `--max-time` 也由剩余预算收紧，最长 45 秒）。

推荐两段式，两段都在 3 轮以内，总耗时通常 2 分钟以内：

```bash
# 第一段：全量扫两个 provider，2 轮，找出头部（每个约 40 秒）
node scripts/ttft.mjs --rounds 2 --mode cold --budget 150
# 第二段：只对前 3-5 名和直连补到 3 轮，节点少所以很便宜（3 名 × 3 轮 × both 每个约 25 秒）
node scripts/ttft.mjs --nodes <第一名>,<第二名>,<第三名>,direct --rounds 3 --mode both --budget 90
```

单轮也能跑但只能当烟雾测试。排序在头部几名之间本来就容易翻转，第二段把决赛圈补到 3 轮，才够分胜负；3 轮仍分不开就换时间窗口重测，不要再加轮。

### 它做了什么

1. 读 `~/.dsh/proxy/config.generated.json`，取出除 `proxy`、`block` 以外的每个 outbound（含内置 `direct` 直连基线）；
2. 为每个候选出口（含 `direct`）生成一个 `127.0.0.1:11800+i` 的 socks 入站，每个入站配一条 `inboundTag → 该出口` 的路由规则，`domainStrategy: AsIs`；
3. 起一份独立 xray（配置写到 `/tmp/ttft-fanout.json`），**不动正在运行的主内核**；
4. 对每个候选出口调 `curl --proxy socks5h://…` 发流式请求，用 `-w '%{time_starttransfer}'` 取首字节耗时；每个请求都带 `--connect-timeout`（默认 5 秒），连不上的出口记一次失败后直接放弃，不再进入后续轮次；同一轮内按 `--concurrency`（默认 4）并发，死节点只让这一批多等一个超时；
5. 交错多轮（每轮反向一次），让上游抖动对队首和队尾均摊；到 `--budget` 就不再发起新请求；
6. 停下 xray 并打印表格和用时。

`AsIs` 是有意的：域名交给节点侧解析，否则本地 DNS 的结果会污染所有节点，把差异抹平。

### 为什么用 curl 而不是自己发请求

`-w '%{time_starttransfer}'` 直接给首字节时刻，`--next` 支持在一个进程里连发多次并复用连接，`socks5h://` 让域名在节点侧解析。三件事都不用自己实现。代价是只能拿到「首字节」，拿不到「首个有内容的 token」；对排序而言两者差异远小于节点之间的差距。

### 采信结果前要确认

- **每格成功数**等于轮数。有 `HTTP 400/401/429`、超时或 `连接没有复用` 的行不参与中位数，样本不足时不要下结论。带 `*` 的行样本被预算截断，只能看趋势；`0/1 → 已放弃` 是结论，不是样本不足。
- **2 轮只用于筛头部**。中位差在噪声内的几名（经验上 15% 以内）不要直接定胜负，把这几名单独跑第二段 `--rounds 3` 再选。加轮只加在决赛圈，且总轮数不超过 3：不要在 30 多个出口上堆轮次，也不要指望 4 轮以上能给出更可靠的排序——脚本会直接拒绝。
- **两个模式分别看**。`cold` 反映每次新连接的体验（新建会话、长间隔后首次调用），`warm` 反映连接复用后的持续体验。两者排序不一定一致，按实际使用形态选。
- **失败也是结论**。某些节点会在特定 API 的 TLS 阶段直接失败（同一批节点对 A 站可用、对 B 站不可用），这类节点应直接排除，而不是因为「其他站能用」继续留在候选里。
- **直连也是候选**。`direct` 行量的是本机网络直接到 API 的首字节，把它和其他出口放在同一张表里排序：直连最快就说明这个服务不需要代理；直连被重置或超时也是结论，说明该服务必须走节点。
- **连不上就放弃**。`--connect-timeout`（默认 5 秒）内建不起连接的出口只探测一次就停掉，表里标 `→ 已放弃`、`成功` 列为 `0/1`。这类节点不必再测，也不要因为后续轮次没跑到而误以为「样本不足」——放弃本身就是结论。
- **一次测量只对一个时间窗口负责**。上游会整点排队、会区域性抖动。如果某轮出现多个节点同时掉到几十秒，那是上游在排队，不是节点问题——重跑或换时间，别据此排序。

## 写进分流规则

两个服务各自排序、各自写 `out`，不要把一个服务的结论套到另一个上——同一节点对两个网关的快慢可能完全不同。

选定后改规则，只动 `out`。`out` 填本次测出来的出口名（tag），不是节点展示名，也不能写示例里的占位符；**直连胜出就写 `direct`**：

```json
{ "id": "ai-opencode", "name": "OpenCode → 代理", "match": { "domain": ["domain:opencode.ai"] }, "out": "<本次实测最佳的出口名>" }
```

两个服务可以指向不同节点；如果只有一两个候选节点，直接写它们的 tag 即可，不需要为技能维护节点清单。

流程固定为三步：

1. `proxy_routing_read` 拿当前规则与可用出口名（`out` 只能写 `exits` 里出现过的）；
2. `proxy_routing_check` 用 `mode: "patch"` + `upsert` 试运行，确认 `valid: true` 且 `changes.replaced` 里有目标 id；
3. `proxy_routing_write` 用**完全相同的参数**落盘。它会先 `xray -test` 再重启内核，失败自动回滚。

验证：

- `proxy_route_explain` 打一条真实域名（如 `api.commandcode.ai`，`port: 443`），确认命中的是目标规则、`outLabel` 是选中的节点；
- `proxy_traffic_read` 看实际连接——重启后新出现的该域名记录应标记新出口，旧记录仍是旧出口，这能证明切换真的落地而不是只改了库里的规则。

**不需要重启客户端**：实测规则落盘并重启内核后，客户端下一次新建的连接就已经走新出口，不必退出或重开客户端。

## 陷阱

| 做法 | 后果 |
| --- | --- |
| 用 `proxy_latency_test` 的握手延迟挑节点 | 选出的是「网络最近」的节点，不是「对端最快」的 |
| 让测量流量走主内核 | 主内核的路由表会把所有请求送到同一个出口，测不出差异 |
| `domainStrategy` 用 `IPIfNonMatch` | 本地 DNS 结果主导匹配，各节点差异被抹平 |
| `--next` 后的第二段不重给 `--proxy` / `-H` | curl 不继承前一段选项，变成直连无鉴权，返回「很快」的 400 |
| 同一段里把 `-H content-type` 写两次 | 服务端按重复头拒绝，HTTP 400 |
| 用 `/chat/completions` 而不是 `/v1/messages` | 网关 lane 与实际接入不同，量到的路径和缓存行为都不代表真实调用 |
| OpenCode 请求不带 `x-opencode-session` | 直接 `400 MissingSessionID`，所有出口样本作废 |
| 只比较中位数不看成功数 | 失败样本被剔除后，剩下的赢家可能是超时最少的那个 |
| 只跑单轮 | 上游抖动足以让排序翻转；单轮只能确认「通不通」 |
| 把轮数堆到 3 轮以上（脚本会拒绝） | 耗时随轮数线性增长，收益却落在噪声里；用「全量 2 轮 + 决赛圈 3 轮」，仍分不开就换个时间窗口 |
| 把 `--budget` 设得很小又看中位数 | 被截断的格子样本只有 1 个，排序不等于快慢 |
| 把 `--connect-timeout` 放宽或设成 0 | 连不上的节点每轮都耗满超时，真实调用和测量时间都被死节点吃掉 |
| 只看节点、不测直连 | 节点都能通时也会选一个绕远路的出口；直连更快、或直连不可用这两种结论都看不到 |
| 直接照抄示例里的占位出口名 | `out` 指向不存在的出口，`proxy_routing_check` 报 `rule/exit-unknown`；示例只是占位符 |
| 把凭据写进脚本或工作区 | 密钥落到会被提交的位置 |

## 端点维护

`scripts/ttft.mjs` 里的 `TARGETS` 只保留这两个提供方，不再为其它服务加目标。每个目标有五个字段：

```js
opencode: {
  label: 'OpenCode Go',
  url: 'https://opencode.ai/inference/go/anthropic/v1/messages', // 完整端点
  model: 'deepseek-v4.1-flash',
  key: keys.OPENCODE_GO_API_KEY,        // 对应 .credentials.yaml 的 refs 键名
  headers: (key) => ({ ... }),          // 鉴权头、会话头都在这里，每次调用重新求值
}
```

改端点时同步三处：`TARGETS`、本文件的端点表、DSH provider 配置里的 `baseURL`。三者不一致时，测量结果不代表真实使用体验。

## 参考

- `scripts/ttft.mjs`——完整实现，含每节点入站生成、交错多轮、结果聚合。
- `xray -test -config <文件>` 只校验不启动，`xray -config <文件>` 启动；生成配置后先跑前者。
- 分流规则的字段与取值约束以 `proxy_routing_read` 返回的 `exits` 为准，`out` 只能写那里的出口名。
