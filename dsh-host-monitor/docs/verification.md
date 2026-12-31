# dsh-host-monitor 集成验证记录

- 验证时间：初次验证 2026-12-31 22:27–22:36；增量验证（task-8）2026-12-31 22:47–22:51；最终验证（task-11）2026-12-31 23:05–23:13（Asia/Shanghai）
- 验证角色：Agent Teams verifier（共享任务 task-3；增量验证 task-8；最终验证 task-11）
- 环境：DSH 0.4.1-alpha.1（profile web）、Node v24.22.3、工作区 /home/lgzzz/文档/deepseek-harness/default-workspace
- 被测插件：dsh-host-monitor 0.1.0（本地目录 link 安装）
- 约束：未搜索、伪造或使用认证凭据与用户 cookie；未执行真实关机、重启、poweroff 或真实 WoL 唤醒；未改动产品代码；无浏览器控制，页面视觉未目视。
- 增量说明：task-7 修改了 client.js / README.md；task-8 复核这些改动、live Slots 与 5 台免密 shutdown 配置，见第 10 节。第 5.3 节中配置前的探测仅作历史，当前状态以 test/sudo-setup-result.json 为准。
- 最终说明：task-9（UX M1–M6 / S1 / S6 / S7）与 task-10（contract / package 同步）已完成，task-11 复跑检查并逐项复核修复项，见第 11 节；第 7 节历史差异已关闭并在各条标注后续处理。最终验证未执行真实关机、唤醒、安装或重启。

## 1. 静态复核

### 1.1 清单与导出

