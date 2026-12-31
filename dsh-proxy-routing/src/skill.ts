/**
 * 随插件分发的 skill：规则语义、模板与陷阱。
 *
 * 工具描述保持短，细节放这里按需加载。schema 提示语同时被工具参数描述引用，
 * 所以只在这一处写清楚。
 */

/** `match` 的字段与语义，工具参数描述直接引用。 */
export const MatchKeysHint =
  '可用字段：domain[]（值可以是 geosite:tag、domain:example.com、full:example.com、regexp:…、ext:文件:tag、keyword:… 或子串）、'
  + 'ip[]（CIDR 或 geoip:tag）、port[]（443 或 1000-2000）、sourcePort[]、network[]（tcp/udp）、'
  + 'protocol[]（http/tls/quic/bittorrent，需要嗅探）、source[]、inboundTag[]。'
  + '数组里任意一个值命中即算命中；不同字段之间是「且」。'

/** 一条规则的结构，工具参数描述直接引用。 */
export const RuleSchemaHint =
  '每条规则是 { id, name?, enabled?, invalid?, match: {…}, out }：id 只允许 [a-z0-9_-]（≤32 字符）且必须唯一，'
  + 'match 至少一个条件，out 必须是可用出口名（proxy / direct / block 或某个节点 tag）。'
  + 'invalid 是服务端失效标记（正常省略）；修复失效规则须把 out 改到当前可用出口并显式传 invalid:false。'

/** 整份规则集的结构，工具参数描述直接引用。 */
export const RoutingWriteSchemaHint =
  '{ default: 出口名, rules: [规则…] }：rules 的顺序就是匹配顺序，首条命中即停，没有规则命中时走 default（默认出口）。'

