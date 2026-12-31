# 给 DSH 装上 v2rayA 的分流能力：插件设计方案

> 目标：DSH 拥有 v2rayA 的分流能力，**由 DSH（模型）自己编写、校验、解释并应用路由规则**。
> 定稿口径：数据面用**上游 XTLS/Xray-core**；规则用**结构化 IR**，不做 RoutingA。
> 本文是设计分析，不含安装动作；代码片段是骨架示意，不是已交付实现。

## 0. 一句话结论

做一个 DSH 插件，把"分流规则"做成**可被模型读写、可校验、可仿真、可回滚的结构化数据**，编译成上游 xray 的 `routing.rules[]`，交给 `xray` 进程执行。规则不是文本 DSL，而是一个带 id 的 JSON 对象；`RoutingA` 不进入主链路。

两个关键取舍：

1. **数据面用上游 xray-core**，不引 v2rayA 的 fork。上游已经具备我们需要的一切（含原生 TUN），没有理由背一个自行编译的内核。
2. **规则用结构化 IR**，不用 RoutingA。模型写 JSON 比写小众 DSL 可靠，错误能落到字段而不是行列，规则还能按 id 增量编辑。

## 1. 事实基础（已核对，非记忆）

| 事实 | 来源 |
|---|---|
| v2rayA = Go 服务 + Vue GUI，用自定义规则语言 RoutingA，编译成 xray `routing.rules[]` | `v2rayA/service/kernel/v2ray/template_routing.go:parseRoutingA` |
| RoutingA 的映射：`domain`/`ip`/`port`/`sourcePort`/`network`/`protocol`/`source`/`inboundTag`/`user` + `outboundTag`；`default:` 变末尾默认出口规则 | 同上 |
| v2rayA 保存规则 = 写库 → 重启内核 → 失败恢复旧规则再重启 | `service/server/service/core_config.go:ApplyCoreConfig` |
| v2rayA 是 AGPL-3.0（本方案不再引用其代码，仅作行为参考） | `v2rayA/LICENSE` |
| v2rayA 的 fork 额外提供：独立 DNS 模块（:52353）、`tun-mips` TUN、anytls/juicity/tuic、MultiObservatory | `core/dns`、`core/hint/proxy/*`、`core/main/distro/all` |
| **上游 xray 已有原生 TUN**（`proxy/tun`，含 darwin/linux/windows/WFP） | XTLS/Xray-core 仓库 `proxy/tun` |
| 本机 **没有** xray 可执行文件；`brew info xray` 显示可装 26.11.9 | `command -v` / `brew info` |
| DSH 运行版本 **0.2.3-alpha.4**；Host 侧有 `tools`/`storageDomain`/`subprocess`/`webServer`/`skills`；Client 侧 `main` 是 keyed slot，`sidebar.panellist` 按 id 对应主面板 | `cordis_inspect` 实时查询 |

## 2. 三种做法与取舍

| 方案 | 做法 | 优点 | 问题 |
|---|---|---|---|
| A. 包一层 v2raya | 插件调 v2raya 的 REST（:2017，JWT） | 功能最全、代码最少 | 要另装并常驻 v2raya；规则编译在 Go 侧，模型无法解释"为什么走这个出口"；版本漂移 |
| B. 全量重写 | TS 重写协议、内核、透明代理 | 完全自主 | VMess/VLESS/REALITY/TUN 重写不现实 |
| **C. 控制面自研 + 上游 xray（采用）** | 规则模型、节点库存、生命周期、仿真在插件；流量交给 `xray` | 规则可控可解释；4–6 人日可到 MVP；与 DSH 工具/UI 深度集成 | 需要 xray 二进制；MVP 只做本地 SOCKS/HTTP |

选择 C 的核心理由：**AI 编写路由的瓶颈不在协议实现，而在"写完能不能验证、错了能不能解释、坏了能不能回滚"**。这三件事 v2rayA 的 GUI 都没解决，恰好是纯逻辑，插件做最合适。

## 3. 架构

```
┌──────────────────────────── DSH (0.2.3-alpha.4) ────────────────────────────┐
│                                                                             │
│  模型/Agent ──proxy_* 工具──┐                                                │
│                             ├──► 控制面 (Host 插件, TS)                      │
│  Web UI「代理」页 ─/proxy-api─┘      │                                      │
│                                      ├─ 规则 IR 校验 + 编译 + 仿真            │
│                                      ├─ 节点与订阅库存 (storageDomain)        │
│                                      ├─ 配置生成 + xray -test 校验           │
│                                      └─ 内核进程管理 (subprocess)            │
│                                                  │ spawn / restart          │
└──────────────────────────────────────────────────┼──────────────────────────┘
                                                   ▼
                                    xray（上游二进制，数据面）
                                    127.0.0.1:10808 socks / 10809 http
                                    127.0.0.1:20172 规则端口
```

- **控制面**：Cordis 插件，`apply(ctx, config)` 里注册工具、HTTP 路由、存储域、skill。
- **数据面**：上游 `xray`，插件只负责生成 JSON、`-test` 校验、启动/重启/回滚。
- **边界**：插件不碰系统防火墙、不改系统代理；这些是阶段 4 里用户显式点击的动作。

## 4. 能力范围

| v2rayA 能力 | MVP | 后续 | 说明 |
|---|---|---|---|
| 分流规则编辑 / 校验 / 应用 | ✅ 结构化 | | 核心 |
| 规则仿真（这条流量走哪） | ✅ | | v2rayA 没有，AI 调试的关键 |
| 节点 / 服务器管理 | ✅ 单节点选择 | 多分组、负载均衡 | MVP 用确定性选择，便于解释 |
| 订阅导入 / 替换 | ✅ ss/vmess/vless/trojan + base64 | hysteria2、Clash YAML | 单订阅替换：导入成功清空旧订阅与全部旧节点 |
| 延迟测试 | ✅ 经临时 xray 真实请求测试网址，结果持久化缓存并按延迟排序 | 定时刷新、历史曲线 | 默认 `https://www.gstatic.com/generate_204`（`probeUrl` 可配），响应头 2xx/3xx 判可用，单节点 5 秒超时 |
| 内核生命周期 | ✅ 单实例 | | 只认上游 xray |
| 嗅探 sniffing | ✅ | | `protocol` 匹配依赖它 |
| DNS | ⚠️ 固定安全默认 | 可视化 | 默认防泄漏，不开放随意改 |
| 自定义入站 | ⚠️ 固定 socks/http/rule | 表单 | |
| geo 数据文件 | ✅ 存在性检测 | 解析 + 精确仿真 | 见 §6.5 |
| 透明代理 / TUN | ❌ | 阶段 4（上游 `proxy/tun`） | 需 root/系统权限 |
| 系统代理 / PAC | ❌ | 阶段 4 | 改系统状态，必须显式确认 |
| 多用户 / JWT | ❌ | | DSH 自带鉴权 |
| GFWList 更新 | ❌ | 可选 | 依赖第三方数据源 |
| 日志 | ✅ 内核日志尾部 + 连接记录 | 按域名/IP 过滤连接 | |
| 流量统计 | ✅ 实时上下行速率 + 按天累计最近 30 天 | 按域名/出口拆分 | 账本见 §8.2 |

边界澄清：这个插件代理的是**用户应用的流量**（应用连 `127.0.0.1:10808`），不会改变 DSH 自己访问模型 API 的路径。如果目标是让 DSH 的模型请求也走代理，那是另一个集成点（进程级 `HTTPS_PROXY` 或 provider 自定义 fetch），会影响所有会话，必须单独设计、单独授权。

## 5. 插件骨架

