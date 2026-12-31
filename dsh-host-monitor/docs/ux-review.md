# dsh-host-monitor UI/UX 评审报告

> **状态更新（2026-12-31 23:05，task-9 后）**：本报告前文记录的是 task-4 时点的评审与必须修清单。ui 已完成 task-9 修复（M1–M5、S1、S3、S6、S7、S10 与部分 S11），backend 已更新 contract.json，verifier 已更新 verification.md 的 task-8 增量；全部 6 项必须修已闭环，无剩余产品侧必须修项。最终复核结论、仍属建议改进项与未验证项见文末【终稿复核结论（task-9 后）】。前文条目保留作为历史记录。

- 评审对象：dsh-host-monitor 0.1.0（目录 dsh-host-monitor/，本地 link 安装，已启用）
- 评审任务：Agent Teams 共享任务 task-4（UX 评审）；补充复核 ui 的 task-7（中文温度传感器命名 + README 修正）
- 评审时间：2026-12-31（Asia/Shanghai）
- 评审者：ux-review
- 评审输入与证据：
  - 源码与交付物：`client.js`（终稿 2094 行，22:45 版本）、`README.md`（终稿 263 行）、`locale/zh.json`、`locale/en.json`、`icon.svg`、`contract.json`、`package.json`、`index.js`、`src/host/*`、`docs/verification.md`
  - 现场运行时证据：`cordis_inspect` Client `Slots.listSubTree`（`sidebar.panellist` 与 `main` 的 occupants 均含 `host-monitor`，`active: true`）、Client `Theme.listTokens`（14 个 token 名）、Host `Config.listConfigs`（`dsh-host-monitor` 状态 `absent`）
  - 宿主对照：已安装 DSH 0.4.1-alpha.1 的 Theme 定义 `dsh-client-ui-theme/src/styles/design-platform.css`、宿主 `Modal` 与焦点层 `useModalLayer.ts`、侧栏排序 `dsh-client-ui-sidebar/src/client/index.ts`、入口页样式 `PluginManagerPage.module.css`、框架布局 `AppFrame.module.css`
  - 自动化静态核对：词条键/占位符分析、token 与颜色字面量扫描、`node --check client.js`、温度映射纯函数提取执行（不涉 DOM）
- 约束：无浏览器控制；**未启动浏览器、未截图、未做 DOM/React 渲染模拟**；未执行任何真实关机、重启、唤醒或对主机的写操作。视觉相关结论仅来自源码/CSS 几何推算、主题 token 颜色数学计算、live slot 注册与验证报告，明确区分于目视验证（见【验证限制】）。

## 结论摘要

- 整体完成度高：侧栏入口与主面板 key/标签一致且 live 生效；加载/检测中/在线/离线、错误重试、手动刷新、页面隐藏暂停、电源按钮状态机、关机二次确认的键盘与防重复逻辑、反馈清理都实现完整且有边界处理；13 个主题 token 全部在 Theme 列表中且无写死颜色；中英文 89 个词条键集合与占位符一致；中文温度命名终稿与用户要求逐项一致。
- 【必须修】共 6 项：
  1. **M1 浅色主题关键状态文字/进度条对比度不足**（在线徽标 2.28:1、warn 文字 2.15:1、暗色 error 文字 4.24:1、暗色弹窗正文 3.85:1），且阈值状态只靠颜色变化、`aria-valuetext` 不含偏高/严重信息。
  2. **M2 关机确认弹窗底色与遮罩都取自 `--dsw-alias-bg-overlay`**：浅色遮罩几乎不可见（1.13:1），弹窗与遮罩 1.05:1；暗色弹窗正文 3.85:1；与宿主 Modal（`bg-layer-2` + 遮罩 + 阴影）不一致；且遮罩 `position:absolute` 只盖住主面板，侧栏仍可点击。
  3. **M3 电源按钮的 `aria-label` 不包含可见标签**（中文「关机/开机/处理中…」，英文「Working…」），不符合 WCAG 2.5.3 Label in Name。
  4. **M4 英文界面仍直接显示中文服务端错误**（离线原因、`SHUTDOWN_FAILED` 详情、403 详情），与「全部界面文案走词条」目标不符。
  5. **M5 关机确认文案未说明真实后果**：现在 5 台已配置 NOPASSWD，确认即会真实关机，但正文只说「可能短暂无法连接」，未提示立即中断运行中的服务/任务与未保存数据丢失。
  6. **M6 交付文档不一致**：README 已修正 401/403 与 5 台已配置免密 sudo，但 `docs/verification.md` 与 `contract.json` 仍写「5 台均无免密 sudo / 真实 shutdown 应返回 502」，与 README 冲突。
- 最大的非阻断性主流程差距（见 S1）：按当前 CSS 与真实 6 温度 + 2 磁盘 + swap 数据估算，单张卡片约 790px 高，常见 1280–1440px 宽度下首屏只能完整看到约 2 台主机卡片；「在线/离线/检测中」汇总只给数量，不告诉用户是哪台离线，要定位具体主机需滚动。若对「打开即见 5 台主机」按字面验收，S1 应升级为必须修。
- 温度传感器中文命名终稿：**已确认良好，无必须修项**；当前 5 台 6 个标签精确输出「CPU 控制温度 / NVMe 综合温度 / NVMe 传感器 1 / NVMe 传感器 2 / 显卡核心温度 / 主板温度」，英文保留原始 label，`title` 保留 `chip · label`，排序不变；详见文末【ui 终稿复核】。

---

## 【必须修】

### M1 浅色主题关键状态文字/进度条对比度不足；阈值信息不要只靠颜色

- 位置：
  - `client.js:1728-1746`（`.hm-badge` 背景 `--dsw-alias-bg-layer-2`，online 1743 用 `--dsw-alias-state-success-primary`，offline 1744 用 error）
  - `client.js:1855-1856`（`.hm-metric-value` warn/error 文字色）、`client.js:1958-1961`（`.hm-temp` warn/error 文字色）
  - `client.js:1890-1891`（`.hm-bar-fill` warn/error）、`client.js:1789`（`.hm-power-feedback[data-kind="error"]`）
  - 阈值定义 `client.js:39-42`；`ProgressBar` 的 `aria-valuetext` 仅输出百分比 `client.js:789-802`
  - 宿主 token 实际取值：`design-platform.css:182-183,262-263,292-300,338-339,350,418-419,448-456`
- 问题（按 token 值计算的 WCAG 对比度，静态数学而非目视）：
  | 场景 | 前景 / 背景（浅色） | 对比度 | 结论 |
  | --- | --- | --- | --- |
  | 在线徽标文字 `.hm-badge[data-status=online]` | success #22C55E / layer-2 #FFFFFF | **2.28:1** | 12px 文字需 4.5:1，失败 |
  | warn 数值 `.hm-metric-value`、`.hm-temp .hm-temp-value` | warn #F59E0B / 白色卡片或层-2 | **2.15:1** | 14px/12px 文字失败 |
  | warn 进度条填充 / 轨道 | warn #F59E0B / layer-2 #FFFFFF | **2.15:1** | 非文本图形需 3:1，失败 |
  | 危险按钮文字/描边（浅色） | error #EC1313 / layer-1 #FFFFFF | 4.50:1 | 刚好贴线，13px 500 字重无余量 |
  | 暗色 error 数值/徽标/温度/反馈文字 | error #F25A5A / layer-2 #2C2C2E | **4.24:1** | 14px/12px 文字需 4.5:1，失败 |
  | 暗色弹窗正文（见 M2） | label-secondary #CFD3D6 / overlay #61666B | **3.85:1** | 13px 文字失败 |
  - 同时，warn/error 的「偏高/严重」状态只通过文字颜色、进度条颜色、温度边框颜色表达；数值文本虽在，但屏幕阅读器读到的 `aria-valuetext` 只有「92.0%」，不包含阈值状态；色觉障碍用户在浅色下还难以读到 warn 数值本身。
- 建议：
  - 数值文本统一保持 `--dsw-alias-label-primary`，把状态色移到圆点/描边/进度条（以及可选的行背景/图标），并增加显式的词条文案或图标，如「偏高」「严重」（英文 High / Critical），同时写入 `aria-valuetext`（如「92.0%，偏高」）。
  - 在线/离线徽标改为 `label-primary` 文字 + success/error 圆点或描边；如坚持状态色文字，需在浅色主题下验证达到 4.5:1（当前 success/warn 明显不达标）。危险按钮文字建议改为 `label-primary` + error 描边/底色，或在两套主题下都测得 ≥4.5:1 后再保留红色文字。
  - 修改后请按两套主题的 token 值重新计算对比度（并尽量在真实页面目视确认）；阈值规则本身（≥75% warn、≥90% error、≥75°C warn、≥85°C error）合理，无需调整。