/** 技能正文。 */
const CONTENT = `# 分流路由规则

规则是结构化数据，不是文本 DSL：

\`\`\`json
{
  "default": "proxy",
  "rules": [
    { "id": "ads", "name": "广告 → 拦截", "match": { "domain": ["geosite:category-ads-all"] }, "out": "block" },
    { "id": "cn",  "name": "国内域名 → 直连", "match": { "domain": ["geosite:cn"] }, "out": "direct" },
    { "id": "ai",  "name": "AI → 代理", "match": { "domain": ["geosite:openai", "domain:anthropic.com"] }, "out": "us" }
  ]
}
\`\`\`

## 加载本技能才会出现六个工具

\`proxy_routing_check\`、\`proxy_route_explain\`、\`proxy_routing_write\`、\`proxy_routing_temp\`、\`proxy_subscription_add\`、\`proxy_subscription_remove\`
只在 \`proxy-routing\` 技能加载成功之后才进入工具列表。所以在**上一个**步骤里看不到它们是正常的 ——
本轮加载之后，下一步就会看到。\`proxy_status\`、\`proxy_routing_read\`、\`proxy_nodes_list\`、
\`proxy_latency_test\`、\`proxy_traffic_read\` 一直都在。

如果已经把本技能加载过、却仍然看不到那六个工具（例如会话被恢复或分叉过），重新加载一次本技能即可。

## 一条规则怎么读

- \`match\` 里**同一字段的多个值之间是「或」**（数组里任一命中即算命中），**不同字段之间是「且」**。
  所以 \`{ "domain": ["geosite:cn"], "ip": ["geoip:cn"] }\` 表示「域名命中 cn 且 IP 命中 cn」，很少是你想要的；
  想表达「域名或 IP 任一在国内」，写两条规则。
- \`out\` 只能写 \`proxy\`、\`direct\`、\`block\` 或某个节点 tag。可用出口名以 \`proxy_routing_read\` 返回的 \`exits\` 为准；
  同一次返回里的 \`exitLabels\` 给出每个出口的展示名（节点出口显示节点名字），界面上看到的就是它。
  出口名与展示名不是一回事：写进 \`out\` 的必须是出口名。
- \`enabled: false\` 的规则留在库里但不参与编译与仿真。
- \`invalid: true\` 是独立于 \`enabled\` 的失效状态：引用的出口已随订阅替换/移除消失，规则保留原
  \`out\` 与 \`enabled\` 但不参与编译与仿真。改 \`out\` / \`enabled\` / \`name\` / 顺序或省略 \`invalid\`
  都不会解除失效；只有把 \`out\` 改成当前可用出口并显式传 \`invalid: false\` 才会修复。修复后
  仍按原 \`enabled\` 决定是否启用（原为 \`false\` 则继续禁用）。正常/新规则传 \`invalid:true\` 会被忽略。
- \`default\` 是默认出口，必须存在。

## 值的写法（沿用 xray 的约定）

| 写法 | 含义 |
|---|---|
| \`geosite:cn\` | 域名分类，需要 \`geosite.dat\` |
| \`geoip:cn\` | IP 分类，需要 \`geoip.dat\` |
| \`domain:example.com\` | 该域及其子域 |
| \`full:example.com\` | 精确等于 |
| \`regexp:^ad\\.\` | 正则（Go 语法） |
| \`keyword:google\` | 包含子串 |
| \`ext:site.dat:tag\` | 自定义 .dat 里的分类，文件必须放在 geo 目录 |
| 裸字符串 \`example.com\` | 子串匹配 |

## 规则命名

\`name\` 是给人看的标签，整份规则库用同一个格式：\`<对象> → <去向>\`。

- **对象在前，去向在后**，中间是空格 + \`→\` + 空格；去向只写 \`直连\` / \`代理\` / \`拦截\`，
  不写具体节点名，也不写延迟。规则到底落到哪个节点由 \`out\` 决定，面板会在名字之后单独显示节点名；
  把节点名写进 \`name\` 会随换节点一起过时。
- 对象用产品本名、大小写照原样（\`GitHub\`、\`V2EX\`、\`OpenCode\`、\`Command Code\`）；多个对象用 \` / \` 分隔
  （\`Google / YouTube\`）；泛指一组站点时用中文词（\`广告\`、\`内网域名\`、\`国内 IP\`）。
- 不要倒装（不要写「拦截广告」）、不要夹 emoji、版本号、「最快 405ms」这类会变的词。
- 例：\`广告 → 拦截\`、\`内网域名 → 直连\`、\`Google / YouTube → 代理\`、\`OpenCode → 代理\`。
- \`name\` 可省略（界面退回显示 \`id\`），最长 80 字符。

## 推荐流程

1. \`proxy_routing_read\` 看现状与可用出口。
2. 想好改动，先 \`proxy_routing_check\`（与 write 参数完全一致），按 id 修到没有 error。
3. 用 \`proxy_route_explain\` 拿几条真实流量验证：命中哪条、前面的为什么被跳过。
4. \`proxy_routing_write\` 落盘。默认会重启内核；失败会自动回滚。

增量改动用 \`mode: "patch"\`：\`upsert\` 里给完整规则（同 id 就地替换，新 id 追加到末尾），\`delete\` 里给 id。
整份重写用 \`mode: "replace"\`。

## 临时规则

只想在一段时间内给某个对象换出口（例如临时绕开故障节点、临时放行某个域名）时用 \`proxy_routing_temp\`，
不要改永久规则；到期自动恢复，不需要再改回来。

- \`action: "set"\` 设置或替换当前临时规则：必须给 \`match\`、\`out\`、\`ttlSeconds\`（整数，1–604800 秒，最多 7 天）；
  \`name\` 可省，省略时只按出口类别生成：\`临时 → 代理\`（\`proxy\` 或任意节点出口）、\`临时 → 直连\`（\`direct\`）、\`临时 → 拦截\`（\`block\`）；
  \`reason\` 写进日志。\`set\` 只给这些字段，不要带永久规则的 \`id\`。
- \`action: "clear"\` 清除当前临时规则，忽略 \`match\` / \`out\` / \`ttlSeconds\`；没有临时规则时也成功（\`saved: false\`）。
- 同时只有**一条**临时规则：再 \`set\` 会替换上一条。它排在所有永久规则之前，先命中，所以优先于永久规则；
  不想要时用 \`clear\`。
- 临时规则不写进 \`rules\`：\`proxy_routing_read\` 的 \`rules\` 只有永久规则，当前临时规则单独在 \`temporaryRule\` 字段
  （没有时为 \`null\`，字段含 \`id\` / \`name\` / \`match\` / \`out\` / \`outLabel\` / \`createdAt\` / \`expiresAt\` / \`expiresInSeconds\`）。
  临时规则不能用 \`proxy_routing_write\` 编辑或清除。
- 内核在跑时，\`set\` / \`clear\` 立即把生效配置应用到内核，失败会回滚到上一份临时状态；内核正在启动时先保存，
  等启动完成进入 running 后自动应用（启动失败或又被停止就保持已保存状态）；内核已停止或出错时只保存并说明，
  不会为了临时规则启动内核。保存的到期时刻是绝对时间，插件重载或宿主重启后仍然有效，直到到期。
- 到期自动删除：内核在跑就自动应用不含它的规则，正在启动则等启动落定后再应用；这次应用失败会停掉内核，避免过期规则继续生效，
  看门狗开启时会按当前规则重新拉起。到期不会启动本来已停止的内核。
- \`proxy_routing_read\` / \`proxy_routing_check\` / \`proxy_route_explain\` / \`proxy_status\` 都按生效规则看：
  临时规则在最前，然后才是永久规则；\`status\` 的 \`temporaryRule\` 给出当前临时规则，规则数里也算上它。
- 移除订阅时若当前临时规则的 \`out\` 指向将被删除的节点，同样会拒绝；传 \`force: true\` 会连同这条临时规则一起清除。

## 订阅与节点

- 同时只保留一个订阅。导入用 \`proxy_subscription_add\`：给 \`url\` 取一次，或把内容贴进 \`text\`。
  订阅 URL 用完即弃，只记录脱敏后的来源。
- 导入成功会替换现有订阅：删除全部旧订阅与全部旧节点（含独立节点），新节点以空库存分配
  id/tag，并选中新订阅第一个节点。引用旧节点 tag 的规则保留原 \`out\`/\`enabled\` 并标记
  \`invalid: true\`；\`default\` 兜底到 \`proxy\`（无节点时 \`direct\`）；指向被删出口的临时规则会被清除
  并取消到期定时器。取回/解析失败或没有节点时旧状态保持不变。
- 移除用 \`proxy_subscription_remove\`：\`id\` 写订阅 id 或名字（\`proxy_nodes_list\` 的 \`subscriptions\`）。
  默认连节点一起删；\`keepNodes: true\` 只删订阅记录，节点留作独立节点。
- 删节点会让规则里的 \`out\` 失效：还有规则、当前临时规则或 \`default\` 指向这些出口时，工具会拒绝并列出受影响的规则。
  先改出口，或传 \`force: true\` —— 受影响的规则保留原出口并标记 \`invalid: true\`（不改写出口、不改
  \`enabled\`），\`default\` 会改写为 \`proxy\`（没有节点时 \`direct\`），当前临时规则会被清除。
  之后把规则改到可用出口并显式传 \`invalid: false\` 修复。
- 删除只改库，不重启内核；重启后才生效。
- 测延迟用 \`proxy_latency_test\`：经每个节点真实请求测试网址（插件配置 \`probeUrl\`，默认 \`https://www.gstatic.com/generate_204\`），
  收到 2xx/3xx 响应头才算可用（\`ok: true\`，\`ms\` 为从发起请求到收到响应头的耗时，不含临时内核启动等待）；
  所有目标并发探测，单节点 5 秒超时，\`error\` 说明超时、连接失败或 HTTP 状态等；结果保持库存顺序，
  返回 \`{ results, message, url, testedAt }\`（\`url\` 是本次实际使用的测试网址，\`testedAt\` 是本轮完成时间，空库存/无匹配为 null）。
  真实探测完成后结果会写入持久化延迟缓存：覆盖全部节点时整份替换，子集测速按 nodeId 合并并保留未测节点旧结果，节点库存变化会自动裁剪；
  之后可用 \`proxy_nodes_list\` 的 \`latency\` 字段或面板的 \`/state.latency\` 读取缓存视图 \`{ url, testedAt, results }\`（结果已脱敏）。只读，不影响正在运行的内核。

## 实际流量 vs 仿真

- \`proxy_route_explain\` 是**预测**：按当前规则仿真一条流量会命中哪条规则。
- \`proxy_traffic_read\` 是**事实**：读内核访问日志，回答「刚才的访问实际走了哪个出口」。
  \`host\` 支持域名 / IP / 明文 HTTP 的路径子串，\`verdict\` 取 proxy / direct / block。
- 访问日志只覆盖经本插件 SOCKS/HTTP 端口的连接；HTTPS 只能看到域名与端口；客户端自行
  解析 DNS 时只记录 IP（哪怕嗅探出的 SNI 实际参与了路由）。绕过代理的流量不可见。

## 常见模板

- 某类站点走指定节点：
  \`{ "id": "openai", "match": { "domain": ["geosite:openai", "domain:anthropic.com"] }, "out": "us" }\`
- 国内直连（域名与 IP 分两条，因为字段之间是「且」）：
  \`{ "id": "cn-domain", "match": { "domain": ["geosite:cn"] }, "out": "direct" }\`
  \`{ "id": "cn-ip", "match": { "ip": ["geoip:cn"] }, "out": "direct" }\`
- 广告拦截：\`{ "id": "ads", "match": { "domain": ["geosite:category-ads-all"] }, "out": "block" }\`
- 公司域名直连：\`{ "id": "corp", "match": { "domain": ["domain:corp.example"] }, "out": "direct" }\`
- 只代理某个端口：\`{ "id": "alt", "match": { "port": ["8443"] }, "out": "proxy" }\`

## 陷阱

1. **顺序遮蔽**：前面的规则先命中。把具体的规则放前面、宽泛的放后面；\`proxy_routing_check\` 会在能证明遮蔽时给 warning。
2. **geo 数据**：用了 \`geosite:\`/\`geoip:\` 但在 geo 目录找不到 \`.dat\` 时 check 只给 warning —— 唯一的裁决是
   \`xray -test\`，失败会回滚规则与内核。数据文件要自己放到 \`~/.dsh/proxy/geo/\`（或配置里的 \`geoDir\`）；
   这个目录里有 \`.dat\` 时会作为 \`XRAY_LOCATION_ASSET\` 传给内核，没有则沿用内核自己的数据目录。
3. **\`protocol\` 依赖嗅探**，而且嗅探会改写目标地址；仿真只能在你显式提供 protocol 时判定。
4. **\`ip\` 条件与 domainStrategy 有关**：默认 \`IPIfNonMatch\`，域名目标会先解析再重试，所以 ip 规则对域名也可能命中。
5. **不要写没有条件的规则**：那会匹配全部流量，默认出口请用 \`default\`。
6. 规则多不等于好：每条规则都要参与匹配，200 条以上会被规模上限拒绝。
7. **临时规则优先于全部永久规则**：\`proxy_routing_temp\` 设置的规则排在最前、先命中；永久规则看起来没生效时，
   先用 \`proxy_routing_read\` 看 \`temporaryRule\`，不需要了就用 \`proxy_routing_temp\` 的 \`clear\` 清掉。
`

/** 注册用的技能定义。 */
export const routingSkill = {
  name: 'proxy-routing',
  // 目录里模型只看得到 description，所以触发词必须写在这里，而不是只写进 whenToUse。
  description:
    '调整代理分流规则、给某些域名/IP 加例外、临时调整规则或设置 TTL 到期自动恢复、解释某条流量为什么走了某个出口、查某个网址/IP 实际走没走代理、测节点延迟、导入或移除代理订阅时使用。'
    + '加载后会给出 proxy_routing_check / proxy_route_explain / proxy_routing_write / proxy_routing_temp / proxy_subscription_add / proxy_subscription_remove 六个工具，'
    + '以及规则语义、常见模板和陷阱。',
  whenToUse: '当用户要调整分流、给某些域名/IP 加例外、临时调整规则或设置 TTL 到期自动恢复、解释某条流量为什么走了某个出口、查某次访问实际走没走代理，或导入、移除代理订阅时',
  content: CONTENT,
  source: 'runtime',
  invocation: { modelInvocable: true, userInvocable: true },
} as const