```
dsh-proxy-routing/
├── package.json          # dsh.bundle.patch + dsh.client
├── cordis.patch.yml      # 插入一行 named plugin
├── index.ts              # Host：apply() 注册工具、路由、skill
├── src/
│   ├── ir.ts             # 规则 IR 与 zod 校验
│   ├── compile.ts        # IR → xray routing.rules[]
│   ├── explain.ts        # 流匹配仿真
│   ├── nodes.ts          # 订阅解析、outbound 生成
│   ├── probe.ts          # 节点可用性与延迟探测（临时 xray）
│   ├── core.ts           # 配置生成、-test、进程管理、回滚
│   ├── http.ts           # /proxy-api 路由
│   ├── client.tsx        # 面板入口：注册侧栏图标与主面板（React）
│   └── ui/               # 面板组件、CSS Modules、取数、词条
├── lib/client.js         # ↑ 由 tsdown 打包出的浏览器半部（__ModuleLoader__）
├── locale/{zh,en}.json
├── README.md
└── icon.svg
```

`package.json` 关键字段：

```json
{
  "name": "dsh-proxy-routing",
  "type": "module",
  "exports": { ".": "./index.ts", "./client": "./lib/client.js", "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "peerDependencies": { "@deepseek-ai/dsh-storage-domain": "0.2.3-alpha.4" },
  "dependencies": { "zod": "4.6.6" },
  "engines": { "dsh": "^0.2.3-alpha.4" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true }
  }
}
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-proxy-routing
      name: dsh-proxy-routing
      config:
        coreBinary: ''        # 空 = 自动探测；不自动下载
        socksPort: 10808
        httpPort: 10809
        # geoDir / toolExposure / accessLog / autoStart / watchdogIntervalMs
        # 见 cordis.patch.yml。
```

Host 侧 `apply`：

```js
export const inject = ['tools', 'storageDomain', 'subprocess', 'webServer', 'skills']

export async function apply(ctx, config) {
  const domain = await ctx.storageDomain.open(proxyDomain)    // §9
  ctx.effect(() => () => domain.close())

  const core = new CoreManager(ctx, config, domain)            // §8
  registerTools(ctx, core, domain)                             // §7
  registerApi(ctx, core, domain)                               // /proxy-api
  ctx.skills.register(routingSkill)                            // §7.3
}
```

## 6. 规则模型（本方案的核心）

### 6.1 为什么放弃 RoutingA

| | RoutingA | 结构化 IR |
|---|---|---|
| 模型写错的典型形态 | "第 7 行第 12 列解析失败" | "rules[2].match.network 的值 'TCP' 不合法" |
| 错误定位 | 行号 + 列号，还要求模型回数行 | 字段路径，直接可改 |
| 增量编辑 | 只能整份文本重写或删行区间 | 按 `id` 改一条、删一条 |
| 语义歧义 | `domain(a) && domain(b)` 实际是 OR | 数组天然就是"任一匹配"，无歧义 |
| 扩展新字段 | 改语法 + 改文档 + 改解析器 | 加一个 schema 字段 |
| 解析器维护 | 自己写 lexer/parser/诊断，500–800 行 | 无 |

代价只有一条：**逐 token 成本更高**（同内容 JSON 约是文本的 2–3 倍）。但用了 `id` 之后日常只改两三条，这点差异可以忽略。

顺带甩掉一个历史包袱：RoutingA 里"定义出口"（`outbound: office = socks(...)`）和"匹配规则"是两种语句，而我们的出口来自节点库存——IR 里没有 `outbound` 定义，出口就是一个字符串，必须已经存在。

### 6.2 IR 定义

```ts
type Routing = {
  default: string                 // 默认出口
  rules: Rule[]                   // 顺序即匹配顺序，首条命中
}

type Rule = {
  id: string                      // 稳定标识，供增量编辑与诊断引用
  name?: string                   // 人类可读的名字，UI 与 explain 用
  enabled?: boolean               // 默认 true
  invalid?: boolean               // 服务端维护的失效态；只有失效规则持久化 true，正常规则省略
  match: Match
  out: string                     // 出口名：proxy / direct / block / 节点 tag
}

type Match = {
  domain?: string[]               // 值沿用 xray 约定，见 §6.3
  ip?: string[]
  port?: string[]                 // "80" 或 "1000-2000"
  sourcePort?: string[]
  network?: ('tcp' | 'udp')[]
  protocol?: ('http' | 'tls' | 'quic' | 'bittorrent')[]
  source?: string[]
  inboundTag?: string[]
}
```

一个真实样例：

```json
{
  "default": "proxy",
  "rules": [
    { "id": "ads",  "name": "广告 → 拦截",     "match": { "domain": ["geosite:category-ads-all"] }, "out": "block" },
    { "id": "cn",   "name": "国内域名 → 直连", "match": { "domain": ["geosite:cn"] }, "out": "direct" },
    { "id": "ai",   "name": "AI → 代理",       "match": { "domain": ["geosite:openai", "domain:anthropic.com"], "network": ["tcp"] }, "out": "us" },
    { "id": "corp", "name": "公司域名 → 直连", "match": { "domain": ["domain:corp.example"], "port": ["443"] }, "out": "direct" }
  ]
}
```

`geosite:`、`geoip:`、`ext:`、`domain:`、`full:`、`regexp:` 这些前缀**不是语法，是值约定**——它们本来就是 xray 的字符串格式，原样保留。

`invalid` 是服务端维护的失效态，不是调用方随手写的开关：正常规则不落盘该字段，只有失效规则持久化 `invalid: true`。它与 `enabled` 正交——`enabled: false` 是主动停用，`invalid` 表示规则引用的出口已随库存变更消失；两者都让规则跳过编译与仿真，但修复失效只把 `out` 写为可用出口并显式传 `invalid: false`，原来的 `enabled` 原样保留。同 tag 的新节点不会自动清除它。

`user`、`attrs`、`balancerTag`、`domainMatcher` 这些字段暂不开放：它们对应多用户、属性路由、负载均衡等能力，等相应的节点/入站功能落地再加，避免 schema 先长出用不上的分支。

### 6.3 编译映射

| IR | xray `routing.rules[]` |
|---|---|
| `match.domain: ["example.com"]` | `domain: ["example.com"]`（子串） |
| `match.domain: ["domain:example.com"]` / `["full:…"]` / `["regexp:…"]` | 原样带前缀 |
| `match.domain: ["ext:X.dat:tag"]` | 同名域值，并校验文件在数据目录内 |
| `match.ip: ["10.0.0.0/8", "geoip:cn"]` | `ip: [...]` |
| `match.port: ["80", "443", "1000-2000"]` | `port: "80,443,1000-2000"` |
| `match.sourcePort` | `sourcePort`，同样逗号连接 |
| `match.network: ["tcp","udp"]` | `network: "tcp,udp"` |
| `match.protocol` | `protocol: [...]`（需嗅探） |
| `match.source` / `inboundTag` | 同名字段 |
| `rule.out` | `outboundTag` |
| `routing.default` | 末尾追加一条 catch-all 规则 |
| `enabled: false` | 编译时跳过，保留在库里 |
| `invalid: true` | 编译时跳过（即使 `enabled` 为 true），`skipped` 记录原因，`stats.invalid` 计数 |

编译时按 v2rayA 的做法**前置注入**两条隐式规则：代理服务器自身地址 → `direct`（防环）、Apple Push 域名 → `direct`。这两条不占 IR 的 id，只在编译产物里出现。

### 6.4 语义检查