### M2 关机确认弹窗底色/遮罩选择导致浅色遮罩不可见、暗色正文低对比，且未与宿主 Modal 对齐

- 位置：
  - `client.js:1985-1995`（`.hm-overlay`：`position: absolute`、`background: var(--dsw-alias-bg-overlay)` + `color-mix(... 72%, transparent)`）
  - `client.js:1996-2024`（`.hm-dialog` 底色 `--dsw-alias-bg-overlay`、边框 `border-l2`、无阴影；`.hm-dialog-body` 用 `label-secondary` 13px）
  - `client.js:1028-1048`（弹窗 DOM，`.hm-overlay` 在 `.hm-panel` 内，未覆盖侧栏/宿主 chrome）
  - 宿主对照：`dsh-client-ui-primitives/src/client/Modal.module.css:18-46`（`--dsw-alias-bg-mask-1` 遮罩 + `--dsw-alias-bg-layer-2` 弹窗底色 + 阴影）、`Modal.tsx:59-70`（fixed 全屏 root、z-index 1000、portal）
- 问题：
  - `--dsw-alias-bg-overlay` 在浅色是 `rgb(233,236,242)`、暗色是 `rgb(97,102,107)`。它同时被用作遮罩（72% 透明）和弹窗不透明底色：
    - 浅色：遮罩叠在白底上约 `#EFF1F6`，对白底对比度仅 **1.13:1**；弹窗 `#E9ECF2` 对遮罩仅 **1.05:1**，几乎融为一体，只剩 1px `border-l2`（10% 黑）区隔。
    - 暗色：遮罩叠在卡片底上约 `#4F5357`，对比度约 2.21:1；弹窗 `#61666B` 对遮罩约 **1.33:1**，且弹窗比宿主卡片（`layer-1 #232324`）亮很多，视觉上像浅色浮层，与宿主暗色 Modal（`layer-2 #2C2C2E`）明显不一致。
    - 暗色弹窗正文 `label-secondary #CFD3D6` 在 `#61666B` 上 **3.85:1**，不达 4.5:1。
  - 遮罩是绝对定位在 `.hm-panel` 内，只覆盖主面板；弹窗打开时侧栏与其他宿主 chrome 仍可点击，用户点侧栏切走会卸载弹窗并丢失反馈（进行中的关机请求仍在服务端继续）。
- 建议：
  - 弹窗底色改为 `--dsw-alias-bg-layer-2`（宿主 Modal 同款）；此时正文 `label-secondary` 在浅色 5.80:1、暗色 9.25:1，均可读；标题保持 `label-primary`。
  - 遮罩改用能产生明显分区的处理：在 Theme 列表内可用 `color-mix(in srgb, var(--dsw-alias-label-primary) 28%–40%, transparent)`（浅色变暗、暗色变亮），或向宿主确认是否允许使用宿主 Modal 的 `--dsw-alias-bg-mask-1`（该 token 不在当前 `Theme.listTokens` 输出中，按 practices 不应直接依赖）；并增加边框/阴影（阴影可用 `color-mix` 基于已列 token）提升弹窗层次。
  - 将 `.hm-overlay` 改为视口级固定覆盖（宿主 Modal 用 `position: fixed; inset: 0; z-index: 1000`；在不 portal 到 `document.body` 的前提下固定定位通常即可），或至少确认覆盖侧栏；弹窗打开时对面板内容与可交互外围加 `inert`/`aria-hidden` 语义（见 S3）。
  - 保留现有 `color-mix` 前一行纯 token 回退（1993 行），这是好做法。

### M3 电源按钮的 `aria-label` 不含可见文字，不满足 Label in Name（WCAG 2.5.3）

- 位置：
  - `client.js:1091-1119`（`wakeAria`/`shutdownAria`/`pendingAria` 作为 `aria-label` 覆盖按钮可见文字）
  - 词条：`client.js:96-102`（zh：`power.wake`=开机、`power.shutdown`=关机、`power.pending`=处理中…、`power.pendingAria`={name}：正在处理电源操作、`power.wakeAria`=网络唤醒 {name}、`power.shutdownAria`=关闭 {name}）、`client.js:188-194`（en 对应）
- 问题：
  - 中文在线按钮可见「关机」，无障碍名称是「关闭 乌班图一」；离线按钮可见「开机」，无障碍名称是「网络唤醒 乌班图一」；处理中可见「处理中…」，无障碍名称是「乌班图一：正在处理电源操作」——可见文字均不是无障碍名称的子串，语音控制用户说「点击关机 / 开机 / 处理中」无法命中。
  - 英文 `Working…` vs `power operation in progress` 同样失败（`Shut down`、`Wake` 两个静态按钮在英文下通过）。
  - 其余无 `aria-label` 的按钮（立即刷新、重试）以及检测中按钮（可见「检测中」包含于「主机检测中，暂不可执行电源操作」）未受影响。
- 建议：
  - 无障碍名称包含可见文字并补充对象，例如 zh：`power.shutdownAria` = `关机 {name}（关闭主机）`，`power.wakeAria` = `开机 {name}（网络唤醒）`，`power.pendingAria` = `处理中：{name} 电源操作`；en：`Working…: {name} power operation`（保留 `Shut down {name}`、`Wake {name} over the network`）。
  - 或保留简短 `aria-label`，把额外上下文放入 `aria-describedby` 的视觉隐藏文本；`title` 可继续保留。

### M4 英文界面仍直接显示中文服务端错误信息

- 位置：
  - `client.js:1162`（离线卡片 `host.error` 原样渲染，仅 `host.errorLabel` 翻译）
  - `client.js:556-574`（`powerErrorDetails`：`SHUTDOWN_FAILED` 的 `detail` 直接取服务端 `error.message`）、`client.js:1134-1148`（反馈详情原样显示）
  - `client.js:1308`（错误横幅 `error.detail` 原样显示，如 403 的「需要主机所有者权限」）
  - 中文错误来源：`src/host/ssh-prober.js:58-94`（如「连接超时」「连接被拒绝」「SSH 认证失败」「免密 sudo 不可用」）、`src/host/monitor.js:221`（「采集失败」）、`src/host/api.js:234/238`（403 中文 message）
  - README 声称：`README.md:27`（跟随 DSH 语言）、`README.md:242`（按钮/弹窗/反馈文案全部通过词条）
- 问题：切到 English 后，界面框架是英文，但离线原因、`SHUTDOWN_FAILED` 下方具体原因、403 错误详情仍是中文（例如 `Error 连接超时`、英文 NOPASSWD 说明下方再显示「免密 sudo 不可用」），英文用户无法读懂关键失败信息，与 README 的本地化承诺不一致。温度传感器中文名已按需求只用于中文界面，不属于此问题。
- 建议：
  - 首选让 Host 端错误返回机器可读 `errorCode`（或对 `host.error` 增加枚举字段），Client 端在 `EN`/`ZH` 词条表中映射；`SHUTDOWN_FAILED` 的已知原因（免密 sudo 不可用、没有 sudo 权限、SSH 认证失败、连接超时、连接被拒绝、网络不可达、远端关机命令不可用、连接中断、关机命令失败退出码 N、主机密钥校验失败、无法解析主机名、采集失败、采集输出过大、采集输出解析失败等）逐一映射。
  - 短期最小改动：在 `client.js` 维护已知服务端短原因 → 词条 key 的映射（未命中回退原文），英文界面优先显示映射后的英文，中文界面可保留原文或使用同一映射；为英文错误路径补测试或至少列出映射表。
  - 更新 README 的本地化说明，明确「已知服务端原因已映射；未识别文本按原样显示」。

### M5 关机确认弹窗未说明真实后果（现在确认即真实关机）

- 位置：`client.js:104`（zh `power.dialogBody`）、`client.js:196`（en）、`client.js:1042`（渲染）；`README.md:81`
- 问题：当前正文只说「将通过 SSH 向该主机发送关机指令（sudo -n shutdown -h now）。发送后主机可能短暂无法连接，直到完全断电。」主机名与 IP 在标题里（`power.dialogTitle`，`client.js:103/195/1040`），但：
  - 没有说明这是**立即关机**，正在运行的服务/任务会中断、未保存的数据可能丢失；
  - 没有说明主机断电后需手动重新开机（或在本面板点「开机」网络唤醒）；
  - README:111 已确认 5 台主机已完成 NOPASSWD 配置、按钮会真实下发关机指令，因此弹窗是唯一安全闸门，后果文案不足的风险已变为现实。