| 项目 | 结果 |
| --- | --- |
| package.json name/version/type/private | dsh-host-monitor / 0.1.0 / module / true |
| engines.dsh | >=0.4.1-alpha.1 <0.4.2-0；运行时版本 0.4.1-alpha.1 满足（插件行已 active） |
| exports | . -> ./index.js、./client -> ./client.js、./package.json、./locale/*.json、./icon -> ./icon.svg，全部存在 |
| files | index.js、src、client.js、locale/*.json、icon.svg、cordis.patch.yml、README.md、contract.json、scripts、docs（task-10 加入；test/ 不在 files） |
| dsh.bundle.patch | ./cordis.patch.yml |
| dsh.client | platform web、immediately true |
| 依赖 | dependencies / peerDependencies / devDependencies 均未声明（零第三方运行时依赖） |
| scripts | test（node --test test/*.test.mjs）、test:real、check；无 install/postinstall 生命周期脚本 |
| cordis.patch.yml | insert 一行 id=dsh-host-monitor、name=dsh-host-monitor，无 config |

已核对目录内文件：index.js、client.js、src/host/{api,config,constants,mac,monitor,power,probe-script,ssh-prober,telemetry,wol}.js、test/（8 个 *.test.mjs、helpers.mjs、real-hosts.mjs、wol-smoke.mjs、fixtures/、4 份结果 JSON：real-hosts、wol-smoke、sudo-probe、sudo-setup）、locale/{zh,en}.json、icon.svg、README.md、contract.json、scripts/setup-shutdown-sudo.sh、cordis.patch.yml、package.json。验证新增 docs/verification.md 与 test/sudo-setup-result.json。

### 1.2 语法与测试

在插件目录执行：

~~~bash
npm run check
node --check client.js
node --test test/*.test.mjs
~~~

结果：

- npm run check：exit 0（index.js 与 src/host 下 10 个模块 node --check 全部通过）
- node --check client.js：通过
- node --test test/*.test.mjs：tests 94 / pass 94 / fail 0 / cancelled 0 / skipped 0（约 379 ms）

各测试文件用例数（单独运行统计）：api 16、config 7、manifest 8、monitor 10、power 11、ssh-prober 18、telemetry 17、wol 7，合计 94，全部通过。

静态附加核对：client.js 仅 require('react')，无其他导入；语言词条 ZH/EN 各 142 个键（task-3 时为 89，task-9 后为 142），键集合一致且插值占位符一一对应；client.js 中无写死的十六进制 / rgb / hsl 颜色；icon.svg 可被 XML 解析为 36×36；locale 文件可解析且仅含 meta.title / meta.description（未声明 meta.detail）。（task-7 与 task-9 后复跑均保持 94/94，见第 10、11 节。）

### 1.3 真实主机采集

~~~bash
node test/real-hosts.mjs
~~~

结果：exit 0，在线 5 / 5，离线 0；结果已写回 test/real-hosts-result.json。

- capturedAt：2026-12-31T14:29:20.400Z
- refreshedAt：2026-12-31T14:29:20.398Z

| 主机 | 地址 | 在线 | 延迟 | CPU | 内存 | 磁盘 | 温度项 | 系统 / 内核 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| node1 乌班图一 | 192.168.2.101 | true | 958 ms | 0% / 16 核 | 3.6% | / 4.9%，/boot/efi 0.6% | 6 | Ubuntu 24.04.5 LTS / 6.8.0-139-generic |
| node2 乌班图二 | 192.168.2.102 | true | 940 ms | 0% / 16 核 | 3.6% | / 5.1%，/boot/efi 0.6% | 6 | Ubuntu 24.04.5 LTS / 6.8.0-155-generic |
| node3 乌班图三 | 192.168.2.103 | true | 950 ms | 0.8% / 16 核 | 3.6% | / 5.1%，/boot/efi 0.6% | 6 | Ubuntu 24.04.5 LTS / 6.8.0-155-generic |
| node4 乌班图四 | 192.168.2.104 | true | 941 ms | 0% / 16 核 | 3.6% | / 5.1%，/boot/efi 0.6% | 6 | Ubuntu 24.04.5 LTS / 6.8.0-155-generic |
| node5 乌班图五 | 192.168.2.105 | true | 943 ms | 0% / 16 核 | 3.6% | / 5.0%，/boot/efi 0.6% | 6 | Ubuntu 24.04.5 LTS / 6.8.0-139-generic |

样例（node1，取自本次结果文件）：

- CPU：AMD Ryzen 7 7735HS with Radeon Graphics，usagePercent 0，cores 16，load 0 / 0 / 0
- 内存：总量 24439578624 B，已用 878014464 B，可用 23561564160 B，usagePercent 3.6；swap 总量 8589930496 B、已用 0
- 磁盘：/（/dev/nvme0n1p2，ext4，249792131072 B，已用 12269260800 B，4.9%）；/boot/efi（/dev/nvme0n1p1，vfat，1124999168 B，已用 6438912 B，0.6%）
- 温度：k10temp Tctl 43.5°C、nvme Composite 29.9°C、nvme Sensor 1 29.9°C、nvme Sensor 2 19.9°C、acpitz temp1 20°C、amdgpu edge 39°C
- 其余主机 CPU 温度 38.4–43.3°C，磁盘 29.9 / 29.9 / 19.9°C，其他 20 与 35–37°C；uptime 均为 2164 s

结论：5 台主机均通过本机 SSH（BatchMode=yes）真实采集成功，指标数值与量纲合理（延迟约 0.94–0.96 s，内存/磁盘占用很低，温度在正常范围）。

## 2. 安装结果

安装前先只读检查：plugin_manager list_bundles/list_plugins 中无 host-monitor 相关条目，Config.listConfigs(name=dsh-host-monitor) 为空。

执行（仅一次，未传 approvedBuilds，未手改 profile）：

~~~text
plugin_manager({ action: "install_bundle", target: "/home/lgzzz/文档/deepseek-harness/default-workspace/dsh-host-monitor" })
~~~

返回摘要：

- stage：enable；target：dsh-host-monitor；enabled：true；changed：true
- application：applied
- warnings：[]
- bundle：dsh-host-monitor；version：0.1.0
- packageResult：exitCode 0，输出含 “+ dsh-host-monitor link:/home/lgzzz/文档/deepseek-harness/default-workspace/dsh-host-monitor”、“Already up to date”、“Done in 843ms using pnpm v11.23.0”
- 返回中没有 pendingBuilds（package.json 无 build/install 脚本，无需审批）
- 日志路径：/home/lgzzz/.dsh/profiles/web/.plugin-manager/logs/operation-bYxM8b/pnpm.log

未出现 restart-required / failed / overridden；无需 set_plugin 重载，也未自行重启 DSH。

安装后状态：

- list_bundles 中 dsh-host-monitor：availability profile、installed true、enabled true、removable true、source 为上述 link 路径
- list_plugins 中行 include:dsh-host-monitor：moduleName dsh-host-monitor、patchId dsh-host-monitor、enabled true、fiberPhase active
- Config.listConfigs(name=dsh-host-monitor) 返回 1 条：id include:dsh-host-monitor、name dsh-host-monitor、status absent、packageDir /home/lgzzz/.dsh/profiles/web/node_modules/dsh-host-monitor；status absent 是因为插件未导出 Config（配置在 apply 内由 resolveConfig 校验），并非未挂载

## 3. 运行时注册证据

- host Runtime.getVersion：0.4.1-alpha.1，与 engines.dsh 范围兼容
- host Config.listConfigs：见第 2 节，packageDir 表明运行中的插件从 profile 的 link 解析
- client Slots.listSubTree（root 参数定位后读取 selected.occupants）：
  - root=sidebar.panellist：occupants 中有 registrant Av、id host-monitor、order 45、priority 0、active true
  - root=main：occupants 中有 registrant Av、key host-monitor、priority 0、active true
- 对应实现：client.js 通过 ctx.slots.inject('sidebar.panellist') 注册 id=host-monitor、order=45，通过 ctx.slots.inject('main') 注册 key=host-monitor；require('react') 并由浏览器模块加载器以 id 'dsh-host-monitor' 注册
- 结论：安装后未重载/刷新即已在已连接页面的现场 Slot 拓扑中出现两个注册（active true），Client 半部已实际加载执行
- 增量复核（task-8，22:47 左右）：task-7 修改 client.js 后两个注册仍为 active（详见 10.4）；未自行重启。

## 4. API 路由实测

仅使用 curl -k，不带任何认证凭据或 cookie：

~~~bash
curl -k -sS -o /tmp/hm-state.out -w '%{http_code}' https://127.0.0.1:3080/host-monitor-api/state
curl -k -sS -X POST -H 'Content-Type: application/json' --data '{"hostId":"node1","action":"wake"}' -w '%{http_code}' https://127.0.0.1:3080/host-monitor-api/power
curl -k -sS -X POST -w '%{http_code}' https://127.0.0.1:3080/host-monitor-api/refresh
curl -k -sS -w '%{http_code}' https://127.0.0.1:3080/host-monitor-api/nope
curl -k -sS -w '%{http_code}' https://127.0.0.1:3080/zzz-no-such-route-12345
~~~

| 请求 | 状态码 | 响应摘要 |
| --- | --- | --- |
| GET /host-monitor-api/state | 401 | body “unauthorized”；Cache-Control: no-store |
| POST /host-monitor-api/power（合法 JSON） | 401 | 同上 |
| POST /host-monitor-api/refresh | 401 | 同上 |
| GET /host-monitor-api | 401 | 同上 |
| GET /host-monitor-api/ | 401 | 同上 |
| GET /host-monitor-api/nope | 401 | 同上（前缀路由先鉴权，未进入 404 分支） |
| GET /zzz-no-such-route-12345 | 404 | 未注册路径返回 404 |
| GET / | 401 | SPA 入口被鉴权保护（带 CSP 等响应头） |

判断：/host-monitor-api 前缀路由已注册并受保护（同前缀下任何子路径先返回 401，而完全未注册的路径返回 404），所以不是 404 缺失。401 来自路由注册的 auth: required 层，在 handler 之前返回 “unauthorized”；handler 自身对非 owner / 缺 peer / 跨站请求返回 403 的行为由单元测试覆盖（见下节）。未尝试获取登录态，故未实际调用到 200 的 state/refresh/power 处理器（真实运行态 API 见“未验证项”）。

## 5. 电源控制验证

### 5.1 /power 契约、鉴权与错误响应测试覆盖

实现（src/host/api.js、src/host/power.js）与 contract.json / README 一致：路由 kind prefix、path /host-monitor-api、auth required；handler 校验 peer.principal.kind === 'owner' 与跨站头；/power 读取 JSON 上限 16 KiB、读取超时 10 s。

测试覆盖（test/api.test.mjs 16 项、test/power.test.mjs 11 项，全部通过）：

| 契约点 | 覆盖用例 |
| --- | --- |
| 路由注册 prefix、auth required、返回 disposer | api “路由注册” |
| 非 owner（缺 peer、viewer、undefined）403 FORBIDDEN；跨站请求 403；同源 owner 放行 | api “/power 鉴权与跨站”、api “owner 校验”、api “跨站保护” |
| 坏 JSON、空体、纯空白、非对象（数组/null/字符串/数字）、缺 hostId/action、非法 hostId、未知 action（reboot / WAKE / 数字）均 400 INVALID_REQUEST | api “/power 请求体校验” |
| 请求体 16 KiB 上限（Content-Length 预检与流式超限）413 PAYLOAD_TOO_LARGE | api “/power 请求体上限 16 KiB” |
| 请求体读取超时 408 REQUEST_TIMEOUT | api “/power 读取请求体超时” |
| 未知主机 404 HOST_NOT_FOUND | api “/power 业务错误映射”、power “wake：未知主机” |
| 未知 action / 非法 hostId 400 INVALID_REQUEST（validate 顺序） | power “非法 hostId 与 action” |
| wake 成功 200，字段 { ok, hostId, action, message, requestedAt }；hostId 去空白匹配 | api “/power 成功”、power “wake 成功” |
| wake 未配置 MAC 400 WAKE_UNAVAILABLE | api 业务错误映射、power 用例 |
| wake 发送失败 / 超时 502 WAKE_FAILED，消息区分普通失败与超时 | api 业务错误映射、power “wake 失败” |
| shutdown 成功仅以 ssh 退出 0 为准、不等待离线 | api “/power 成功”、power “shutdown 成功” |
| shutdown 失败 502 SHUTDOWN_FAILED，映射后的原因透传且不泄露 stderr 原文 | api 业务错误映射、power “shutdown 失败” |
| 未知内部错误 500 INTERNAL（通用消息、不泄露内部细节、onError 上报） | api “/power 未知内部错误” |
| 方法不符 405 + Allow；未知路由 404 NOT_FOUND；响应 JSON 信封 | api “方法不符” |
| 真实 node:http 服务器集成：POST /power 200 / 坏 JSON 400 / 超限 413；GET /state 与 POST /refresh | api “真实 HTTP 服务器集成” 两项 |

说明：未认证请求在生产入口由 auth 层先返回 401，因此 curl 无法直接看到 handler 的 400/403/404 等分支；这些分支由上述单元测试与本地真实 HTTP 服务器集成测试覆盖。

### 5.2 网络唤醒（WoL）

- 实现：buildMagicPacket 生成 102 字节（6 个 0xFF + 16 次 6 字节 MAC）；createWakeSender 用 node:dgram udp4，setBroadcast(true)，默认广播地址 192.168.2.255、端口 9、超时 3000 ms；每次发送新建并关闭 socket；失败/超时抛出可映射错误。
- 测试（test/wol.test.mjs 7 项通过）：normalizeMac 合法/非法格式；magic packet 结构与长度；真实 dgram 发送路径在本机回环 UDP 监听收到完整 magic packet（无外部副作用）；默认配置；每次发送新 socket 并关闭；发送失败/超时。
- 已有冒烟结果（未重跑）：test/wol-smoke-result.json 记录 2026-12-31T14:26:01Z 向 node1（0C:47:A9:61:03:04）经 192.168.2.255:9 发送 102 字节成功（ok true），当时 5 台在线；为避免无意义广播/唤醒，本次未再次执行 test/wol-smoke.mjs，也未实际唤醒或关闭任何主机。

### 5.3 SSH 关机与免密 sudo 只读探测

- 实现：buildShutdownArgs 在通用 ssh 参数（-T、BatchMode=yes、ConnectTimeout、StrictHostKeyChecking=accept-new、LogLevel=ERROR、-p、-l、address）后追加远端命令 sudo -n shutdown -h now；只有 ssh 退出 0 才算成功，不等待主机离线；失败按 stderr/退出码映射为“免密 sudo 不可用”“没有 sudo 权限”“远端关机命令不可用”“SSH 认证失败”“连接超时”等短原因，不透传 stderr 原文；JS 定时器与 AbortSignal 会 SIGKILL ssh 子进程。
- 测试（test/ssh-prober.test.mjs 18 项通过，含关机相关 6 项）：buildShutdownArgs 远端命令；describeShutdownFailure 映射；shutdown 成功仅在退出 0 时成立；失败映射且不泄露 stderr；超时强制结束；abort/abortAll 结束在途子进程；power.test 中 dispose 真实信号链路 kill 子进程。
- 配置前历史（2026-12-31T14:20Z 左右写入 test/sudo-probe-result.json；task-3 时 22:29 左右复测结果相同）：5 台主机 sudo -n true 与 sudo -n -l /usr/sbin/shutdown 均 exit 1，stderr 为 “sudo: a password is required”；该记录还包含 root SSH 被拒、logind CanPowerOff 为 challenge、MAC 经 ip link 核对一致。test/sudo-probe-result.json 是配置前历史，不代表当前状态。
- 当前状态（2026-12-31 用户授权配置后，task-8 只读复核）：5 台主机已写入 /etc/sudoers.d/dsh-host-monitor-power（规则 lgzzz ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now，visudo -c 由配置会话报告通过）。本次通过 SSH 只读执行 hostname; sudo -n -l -- /usr/sbin/shutdown -h now：5 台均 exit 0，hostname 为 ubuntu1–ubuntu5，allowed 行均为 /usr/sbin/shutdown -h now；完整结果见 test/sudo-setup-result.json（capturedAt 2026-12-31T14:48:34.379Z）。按该只读结果，面板关机请求现在应能被远端 sudo 接受，不再必然返回“免密 sudo 不可用”。
- 但本次仍**未执行任何真实 shutdown/poweroff/reboot**，也未对真实接口发起 shutdown 请求；真实关机成功路径（SSH 退出 0、主机随后离线、界面刷新）仍未验证。scripts/setup-shutdown-sudo.sh 仍保留供其他部署/重建使用，仅用户手动执行，插件 JS 代码中不引用/不调用它。
- 未验证：真实关机成功路径与真实主机从关机到离线的完整观察（本次未执行）。

### 5.4 client.js 电源交互静态检查

- 按钮显示规则：online=true 显示“关机”按钮（点击先开二次确认弹窗）；online=false 显示“开机”按钮（点击直接发 wake）；online=null 显示禁用的“检测中”；有 pending 操作时显示“处理中…”并禁用，且按钮带 aria-busy；各按钮均有本地化 aria-label / title。
- 关机确认弹窗：自绘 div，role=dialog、aria-modal=true、aria-labelledby / aria-describedby；初始焦点在“取消”；Escape 可取消；点击遮罩空白处取消；Tab 焦点限制在弹窗内可聚焦按钮；关闭后焦点返回触发按钮（若仍连接）；请求期间取消/确认按钮均禁用、Escape 与遮罩点击不生效；确认按钮显示“处理中…”。组件由 dialogHost 状态条件渲染，挂载/卸载时注册/清理 keydown 监听。
- 反馈与刷新：成功后卡片显示本地化成功反馈（开机“已发送唤醒包，等待主机上线…”、关机“关机指令已发送，等待主机离线…”），约 1.5 s 后调用 monitor.refresh() 触发 POST /refresh；失败显示 role=alert 反馈，按错误 code 映射词条，SHUTDOWN_FAILED 额外展示服务端具体原因；反馈在对应主机状态切换后或约 60 s 后清除；pending 期间防止同主机重复提交（confirmingRef + pendingPowerRef）。
- 请求：fetch 使用 credentials: 'same-origin'、cache: 'no-store'，POST /power 发送 JSON { hostId, action }；wake 超时 10 s、shutdown 超时 20 s；超时/网络/非 JSON/HTTP 错误均有对应提示。
- 面板轮询：使用 GET /state，间隔取接口 intervalMs 并限制在 2000–10000 ms；页面不可见时暂停并中止在途请求，恢复可见立即刷新；组件卸载清理定时器与监听。
- 以上为静态代码检查与 Slots 注册证据，未进行浏览器目视/真实点击验证。

### 5.5 电源配置一致性

- 默认 5 台主机 MAC（config.js）与 mini-pc-inventory 技能清单一致：node1 0C:47:A9:61:03:04、node2 0C:47:A9:61:02:E4、node3 0C:47:A9:61:00:B6、node4 0C:47:A9:61:03:3B、node5 0C:47:A9:61:00:8D；sudo-probe-result.json 中通过 ip link 核对的结果也一致。
- broadcastAddress 默认 192.168.2.255、wolPort 默认 9、wake 超时 3000 ms；config.js、contract.json、README、wol.test 中的默认值与校验范围一致（wolPort 1–65535；broadcastAddress 必须是 IPv4 字面量）。
- /power 请求/成功响应/错误码表与 README、contract.json、api.js 实现一致。

## 6. 安装后资源检查

- profile 安装痕迹：/home/lgzzz/.dsh/profiles/web/node_modules/dsh-host-monitor 为符号链接，指向 /home/lgzzz/文档/deepseek-harness/default-workspace/dsh-host-monitor
- 通过该链接可读资源：package.json（1315 B）、index.js（2943 B）、client.js（77830 B）、cordis.patch.yml（446 B）、locale/zh.json（401 B）、locale/en.json（415 B）、icon.svg（503 B）、README.md（21682 B）、scripts/setup-shutdown-sudo.sh（2678 B，已带可执行位）
- locale/zh.json 与 locale/en.json 均可 JSON 解析，meta.title 分别为“主机监控”/“Host monitor”，均含 meta.description，无 meta.detail
- icon.svg 为 36×36 自绘 SVG（503 B，远小于 256 KiB）
- plugin_manager list_plugins 的 entry include:dsh-host-monitor 为 enabled true / fiberPhase active；list_bundles 的 dsh-host-monitor 为 installed true / enabled true / availability profile

## 7. 发现与文档差异

在本次验证范围内未发现产品代码缺陷。以下为不影响功能的文档/说明差异及后续处理状态（未修改产品代码或 README；均由对应任务完成修正，task-11 复核）：

1. （已在 task-7 修正）原 README 第 172 行“未登录或非 owner 返回 403”与实际 401 不符；现 README 第 167/178/214/269 行（task-9 后行号）已明确：未认证由 WebServer 鉴权层返回 401，handler 级非 owner / 缺 peer / 跨站返回 403，与实测及 contract.json 一致。
2. Config.listConfigs 中该行 status 为 absent，因为插件未导出 Config 对象、而是在 apply 中通过 resolveConfig 校验配置；插件行本身已 active，属设计选择而非缺失。
3. package.json 的 files 已在 task-10 加入 docs：docs/verification.md 与 docs/ux-review.md 会随 npm 包分发；test/ 不在 files 内，因此 test/sudo-setup-result.json（及 test/ 下其他结果与测试）不会随 npm 包分发，仅本地 link 安装可直接读取。contract.json 与 README 仍引用其路径，验证环境为本地 link。
4. （已在 task-9 修正）README 中旧的“仍需在安装后检查：侧栏 host-monitor 入口与主面板 key: host-monitor 是否出现……”已改为第 270 行“Slots 已确认注册（侧栏 host-monitor 与 main key=host-monitor，active: true）；视觉/交互仍需目视确认……”。task-11 已复核 live Slots 为 active。
5. （已解决）docs/ux-review.md 已落盘并追加最终复核（63751 B，364 行，23:10），docs/ 下现有 ux-review.md 与 verification.md；README 第 231 行 docs 说明与之相符，且 files 已包含 docs。

## 8. 未验证项

- 无浏览器控制：未目视界面、未截图，未验证明暗主题、窄屏/宽屏响应式、文字截断/溢出，也未目视确认控制台无 slot 崩溃（目前仅有现场 Slots 注册为 active 的证据）。
- 未在页面上真实点击电源按钮或操作确认弹窗（焦点、Escape、Tab 循环、反馈、自动刷新均为静态检查）。
- 真实关机成功路径未验证：5 台已于 2026-12-31 配置 NOPASSWD shutdown 并通过只读复核（test/sudo-setup-result.json），但本次没有对真实主机执行过 shutdown/poweroff/reboot，SSH 接受关机指令、主机断电离线、界面刷新这一完整链路仍未实测。
- 真实 WoL 唤醒（从休眠/关机状态重新上线）未验证；仅有回环 UDP 测试与既有单次广播冒烟记录。
- 未以登录 owner 身份实际调用 /host-monitor-api/state、/refresh、/power 的 200 路径（未获取凭据/cookie）；生产入口仅验证到 401 鉴权层，处理器行为由单元/集成测试覆盖。
- 未直接读取运行中宿主进程的监控快照；真实采集以同一代码路径的 node test/real-hosts.mjs 验证，且插件行已 active。
- Client HMR 重建事件未被 cordis_inspect 暴露（无 clientModules.graph / 重建记录可读）；仅确认 Slot 注册仍 active，传感器中文标签在已打开页面的实际重绘未验证。
- 顶部总览条点击滚动、弹窗 fixed 全屏遮罩与背景 inert、键盘/焦点实际交互均未目视或真实操作（均为静态检查，详见第 11 节）。

## 9. 结论

- 安装一次成功：application=applied、enabled=true、warnings=[]、无 pendingBuilds；无需重启或 set_plugin 重载。
- 运行时：host Config 可见 packageDir 且插件行 active；client sidebar.panellist 的 id=host-monitor 与 main 的 key=host-monitor 均已注册且 active=true。
- API：/host-monitor-api 前缀路由存在且受保护（未认证 401，未注册路径 404）；/power 契约与错误/鉴权路径测试覆盖完整。
- 数据：真实采集 5/5 在线，延迟、CPU、内存、磁盘、温度数据合理；94/94 测试通过；零运行时依赖。
- 电源：WoL 包构造、回环 dgram 发送与错误路径测试通过；SSH 关机命令构造、失败映射与取消链路测试通过；5 台已于 2026-12-31 配置 NOPASSWD shutdown，只读复核 sudo -n -l 均返回 allowed（test/sudo-setup-result.json），但真实关机成功路径与真实唤醒未验证，未执行任何真实电源操作。
- 增量（task-8）：传感器中文化静态复核通过（当前 5 台标签中文映射、英文回退、title 保留原值）；测试 94/94 与 manifest 8/8 通过；README 指定更新项均已核对；live Slots 注册在 task-7 后仍 active；旧 test/sudo-probe-result.json 为配置前历史，配置后当前状态见 test/sudo-setup-result.json。
- 最终（task-11）：UX 必须修项 M1–M6 与 S1/S6/S7 已逐项通过静态/测试复核（M1 对比度按 token 重算、M2 弹窗/遮罩/inert、M3 Label in Name、M4 服务端错误映射、M5 后果文案、M6 contract/README/verification 一致）；94/94 测试、manifest 8/8、node --check 与 npm run check 通过；live Slots 为 sidebar order 46 active、main active；剩余未验证项见第 11.10 节。

## 10. 增量验证（task-8：传感器中文化、README 与免密 shutdown 配置）

验证时间：2026-12-31 22:47–22:51（Asia/Shanghai）。范围：task-7 改动后的 client.js、README.md、live Slots，以及 5 台主机 sudoers 配置后的只读复核。未修改产品代码（仅更新本文件并新增 test/sudo-setup-result.json）。

### 10.1 传感器中文化复核

- 实现位置：client.js 的 chipFamily / localizedSensorLabel / sensorDisplayName / sensorRawTitle（约第 357–436 行）；locale 来自 snapshot.active，isChineseLocale 对 zh 与 zh-* 为真；英文（en / en-US / undefined）直接返回原始 label；温度行标签调用 sensorDisplayName(sensor, locale, t)，title 调用 sensorRawTitle() 返回 chip · label。
- 静态验证方式：用 Node 脚本从 client.js 提取传感器映射函数块（不加载 DOM、不模拟 React），把真实采集到的 6 个传感器组合分别按 zh、zh-CN、en、en-US 调用，并核对 title。
- 结果（当前 5 台实测标签）：

| chip | 原始 label | 中文 | 英文 | title |
| --- | --- | --- | --- | --- |
| k10temp | Tctl | CPU 控制温度 | Tctl | k10temp · Tctl |
| nvme | Composite | NVMe 综合温度 | Composite | nvme · Composite |
| nvme | Sensor 1 | NVMe 传感器 1 | Sensor 1 | nvme · Sensor 1 |
| nvme | Sensor 2 | NVMe 传感器 2 | Sensor 2 | nvme · Sensor 2 |
| amdgpu | edge | 显卡核心温度 | edge | amdgpu · edge |
| acpitz | temp1 | 主板温度 | temp1 | acpitz · temp1 |

- 中文顺序（按 kind 再按原始 label）：CPU 控制温度 → NVMe 综合温度 → NVMe 传感器 1 → NVMe 传感器 2 → 显卡核心温度 → 主板温度，符合 task-7 要求；zh 与 zh-CN 结果一致。
- 附加映射核对通过：Tdie→CPU 核心温度、Tccd0/Tccd1→CPU 核心 0/1 温度、Package id 0→CPU 封装温度、Core 3→CPU 核心 3 温度、junction/hotspot→显卡热点温度、mem→显卡显存温度、radeon edge→显卡核心温度、drivetemp→硬盘温度、iwlwifi_1→无线网卡温度、pch_cannonlake→主板芯片组温度、zenpower Tctl→CPU 控制温度；通用兜底 Composite→综合温度、Sensor 3→传感器 3、edge→核心温度、hotspot→热点温度、mem→显存温度、temp2→温度 2；未知标签或缺失 label 时保留原文/回退（英文不翻译）。
- 其他静态项：ZH/EN 词条在 task-7 时为 89 键（task-9 后为 142 键，见第 11 节），集合与占位符一致；client.js 仍仅 require('react')、仍无写死颜色；locale JSON 与 icon.svg 可解析。

### 10.2 测试与 manifest

- node --check client.js：通过；npm run check：exit 0。
- node --test test/*.test.mjs：tests 94 / pass 94 / fail 0（cancelled 0、skipped 0）；test/manifest.test.mjs 单独运行 8/8 通过。
- 用例数与 task-3 相同（16+7+8+10+11+18+17+7=94），task-7 未新增自动测试；传感器映射由上述 Node 静态脚本验证，无 DOM 测试。

### 10.3 README 核对（task-7 更新后）

（本节行号对应 task-7 完成时的 README；task-9 后 README 行号有迁移但条目仍在，最终核对见第 11.7 节。）

- 中文温度名称：新增第 37–65 行小节及映射表，覆盖 k10temp/zenpower、coretemp、nvme、amdgpu/radeon、acpitz、drivetemp、iwlwifi*、pch* 与通用兜底，说明当前 5 台实际显示、原始 chip · label 保留在 title、排序/颜色阈值不变、中文界面 zh / zh-* 生效与英文保持原 label。
- 401/403 修正：第 155、166、202、253 行均改为“未认证由 WebServer 鉴权层返回 401；handler 级非 owner / 缺 peer / 跨站返回 403”，与本次实测和 contract.json 一致。
- 免密 shutdown 当前状态：第 111、138 行写明 5 台已获用户授权并于 2026-12-31 写入 /etc/sudoers.d/dsh-host-monitor-power（规则 lgzzz ALL=(root) NOPASSWD: /usr/sbin/shutdown -h now，visudo -c 通过，sudo -n -l -- 返回允许），面板关机按钮现可真正下发送关机指令，并明确验证中未实际执行关机；test/sudo-probe-result.json 标注为历史。
- setup 脚本仍可复用：第 112、121 行保留 scripts/setup-shutdown-sudo.sh 供其他部署/重建使用；说明插件不调用脚本、不修改远端 sudoers；规则与每条命令仍一致。
- 验证限制：第 249–254 行保留无浏览器目视、未实际关机、未真实唤醒、WoL 单次冒烟历史等说明。
- 其他：第 27、215–216 行说明界面词条在 client.js 的 ZH/EN 表、locale/*.json 仅 Plugin Manager 元数据；第 219 行补 docs/ 说明（不参与运行时）。
- 文档小问题（task-8 时记录，已由 task-9 解决）：原第 254 行旧句已改为“Slots 已确认注册……视觉/交互仍需目视确认”（现第 270 行）；docs/ux-review.md 已落盘，docs/ 下现有 ux-review.md 与 verification.md，README 第 231 行说明一致。

### 10.4 Live Slots 与 HMR

- 22:47 左右 cordis_inspect 复核：
  - root=sidebar.panellist：occupants 含 { registrant: Av, id: host-monitor, order: 45, priority: 0, active: true }
  - root=main：occupants 含 { registrant: Av, key: host-monitor, priority: 0, active: true }
- task-7 更新 client.js 后（文件 mtime 22:45，81390 B）两个注册均未消失、保持 active；未执行重启或 set_plugin 重载。
- HMR 重建记录：cordis_inspect 的 client 提供者仅有 Service / Event / Builtin / Slots / Theme，未暴露 clientModules.graph() 或重建事件/时间戳，因此未记录到具体重建事件；仅以现场 Slots 注册仍 active 作为客户端注册存活的证据。未读取用户 cookie 或凭据。

### 10.5 5 台免密 shutdown 只读复核

- 命令（只读，未执行 shutdown/poweroff/reboot，未记录密码）：ssh -T -o BatchMode=yes -o ConnectTimeout=4 -o StrictHostKeyChecking=accept-new -o LogLevel=ERROR -l lgzzz <host> 'hostname; sudo -n -l -- /usr/sbin/shutdown -h now'
- 结果写入 test/sudo-setup-result.json（capturedAt 2026-12-31T14:48:34.379Z，allAllowed true）：

| 主机 | hostname | allowed | exitCode | ok |
| --- | --- | --- | --- | --- |
| node1 乌班图一（192.168.2.101） | ubuntu1 | /usr/sbin/shutdown -h now | 0 | true |
| node2 乌班图二（192.168.2.102） | ubuntu2 | /usr/sbin/shutdown -h now | 0 | true |
| node3 乌班图三（192.168.2.103） | ubuntu3 | /usr/sbin/shutdown -h now | 0 | true |
| node4 乌班图四（192.168.2.104） | ubuntu4 | /usr/sbin/shutdown -h now | 0 | true |
| node5 乌班图五（192.168.2.105） | ubuntu5 | /usr/sbin/shutdown -h now | 0 | true |

- 背景：主会话在用户授权下写入 /etc/sudoers.d/dsh-host-monitor-power（visudo -c 通过）；本复核只验证权限列表，不会触发关机命令。
- 新旧文件分工：test/sudo-probe-result.json = 配置前历史（全部 exit 1 要求密码）；test/sudo-setup-result.json = 配置后当前（全部 allowed）。

### 10.6 增量未验证项

- 无浏览器控制：传感器中文标签的实际渲染、HMR 后已打开页面是否即时重绘、明暗主题与响应式、控制台无 slot 崩溃均未目视/未截图。
- 真实关机未执行：虽然 sudo -n -l 显示 allowed，但未执行真实 shutdown/poweroff/reboot，SSH 退出 0、主机离线与界面反馈的完整成功路径仍未实测。
- 真实 WoL 唤醒未执行；未以登录 owner 身份调用 /host-monitor-api 的 200 路径。

## 11. 最终验证（task-11：UX M1–M6 / S1 / S6 / S7 关闭与文档一致性）

验证时间：2026-12-31 23:05–23:13（Asia/Shanghai）。对象：task-9（ui：client.js / README.md）与 task-10（backend：contract.json / package.json / test/manifest.test.mjs）完成后的工作区。未安装/重启插件，未执行真实关机、重启、唤醒；无浏览器/DOM 模拟；SSH 结果复用 test/sudo-setup-result.json（capturedAt 2026-12-31T14:48:34.379Z，allAllowed=true）。

### 11.1 改动文件与命令结果

- 相关文件（mtime，Asia/Shanghai）：client.js 23:03（103014 B，2527 行）、README.md 23:04（32946 B，279 行）、contract.json 22:53（21456 B，574 行）、package.json 22:53（1327 B）、test/manifest.test.mjs 22:53（11798 B）、docs/ux-review.md 23:10（63751 B，364 行，含最终复核）；docs/verification.md 由本次更新。
- node --check client.js：通过；npm run check：exit 0。
- node --test test/*.test.mjs：tests 94 / pass 94 / fail 0 / cancelled 0 / skipped 0（api 16、config 7、manifest 8、monitor 10、power 11、ssh-prober 18、telemetry 17、wol 7）。
- test/manifest.test.mjs 单独运行 8/8 通过；已断言 package.json files 包含 docs，并断言 docs/verification.md、docs/ux-review.md 存在且非空。
- JSON 校验：package.json、contract.json 可解析（contract 0.1.0，574 行）。package.files 现为 index.js、src、client.js、locale/*.json、icon.svg、cordis.patch.yml、README.md、contract.json、scripts、docs；test/ 不在 files（test/sudo-setup-result.json 因此不随 npm 包分发，本地 link 可读）。
- 静态约束：client.js 仍仅 require('react')，无写死 hex/rgb/hsl 颜色；使用的 13 个 --dsw-alias-* token 全部在 Theme.listTokens 的清单内；ZH/EN 各 142 键、键集合与占位符一致；locale JSON 与 icon.svg 可解析。

### 11.2 M1（对比度与不只靠颜色）复核：静态通过

- CSS：.hm-badge 文字 label-primary（状态色仅用于圆点，边框 border-l2）；.hm-metric-value、.hm-temp-label/.hm-temp-value、.hm-host-error、.hm-power-feedback、.hm-level-tag 文字均为 label-primary；进度条填充 label-primary、轨道 border-l1；.hm-btn-danger 文字 label-primary + state-error 边框 + color-mix(error 10%, layer-1) 悬停背景；grep 确认不存在以 state-* 作为文字 color 的规则，state-* 仅用于圆点/边框/圆环/装饰。
- 阈值未变：百分比 ≥75 偏高、≥90 严重；温度 ≥75°C 偏高、≥85°C 严重（脚本验证 74.9/75/89.9/90 与 74.9/75/84.9/85 边界）。
- 非颜色状态：LevelTag 在 CPU、内存、swap、各磁盘、各温度行显示「偏高/严重」（en High/Critical）；ProgressBar 的 aria-valuetext 带状态，脚本输出 zh「92.0%，严重」「78.0%，偏高」、en「92.0%, Critical」「78.0%, High」，normal 仅「50.0%」。
- 按宿主 token 实值（design-platform.css：light label-primary rgb(15,17,21)、layer-1/layer-2 #FFFFFF；dark label-primary rgb(249,250,251)、layer-1 rgb(35,35,36)、layer-2 rgb(44,44,46) 等）用 WCAG 2.x 公式重算：

| 场景（前景 / 背景） | 浅色 | 暗色 | 结论 |
| --- | --- | --- | --- |
| label-primary 文字（徽标/数值/温度/错误/按钮）在 layer-1 卡片 | 18.90:1 | 15.03:1 | ≥4.5 通过 |
| label-primary 文字在 layer-2（徽标/标签/弹窗） | 18.90:1 | 13.34:1 | ≥4.5 通过 |
| label-secondary 在 layer-2（弹窗正文） | 5.80:1 | 9.25:1 | ≥4.5 通过 |
| 进度条填充 label-primary 对轨道（border-l1 合成） | 17.33:1 | 12.62:1 | ≥3:1 通过 |
| 危险按钮文字 label-primary 在 layer-1 | 18.90:1 | 15.03:1 | ≥4.5 通过 |
| 危险按钮边框 error 对 layer-1（非文本） | 4.50:1 | 4.77:1 | ≥3:1 通过 |
| 悬停背景 color-mix(error 10%, layer-1) 上 label-primary | 15.98:1 | 13.24:1 | 通过 |

- 结论：原 M1 的浅色徽标 2.28:1、warn 文字 2.15:1、暗色 error 文字 4.24:1、暗色弹窗正文 3.85:1 等文本失败项已全部消除；warn/error 状态有可见文字标签与 aria-valuetext，不再仅靠颜色。装饰性状态点（非唯一信息）：warn 2.15:1（浅）/6.49:1（暗）、success 2.28/6.12、error 4.50/4.24、idle 1.48/1.87，均旁有文字状态，按 task-9 允许范围处理。

### 11.3 M2（关机确认弹窗）复核：静态通过

- .hm-overlay：position: fixed; inset: 0; z-index: 1000；保留 var(--dsw-alias-bg-overlay) 回退后使用 color-mix(in srgb, var(--dsw-alias-label-primary) 38%, transparent)。
- .hm-dialog：背景 var(--dsw-alias-bg-layer-2)；边框保留 border-l2 回退后为 color-mix(label-primary 18%, transparent)；阴影 0 18px 48px color-mix(label-primary 28%, transparent)；保留 max-width 420px、max-height 100%、overflow-y auto 与窄屏内边距。
- 标题 label-primary、正文 label-secondary；正文对比度 5.80:1 / 9.25:1 通过。遮罩合成约 rgb(164,165,166)（浅）/rgb(108,108,110)（暗）：遮罩对底 2.47:1 / 3.48:1（旧 1.13:1 / 2.21:1）；弹窗 layer-2 对遮罩 2.47:1 / 2.66:1（旧 1.05:1 / 1.33:1）。另有边框与阴影提供层次；底色对比仍不足 3:1，最终观感需目视确认（记为残余未验证，不判定为必须修未解决）。
- 背景 inert/aria-hidden：dialogOpen 时 .hm-header、.hm-overview、.hm-scroll 三块均加 { inert: true, 'aria-hidden': 'true' }（bgHiddenProps），关闭后移除；弹窗本身不加。弹窗保持 role=dialog、aria-modal=true、aria-labelledby/aria-describedby；初始焦点取消、Escape/遮罩取消、Tab 限制、pending 禁用、确认前重新检查主机在线（离线禁用并显示提示）、关闭后焦点恢复带 { preventScroll: true }、keydown 忽略 defaultPrevented/isComposing 与 ctrl/alt/meta 组合键。

### 11.4 M3（Label in Name）复核：通过

- 脚本比对可见词条与 aria-label（8/8 通过）：zh「开机」⊂「开机 node1（网络唤醒）」、「关机」⊂「关机 node1（关闭主机）」、「处理中…」⊂「处理中…：node1 电源操作」、「检测中」⊂「检测中：暂不可执行电源操作」；en「Wake」⊂「Wake node1 over the network」、「Shut down」⊂「Shut down node1」、「Working…」⊂「Working…: node1 power operation」、「Checking」⊂「Checking host status; power actions are unavailable」。
- 按钮渲染（client.js 约 1325–1361 行）分别使用这些词条；刷新/重试按钮不使用覆盖可见文字的 aria-label。

### 11.5 M4（英文界面服务端错误映射）复核：通过

- 静态提取 client.js 的 SERVER_REASON_KEYS + serverReasonText 执行：task-9 要求的 26 个字面原因 + 2 个正则（SSH 连接失败（退出码 N）、关机命令失败（退出码 N））共 28 项全部通过；中文输入在 zh 保持中文、在 en 输出英文且无中文字符；末尾句号与半角括号容错通过；未知文本回退原文、空串返回空串。映射表共 40 个 server.reason 词条，zh/en 均存在。
- 调用点核对：离线卡片 host.error（约 1397 行）、powerErrorDetails 的 SHUTDOWN_FAILED 详情（约 760 行）与未映射 code 的 message（约 765 行）、顶部错误横幅 error.detail（约 1540 行）均调用 serverReasonText；README 第 68–73 行已同步说明已知映射与未知回退。
- S7 核对：errorMessageText 对 HTTP 401/403 返回 error.http401 / error.http403；powerErrorDetails 同样处理 401/403（约 669–670、771–772 行）；README 第 73 行记录。

### 11.6 M5（关机确认文案）复核：通过

- zh power.dialogBody 与 task-9 指定文本逐字一致（含「立即关闭」「服务与任务会中断」「未保存的数据可能丢失」「点击『开机』（网络唤醒）或手动重新开机」）；en power.dialogBody 与指定文本一致（immediately / stop / lost / Wake in this panel / physical power button）；标题仍含主机名与 IP。
- 脚本关键短语检查全部 true；README 第 88–95 行已同步弹窗底色/遮罩、后果文案、离线禁用与焦点细节。

### 11.7 M6（文档一致性）复核：通过

- contract.json：shutdown.prerequisite 写明当前 5 台已于 2026-12-31 配置、其他部署需 NOPASSWD 或运行 setup 脚本；actualProbe 区分 preConfigurationHistory（test/sudo-probe-result.json，historical，非当前）与 currentStatus（test/sudo-setup-result.json，capturedAt 2026-12-31T14:48:34.379Z，5 台 allowed）；realShutdownNotExecuted=true、notExecuted、unconfiguredHosts 保留；files 增列 sudoSetupResult 并将 sudoProbeResult 标为历史。
- README：第 7 行 order 46；第 9 行主机总览条；第 68–73 行错误本地化与 401/403；第 88–95 行弹窗；第 123 行当前免密状态；第 231 行 docs；第 270 行“Slots 已确认注册……视觉/交互仍需目视确认”（旧第 254 行已改）；第 263–270 行验证限制。
- 本文件：第 1.1 节 files 已补 docs；第 7 节差异已标注后续处理（docs 已入 files、旧 README 措辞与 ux-review.md 已解决、test/sudo-setup-result.json 不随包分发）；第 10.3 节加注历史行号；本节记录最终核对。README、contract.json 与本文件对 5 台免密状态、未实际关机、历史/当前文件、401/403、总览条/order、docs 分发口径一致。
- docs/ux-review.md 于 23:10 更新（63751 B，364 行）：UX 复核者最终结论为 6 项必须修 M1–M6 全部闭环、S1 总览条可接受、中文温度命名可接受，仅余非阻断建议与未目视项；与本次独立核对一致，其指出需刷新的 verification.md 旧注已在本节修正。

### 11.8 S1 / S6 / S7 与选做项

- S1：.hm-overview 位于 .hm-header 与 .hm-scroll 之间（flex:none，独立于滚动区），hosts.length>0 时每台一个 button.hm-overview-item：node 标识（id≠name 时）、名称、状态文本（在线/离线/检测中）、在线时 CPU%/内存%/最高温（maxTemperatureCelsius）；点击 scrollIntoView({ behavior: smooth|auto, block: start }) 定位 li#hm-host-card-N（尊重 prefers-reduced-motion）；按钮无覆盖可见文字的 aria-label，有 focus-visible；窄屏 .hm-overview 横向滚动（overflow-x:auto、min-width:172px）。README 第 9 行同步。
- S6：PANEL_ORDER = 46（client.js 第 9 行）；live sidebar 顺序 plugins 0 → schedules 10 → forge-review 20 → proxy 30 → reverse-proxy 40 → db-connections 45 → host-monitor 46 → email 50；README 第 7 行 order 46。
- S7：见 11.5。选做项：S3 的 preventScroll / keydown 过滤 / 离线禁用确认 / 最新状态复查已实现；S11 的总数词条 summary.total（「共 {count} 台」）与指标 h3 标题已实现；其余 S11 细节未逐项作为必须项核对。

### 11.9 Live Slots 与文件状态

- 23:10 左右 cordis_inspect：sidebar.panellist occupants 含 { registrant: Av, id: host-monitor, order: 46, priority: 0, active: true }；main occupants 含 { registrant: Av, key: host-monitor, priority: 0, active: true }。
- task-9/10 更新（client.js 23:03、README 23:04、contract/package/manifest 22:53）后注册仍在；未重启、未 set_plugin、未安装。HMR 重建事件仍无法从 cordis_inspect 读取（同 10.4），仅确认现场 Slot 注册 active。

### 11.10 剩余未验证项

- 无浏览器控制：未目视顶部总览条（按钮、最高温、窄屏横向滚动）、点击平滑滚动与焦点；未目视弹窗 fixed 全屏遮罩、边框/阴影、背景 inert、明暗主题实际对比观感、中文传感器标签与「偏高/严重」标签、响应式布局；未目视 console 无 slot 崩溃。未做截图或 DOM 模拟。
- 对比度均为 token 数学计算（浅/暗），未在浏览器合成像素上测量；遮罩/弹窗底色对比 2.47:1（浅）/2.66:1（暗），层次还依赖边框与阴影，需目视确认；warn/success/idle 装饰点低于 3:1 但旁有显式文字，不构成仅靠颜色。
- HMR 后的页面即时重绘未目视；未在页面真实点击电源按钮、确认弹窗或键盘焦点循环。
- 真实关机成功路径（SSH 退出 0 → 主机离线 → 界面刷新）未执行；真实 WoL 唤醒未执行；SSH 只读结果复用 test/sudo-setup-result.json（本次未重新探测主机）；未以 owner 身份调用 API 200 路径；未重新运行真实 5 台采集（最近一次仍为 task-8 的 5/5 online）。
- 非阻断建议（来自 task-9 终稿复核与 docs/ux-review.md 末节，本次未改产品代码，供 lead/用户决定是否后续处理）：总览条离线/检测中提示与状态文字重复（如「离线 离线，点击查看原因」）、README「始终可见」可注明「有数据时」；S2/S4/S5/S8/S9/S11 残余及 S3 的宿主模态层交互未验；均不影响 M1–M6 闭环结论。

## 12. 迁移记录（task-13：迁移到 ~/dsh-plugins 并重新挂载）

记录时间：2026-12-31 23:33–23:39（Asia/Shanghai）。

- 迁移：插件目录已由 lead 在根会话用 danger-full-access 从历史路径 /home/lgzzz/文档/deepseek-harness/default-workspace/dsh-host-monitor 整体移动到 /home/lgzzz/dsh-plugins/dsh-host-monitor；旧源路径已不存在。本文件此前各节中的 /home/lgzzz/文档/deepseek-harness/default-workspace/dsh-host-monitor 均为历史路径，当前插件位置为 /home/lgzzz/dsh-plugins/dsh-host-monitor。
- 完整性：移动前后统计一致——45 个条目、38 个文件、516462 字节，相对路径清单 sha256 均为 9aa9c802776221ee12bd5276e63f3381c777c1446565129b3284d8908b3d6402；无隐藏文件。未修改任何功能代码/配置/测试/文档内容（仅在本文件末尾追加本迁移记录）。
- 重新挂载（未手改 profile 文件）：先 plugin_manager remove_bundle target='dsh-host-monitor' → stage=remove、changed=true、application=applied、warnings=[]、packageResult exitCode=0（pnpm 移除旧 workspace link）；再 plugin_manager install_bundle target='/home/lgzzz/dsh-plugins/dsh-host-monitor' → stage=enable、target=dsh-host-monitor、enabled=true、changed=true、application=applied、warnings=[]、bundle=dsh-host-monitor@0.1.0、packageResult exitCode=0（输出含 “+ dsh-host-monitor link:/home/lgzzz/dsh-plugins/dsh-host-monitor”）；无 pendingBuilds，无需重启或 set_plugin 重载。
- 挂载验证：~/.dsh/profiles/web/node_modules/dsh-host-monitor 符号链接现为 ../../../../dsh-plugins/dsh-host-monitor，readlink -f 得 /home/lgzzz/dsh-plugins/dsh-host-monitor；~/.dsh/profiles/web/package.json 第 93 行已是 "dsh-host-monitor": "link:/home/lgzzz/dsh-plugins/dsh-host-monitor"，且 profile package.json 不含旧 workspace 路径；迁移后 package.json、README.md、contract.json 均不含旧 workspace 绝对路径（旧路径仅保留在本文件历史记录中）。
- Live Slots（23:38 cordis_inspect）：sidebar.panellist occupants 含 { registrant: Av, id: host-monitor, order: 51, priority: 0, active: true }（顺序在 email@50 之后；此前第 11 节的 order 46 为历史记录，当前代码 PANEL_ORDER=51）；main occupants 含 { registrant: Av, key: host-monitor, priority: 0, active: true }；Config.listConfigs 仍见 include:dsh-host-monitor（status absent，设计如此）。
- 新目录自检：node --check client.js 通过；npm run check exit 0；node --test test/*.test.mjs = 94 tests / 94 pass / 0 fail（api 16、config 7、manifest 8、monitor 10、power 11、ssh-prober 18、telemetry 17、wol 7）；test/manifest.test.mjs 单独 8/8 通过。
- 约束遵守：未执行真实关机/重启/WoL 唤醒，未安装其他插件，未重启 DSH；未改动插件功能/代码（仅追加本记录）。迁移过程中普通 mv 被沙箱拒绝、子代理 escalation 超时后由 lead 完成目录移动；其余重新挂载与验证均由 verifier 执行。
- 遗留：docs/verification.md 第 1–11 节中历史路径、旧 order（46）等为当时快照，未重写；视觉/交互与真实关机/唤醒仍未验证（同第 11.10 节）。