1. **出口必须存在**：`proxy`/`direct`/`block` 内置，其余必须是节点库存里真实存在的出口名（分组或单个节点）——否则报错。失效规则例外：它引用的旧出口允许已经不存在，只给 `rule/invalid` warning，不报出口缺失 error；它也不参与顺序遮蔽判断。非失效规则的未知出口与不存在的 `default` 仍然是 error。
2. **id 唯一且稳定**：重复 id 直接拒绝；`id` 只允许 `[a-z0-9_-]{1,32}`。
3. **顺序遮蔽**：前序规则完全覆盖后续规则时给 warning（例如前面有一条 `{domain:["geosite:cn"]} -> direct`，后面又写 `{domain:["domain:baidu.com"]} -> us`，后者永远不会命中）。
4. **`protocol` 需要嗅探**：用了 `protocol` 而嗅探未开 → warning + 一键开启。
5. **`ext:` 路径逃逸**：只允许数据目录内的 `.dat`，`../` 一律拒绝。
6. **geo 标签存在性**：`geosite:openai` 若不在已加载的 `.dat` 里，内核会拒绝启动（`illegal domain rule`）；能检测就提前报，检测不了降级为 warning。
7. **规模上限**：规则条数、单条条件的值个数、`ext` 文件大小都要有上限，避免一次写入把内核拖死。
8. **失效态的修复门槛**：写入与校验共用同一套候选归一化——已有失效规则只有在 `out` 是当前可用出口且显式传 `invalid: false` 时才清除 `invalid`；省略 `invalid`，或只改 `out` / `enabled` / `name` / 顺序而没有显式 `invalid: false`，都保持失效。正常规则或新规则传 `invalid: true` 被忽略，`invalid: false` 归一化移除。修复保留原来的 `enabled`。`check` 对失效规则只产生 warning，只要没有 error，`valid` 仍为 true。

### 6.5 仿真 explain

输入一个流 `{domain?, ip?, port?, network?, source?, inboundTag?}`，输出：

```json
{
  "matched": { "id": "ai", "name": "AI → 代理", "out": "us" },
  "skipped": [
    { "id": "ads", "reason": "domain 不匹配：api.openai.com 不在 geosite:category-ads-all" },
    { "id": "cn",  "reason": "domain 不匹配：geosite:cn" }
  ],
  "warnings": ["未提供 ip：ip 条件在 domainStrategy=IPIfNonMatch 下可能命中"]
}
```

按顺序对每条规则做谓词求值，但必须诚实标注边界：

- `domain` 匹配的是**目的地域名**（SOCKS 传入的域名，或嗅探出的 SNI）；只给 IP 时 `domain` 条件不参与。
- `ip` 条件在 `domainStrategy: AsIs` 下只对 IP 目标生效；`IPIfNonMatch` 会先解析域名再重试。
- `geosite:`/`geoip:` 需要解析 `.dat` 才能精确判断；没解析时返回 `"unknown"` 而不是假装匹配。
- `invalid: true` 的规则不参与匹配判断，并在 `warnings` 里说明；即使 `enabled: true` 也不会命中，修复后才重新参与仿真。

`geosite.dat` / `geoip.dat` 是 v2fly 的 protobuf 格式，字段极简（`GeoIPList{entry{country_code, cidr[]}}`、`GeoSiteList{entry{country_code, domain{type,value}[]}}`），写一个 ~100 行的手工 protobuf 读取器即可，不必引重依赖。

### 6.6 迁移：让模型当解析器

放弃 RoutingA 后，老用户手里的 v2raya 规则不能直接导入。但**不需要写导入器**：用户把旧规则文本贴进对话，模型读懂后直接调 `proxy_routing_write` 写成 IR。模型的强项就是把这类文本转成结构化数据，这比维护一个只读的 Go 语法复刻更省，也更灵活（老语法里的怪癖模型能按语义处理）。

如果将来用户量足够大，再加一个只读导入器也不迟——但**不进 MVP 排期**。

## 7. 让 DSH 编写路由：工具设计

### 7.1 工具集（11 个）

| 工具 | 类型 | 作用 | 关键返回 |
|---|---|---|---|
| `proxy_status` | 读 | 内核状态、端口、生效规则数（含临时规则；`enabledRuleCount` 只统计有效且启用，`invalidRuleCount` 统计失效）、当前临时规则、最后错误 | `{running, ports, ruleCount, enabledRuleCount, invalidRuleCount, temporaryRule, lastError}` |
| `proxy_nodes_list` | 读 | 当前单订阅、节点、协议、订阅状态、选中节点与延迟缓存视图 | 脱敏后的节点列表 + `latency: {url, testedAt, results}`（结果同样脱敏，按当前库存顺序） |
| `proxy_subscription_add` | 写 | 用新订阅替换全部订阅与节点（含独立节点）；失败保留旧状态；不重启内核 | `{added, updated, skipped, errors, removedSubscriptions, removedNodeCount, invalidatedRules, previousDefault, temporaryRuleAffected, temporaryRuleCleared, selectedNode, diagnostics, subscription, sample, message}`（`updated` 恒为 0） |
| `proxy_subscription_remove` | 写 | 移除订阅及其节点；规则、临时规则或 `default` 仍引用被删出口时默认拒绝，`force` 才继续（受影响规则失效，不改写出口） | `{removed, nodeCount, affectedRules, invalidatedRules, previousDefault, temporaryRuleAffected, temporaryRuleCleared, selectedNode, diagnostics, message}` |
| `proxy_latency_test` | 读 | 临时 xray 经指定节点/全部节点真实请求测试网址（默认 `https://www.gstatic.com/generate_204`，`probeUrl` 可配）；全部并发、不截断，响应头 2xx/3xx 判可用，单节点 5 秒超时；完成后写入持久化延迟缓存（全量替换、子集按 nodeId 合并，空/无匹配/取消不写） | `{results: [{nodeId, tag, name, ok, ms?, error?}], message, url, testedAt}` |
| `proxy_routing_read` | 读 | 当前永久 IR（失效规则带 `invalid: true`）+ 当前临时规则 + 编译摘要 + 可用出口名 | `{default, rules, temporaryRule, exits, compiled, diagnostics}` |
| `proxy_traffic_read` | 读 | 内核访问日志：某域名/IP 实际走了哪个出口 | `{live, entries, summary}` |
| `proxy_routing_check` | 读 | 只校验不落盘：schema、语义、编译、拟生成配置；失效规则只给 warning | 诊断数组（带 ruleId）+ 归一化后的 `rules` + 出口名 |
| `proxy_route_explain` | 读 | 仿真一条流命中哪条规则；失效规则跳过并提示 | 见 §6.5 |
| `proxy_routing_write` | 写 | 改永久规则并应用（含回滚）；保留临时规则；修复失效需让 `out` 指向可用出口并显式 `invalid: false` | diff + 应用结果 + 新状态 |
| `proxy_routing_temp` | 写 | 设置或清除唯一一条临时规则（排在永久规则之前，TTL 到期自动失效）；内核在跑时立即应用 | `{saved, applied, temporaryRule, previousTemporaryRule, diagnostics, core, message, routing}` |

设计取舍：