- 建议：
  - 更新 zh/en 词条，明确主机名/IP（标题已有）、立即关机、服务中断/未保存数据风险、重新开机方式，例如：
    - zh：「将立即关闭 {name}（{address}）：通过 SSH 发送 sudo -n shutdown -h now。正在运行的服务与任务会中断，未保存的数据可能丢失；主机断电后需在面板点击「开机」（网络唤醒）或手动重新开机。」
    - en：「This immediately shuts down {name} ({address}) by sending sudo -n shutdown -h now over SSH. Running services and tasks will stop and unsaved data may be lost. To power it back on, use Wake in this panel or press the power button manually.」
  - 同步更新 `README.md:81` 的说明。

### M6 交付文档状态不一致（README 已更新，但验证报告与接口契约仍写未配置免密 sudo）

- 位置：
  - `docs/verification.md:177-178`（「5 台均 exit 1 … 真实 POST shutdown 目前应返回 502」）、`docs/verification.md:208`（记录 README 第 172 行 403 差异，现已修复）、`docs/verification.md:216`（「5 台均无免密 sudo」）、`docs/verification.md:218`（未验证项以无免密 sudo 为前提）
  - `contract.json:173-174`（prerequisite 与 actualProbe 仍写 all 5 hosts currently deny passwordless sudo、real shutdown request currently returns 502 SHUTDOWN_FAILED）
  - 对照：`README.md:111`、`README.md:194`、`README.md:250` 已写 5 台于 2026-12-31 配置 NOPASSWD、`sudo -n -l -- /usr/sbin/shutdown -h now` 五台允许、未实际执行关机
- 问题：同一交付包内 README 说「现在可以真正关机」，验证报告和 contract 说「五台均无免密 sudo，真实关机应失败」，会让读者/后续维护者无法判断当前真实状态。此外 README 的 401/403 描述已修正（`README.md:155,166,202,253`），验证报告第 208 行的差异记录也随之过时。
- 建议：
  - 由 verifier/backend 在 `docs/verification.md` 追加一节「2026-12-31 免密 shutdown 配置后复核」：说明用户授权配置、`visudo -c` 与 `sudo -n -l` 结果、未实际关机、真实成功路径仍需用户点击验证；并将旧探测标为配置前历史快照，或直接更新 5.3/7/8 中「当前」表述。
  - 更新 `contract.json` 的 `prerequisite`/`actualProbe`：区分历史探测事实（`test/sudo-probe-result.json`）与当前配置状态；保留错误码/错误消息契约本身（`SHUTDOWN_FAILED` 等代码映射仍准确）。

---

## 【建议改进】

### S1（高优先，主流程）打开后首屏看不到全部 5 台主机，卡片在真实数据下偏长

- 位置：`client.js:1660-1674`（grid：默认单列、≥1000px 两列、≥1560px 三列）、`client.js:1675-1700` 附近卡片样式、`client.js:1285-1300`（顶部汇总只显示在线/离线/检测中数量）、`client.js:1436-1452`（面板头）
- 问题：按 CSS 估算（卡片 padding 16+16、头部约 32、meta 19、时间 17、metrics 约 594（CPU 54 + 内存含 swap 126 + 磁盘 2 个约 135 + 温度 6 行约 231）、footer 约 48、4 个 12px gap），实测数据形态（6 个温度 + 2 个磁盘 + swap）下每张卡片约 **790px** 高；在常见 1280–1440px 宽度下主面板扣掉侧栏后为两列（1000–1560px 区间），首屏约 800–900px 高只能完整看到 1 行（约 2 台），仍需滚动才能看到另外 3 台；<1000px 时单列约 4000px。顶部汇总只有数量，若某一台离线，用户需要滚动查找具体是哪台，与「打开即见 5 台主机是否在线」有差距。
- 建议（任选/组合）：
  - 顶部增加一个始终可见的紧凑主机状态条（5 个 host chip：名称/在线离线/检测中 + 可选关键值），与下方详细卡片联动或可点击定位；
  - 卡片默认折叠为摘要行（名称、状态、CPU/内存/最热温度），点击展开完整指标；或把温度改为两列紧凑 chip、swap 与内存合并为一行；
  - 缩短卡片高度（减少 metrics 间距、footer 合并）使两列首屏可容纳至少 4 台、三列可容纳 5 台。
  - 此条是设计取舍；若用户把「打开即见 5 台」作为硬验收，应升级为必须修。估算值未经浏览器实测，改版后需目视/渲染确认。

### S2 温度与传感器识别信息只存在于悬停 `title`

- 位置：`client.js:916-933`（温度行 `title: rawTitle`，label 为 `sensorDisplayName`）、`client.js:377-382`（`sensorRawTitle`）
- 问题：中文界面本地化名称已含来源（CPU/NVMe/显卡/主板），可读性明显改善；但英文界面按需求保留原始 label（Tctl、Composite、Sensor 1、Sensor 2、edge、temp1），chip 只出现在 `title` 悬停提示中——触摸设备、键盘用户和部分读屏用户拿不到；`Composite`、`Sensor N` 这类同名标签跨芯片时无法区分。CPU 型号、磁盘设备/文件系统也仅 `title`（`buildMetrics` 内对应 `title: model` / `diskTitle`），属同类信息可达性限制。
- 建议：温度行增加可见的次级小字（如 k10temp · Tctl 或仅 chip），或给行加 `aria-label`/视觉隐藏文本；英文保留原 label 的同时展示 chip 不会违反需求。温度区可改为 `ul/li` 并提供分组语义（CPU/磁盘/其他），便于读屏浏览。

### S3 弹窗键盘/焦点/状态细节与宿主 Modal 的差异

- 位置：`client.js:960-1012`（`ShutdownDialog` 效果；初始焦点 971、`previousFocus.focus()` 1008-1009、keydown 处理 973-995）、`client.js:1419-1459`（确认/取消流程）、`client.js:1214-1268`（状态同步）
- 问题/建议：
  - 关闭后恢复焦点用 `previousFocus.focus()`（1008-1009），默认可能滚动并显示 ring；宿主 `useModalLayer.ts:60,72,106` 使用 `focusWithoutRing(..., { preventScroll: true })`，建议至少传 `{ preventScroll: true }`。
  - keydown 监听未忽略 `event.defaultPrevented`、`event.isComposing`、`ctrl/alt/meta` 组合键（宿主 `useModalLayer.ts:73-94` 会过滤）；虽然弹窗内无输入框，但 IME 组合或组合键 Escape 可能误关。
  - 宿主有全局模态层栈（`modalSelector` 识别 `[role="dialog"][aria-modal="true"]`，但 `closeTopModal`/`isBehindModal` 依赖 `useModalLayer` 注册）；本插件自绘弹窗未注册到该层，全局快捷键/菜单在弹窗打开时是否被正确抑制未验证，建议与宿主 Modal 行为核对或在弹窗打开时对面板内容与宿主交互加 `inert`/`aria-hidden`。
  - `dialogHost` 保存的是打开时的快照（`client.js:1400-1410` 附近），弹窗打开期间若该主机状态变为离线，确认按钮仍可用，点击后大概率得到 `SHUTDOWN_FAILED`；建议从最新 `hosts` 派生当前状态，离线时禁用确认或提示。
  - 背景内容无 `aria-hidden/inert`：`aria-modal="true"` + Tab 循环已覆盖多数场景（且宿主 Modal 同样依赖 aria-modal + 全屏遮罩），但加上 `inert` 更稳妥，尤其结合 M2 的遮罩范围问题。

### S4 可配置性发现性：未导出 `Config`，插件页无法看到配置入口

- 位置：`index.js`（无 `export const Config`，配置由 `resolveConfig` 在 `apply` 内校验）；现场 `Config.listConfigs` 对 `dsh-host-monitor` 返回 `status: "absent"`；`README.md:168-189`（配置章节写明需编辑 profile 的 `cordis.patch.yml`）；`client.js:1338-1341`（空主机列表仅显示「还没有可监控的主机。」）
- 问题：用户若想改采集周期、扫描间隔、主机列表、广播地址、WoL 端口，在 Plugin Manager 中看不到配置表单/字段；只能在 README 找到手工编辑 `cordis.patch.yml` 的方法。空主机列表时界面没有提示去哪里添加主机。README 第 20 行还提到阈值在 `client.js` 顶部常量调整（仅开发可改），更强化「配置入口隐蔽」的印象。
- 建议：优先导出 `Config`（提供字段 JSON Schema/说明，让 `Config.listConfigs` 与插件页可发现）；若暂不导出，至少在插件描述/README 配置章节显眼标注「本插件不提供 GUI 配置表单，请编辑 profile 的 cordis.patch.yml」，并为空状态添加「请检查配置中的 hosts」提示。当前默认 5 台与默认参数满足用户主目标，因此非必须修。