- **读与写分离**：`check` 和 `explain` 无副作用，模型可以反复试错，不每次重启内核。
- **临时规则独立于永久规则**：同一时刻只有一条，排在全部永久规则之前；`proxy_routing_read` 里单独返回 `temporaryRule`，`proxy_routing_write` 不会改动它；按绝对到期时间持久化，到期自动撤下并在运行中的内核上应用（启动中则等启动落定后应用）。
- **预测与实际分开**：`proxy_route_explain` 仿真「应该走哪」，`proxy_traffic_read` 读访问日志回答「实际走了哪」；后者的出口是内核真正执行的 outboundTag。
- **不做 `proxy_apply` 大工具**：写操作只有"改规则"、"改临时规则"和"改订阅"三类，参数少、语义清楚。
- **单订阅替换与失效态**：`add` 成功会把库存整体换成新订阅的节点——旧订阅与全部旧节点（包括 `keepNodes` 留下的独立节点）都删除；`remove` 的 `force: true` 也统一为失效语义：引用被删节点 tag 的永久规则保留原 `out` 与 `enabled`，只标 `invalid: true`，不再被改写出口或强制禁用。`default` 指向被删出口时，有节点则落到 `proxy`，否则 `direct`；受影响的临时规则被清除并取消定时器。两个入口都不重启内核，结果与日志说明重启后生效。`add` 在锁外下载解析，至少解析到 1 个节点才进入替换；锁内重新读取状态，删除所有旧订阅与旧节点，新节点以空库存分配 id/tag，选中新订阅第一个节点，预校验最终规则后写库，异常时按快照尽力回滚。下载、解析、空结果、取消或预校验失败都不触碰旧状态。`remove` 仍先查规则：还有规则、临时规则或 `default` 指向将被删除的出口且没带 `force` 时拒绝并报出受影响的规则；`keepNodes: true` 只删订阅记录，节点留作独立节点，因此不会让规则失效。结果字段 `invalidatedRules` 列出被置为失效的规则，诊断码为 `subscription/rule-invalidated`。
- 工具名统一 `proxy_` 前缀，避免和未来内置工具撞名。
- `proxy_routing_check` 与 `proxy_routing_write` 参数同构（`routing` 或 `upsert`/`delete`），只是不落盘；这样"先校验再写"两次调用的输入完全一致，模型不用换形状。
- **工具超时**：每个工具声明 `timeoutMs: 30000`，由 DSH 的超时策略在超时后中止 `exec.signal`；订阅下载、延迟探测、`xray -test` 与内核启动都把信号传到底层并尽早收尾。规则写入若在应用阶段被取消，回滚已保存的规则并停掉/回滚内核操作。延迟测试一次启动一个临时 xray，全部节点并发请求测试网址，单节点 5 秒超时、临时内核启动等待上限 5 秒，逐节点结果在外层 30 秒超时前返回；取消时终止临时进程并删除临时配置。
- **延迟缓存**：真实探测完成后把结果写入 `dsh_proxy` global 的 `latency` 字段 `{ url, testedAt, results }`（只含脱敏字段）。覆盖全部当前节点时整份替换；子集测速按 nodeId 合并并保留未测节点的旧结果；空库存、无匹配与取消不写入。导入替换、移除、启动归一化会把缓存裁剪到剩余节点；`/proxy-api/state` 的 `latency` 与 `proxy_nodes_list.latency` 返回同一视图，过滤已不存在节点、按当前库存顺序并让 tag/name 对齐当前节点，无有效条目时为 `{ url: 当前 probeUrl, testedAt: null, results: [] }`。

### 7.2 `proxy_routing_write` 的参数

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["mode"],
  "properties": {
    "mode": { "enum": ["replace", "patch"], "description": "replace 整份替换；patch 按 id 增量增改删" },
    "routing": {
      "type": "object",
      "description": "mode=replace 时的完整规则对象",
      "properties": {
        "default": { "type": "string" },
        "rules": { "type": "array", "description": "结构同 §6.2 的 Rule" }
      }
    },
    "upsert": {
      "type": "array",
      "description": "mode=patch：按 id 插入或整体替换；新规则追加到末尾",
      "items": { "type": "object", "description": "结构同 §6.2 的 Rule" }
    },
    "delete": {
      "type": "array",
      "items": { "type": "string" },
      "description": "mode=patch：要删除的规则 id"
    },
    "apply": { "type": "boolean", "description": "默认 true；false 只保存不重启内核" },
    "reason": { "type": "string", "description": "一句话说明这次改动的意图，写入审计记录" }
  }
}
```

`Rule` 的结构就是 §6.2 的定义；实际 schema 把它的字段（含可选 `invalid`）**内联**进 `rules` 和 `upsert` 的 `items`，不用 `$ref`——不同模型 provider 对 `$defs` 的支持不一致，内联最稳，代价只是 schema 变长。`match` 里每个字段都被 JSON Schema 约束住（枚举、端口 pattern、`minProperties: 1`），模型在工具边界就能拿到字段级错误。

写入与校验共用的候选归一化会先处理 `invalid`：已有失效规则只有在 `out` 是当前可用出口且显式传 `invalid: false` 时才清除失效；省略 `invalid`，或只改 `out` / `enabled` / `name` / 顺序，都保持失效。正常规则或新规则传 `invalid: true` 被忽略，`invalid: false` 归一化移除；只有失效规则持久化 `invalid: true`。修复请求的 `out` 不是可用出口时按 `rule/exit-unknown` 报 error 并拒绝保存；修复保留原来的 `enabled`，停用中的规则修好后仍然停用。同 tag 的新节点不会让失效规则自动恢复。

`execute` 的执行顺序固定：schema 校验 → 语义检查 → 生成新配置 → `xray -test` → 写库 → 重启内核 → 探测端口 → 失败恢复旧库并重启 → 返回结构化结果。写坏规则最多损失一次重启，不会留下半生效状态。

### 7.3 随插件分发的 skill

工具描述保持短，规则语义和常见模板放进按需加载的 skill；同时**这个 skill 也是六个改写、临时规则与订阅类工具的解锁条件**：

```js
ctx.skills.register({
  name: 'proxy-routing',
  description: '调整代理分流规则、给某些域名/IP 加例外、解释某条流量为什么走了某个出口、…',
  whenToUse: '当用户要调整分流、添加域名/IP 例外、或解释某条流量为什么走了某个出口时',
  content: routingSkillMarkdown,   // IR 字段说明 + 常见模板 + 陷阱（顺序遮蔽、protocol 需嗅探、geo 数据）
  source: 'runtime',
  invocation: { modelInvocable: true, userInvocable: true },
})
```

**为什么分两组暴露。** 11 个工具的 schema 合计约 12.8k 字符（≈3.2k token），其中 `check` 与 `write`
各带一份内联的整份规则 schema，两者占 9.0k 字符。这些内联是按 §7.2 的决定做的（不用 `$ref`），
所以换不来更便宜的写法；但它们的结论只有读完 skill 才解释得清：`uncertain` / `opaque` / `missing`
的区别、`patch` 的语义、什么时候回滚。于是：

| 组 | 工具 | 暴露时机 | schema 成本 |
|---|---|---|---|
| 常驻 | `proxy_status`、`proxy_routing_read`、`proxy_nodes_list`、`proxy_latency_test`、`proxy_traffic_read` | 一直 | ≈0.3k token |
| 受控 | `proxy_routing_check`、`proxy_route_explain`、`proxy_routing_write`、`proxy_routing_temp`、`proxy_subscription_add`、`proxy_subscription_remove` | `proxy-routing` 加载后 | ≈2.9k token |

实现见 `src/activation.ts`：受控工具注册进一个私有 `AgentToolRegistry`，由 `ctx.tools.include()`
挂进插件作用域，再在解锁事件发生时用 `set(agent, names)` 写入该 Agent 可见的工具名集合。
解锁有四条路径 ——
模型 `skill` 调用成功（`tools/result`）、用户 `/proxy-routing` 显式调用（`session/event` 的
`skill-invocation`）、`agent/created` 时请求头里已有声明（native 模式的 resume / fork）、
以及 `toolExposure: 'always'` 关掉整套机制。PTC 的请求头只有 `run_code`，所以分叉后要重新
加载 skill，正文里写明了这点。

分类边界不是"读与写"，而是"schema 是否便宜 + 用法是否要先读文档"：`proxy_routing_read` 是只读的但常驻，
因为它最常被先问到；`proxy_route_explain` 也是只读的但受控，因为它的四种结论需要 skill 解释。

skill 正文与工具 schema 同步说明失效规则：`invalid` 与 `enabled` 的区别、只有 `out` 是可用出口并显式传 `invalid: false` 才修复、订阅导入是单订阅替换、`remove` 的 `force` 只把受影响规则置为失效而不是禁用并改出口。

### 7.4 一次真实闭环

用户："openai 和 anthropic 走美国节点，公司域名直连，广告全拦。"

```
1. proxy_nodes_list            → 出口有 us / hk / direct / block
2. proxy_routing_read          → 现有 4 条规则
3. proxy_routing_check         → 校验候选 upsert：
     { id:"ads",  match:{domain:["geosite:category-ads-all"]}, out:"block" }
     { id:"ai",   match:{domain:["geosite:openai","domain:anthropic.com"]}, out:"us" }
     { id:"corp", match:{domain:["domain:corp.example"]}, out:"direct" }
   返回：2 条 ok，1 条 warning（geosite:openai 依赖 geosite.dat）
4. proxy_routing_write(patch, upsert:[...], apply:true)
   → 内核重启成功；diff 显示新增 3 条、顺序符合预期
5. proxy_route_explain(domain:"api.openai.com")
   → 命中 id=ai → us
6. proxy_route_explain(domain:"intranet.corp.example", port:443)
   → 命中 id=corp → direct
```

第 3、5 步是这个方案相对 v2rayA 的真正增量：**规则在被应用之前就能被证明是对的**。

## 8. 内核生命周期

```
stopped ──start──► starting ──端口就绪──► running
                      │                     │
                      └──超时/退出──► error └──apply──► restarting（失败自动回滚）
```

- **启动**：`start()` 先探测 socks / http 端口是否已被占用 → 写 `config.generated.json`（0600）→ `ctx.subprocess.spawn` → 轮询端口（250ms × 24，约 6 秒）→ running；`apply()` 在重启前先跑 `xray -test -config` 校验。
- **启动归一化**：`apply()` 在暴露工具与面板之前、`boot()` 在自动启动之前都会幂等执行归一化：重算保留订阅的 `nodeCount`。库中若存有多条订阅，只保留 `updatedAt` 最新的一条（并列按 `addedAt` 降序、`id` 升序），其余订阅及其名下节点删除；同时删除 `subscriptionId` 指向不存在订阅的孤儿节点。没有 `subscriptionId` 的独立节点（如 `keepNodes` 留下的）始终保留。引用被删 tag 的规则标 `invalid: true`（保留原 `out` 与 `enabled`）；`selectedNode` 指向已删节点时改为剩余节点的第一个（没有则 `null`），原本为 `null` 时保持 `null`。`default` 落到被删 tag 时，仅在仍有剩余节点且最终选中节点非空时改为 `proxy`，否则改为 `direct`；受影响的临时规则清除并取消定时器。归一化可重复执行，结果不变，已归一化的库不会改写任何内容。
- **自动启动**：`apply()` 末尾走 `boot()`：定位二进制、把路径与版本写进日志，再按 `autoStart`（默认 `true`）启动内核。没有选中节点时跳过；二进制缺失、端口被占用或启动失败只写日志（后两者把状态置为 error），都不阻塞插件加载。`shutdown()` 先标记已卸载，启动流程若在卸载后才完成，会把刚起来的进程停掉。
- **规则互斥锁**：导入替换、移除、规则写入、临时规则设置 / 到期应用、选节点与启动归一化在锁内读写状态并应用；`coreAction`、`autoStart` 与看门狗 `revive` 只在锁内做前置检查与 `buildConfig` 快照，耗时的 `core.start` / `core.apply` 在锁外执行（`coreAction` 的停止仍由锁内 `core.stop` 完成），以保留内核处于 `starting` 时临时规则先保存、启动落定后延迟应用的契约。已持锁的路径只调用不再加锁的内部实现，避免重入死锁。
- **端口占用**：spawn 前先探测 socks / http 端口，已被占用就直接失败并在日志与状态里点名是哪个端口，不等端口超时；端口轮询同时等 `handle.done`，进程先退出（二进制不可执行、配置被拒）时立刻失败，避免「新进程已退出、旧进程仍在监听」被误判为 running。
- **重启**：`terminate()` → `waitForExit()` → 重新 spawn。xray 不支持热加载配置，所以必须重启。
- **回滚**：保存旧 IR 与新 IR，新配置启动失败时写回旧 IR 再启动一次，把内核 stderr 尾部返回给调用方（与 v2rayA 的 `ApplyCoreConfig` 同款语义）。
- **崩溃**：`done` resolve 且非主动停止 → 状态转 error，记录 exitCode 与 stderr 尾部。`observe()` 自己不重启，交给看门狗统一处置（见 §8.3）。

### 8.3 内核看门狗

`CoreWatchdog`（`src/watchdog.ts`）每 `watchdogIntervalMs`（默认 3000ms，`0` 关闭）检测一次
内核是否还在跑，停了就重启。每轮检测就是两次 TCP 握手（`probePort`），很便宜。

判据分两档：

- **确定没了**（`state` 是 error / stopped、进程句柄已经不在）：当轮就重启；
- **疑似没了**（状态还写着 running，但 socks / http 端口连不上）：连续 2 轮才动手
  （`MISSES_BEFORE_RESTART`），一次慢探测不会把还健在的内核踢掉。

只有「本应运行」时才动手：`CoreManager.desired` 在**启动成功**时置 true，**用户主动停止**
时置 false。内核自己退出、启动失败的自清理都不改它（`stop('internal')`），否则「崩溃」
会被当成一次主动停止，看门狗永远不再拉起；而一个从来没起来过的内核也不会让看门狗每 3 秒
重试一次（那种情况归 `autoStart` 与面板按钮管）。

重启失败的退避：`intervalMs × 2^(failures-1)`，上限 60 秒。**退避只约束「动手」，检测节奏
始终是每 `intervalMs` 一次**，所以暂时起不来的内核不会每 3 秒刷一条错误。

三个容易踩的坑，都已有测试覆盖（`test/watchdog.test.mjs`，83 项断言）：

1. **孤儿 `stats.sock`**：内核被 SIGKILL 时不会删这个 socket 文件，而 xray 在 `bind` 一个
   已存在的路径时直接失败退出（实测 `listen unix …: bind: address already in use`）。
   `start()` 会先清掉残留文件 —— 不清理的话看门狗每次重启都撞同一个文件，
   变成「永远起不来」的死循环（真 xray 实测复现过）。
2. **重启期间用户点了停止**：重启要 `-test` + spawn + 等端口，好几秒。`revive()` 动手前后
   各读一次 `stopEpoch`（动手前那一次在任何 `await` 之前），变了就把刚起来的进程停回去 ——
   用户的「停止」优先。停回要用 `stop('user')`，把「用户要它停着」记下来；用 `internal`
   会留着 `desired: true`，下一轮看门狗又会把它拉起来。
   探测本身也是一个 `await`（两次 TCP 握手，最多几百毫秒），`checkOnce()` 在探测回来之后
   会再确认一次 `wanted()`：用户在那段时间里按的停止，同样优先于探测到的「没了」。
3. **排队期间别人重启过**：探测期间规则写入可能已经重启了内核，比 `readyCount` 代数就能
   放弃这次多余的重启。

实测（真实 xray 26.11.9）：`SIGKILL` 内核后 **3024ms** 恢复，即一个 3 秒周期。
- **退出清理**：`ctx.effect` 的 disposer 里 terminate + `waitForExit`，插件卸载后不残留进程。

配置骨架：

```json
{
  "log": { "loglevel": "warning", "access": "<dataDir>/access.log" },
  "inbounds": [
    { "tag": "socks", "listen": "127.0.0.1", "port": 10808, "protocol": "socks", "settings": { "udp": true } },
    { "tag": "http",  "listen": "127.0.0.1", "port": 10809, "protocol": "http" },
    { "tag": "rule-socks", "listen": "127.0.0.1", "port": 20172, "protocol": "socks",
      "settings": { "udp": true }, "sniffing": { "enabled": true, "destOverride": ["http", "tls", "quic"] } }
  ],
  "outbounds": [
    { "tag": "proxy",  "protocol": "<选中节点的协议>", "settings": {}, "streamSettings": {} },
    { "tag": "direct", "protocol": "freedom" },
    { "tag": "block",  "protocol": "blackhole" }
  ],
  "routing": { "domainStrategy": "IPIfNonMatch", "rules": [] }
}
```

`proxy` 一项由选中节点展开（vmess/vless/trojan/shadowsocks 各自结构见 `lib/nodes`）；没有选中节点时拒绝启动并返回明确错误，但规则校验与仿真不依赖内核，仍可用。

### 8.1 连接记录（访问日志）

`log.access` 是「某网址/IP 到底走没走代理」的唯一事实来源：内核每接受一条连接写一行，
行尾方括号里就是实际参与的 tag。本机 xray 26.11.9 实测格式（不是推测）：

```
2026/11/26 09:32:47.495539 from tcp:127.0.0.1:56396 accepted tcp:127.0.0.1:18099 [socks -> direct]
2026/11/26 09:34:54.691686 from udp:127.0.0.1:51067 accepted udp:127.0.0.1:18444 [socks -> proxy]
2026/11/26 09:32:47.526721 from 127.0.0.1:56400 accepted http://localhost:18099/ [http -> proxy]
2026/11/26 09:36:34.554696 from 127.0.0.1:56527 accepted //localhost:18099 [http -> direct]
```

生命周期：插件把 `access` 写进生成的配置 → `xray -test`（会顺带创建空文件）→ 启动前
`prepare()`（超过 8MiB 截断，否则记下当前 EOF）→ spawn 后 400ms 轮询读增量 → 停止/退出时
做最后一次 drain。文件是 O_APPEND 的、内核不轮转，所以偏移与上限都由插件自己管；内存里
保留最近 1000 条，过滤与汇总在服务端做。

边界（界面与工具都照实写）：

- 只有经本插件 SOCKS/HTTP 端口的连接可见；绕过代理的流量不可见。
- HTTPS 只能看到 `host:port`；明文 HTTP 的路径会被嗅探出来，展示前脱敏查询串。
- 客户端自行解析 DNS 时只有 IP；嗅探出的 SNI 参与路由但**不进访问日志**（实测：规则
  `domain:example.com` 命中并走 proxy，日志行仍是 `tcp:127.0.0.1:18443`）。
- 无字节数、无规则 id；keep-alive 是一条连接一行，不是一次请求一行。
- 后台的端口就绪探测不产生日志行（实测），不会污染列表。
- 每个条目入队时快照 `proxy` 出口当前的节点名，重启换节点不会改写历史记录的展示名。
- 内核是黑盒：自定义构建可能创建 `log.access` 却不写行（本机 26.11.9 Custom 实测
  始终 0 字节）。这时 `live` 仍为 true、`entries` 为空，界面照实显示空列表；e2e 只
  跳过依赖日志行的断言并打印原因。

### 8.2 吞吐与每日流量

速率读数来自内核自己的计数器，不是插件自己数字节：生成的配置多三段 `api`（只监听
`<dataDir>/stats.sock` 这个 Unix socket，`services: ["StatsService"]`）、`stats`、
`policy.system.statsInbound*`。路由、入站与出口都不受影响（`compile.test.mjs` 有断言）。

采样通道手写最小 gRPC + protobuf（`src/stats.ts`，约 200 行），不引 `@grpc/grpc-js` 与
`protobufjs`：只发一条固定的 `QueryStatsRequest{pattern:"inbound>>>"}`，解
`QueryStatsResponse{repeated Stat}`。走 HTTP/2 over Unix socket，`grpc-status` 在 trailers 上，
`:status` 为 200 而 `grpc-status` 非 0 仍然算失败。实测 `xray api statsquery` 的 JSON 输出与这条
路径给的是同一组计数。

速率 = 相邻两个样本的差 / 采样间隔（1000ms），窗口保留 8 个样本：

- 内核重启后计数归零，这一轮按 0 处理，不报负速率；
- 内核停了就 `meter.stop()` 清空样本，`rate()` 返回 `live: false` 与原因；
- 采样失败只记原因，不影响代理本身，也不把旧速率当成新速率展示。

同一个增量还进每日账本（`src/usage.ts`）：

- 相邻样本的差记到**后一个样本**所在的本地自然日；跨天的那一秒不拆分，整段记给新的一天；
- 计数变小（内核重启）只重设基线；`TrafficMeter.stop()` 经 `onReset` 通知账本丢弃基线，
  重启后的第一份样本只用来定基线，因此不会补记重启前已累计过的字节；
- 账本长期保留全部累计过的日期（不裁剪历史），写到 `<dataDir>/traffic-daily.json`（0600，
  先写临时文件再 rename）；面板与 `/usage` 的展示窗口仍是最近 30 天。最多每 30 秒落盘一次，
  插件卸载时强制 flush，崩溃最多丢最后半分钟；
- 文件损坏只清空统计并把原因带回界面，不影响代理与速率；
- `/state` 带 `status.usage.today`，`GET /proxy-api/usage?days=30` 返回按日期升序的完整窗口
  （缺失的天补 0），两者由同一份账本计算。

边界：只统计经本插件 SOCKS/HTTP 入站的字节，直连与代理都算在内，绕过代理的流量不算。
每日累计也只覆盖插件采样期间：插件或内核没运行的时间段不会被补算。
同一个 `dataDir` 只应由一个插件实例采样，否则两个进程各持一份基线会把同一段流量记两次。
实测 xray 26.11.9 **不把回环目的地（`127.0.0.1` / `localhost`）的字节计入入站计数**，所以
用本机 echo 服务做 e2e 会读到 0；e2e 改用一条被 `block` 拦掉的连接，它在入站处就结束，
计数一定会增长。


内核可替换：`coreBinary` 指向任意兼容实现即可。上游 xray 已带 `proxy/tun`，阶段 4 做全局模式不需要换内核；只有要用 v2rayA fork 的 `dns_module`/`tun-mips` 私有字段时才需要分支，现在不预留。

## 9. 存储与密钥

用 DSH 的存储域，不自己找文件路径：

```js
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