### S5 与宿主页面布局/控件规范的一致性（macOS 顶栏与入口页尺寸）

- 位置：`client.js:1468-1504`（`.hm-panel`/`.hm-header`/`.hm-title`：顶部 padding 16px、标题 16px/600）、`client.js:1543-1577`（按钮 32px 高、13px 字、圆角 8px）、`client.js:1498-1504`（`.hm-title`）；宿主对照：`AppFrame.module.css:96-105`（`--dsh-frame-top-clearance` 在 darwin 为 48px、Windows 为 titlebar 高度）、`PluginManagerPage.module.css:268-302`（入口页 padding-top 加 `--dsh-frame-top-clearance`，标题 20px/500）、`TaskManagerPage.module.css:72`（同样加 top clearance）、宿主 `Button.module.css:18-34`（按钮 md 36px/14px、sm 28px/12px、禁用 opacity 0.4）
- 问题/建议：
  - 入口页都会为宿主窗口顶条预留 `--dsh-frame-top-clearance`（macOS 桌面隐藏式标题栏的交通灯/侧栏开关与顶栏拖动区）；本插件面板顶部只写 16px，未加 clearance。在 macOS 桌面、侧栏折叠或全屏时，面板标题/汇总/刷新按钮可能被 `shell.leading` 控件占据的顶左区域遮挡或重叠（Linux 浏览器不受影响，本机是 Web 访问）。建议 `.hm-header` 的 `padding-top` 使用 `calc(16px + var(--dsh-frame-top-clearance, 0px))`，必要时 `.hm-scroll` 左内边距参考 `--dsh-frame-leading-clearance`。
  - 标题字号/字重、按钮高度/字号、弹窗标题与正文风格（宿主 Modal 标题 16px/500、正文 14px/primary）与宿主入口页/控件存在差异；按 practices「Copy spacing, type sizes, and row patterns from the Plugin Manager page」建议对齐（入口页标题 20px/500，按钮 md/sm 尺寸），或明确说明采用紧凑监控面板风格。此项不影响功能，但影响与宿主其他页面并排时的一致性。
  - 删除对 `--dsw-alias-*` 以外 token 的依赖前请核对 Theme 列表；当前 13 个 token 均在列表内（已确认，见【已确认良好】）。

### S6 侧栏顺序 45 与 `db-connections` 并列，依赖注册顺序

- 位置：`client.js:9`（`PANEL_ORDER = 45`）、`client.js:2071-2079`（注册 id `host-monitor` order 45）；`README.md:7`；宿主排序 `dsh-client-ui-sidebar/src/client/index.ts:61-62` 仅按 `order` 排序（稳定排序，平手依赖注册顺序）
- 现场 occupants 顺序：plugins(0)、schedules(10)、forge-review(20)、proxy(30)、reverse-proxy(40)、db-connections(45)、host-monitor(45)、email(50)。当前位置合理（在数据库连接之后、邮件之前），但两个 45 的先后来自注册顺序，未来安装/加载顺序变化可能互换。
- 建议：改为唯一 order（例如 46，或在 45 前后取 44/46 并同步 README），使位置确定；如保持 45，也建议在 README 说明依赖注册顺序。

### S7 HTTP 401/权限错误在已有数据/电源操作场景缺少针对性提示

- 位置：`client.js:475-480`（`errorMessageText` 只输出「接口返回错误（HTTP 401）」）、`client.js:1304-1312`（错误横幅）、`client.js:1339-1341`（仅无数据初始错误显示 `error.hint` 的 owner 登录提示）、`client.js:1338`（空列表无配置提示）
- 问题：初始无数据出错时横幅 + `error.hint` 会提示 owner 登录/SSH；但已有数据时刷新失败、或电源操作遇到 401（如会话过期）只显示通用 HTTP 状态码，用户不知道需要重新登录/owner 身份。电源 POST 非 JSON 的 401 走 `kind:'http'` → 「接口返回错误（HTTP 401）」。
- 建议：对 401 单独映射词条（如「登录状态已过期或未以 owner 身份登录，请重新登录后重试」），403 映射为权限提示；在电源失败反馈中同样使用。空状态补充「请检查配置中的 hosts」提示。

### S8 电源反馈 60 秒清理只在数据更新时执行

- 位置：`client.js:24`（`POWER_FEEDBACK_TTL_MS = 60000`）、`client.js:1234-1268`（清理 effect 依赖 `[data]`）
- 问题：TTL 判定只在 `data` 变化、effect 运行时发生；若轮询持续失败（`data` 不变/被保留）或页面隐藏，失败反馈可超过 60 秒仍残留；页面恢复可见后会触发轮询，通常很快清理，但逻辑上 TTL 不精确。成功反馈在状态切换（离线→在线、在线→离线）时会立即清理，符合预期。
- 建议：为带反馈的条目安排独立 `setTimeout`（纳入 `timersRef` 清理），或在渲染/定时检查 TTL；低优先级。

### S9 中文温度命名映射放在帮助函数内、未走词条表，且验证脚本未入库

- 位置：`client.js:357-436`（`localizedSensorLabel` 内硬编码中文字符串，通过 `isChineseLocale` 分支）、`README.md:244`（声称 Node 小脚本 42+ 断言通过，但脚本未提交在仓库内；`test/` 下没有对应测试）
- 问题：可见中文文案不经过 `ZH` 词条表，与「全部界面文案来自词条」的架构目标不完全一致（`README.md:27` 已解释为映射表生成，因此不算隐瞒）；未来若需要新增语言或调整术语，要改两处。映射逻辑目前未纳入 `npm test`，README 的 42+ 断言难以复现。
- 建议：把映射中的中文名（以及可选英文名）收进 `ZH`/`EN` 词条（或一个导出的常量表），`localizedSensorLabel` 返回 key 后由 `t()` 输出；把现有 Node 断言整理成 `test/` 下的纯函数/提取测试并纳入 `npm test`，让 README 的验证声明可重复。非必须修：当前 5 台映射正确且已实测验证。

### S10 `docs/` 未包含在 `package.json` 的 `files`

- 位置：`package.json:18-28`（`files` 含 index.js、src、client.js、locale、icon.svg、cordis.patch.yml、README.md、contract.json、scripts，不含 docs）；`README.md:219` 提到 `docs/` 含验证与 UX 评审报告
- 问题：本地 link 安装可直接读取目录内 `docs/`，不影响当前使用；若未来以 npm 包发布，`docs/verification.md`、`docs/ux-review.md` 不会被打包，而 README 却把它们列为文档目录。
- 建议：若希望随包分发，在 `files` 加 `"docs"`；否则在 README 明确「docs/ 仅本地 link 仓库可见，不随包分发」。

### S11 其他文案/细节打磨

- `client.js:261-264`：百分比恒保留 1 位小数，CPU/负载为 0 时显示 `0.0%`，略显噪声（可整数或按需 0–1 位）；`client.js:271-274` 温度 `41.3 °C` 带空格，可按中文习惯用 `°C` 紧贴数字（英文保留空格也可）。
- `client.js:1285-1303`：汇总只有「在线 N / 离线 N」，可补总数（如「共 5 台」或「在线 5 / 5」），让用户知道分母。
- 术语统一：中文「关机」按钮 / 弹窗标题「确认关闭…」/ 无障碍「关闭 {name}」建议统一以「关机」为主（英文 Shut down 一致）；「最后检查」与「检测中」属可接受的不同语义，不必强改。
- `client.js:808,834,860,871,908,936`：指标区标题是 `span.hm-metric-title`，当前语义标题层级只有 h1（面板）→ h2（卡片主机名）；读屏用户无法按标题在 CPU/内存/磁盘/温度间跳转。建议改为 h3 或为各指标块加 `aria-labelledby`/分组语义（可用视觉不变但语义为 heading 的元素）。
- `icon.svg:2-5`：图标为原创显示器+脉冲线，形状与侧栏 `SidebarIcon`（currentColor）一致；SVG 内写死 #4b6b8a/#3fa07f 属 artwork 允许范围，但在暗色 Plugin Manager 行/详情背景上深蓝描边对比可能偏低，建议实际目视插件详情/列表的明暗主题，必要时调亮/加中性色。

---

## 【已确认良好】

### 可发现性与入口
- live slots 证据：`sidebar.panellist` occupants 含 id `host-monitor`、order 45、active true；`main` occupants 含 key `host-monitor`、active true；`client.js:2071-2090` 注册 id 与 main key 均使用 `PANEL_ID = 'host-monitor'`（第 8 行），侧栏点击与主面板对应关系正确。
- 侧栏标签与面板标题一致：`sidebar.label` = `title` =「主机监控」/「Host monitor」（`client.js:45-46,137-138`），标签为 `() => face.t('sidebar.label')` thunk（2077 行），切换语言无需重新注册；侧栏按钮自身由宿主提供 `aria-label` 与 Tooltip（`SidebarRoot.tsx` 53-83），图标组件以 `currentColor` 承袭宿主态。
- 图标与元数据：`icon.svg` 36×36 声明式 SVG，无文字/脚本/外链/背景磁贴，形状与侧栏图标一致；`locale/zh.json`、`locale/en.json` 的 `meta.title`/`meta.description` 完整且描述包含监控与电源能力；`package.json` exports 指向真实存在的文件。
- 侧栏位置合理（数据库连接后、邮件前），仅存在 S6 的顺序 tie 小问题。

### 主流程与状态边界
- 首屏加载：`initialLoading`（`client.js:1214`）显示「正在读取主机状态…」+ 提示（role=status、aria-live=polite、`client.js:1316-1322`）；加载期间刷新按钮禁用。
- 状态语义：`statusOf`（`client.js:328-332`）：`online===true` 在线、`===false` 离线、其余为检测中（`online=null`）；离线卡片只显示错误原因 + 最后在线时间，不渲染过期指标（`client.js:1112-1172`）；检测中显示脉冲点「检测中…」（`client.js:1169-1171`）；在线卡片显示全部指标。
- 错误与保留数据：请求超时（12s/60s）、网络、HTTP、非 JSON、格式非法、`ok!==true` 均有对应词条（`client.js:475-480,390-474`）；请求失败保留上次 `data`（`finishFailure` 579-583），错误横幅 role=alert + 重试按钮（1304-1312），有数据时数据不被清空。
- 手动刷新：按钮显示「立即刷新」/「刷新中…」、`aria-busy`、刷新中禁用（`client.js:1436-1446`）；刷新完成更新「最近刷新」时间（1200-1202、1448-1452），超时等错误标题区分「手动刷新失败」/「无法获取主机状态」。
- 自动轮询与页面隐藏：轮询间隔取接口 `intervalMs` 并 clamp 到 2000–10000ms（`client.js:236-239,632-770`）；`document.hidden` 时停止调度、中止在途请求并重置 refreshing；恢复可见立即 `run('poll')`；卸载清理定时器、监听与在途请求。单轮不重叠；手动刷新会中止在途轮询再发新请求。
- 空主机列表：`hosts.length === 0` 显示 `hosts.empty` 空状态（`client.js:1338-1341`）；无数据且有错误时显示 `error.hint` 指引（1339-1341）。
- 电源成功后 1.5s 触发 `monitor.refresh()`（`client.js:1265-1273,1376-1378` 附近），定时器纳入卸载清理。

### 电源操作（开机 / 关机）UX
- 按钮显示规则与要求一致：在线 → 危险样式「关机」；离线 → 品牌色「开机」；检测中 → 禁用「检测中」；请求进行中 → 禁用「处理中…」且 `aria-busy="true"`（`client.js:1091-1127`）；同主机重复提交由 `pendingPowerRef` + `confirmingRef` 双重拦截（`client.js:1395-1403,1419-1429` 附近）。
- 关机二次确认：标题含主机名与 IP（`client.js:1039-1041`；缺失时回退 id/host/—，1025-1027），正文说明 SSH 命令与后果（M5 建议加强）；`role="dialog"`、`aria-modal="true"`、`aria-labelledby`/`aria-describedby`（1028-1042）；初始焦点在「取消」（971）；Escape 取消、遮罩空白点击取消（973-980、1020-1023）；Tab 在弹窗按钮间循环、无可用控件时回落到对话框容器（981-1005）；请求期间取消/确认均禁用，Escape 与遮罩点击被 `pending`/`pendingPowerRef` 拦截（1020, 978, 1413-1420 附近）；关闭后恢复到打开前焦点（1008-1011，若元素仍在 DOM 且连接）；请求结束才关闭弹窗（1459-1470 附近）；无浏览器原生 confirm。
- 反馈：发送中按钮文案「处理中…」+ aria-busy；成功反馈 role=status（「已发送唤醒包，等待主机上线…」/「关机指令已发送，等待主机离线…」）；失败 role=alert，按错误 code 映射本地化词条，未知 code 回退服务端 message、再回退通用文案（`client.js:556-574,1128-1152`）；`SHUTDOWN_FAILED` 在本地化说明下同时显示服务端具体原因（如「免密 sudo 不可用」），中文文案明确写出需要 NOPASSWD 执行 /usr/sbin/shutdown，足以让用户知道需配置免密 sudo（README:110、112 及脚本 scripts/setup-shutdown-sudo.sh 给出配置方法与前置条件）；请求超时/网络/非 JSON/HTTP 错误均映射（`client.js:26-37,508-620` 附近）。
- 反馈生命周期：再次发起操作替换旧反馈（runPower 设置新对象）；成功反馈在对应状态切换时清除（离线→在线、在线→离线，`client.js:1234-1268`），并在 60s 后（按数据刷新节拍）清除；pending 期间数据刷新不会清除反馈/ pending（1247-1250）。成功只代表指令已发送/唤醒包已发送，最终状态由后续轮询确认（README:88、105、109、211 与实现一致）。
- 开机（WoL）按钮在离线卡片上足够明确：主文案「开机」+ 说明性 `aria-label`/title「网络唤醒 {name}」，直接发送无需确认（符合只对关机二次确认的需求）；失败/缺失 MAC 有对应错误文案；关机不依赖上一轮在线状态（README:139），但 UI 仍只在 online=true 显示关机按钮（符合需求）。

### 视觉与主题 token
- 全量核对 `client.js` 使用的 13 个 CSS 变量：`--dsw-alias-bg-base`、`bg-layer-1`、`bg-layer-2`、`bg-overlay`、`border-l1`、`border-l2`、`brand-primary`、`label-primary`、`label-secondary`、`state-error-primary`、`state-idle-primary`、`state-success-primary`、`state-warn-primary`——**全部在 live Theme.listTokens 的 14 个 token 中**（`--dsw-specific-sidebar-fill` 未使用）。`client.js` 中无十六进制/`rgb()`/`hsl()` 颜色字面量（已扫描），`color-mix` 仅用于遮罩透明混合且有纯 token 回退（1993-1994）。
- 所有样式类前缀 `.hm-`，`<style>` 随组件挂载/卸载（1435 行）；无全局元素选择器（除 `.hm-panel *` 局部 box-sizing）；`prefers-reduced-motion` 关闭脉冲与过渡（2000+ 行附近）；禁用态 opacity .55、focus-visible 2px brand/error 轮廓（1568-1569、1584-1586）；按钮、徽标、进度条、卡片在明暗两套 token 下均有对应定义（对比度问题见 M1/M2）。
- 响应式：grid 单列/两列/三列（1660-1674），卡片和头部大量 `flex-wrap`、`min-width: 0`、`overflow-wrap: anywhere`，长主机名/IP/错误文本不会横向溢出；窄宽度下头部允许换行；无固定像素导致必然溢出（未目视验证）。
- 危险按钮可发现性：在线卡片右上角红色描边+红字「关机」，与状态徽标并列，非隐藏菜单；WoL 用品牌色描边与「开机」，语义区分清楚（颜色对比问题见 M1 贴线 4.50:1）。

### 无障碍
- 页面结构：`section[aria-label]` → `header` → `h1`（面板标题）→ `ul[aria-label="主机列表"]` → 卡片 `li` 内 `h2` 主机名（1181 行）；磁盘列表 `ul[aria-label="磁盘"]`；装饰圆点/脉冲 `aria-hidden="true"`；图标 SVG `aria-hidden="true" focusable="false"`（772-784 附近）。
- 进度条：`role="progressbar"` + `aria-valuemin=0`/`aria-valuemax=100`/`aria-valuenow`（保留 1 位小数）+ `aria-valuetext`（当前值文本），`aria-label` 区分 CPU/内存/交换空间/各挂载点（`client.js:789-802` 等）；状态色问题见 M1。
- 实时区域：加载态与刷新按钮 `aria-busy`、汇总 `role="status"`（1439）、成功反馈 `role="status"`、失败反馈 `role="alert"`（1128-1152）、错误横幅 `role="alert"`（1304）；状态徽标文字+圆点（不只靠色）；阈值 warn/error 有数值文本可读（但颜色对比与 a11y 状态文字见 M1）。
- 电源弹窗：dialog 语义、初始焦点取消、Escape/遮罩/焦点陷阱/关闭恢复焦点、pending 禁用与防重复均已实现（具体位置见上）；`aria-busy` 在弹窗与确认按钮上；弹窗内按钮带 `type="button"`；overlay `role="presentation"` 不干扰读屏。遗留问题：M2/M3/S3（label-in-name、焦点细节、背景 inert、遮罩范围）。
- 按钮/交互控件均有可见文字（无纯图标按钮），`focus-visible` 样式存在；排序 title 提示存在（可达性局限见 S2）。按钮 min-height 32px、圆角 8px，接近宿主 sm/md 之间（见 S5）。