const proxyDomain = defineDomain({
  name: 'dsh-proxy-routing',
  version: 1,
  tables: {
    nodes: domainTable(nodeSchema),                 // 非敏感元数据
    subscriptions: domainTable(subscriptionSchema), // URL 只存引用
  },
  // 规则整体放 global：顺序是语义的一部分，必须原子更新
  global: { schema: settingsSchema, initial: { routing: { default: 'proxy', rules: [] }, selectedNode: null } },
})
```

- **规则**放 `global`，因为 `rules[]` 的顺序就是匹配顺序，拆成表会引入"顺序存哪"的第二份真相；整份原子写更简单。
- **旧数据收敛**：`routing.rules[]` 里的 `invalid: true` 随规则一起持久化。库中若存在多条订阅并存，启动归一化按 §8 收敛为一条（保留 `updatedAt` 最新，并列按 `addedAt`、`id`），同时修正 `nodeCount`、孤儿节点与悬空选中。
- **非敏感**：节点地址/端口/协议、分组、UI 偏好 → storage domain。
- **敏感**：订阅 URL（可能含 token）、节点 UUID/密码/REALITY 私钥 → `ctx.credentials`，domain 里只存 `secretRef`；凭据服务若不接受自定义键，退化为 `$DSH_HOME/proxy/secrets.json`（0600）。
- **运行时文件**：`$DSH_HOME/proxy/`（0700）放 `config.generated.json`、`config.last-good.json`、`traffic-daily.json`、geo 数据、`audit.log`。不写工作区，不写 `cordis.patch.yml`。测速期间还会写 `probe.generated.json`（0600，只含本轮被探测节点，探测结束即删，不进日志或工具输出）。
- **延迟缓存**：`global` 记录增加可选 `latency: { url, testedAt, results }`，结果只落 `nodeId`、`tag`、`name`、`ok`、`ms`、`error` 脱敏字段；旧数据没有该字段仍合法，损坏或形状不符的记录按无缓存处理。库存变化（导入替换、移除、启动归一化）把它裁剪到剩余节点，全部消失时删除字段；插件重载后仍在。`/state.latency` 与 `proxy_nodes_list.latency` 同形，过滤已不存在节点、按当前库存顺序并把 tag/name 对齐当前节点；无有效条目时为 `{ url: 当前 probeUrl, testedAt: null, results: [] }`。`ProxyStore` 用一个 global 串行队列包住所有 global 读改写（`setRouting`、`selectNode`、`setLatency`、`updateLatency`），轮到写入时才读取最新已提交值再合并，避免测速缓存与选节点/规则写入并发时用旧快照覆盖对方字段；单次写入失败不阻塞后续排队。
- **脱敏**：工具返回、日志、UI 都不出现完整 UUID/password/订阅 token；订阅 URL 只显示 `https://host/***`。