### 文案与 i18n（zh/en）
- 词条完整性：`ZH` 与 `EN` 各 89 个键，键集合完全一致；插值占位符一一对应（`{count}`、`{time}`、`{ms}`、`{mount}`、`{value}`、`{used}`、`{total}`、`{name}`、`{address}` 等）；无占位符遗留；按代码扫描，全部字面量 t() 键均有对应词条；动态后缀键（status.*、temp.kind.*、unit.*、power.error*）完整。
- 运行时注册使用 `ctx.locale.register(LOCALE_NS, 'zh', ZH)` / `'en', EN`（`client.js:2066-2070`），与已安装 dsh-client-locale 的 3 参数单语言注册重载一致（`src/client/index.ts:403-441`）；命名空间 `host-monitor.page` 不与其他插件冲突；UI 通过 `useSyncExternalStore` 订阅 locale snapshot（1205 行附近），切换语言即时重渲染；侧栏 label 用 thunk 读取 `face.t`。日/西/法等其它内置语言会按 locale fallback 链回落到英文（由宿主实现保证）。
- 文案自然度：中文术语统一（CPU、内存、交换空间、磁盘、温度、负载、运行时间、系统、内核、延迟、最后在线、检测中、在线、离线、网络唤醒、关机）；英文 sentence case 自然（Online/Offline/Checking、Shut down、Reading host status…）；错误文案区分具体原因与通用兜底；提供重试指引；占位符 `—` 统一；单位 KiB/MiB/GiB/TiB、°C、天/小时/分（英文 d/h/m）合理；百分比/温度/字节精度合理。
- 已知缺口：服务端错误原文未本地化（M4）；中文温度名称由映射函数生成（S9，已在 README 说明）；关机/关闭术语可统一（S11）；新增按钮/弹窗/反馈文案均走词条。

### 文档与自检
- README 结构完整（功能、入口、中文温度名称、电源操作、接口、配置、依赖与安全边界、离线语义、目录、契约摘要、验证限制、自检命令），明确说明无浏览器目视验证、WoL 未验证实际唤醒、真实关机未实际执行、受限环境说明，坦诚且可执行。
- 401/403 描述已在 README 全部修正（`README.md:155,166,202,253` 均区分 WebServer auth 层 401 与 handler 级 403），不再存在「未登录返回 403」的错误描述；此前验证报告第 208 行指出的差异已闭环（仅 verification.md 文本待同步，见 M6）。
- 配置字段表与默认主机列表（含 5 台 MAC）与 `contract.json`、`src/host/config.js` 和 `test/real-hosts-result.json` 一致（经 README 与验证记录核对）；`npm run check`、`node --test` 94/94、`node --check client.js`、locale JSON、`icon.svg` XML 等静态检查通过（验证报告记录 + 本次复跑 node --check client.js、locale 解析、无颜色字面量检查、词条键/占位符扫描通过）。
- `package.json` 无 install/postinstall 构建脚本、零运行时依赖、`engines.dsh` 满足 0.4.1-alpha.1；`cordis.patch.yml` 单行插入无 config，安装/applied 证据见 verification.md。

---

## 【验证限制】

- **无浏览器控制**：未启动浏览器、未截图、未注入或模拟 DOM/React、未使用截图伪造工具；所有布局/视觉/交互结论来自源码、CSS、主题 token 数值计算、live slot 注册与验证报告。下列内容**未目视验证**：
  - 明暗主题实际渲染效果（含 M1/M2 对比度在真实渲染中的观感）、`color-mix`、阴影、圆角、边框在真实浏览器中的表现；
  - 响应式断点 1000px/1560px 的真实效果、窄屏换行、长文本截断/溢出、超长温度列表滚动、页面缩放；
  - 侧栏图标在明暗主题/选中态的视觉对比、icon.svg 在 Plugin Manager 详情/列表中的呈现；
  - macOS 桌面 `--dsh-frame-top-clearance` 遮挡是否实际发生（本机通过 Web URL 访问，宿主平台属性可能非 darwin）；
  - 控制台是否无 slot entry crashed（仅以 live Slots active + JS 语法检查 + 验证报告作为间接证据）。
- **键盘与交互未真实操作**：弹窗初始焦点、Escape、Tab 陷阱、焦点恢复、遮罩点击、pending 期间禁用等均为静态代码检查（与 verification.md 5.4 一致）；未进行真实点击、语音控制或读屏器测试；Label in Name/对比度问题为代码与 WCAG 规则推导。
- **电源操作**：当前 5 台已配置 NOPASSWD，但本次评审**未执行任何真实关机/重启/唤醒**，未验证真实关机成功路径、主机离线过渡、WoL 对休眠/关机主机的实际唤醒；WoL 仅见既有回环/UDP 冒烟记录（verification.md 5.2）。
- **API 运行态**：未取得 owner 登录态调用 /state、/refresh、/power 的 200 路径；生产入口仅验证到未认证 401（verification.md 4）；接口行为以单元/集成测试与代码阅读为据。
- **对比度数值说明**：M1/M2 的对比度基于已安装宿主 design-platform.css 的 token 实际色值用 WCAG 2.x 相对亮度公式计算，未在浏览器渲染后的合成像素上测量（半透明混合、抗锯齿可能带来细微差异），但 2.15/2.28/3.85/4.24 等值已明显低于 4.5/3.0 阈值，不改变结论。
- **卡片高度**：S1 的约 790px 是按 CSS 的 padding/line-height/gap 与实测数据形态（6 温度、2 磁盘、swap 存在）估算，不是浏览器实测；实际高度随字体、换行、语言、数值长度变化。
- **温度映射验证**：本次用纯函数提取（去掉 DOM/React 依赖，Node 执行）验证了当前 5 台 6 个标签的中文输出、英文原样输出与 title 保留 raw chip·label，并检查了 README 表与代码映射一致性；未在浏览器中切换语言目视确认；README 声称的 42+ 断言脚本未在仓库中，无法直接复跑（见 S9）。
- **文档时效**：`docs/verification.md` 记录的是 22:27–22:36 的安装与只读验证，早于 22:43 后的温度中文化、免密 sudo 配置与 README 修正；其「5 台均无免密 sudo」「README 403 差异」条目已过时（见 M6）。

---

## 【ui 终稿复核：中文温度传感器命名 + 免密 sudo 文档更新（task-7）】

复核对象：ui 于 2026-12-31 22:43/22:44 完成的 `client.js`（2094 行）与 `README.md`（263 行）。

### 中文温度传感器命名（无必须修项）
- 实现位置：`client.js:357-436`（`isChineseLocale`、`chipFamily`、`sensorRawTitle`、`localizedSensorLabel`、`sensorDisplayName`）；渲染位置 `client.js:916-938`，标签取 `sensorDisplayName(sensor, locale, t)`（921 行），`title` 取 `sensorRawTitle(sensor)`（923、928 行）。
- 当前 5 台 6 个标签（本次以纯函数提取执行验证，非目视）：
  | 原始 chip / label | zh 输出 | en 输出 | title |
  | --- | --- | --- | --- |
  | k10temp / Tctl | CPU 控制温度 | Tctl | k10temp · Tctl |
  | nvme / Composite | NVMe 综合温度 | Composite | nvme · Composite |
  | nvme / Sensor 1 | NVMe 传感器 1 | Sensor 1 | nvme · Sensor 1 |
  | nvme / Sensor 2 | NVMe 传感器 2 | Sensor 2 | nvme · Sensor 2 |
  | amdgpu / edge | 显卡核心温度 | edge | amdgpu · edge |
  | acpitz / temp1 | 主板温度 | temp1 | acpitz · temp1 |
  - 与用户要求「CPU 控制温度 / NVMe 综合温度 / NVMe 传感器 1 / NVMe 传感器 2 / 显卡核心温度 / 主板温度」逐项一致；英文界面保留原 label；`zh-CN` 等 zh-* 生效（isChineseLocale）；未知标签回退原文（如 foo/bar → bar）；完全缺失时回退 temp.kind.* 词条。
  - 排序仍按原始 kind（cpu → disk → other）与原始 label（`sortTemperatures` 346-355 行），显示顺序为 CPU 控制温度 → NVMe 综合温度 → NVMe 传感器 1 → NVMe 传感器 2 → 显卡核心温度 → 主板温度，与 README:65 描述一致。
  - 扩展映射（zenpower、coretemp Package id N/Core N、TccdN、nvme Sensor N、amdgpu junction/hotspot/mem、drivetemp、iwlwifi、pch、通用兜底、未知保留原文）与 README:41-63 表格逐行一致；README.md:244 的 42+ 断言声明在本次静态核对中未发现矛盾，但脚本未入库（见 S9 建议）。
  - 非必须改进：中文名称由 helper 硬编码（357-436 行）而非 ZH 词条表；建议按 S9 统一并纳入测试。