## 10. UI

侧栏新增一个面板图标（`sidebar.panellist`，id `proxy`）+ 主面板（`main`，key `proxy`），`sidebar.panellist.trailing` 显示内核是否在跑。

```
┌ 代理 ────────────────────────────────────────────────────┐
│ ● [重启] [停止] 运行中 xray 26.11 10808 socks / 10809 http │
├ 连接 ─┬ 流量统计 ─┬ 规则 ─┬ 节点 ─┬ 日志 ───────────────┤
│ 默认出口 [直连 ▾] [校验] [应用] [重置]                     │
│ [x] 拦截   广告 → 拦截         domain geosite:category-ads-all │
│ [x] 直连   国内域名 → 直连     domain geosite:cn             │
│ [x] 代理   AI → 代理           domain geosite:openai …  🇺🇸 美国01 │
│ [ ] 直连   公司域名 → 直连     domain domain:corp.example    │
│ [x] 失效   AI → 代理（原节点已删） [选择可用出口 ▾]             │
└──────────────────────────────────────────────────────────┘
```

- **状态条**：状态点固定在行首，启停按钮紧跟状态点（运行中是重启 / 停止，停止时是主操作「启动」），其后才是状态词与端口 / 规则 / 节点 / 内核版本；不再用弹性空白把按钮推到行末。
- **规则 tab**：默认出口与校验 / 应用 / 重置在同一行、位于列表上方，按钮紧跟在选择框右侧，该行与列表留出间距；列表每行依次是启用开关、上移 / 下移、删除、出口列、规则名与匹配条件、节点名。出口列固定显示策略（代理 / 直连 / 拦截），节点名统一排在规则名**之后**：`out` 是节点出口时显示该节点，是 `proxy` 时显示当前选中节点，直连 / 拦截不显示。顺序在每一行都一致，规则名里也不再重复写节点名或延迟。默认出口不提供 `proxy`（它只是当前选中节点的别名），只列具体节点与 `direct` / `block`。新增规则只由模型通过工具完成，面板不提供新增表单。
- **失效规则**：失效行用独立于禁用态的「失效」徽标与样式标出，不与 `enabled: false` 混淆；启用复选框仍独立切换且只改 `enabled`，不会清除 `invalid`。失效行显示原出口提示与「选择可用出口」下拉框（列出当前 `exits`，placeholder 不可选）；用户选中后本地草稿把 `out` 换成所选出口、把 `invalid` 置为 `false`，不改 `enabled`，原本停用的规则修复后仍保持停用。失效行不走 `verdictOf()` 显示成「代理」，而是明确显示失效与原出口。
- **规则命名**：`name` 统一写「<对象> → <去处>」，去处只写直连 / 代理 / 拦截，不带节点名、延迟与 emoji；对象用产品本名（`GitHub`、`V2EX`），多个对象用 ` / ` 分隔。约定同时写进随插件分发的 `proxy-routing` skill，模型新增规则时照此命名，避免出现「拦截广告」「GitHub 走代理」「OpenCode 走韩国 01（最快 405ms）」三种句式并存。
- **应用**：先 `check`，有 error 禁用；有 warning 允许但二次确认；应用后 toast 显示变更条数。
- **仿真**只保留 agent 工具 `proxy_route_explain`（与 `service.explain` 同一实现）；HTTP `POST /proxy-api/explain` 仍在，供排查时直接查一条流量。面板不再提供「模拟」页签。
- **节点 tab**：导入订阅与重新测试两个按钮在订阅表单的行首、即订阅地址与名字的左侧，按输入框下沿对齐；其下是节点库存（名字、协议、地址与端口），每行行末显示最近一轮的测速状态。节点按延迟排序（`src/ui/latency-order.ts`）：可用且有数字 `ms` 的按 `ms` 升序在前，其后依次是可用无 `ms`、不可用、无结果；同组内保持库存顺序，库存外节点的缓存结果被忽略。进入页签或节点集合变化（如导入替换订阅）且有节点时自动测一轮，轮询拿到相同节点集合不重复触发；先用 `/state.latency` 的缓存结果排序展示，测速中保留旧结果与旧排序（有缓存结果的行继续显示旧状态，没有缓存结果的行显示「测试中…」），汇总显示「正在重新测试… · 上次结果：{ok} / {total} 个节点可用 · 测试网址 {url}」（无缓存时显示「正在测试节点可用性与延迟…」），按钮禁用并显示「测试中…」；结束后逐节点显示「可用 · {ms} ms」或「不可用 · {error}」，汇总显示「{ok} / {total} 个节点可用 · 测试网址 {url}」，新结果整体替换旧结果并写入持久化缓存；新一轮开始不清空旧结果，刷新页面或插件重载后从缓存恢复。`/state` 轮询在测速进行中不覆盖当前展示，只在缓存更新（`testedAt` 更新、同版本被裁剪或本地无结果）时采纳，避免旧快照盖掉新结果。测速不置 `busy`，因此不阻塞内核启停与订阅导入（测速期间这些按钮仍可用），写操作在途时手动「重新测试」按钮禁用；测速期间节点集合变化会在本轮结束后用最新节点重测。测速只启动独立的临时 xray，不改规则、选中节点、运行中的主内核或访问日志。只保留一份订阅；已有订阅时显示破坏性替换提示——会删除现有订阅与全部节点，引用旧节点 tag 的规则会失效并需换到可用出口才能恢复，导入在下次内核重启后生效——按钮文案为「导入并替换」，直接执行默认替换。订阅导入成功后即使有未保存的规则草稿也重新拉取 `/state`，把草稿、`dirty` 与诊断重置为服务端快照并保留返回的 `message`；失败或出错不清草稿。节点页不提供「选为默认」，默认出口与规则出口都在规则 tab 选择。
- **连接 tab**：排在页签第一位，也是面板打开时默认落到的页签；`GET /proxy-api/traffic` 返回访问日志里的最近连接（最新在前），顶部按域名/IP 与出口分类过滤，汇总覆盖整个环形窗口；徽标区分代理 / 直连 / 拦截，代理记录在行末显示实际节点名字，直连与拦截不显示出口。内核停止后仍显示本次会话的历史，并把 `live` 置 false 说明原因。
- **日志 tab**：`/state` 带回内核与动作日志的尾部（最多 500 行），**最新的在最上面**：接口仍按时间正序返回（`tailText()` 拼内核 stderr 要的是原顺序），只在渲染时倒过来，最新一条不用滚到底才看得到。点明每条连接的出口去「连接」页签看。
- **流量统计 tab**：排在「连接」之后。`GET /proxy-api/usage?days=30` 返回最近 30 天（升序、缺失天补 0）；页面倒序渲染、今天在最上面，每天一行日期 / 上行 / 下行与一条按窗口内最大日总量归一化的分段横条（上行用品牌色、下行用成功色），顶部汇总整个窗口的上下行，底部写统计边界。30 秒刷新一次，也提供手动刷新。
- **会话面板「流量」**：`conversation.session.panel.section` 里注册 `proxy-speed`（order 320，排在按会话展开的分区之后）。四行：上行速率 / 下行速率（`status.traffic`）在前，今日上行 / 今日下行（`status.usage.today`，累计字节）在后——速率同量纲相邻才可比，累计是背景读数；箭头 16px 字形，数值在 trailing；2 秒轮询 `/proxy-api/state`。没有速率读数时（内核未运行、还没采到第二个样本、采样失败）速率显示 `—`，原因小字紧接速率两行之后。这是全局读数，与当前会话无关；边界见 §8.2。
- 客户端取数走 `fetch('/proxy-api/state')`（同源 cookie，`auth: 'required'`），不引 typert 代码生成；状态轮询 2s，页面隐藏时暂停。`/proxy-api/state` 在原有字段外返回 `latency: { url, testedAt, results }`（同 `proxy_nodes_list.latency`），`POST /proxy-api/latency` 返回 `{ results, message, url, testedAt }`（空库存或无匹配时 `testedAt: null`）。
- **按钮**：所有操作按钮统一黑底白字（主操作 / 危险 / 图标形态只保留语义与尺寸差异），悬停提亮、禁用半透明；页签是导航，仍用下划线选中样式。
- **实现**：`src/client.tsx` 只做注册，`src/ui/Panel.tsx` 摆骨架、五个页签各自成文件，规则/节点的数据与副作用收在 `src/ui/use-proxy-panel.ts`，「连接」页签在 `src/ui/use-traffic.ts`，「流量统计」在 `src/ui/use-usage.ts`；样式写在 `.module.css`（构建期换哈希类名、物化时自注入，见 `docs/dsh-css-architecture/02-build-time-css-pipeline.md`），文案走 `ctx.locale` 并由 `locale-context.tsx` 接成 React 上下文。控件按插件规范自写（不 import `dsh-client-ui-primitives`）：颜色取 `--dsw-alias-*` 令牌跟随主题，按钮固定黑底白字。
- **显示名**：有效规则行的出口列固定显示策略（代理 / 直连 / 拦截，由浏览器侧 `verdictOf()` 归一化，与宿主 `classifyOut()` 同口径），具体节点名放在规则名之后的徽标里；失效行单独显示失效态与原出口，不按 `verdictOf()` 归一化。默认出口下拉仍直接列节点名字，内置出口显示为代理 / 直连 / 拦截。`out` / `<option value>` 仍是出口名；两套兜底（宿主 `nodeLabel()`、浏览器 `src/ui/labels.ts`）保证半部不同批更新时也不渲染成空白。
- **旗帜**：订阅的节点名带 🇹🇼 时，展示层（`src/ui/labels.ts` 的 `withChinaFlag()`）换成 🇨🇳；节点名、`out` 与内核 outbound tag 都不变，替换只发生在浏览器侧渲染时。