- 本次复核未发现必须修项。

### 免密 sudo 现状与文档
- README 已更新：`README.md:111`（当前状态：5 台于 2026-12-31 写入 sudoers、visudo -c 通过、sudo -n -l -- /usr/sbin/shutdown -h now 五台允许、未实际执行关机）、`README.md:194`、`README.md:250`；脚本保留用于其他部署/重建；`README.md:138` 保留未配置主机的 SHUTDOWN_FAILED 说明。与现状一致。
- 仍未同步（M6）：`docs/verification.md:177-178,208,216,218` 与 `contract.json:173-174` 仍写「5 台均无免密 sudo / 真实 shutdown 应返回 502」，与 README 当前状态矛盾，需要 verifier/backend 更新或标注历史快照。
- 由于 NOPASSWD 已生效，面板上的「关机」确认将真实断电：M5（明确后果文案）、M2（弹窗遮罩/底色与全屏覆盖）、M3（无障碍名称含可见标签）与 S1（首屏看到全部 5 台状态）的优先级相应提高；真实关机成功路径与主机从在线到离线的完整观察仍未由本次评审执行验证。

### README 鉴权修正复核（原评审点）
- 原 README 第 172 行「未登录或非 owner 返回 403」已修正：现 `README.md:155`（403 限 handler 级，并注明未认证由 auth 层返回 401）、`README.md:166`（鉴权说明）、`README.md:202`、`README.md:253` 均准确区分 401/403；与 docs/verification.md 4（实测 401）一致。该项已闭环，不再列为必须修；只需同步 verification.md 第 208 行的旧差异记录（M6）。
- 目录打包：`package.json:18-28` 的 `files` 仍不含 docs；本地 link 安装不受影响，如未来 npm 分发需补 "docs"（S10）。


---

## 【终稿复核结论（task-9 后，2026-12-31 23:05）】

### 复核对象与本次执行的检查
- 终稿文件：`client.js` 2527 行（23:03）、`README.md` 279 行（23:04）、`package.json`（22:53，files 含 docs）、`contract.json`（22:53，actualProbe 已更新）、`docs/verification.md` 303 行（22:50，task-8 增量）。
- 本次复核实际执行：`node --check client.js` 通过；`node --test test/*.test.mjs` 94/94 通过；词条静态扫描 ZH/EN 各 **142** 键、键集合一致、插值占位符一一对应、无使用中缺失键；CSS token 扫描仍为 13 个 `--dsw-alias-*` 且全部在 live `Theme.listTokens` 的 14 个 token 中，无十六进制/`rgb()`/`hsl()` 颜色字面量；live `Slots.listSubTree` 侧栏 occupants 中 `host-monitor` 现为 **order 46、active true**（与 `db-connections` 45、`email` 50 不再平手）。
- 宿主 React 版本确认：`@deepseek-ai/dsh-client-ui-react/package.json:42-43` 声明 `react ^19.3.1` / `react-dom ^19.3.1`，React 19 支持布尔 `inert` 属性，当前环境 `inert: true` 可用（宿主自身为兼容 React 18 使用字符串 `'inert'`，见 AppFrame.tsx:33-40；若未来兼容旧 React 可改用同样写法，非当前必须修）。

### 必须修项状态：6/6 已闭环，无剩余产品侧必须修项
| 项 | 状态 | 复核证据与说明 |
| --- | --- | --- |
| M1 对比度与“不只靠颜色” | **已闭环** | `client.js:994-998` `LevelTag`；`1043-1056`、`1061-1102`、`1104-1137`、`1139-1168` 为 CPU/内存/swap/磁盘/温度渲染状态标签与 `levelAriaValue`；`367-376` level 文本与 aria 值拼接；CSS 中状态色仅剩圆点/边框/轮廓：`1828-1832`、`1908-1910`、`2127-2129`、`2171-2172`、`2251-2271`、`2377-2378`、`1961-1972`；指标/温度/徽标/反馈/横幅文字均 `label-primary`（`2001-2009`、`2112-2125`、`2171-2172`、`2238-2244`、`2444-2455`）。实际使用率/温度达阈值时显示「偏高/严重」标签，`aria-valuetext` 含 `level.withValue`（`137/282`，如「92.0%，严重」/「92.0%, Critical」）。进度条填充 `label-primary`、轨道 `border-l1`（`2291-2304`）；危险按钮 `label-primary` 文字 + error 描边 + 悬停 error 淡底含纯 token 回退（`1957-1972`）。对比度修正后文字组合均可读（label-primary 在 layer/white 上高对比；弹窗正文 label-secondary 在 layer-2 上浅色 5.80:1、暗色 9.25:1）；warn/error 状态圆点/边框在浅色的低对比属装饰性冗余（旁边有文字与 aria）。 |
| M2 弹窗底色/遮罩/全屏覆盖/背景禁用 | **已闭环** | `client.js:2402-2428`：`.hm-overlay` `position: fixed; inset: 0; z-index: 1000`，遮罩 `color-mix(label-primary 38%, transparent)` 并保留纯 token 回退；`.hm-dialog` 底色 `bg-layer-2`、token 边框 + `color-mix` 阴影；`2437-2442` 正文 `label-secondary`。`1725-1729` 派生当前主机在线状态与 `dialogOpen`；`1736`、`1731`、`1755` 对 header/总览条/滚动区在弹窗打开时加 `inert: true` 与 `aria-hidden="true"`，关闭移除；`1028`（旧行号重排后弹窗在 `1186-1295`）弹窗保持 role=dialog/aria-modal/labelledby/describedby。 |
| M3 Label in Name | **已闭环** | 中文词条 `client.js:96-102`：开机→「开机 {name}（网络唤醒）」、关机→「关机 {name}（关闭主机）」、处理中…→「处理中…：{name} 电源操作」、检测中→「检测中：暂不可执行电源操作」；英文 `241-247`：Wake / Shut down / Working…（`Working…: {name} power operation`）/ Checking 均包含可见文字；按钮使用见 `1325-1361`。 |
| M4 英文界面中文服务端错误 | **已闭环** | `client.js:603-642` 38 条中文服务端原因 → `server.reason.*` 词条映射；`644-659` 另外用正则处理 `SSH 连接失败（退出码 N）`、`关机命令失败（退出码 N）`（半/全角括号均可）；接入点：离线卡片 `1396-1397`、`SHUTDOWN_FAILED` detail `759-761`、未映射 code 的 message `765/776/778`、错误横幅 detail `1540`；HTTP 401/403 针对性提示 `668-671`、`770-773`。中文 40 条/英文 40 条词条齐全（`147-186`、`292-331`）。对 src/host 可见错误字符串静态比对：用户可见的离线/关机/WoL/权限原因均覆盖；内部日志、配置校验、仅 405 等客户端不会触发的文案保留原文回退（README:68-73 已说明未知回退原文）。 |
| M5 关机后果文案 | **已闭环** | `client.js:103-105`（zh）、`248-250`（en）`power.dialogBody` 现说明立即关闭、SSH 命令、运行中服务/任务会中断、未保存数据可能丢失、通过面板「开机」或手动重新开机；`power.dialogOffline` 提示主机不在线；`README.md:88-95` 同步。 |
| M6 交付文档状态 | **基本闭环** | `contract.json:173-190` 已拆分 `preConfigurationHistory`（历史快照）与 `currentStatus`（2026-12-31 已配置、visudo -c、只读 sudo -n -l 五台 allowed、realShutdownNotExecuted）；`README.md:123`、`266` 与现状一致；`test/manifest.test.mjs:129-130` 已防止 contract 再次写入「currently deny/current 502」；`docs/verification.md:179-181` 已补当前配置与只读复核，第 5.3/10.5 区分历史与现状。**剩余为验证报告对 task-9 终稿的刷新**（见下），不属于产品代码缺陷。 |

### 5 台总览条（S1）复核：可接受（无必须修项）
- 实现位置：`client.js:1673-1686`（`scrollToHostCard`：`scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' })`，读取 `prefers-reduced-motion`）、`1688-1723`（`overviewItem`：按钮内 node id/name、状态文字 + 状态圆点；在线显示 CPU%/内存%/最高温度；离线/检测中显示提示；无覆盖可见文字的 aria-label，`type="button"`）、`1729-1732`（`role="group"` + `aria-label="主机总览"`，弹窗打开时随背景 inert/aria-hidden）、`1754`（位于 header 与 .hm-scroll 之间，不随卡片滚动）、CSS `1846-1923`（`flex: 1 0 172px; min-width: 172px`，5 项最小总宽约 932px；窄屏 `overflow-x: auto` 横向滚动；`focus-visible` 轮廓；label-primary/label-secondary 高对比文字）、`2058-2064`（卡片 `scroll-margin-top: 12px`）、`388-390`（卡片 id `hm-host-card-{index}`）。
- 评估：5 台主机在面板打开、数据加载后即可在固定总览条中同时看到名称/状态/在线时的 CPU、内存与最高温；点击可定位卡片，键盘/读屏可操作，窄屏不溢出，较 task-4 报告中的 S1 主流程差距已解决；卡片详情仍需滚动属可接受的“概览 + 详情”分层。**结论：可接受。**
- 小建议（非必须修）：离线/检测中提示与状态文字重复，会读成「… 离线 离线，点击查看原因」「… 检测中 检测中，点击查看详情」；建议将 `overview.offlineHint`/`overview.checkingHint`（`client.js:145-146/290-291`）改为「点击查看原因」/「点击查看详情」（en `View details`），状态文字已在同一按钮内。另 README `始终可见` 指数据加载后（初始加载/空主机列表时不渲染总览条），可在 README:9/259 补「有数据时」措辞。

### 中文温度命名复核：可接受（未变，无必须修项）
- 实现仍在 `client.js:488-567`（`isChineseLocale`/`chipFamily`/`sensorRawTitle`/`localizedSensorLabel`/`sensorDisplayName`），渲染 `1142-1158`；当前 5 台 6 个标签精确输出「CPU 控制温度 / NVMe 综合温度 / NVMe 传感器 1 / NVMe 传感器 2 / 显卡核心温度 / 主板温度」，英文保持原 label，`title` 保留原始 chip·label，排序按原始 kind/label 未变；README `38-66` 映射表与代码逐行一致（本次静态核对）。**结论：可接受**；原有建议保留（中文名由 helper 硬编码而非 ZH 词条；README 称 45 断言由 Node 脚本执行，但仓库 test/ 未提交该脚本，verification.md:263 也说明 task-7 未新增自动测试，建议补一键可复跑测试）。

### 仍属建议改进（非阻断；task-9 未解决或仅部分解决）
1. **S2 传感器/硬件信息的可达性**：温度 chip、CPU 型号、磁盘设备/文件系统仍只在悬停 `title` 中（`914-916?` 以实际为准：温度行 `1147-1152` 的 title，CPU/磁盘 title 在 buildMetrics 内），触摸/键盘/部分读屏用户不可得；英文按需求保留 raw label，显示 chip 小字或 aria 仍值得考虑。
2. **S3 残余**：键盘/焦点细节已修（`1199-1201` 忽略 defaultPrevented/isComposing/修饰键；`1239` preventScroll；`1276` 离线提示；`1662-1663` 确认前复查在线；`1642` 打开前复查在线）；其余未验证：宿主全局快捷键/模态层栈与本自绘 dialog 的交互是否被正确抑制；`inert: true` 在 React 19 可用，若兼容 React 18 建议仿宿主用 `'inert'` 字符串；离线提示用 role=status 但未加入 aria-describedby（读屏仍可听到，可选）。
3. **S4 配置可发现性**：仍未导出 `Config`，live `Config.listConfigs` 对 dsh-host-monitor 仍为 absent；`README.md:180-201` 说明字段与 cordis.patch.yml 编辑方式，但未显式写「不提供 GUI 配置表单」；空主机列表仍只显示「还没有可监控的主机。」（`1576`），建议补配置位置提示。
4. **S5 宿主视觉一致性**：`.hm-header` 仍未加 `--dsh-frame-top-clearance`（macOS 桌面顶栏/侧栏折叠时可能被宿主控件遮挡）；标题 16px/600 与宿主入口页 20px/500、按钮 32px/13px 与宿主 36/28px 仍有差异；`icon.svg` 定色未变。均未目视验证。
5. **S8 60s 反馈清理**：仍只在 `data` 变化的 effect 中判定 TTL（`1469-1503`），轮询持续失败/页面隐藏时反馈可超过 60s；建议独立定时器。
6. **S9 温度命名架构**：中文名称硬编码在 helper，未走 ZH 词条表；断言脚本未入库（见上）。
7. **S11 部分未做**：百分比仍固定 1 位小数（`392-395`，0.0%）；弹窗标题「确认关闭」与按钮「关机」/无障碍「关机…（关闭主机）」术语可统一；总览提示重复（见 S1 建议）；README 总览条「始终可见」措辞可精确为「有数据时」。
- 已闭环的旧建议：S6（PANEL_ORDER=46、live order 46、README:7 同步）、S7（401/403 映射至横幅与电源错误，`668-671/770-773`）、S10（package.json:28 files 含 docs、README:231 注明）、S1（总览条）、S3 主体、S11 的 summary 总数 `1536` 与 h3 指标标题（`1019/1045/1074/1088/1131/1162`，CSS margin 0 见 `2226-2231`）。

### 仍未验证 / 验证限制（无浏览器目视）
- 本次复核仍**未启动浏览器、未截图、未做 DOM/React 渲染模拟**，未执行任何真实关机/重启/唤醒；以下无法确认：
  - 固定定位遮罩实际是否覆盖侧栏/整页（静态 CSS 上无 transform 祖先阻断，需真实页面确认）、z-index 与宿主浮层层级、遮罩颜色在明暗主题的实际观感；背景 `inert`/`aria-hidden` 的真实浏览器行为（React 19 布尔 inert 语义依据版本与文档推断）。
  - 总览条在 1280/1440 宽度是否完整显示 5 项、窄屏横向滚动与焦点可见性、点击滚动定位与 reduced-motion、卡片 scroll-margin 的观感；总览条使首屏高度减少约 70px 后的整体布局。
  - M1 改后的视觉对比度（静态 token 数学已通过：label-primary 与 label-secondary 在 layer/white、layer-2、遮罩上均大于 4.5:1；状态圆点/边框的浅色低对比仅装饰，带文字「偏高/严重」与 aria-valuetext）、明暗主题切换、弹窗阴影/边框、图标对比度、响应式断点/长内容换行。
  - 键盘实际操作：初始焦点、Escape、Tab 陷阱、焦点恢复、Enter/Space 触发总览条与电源按钮、语音控制/读屏器（Label in Name 仅静态核对）。
  - 真实关机成功路径（NOPASSWD 已配置但未执行，SSH 退出 0 → 主机离线 → 1.5s 刷新 → 反馈清除的完整链路未实测）、真实 WoL 唤醒、owner 登录态 API 200 路径。
  - 控制台无 slot 崩溃仍仅以 live Slots active + 语法检查 + 测试为间接证据；中文温度标签在已打开页面的实际重绘（HMR）未目视。

### 剩余文档待办（不属于产品代码必须修，但属交付一致性）
- `docs/verification.md` 当前为 task-8 增量（22:50，303 行），尚未记录 task-9 终稿：其第 213 行仍写「docs/verification.md 与 test/sudo-setup-result.json 不在 package.json 的 files 数组内」（现 package.json:28 已含 docs）、第 215/273 行仍写「docs/ 下只有 verification.md / ux-review.md 稍后落盘」（现文件已存在）、第 46 行与第 10 节仍为 89 键 / task-7 状态；请 verifier 在最终验证刷新中补 task-9 增量（client.js 2527 行、142 键、M1–M5/S1/S3/S6/S7 静态核对、94/94 测试仍通过、live slots order 46）并更新上述旧注。`README.md` 与 `contract.json` 当前已与代码/现状一致。
- 先前 task-4 报告中提到的 `docs/ux-review.md` 已落盘，README:231 的目录说明现已一致。

### 最终结论
- **6 项必须修（M1–M6）全部闭环，无剩余必须修项**；未发现 task-9 修复引入的新必须修问题。
- **5 台总览条可接受**（满足打开即见 5 台主机状态的目标；卡片详情仍可滚动查看；建议仅打磨离线/检测中提示的去重文案）。
- **中文温度命名可接受**（当前 5 台 6 标签与英文原 label 均符合要求；建议将映射收入词条并补可复跑测试）。
- 剩余事项均为非阻断建议改进（S2/S4/S5/S8/S9/S11 及 S3 残余）与未目视/未实测项；请 verifier 完成 verification.md 的 task-9 刷新，并由用户/verifier 在已连接页面做最终视觉与真实关机验收。