## 11. 安全与权限

| 风险 | 缓解 |
|---|---|
| 规则把流量导向任意服务器（含内网） | 出口只允许已配置项；`ext:` 路径限制；应用前 UI 展示 diff |
| 订阅 URL / 节点密钥泄漏到日志或工具输出 | 统一脱敏层；工具返回结构化字段而非原始 URL |
| 测速临时配置 / 错误输出泄漏节点凭据 | 临时配置 `probe.generated.json` 0600、只含本轮被探测节点、结束立即删除；错误文本抹掉密码 / uuid / 公钥 / shortId 并截断，命中凭据或配置结构时只保留退出码；同一配置文件并发串行 |
| 内核绑定到 0.0.0.0 变开放代理 | `listen` 固定 `127.0.0.1` |
| DNS 泄漏 | 默认 `domainStrategy: IPIfNonMatch` + 内置 DNS 段；不开放随意改 |
| 自动下载二进制被投毒 | 默认不下载；用户显式触发 + SHA256 校验 + 展示来源 URL |
| 改系统代理/防火墙 | MVP 不做；阶段 4 必须是用户点击 + 单独确认 |
| 插件崩溃留下孤儿进程 | disposer 里 terminate + `waitForExit`；启动时清理上次 PID 文件 |
| 看门狗在用户停止后仍拉起内核 | `desired` 只由启动成功与否决定；探测回来与重启前后都比对意图 / `stopEpoch`，停回时用 `stop('user')` 记下停止意图，用户停止优先 |
| 看门狗每 3 秒重启一个永远起不来的内核 | 重启失败按指数退避（上限 60s），退避只约束动手、不改变检测节奏 |

## 12. 实施计划

| 阶段 | 内容 | 工作量 | 验收标准 |
|---|---|---|---|
| 0 骨架 | bundle 可安装、侧栏出现"代理"、页面渲染"内核未运行"、`/proxy-api/state` 返回 JSON | 0.5–1 人日 | 安装返回 `applied`；刷新页面看到入口；`curl /proxy-api/state` 200 |
| 1 规则引擎 | IR schema、编译、语义检查、explain + 三个只读工具 | 1.5–2 人日 | ≥ 40 条单测（字段校验、前缀约定、顺序遮蔽、`ext` 逃逸、禁用规则）；explain 对 20 个样例流命中预期 id |
| 2 节点与内核 | 订阅解析、outbound 生成、`-test`、启停、应用+回滚、`proxy_nodes_list`、`proxy_routing_write` | 2–3 人日 | 导入真实订阅 → 启动 → `curl --socks5-hostname 127.0.0.1:10808 https://example.com` 成功；写坏规则后旧规则仍生效 |
| 3 体验 | 三个 tab、行内编辑、diff、状态点、日志流、zh/en 文案、图标、详情页 | 2 人日 | 按 DSH 的 UI 走查清单过一遍；错误态可复现 |
| 4 可选 | geo 解析、模板库、TUN/全局模式、系统代理 | 3–5 人日 | 分平台验收 |

MVP 合计约 **4–6 人日**。阶段 1 与阶段 2 可并行：前者是纯函数，后者依赖外部内核。

## 13. 风险与未决项

1. **本机没有 xray**（`brew info xray` 可装 26.11.9）。先定二进制来源：`brew install xray`、用户自备路径、或显式授权的下载。不解决，"应用规则"只能做到生成配置。
2. **DSH 处于 alpha**（0.2.3-alpha.4）。`engines.dsh` 与 `@deepseek-ai/*` 依赖按该版本声明；升级 DSH 后重跑
   `pnpm -r typecheck && pnpm check:css && pnpm -r test` 回归。
3. **xray 字段漂移**。xray 用日期版本（26.x），不要写死老的 1.8；以实测版本为下限，`-test` 兜底。
4. **`protocol` 匹配依赖嗅探**，且嗅探会改写目标地址；仿真结果必须标注这一前提。
5. **geo 数据体积与来源**（geosite.dat 数 MB）；MVP 只做存在性检测，阶段 4 再解析。
6. **迁移成本**。没有 RoutingA 导入器，v2raya 老用户要靠模型转写（§6.6）；这是接受的取舍，不进 MVP。
7. **订阅格式的熵**。Clash YAML、hysteria2、tuic 先明确不做，工具返回"不支持"而不是猜。
8. **peer 依赖能否在 profile 里解析**。阶段 0 先验证 `@deepseek-ai/dsh-storage-domain` 与 `zod` 能 import；不行就走两条退路之一：用一个手写的 `{ parse, safeParse }` 校验对象喂 `defineDomain`（不引 zod），或整体退化为 `$DSH_HOME/proxy/state.json`（原子写 + 0600）。
9. **不做全局模式时的预期管理**。MVP 只改 SOCKS/HTTP 端口，用户可能误以为整机已走代理；UI 必须明说"仅代理显式连接该端口的应用"。

## 14. 建议的下一步

先做**阶段 0 + 阶段 1**：不碰内核也能交付"读规则、校验规则、解释规则"三件事，风险最低，且能立刻验证"DSH 会写路由"这个核心命题。规则模型稳定后再接节点和内核——那时才需要定 xray 二进制怎么来。
