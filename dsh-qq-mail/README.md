# QQ 邮箱（dsh-qq-mail）

在 DSH 左侧栏打开「QQ 邮箱」，即可使用一个 **QQ 邮箱**账户：浏览文件夹、搜索与分页查看邮件、阅读正文、回复 / 全部回复 / 转发、写邮件、把草稿保存到服务器草稿箱，以及发送邮件、下载附件，并在面板的「通讯录」里查看、搜索、新增、修改、删除 QQ 邮箱通讯录联系人。Host 半部通过同源、仅 owner 可访问的 `/email-api` 为面板提供接口，并用同一套服务驱动 12 个 `email_*` 模型工具（7 个邮件工具 + 5 个联系人工具）；这些工具初始不可见；模型可在可用技能目录发现 `email` 技能并用 `skill` 工具自行加载（用户也可显式输入 `/email` 调用），成功加载后对该 Agent 解锁。只有发送邮件与删除邮件在非完全权限会话中经 DSH 宿主审批确认（DSH 完全权限下免审批），其余工具与操作不触发宿主审批；除 `email_list_folders` 外的 11 个工具支持 `items` 批量调用。新邮件由同源 SSE 通知：DSH 页面打开期间客户端始终维持订阅，账户已配置时宿主用独立 IMAP 连接 IDLE 监听 INBOX 并以可配置间隔轮询兜底（只读取 INBOX 总数）；`reason:'new'` 事件让全局通知器显示应用内通知、邮箱面板刷新列表。

只支持一个 QQ 邮箱账户，邮件固定使用 QQ 邮箱的 IMAP（`imap.qq.com:993`，TLS）与 SMTP（`smtp.qq.com:465`，TLS）；通讯录使用 QQ 邮箱 CardDAV（`https://dav.qq.com/card/`，HTTPS + Basic 认证），复用同一个 QQ 邮箱地址与授权码。

## 功能

- **账户设置与连接测试**：在面板的「设置」里填写 QQ 邮箱地址、授权码与显示名；授权码输入框只写入、不回显，修改设置时留空表示沿用已保存的授权码。可分别测试 IMAP 与 SMTP 连接，也可清除已保存的账户。
- **文件夹导航**：读取 QQ 邮箱的文件夹，按用途固定排序（收件箱、草稿箱、已发送、已删除、垃圾邮件、归档，最后是其它文件夹），跳过 `\Noselect` / `\NonExistent` 不可选文件夹；每个文件夹显示未读数与总数，单个文件夹的计数查询失败不拖垮整个列表（该文件夹计数按 0 显示，后续可刷新重试）。
- **邮件列表**：默认每页 25 封、最新在前（每页最多 100 封）；支持按主题 / 发件人 / 正文搜索，支持只看未读与分页。
- **会话内缓存与后台刷新**：邮箱与通讯录各自在页面内存中按邮箱地址（去空白、忽略大小写）缓存上次已加载的内容，不写 `localStorage` / `sessionStorage` / IndexedDB / cookie 或磁盘，刷新页面即失效；账户清除、切换或变为未配置时清空缓存。重新进入邮箱时同步还原上次的账户摘要、文件夹、当前列表参数与结果、搜索输入、选中邮件详情与面板视图，首帧直接显示已加载内容，不先出现整屏或列表 Loading；随后在后台刷新账户摘要、文件夹、当前列表与选中邮件，刷新期间保留已有内容与用户操作（过期响应按请求序号丢弃），用顶部刷新按钮 loading、列表「正在刷新…」或账户刷新失败提示条表达状态；有缓存时后台刷新失败保留缓存内容并显示错误与重试，无缓存的首次进入仍按原流程 Loading。进入通讯录同样先展示上次的列表、查询词与已加载的选中联系人详情（不恢复未保存表单、删除确认或错误提示），再后台刷新当前查询的第一页；刷新期间保留列表并允许继续搜索 / 编辑，失败保留缓存并显示列表错误与重试，首次无缓存仍加载第一页。
- **新邮件自动刷新**：DSH 页面打开期间客户端始终维持一条同源 SSE（`GET /email-api/events`）订阅（全局通知器负责，即使邮箱面板未打开也不断开；账户未配置时不建立 watcher 连接），账户已配置时宿主因此建立一条独立 IMAP 连接（不影响主连接及其 60 秒空闲断开），开启自动 IDLE 监听 INBOX 的 `exists`，并以 `pollIntervalMs`（默认 60 秒）发送 `NOOP` 比较 INBOX 总数作为轮询兜底。watcher 连接 / 重连成功先向当时已有的订阅者推送一次 `reason:'snapshot'` 当前计数快照；watcher 已在运行时后接入的 SSE 连接不会重放快照，只收到后续事件与 keep-alive。运行期间只在 INBOX 总数增加时推送 `reason:'new'`（同计数去重，减少不推送；不做 `FETCH` / `SEARCH`，也不标记已读）。邮箱面板收到合法事件后始终刷新文件夹列表（未读数与总数）；当前停留在 INBOX 时再重取当前这一页邮件列表（保留分页 / 搜索 / 未读筛选），不清空正在阅读的邮件或编辑器。浏览器断线后由 `EventSource` 自动重连，重连成功会再刷新一次以弥补断线期间可能丢失的事件；首个连接建立不额外刷新。账户保存 / 清除会按新账户重启或停止监听；所有 SSE 断开或插件卸载时关闭 watcher 连接。
- **全局新邮件通知**：客户端在 DSH 的 `shell.overlay` 挂载全局通知器，与邮箱面板是否打开无关；只有 `reason:'new'` 的新邮件事件才显示应用内通知卡片（`snapshot` 快照、重连成功回调与不带 `reason` 的旧宿主事件都不提示），卡片显示「收到新邮件」与「你有新邮件」，不显示收件箱邮件数量，提供「打开邮箱」（切到邮箱主面板）和关闭按钮，持续显示直到用户打开邮箱或手动关闭，不会自动消失；新的新邮件事件会刷新通知（不叠加卡片）。若浏览器已授权系统通知（`Notification.permission === 'granted'`），同步发一条系统通知；插件不主动请求通知权限，未授权 / 环境不可用 / 构造失败时静默只用应用内卡片。通知卡片是 `role="status"` 的 live region，可键盘操作，只消费主题令牌；卡片固定在窗口顶部居中（与宿主 toast 同位置），不覆盖全屏。
- **阅读**：显示主题、发件人、收件人、抄送、时间与正文；有 HTML 时在无脚本沙箱 iframe 中渲染经宿主消毒的 HTML，可切换「HTML / 纯文本」；HTML 正文默认深色渲染，正文工具条提供「深色 / 浅色」切换（每封邮件默认深色，不持久化）。深色在构造隔离文档时对已消毒 HTML 的内联颜色做安全明暗映射（暗底、浅色正文、可读链接；品牌色背景保留色相，图片不反色），浅色模式保持原浅色样式（详见「数据与安全边界」）。正文 iframe 占满阅读窗格剩余高度，长邮件在 iframe 内滚动；短邮件由隔离文档里的正文卡片按内容高度收尾（默认深色，浅色模式为白底），其余区域透出窗格底色，全程不执行脚本。内联样式保留安全排版属性（含 flex 布局、对齐、gap、text-overflow、box-sizing、圆角与无资源引用的 background 简写等）；正文图片保留 `max-width:100%` 不溢出，带 HTML `width` 属性的图片高度自适应，仅有 `height` 属性时按该高度渲染（如 Projex 图标 28px），内联 `style` 优先。`cid:` 内联图片在宿主转成 data: URL（仅 `image/*`）；外部图片始终默认显示，不提供阻止 / 关闭开关（CSP 固定允许 `data:` / `https:` / `http:` 图片）。正文中的链接由 iframe 的 `allow-popups` 在新标签页打开。内联资源不列入可下载附件。
- **写邮件、回复与转发**：写邮件、回复、全部回复、转发；回复 / 全部回复预填收件人，回复 / 转发使用去重后的 `Re:` / `Fwd:` 主题并附上带原邮件头的引用原文（界面里引用头跟随当前语言 zh / en，模型工具生成的引用头默认中文），用户新写的正文拼在引用之前。收件人 / 抄送 / 密送支持半角或全角逗号、分号、顿号与换行分隔（引号内的展示名保持完整）；发送前分别校验 To / Cc / Bcc 地址并归一为宿主可解析的格式，非法时聚焦对应输入框并提示。界面里的转发会自动把原邮件的非内联附件加入编辑器；超过数量 / 大小上限或读取失败时跳过并提示手动添加。发送只由「发送」按钮触发，在输入框按 Enter 不会误发。内联确认条出现时聚焦「继续编辑」；只有用户显式选择「继续编辑」或取消确认时才把焦点还给触发按钮（触发按钮不可用 / 已移除时回到编辑器区域），继续输入或保存 / 发送使确认条消失时不会抢走焦点。
- **草稿**：保存为服务器草稿箱里的真实 IMAP 草稿（`\Draft` 标志）；更新已有草稿时先追加新副本再删除旧副本（新旧 UID 相同时跳过删除并告警；旧 UID 不存在 / 未带 `\Draft` 或删除失败时不会误删其它邮件，只记 warning；无法确定新副本 UID 时保留旧草稿并报错）；在草稿箱中打开邮件可继续编辑，正文内联资源按同一邮件的 `inline` 标记排除、不回填为可下载附件，其它附件会带回；编辑器内可删除草稿（确认后移入垃圾箱，没有垃圾箱文件夹时永久删除）。
- **发送**：经 QQ SMTP 发送；密送只进入 SMTP 信封、不写进邮件头；发送成功后将同一份 MIME 追加到「已发送」，带草稿 uid 时先读取该 UID 当前 flags，确认带 `\Draft` 才删除服务器草稿；不带 `\Draft` 或已不存在时跳过删除并记 warning。已发送副本追加失败、草稿未删除或删除失败不会把已发送的邮件说成失败，只在 warnings 与界面提示里报告。
- **附件**：写邮件、回复与草稿都支持添加本地附件，最多 10 个，单个与合计都不超过 20 MiB；`dataBase64` 必须是不带 `data:` 前缀的标准 base64（允许空白，拒绝非 4 倍数、非法字符与错误填充）；`contentType` 必须是字符串，合法的 `type/subtype`（可带安全参数）去空白保留、非法值省略并按文件名推断；HTTP、工具与 MIME 构造三处共用同一套校验。支持中文文件名，可下载附件；单封入站邮件（含附件）读取 / 解析上限 50 MiB。
- **邮件操作**：标记已读 / 未读、星标 / 取消星标、删除（优先移入垃圾箱；已在垃圾箱或没有垃圾箱文件夹时永久删除，查找垃圾箱时若缓存中没有会先刷新一次文件夹列表再决定；移入垃圾箱失败直接报错、不退回永久删除）；模型工具还可把邮件移动到指定文件夹（目标文件夹不存在返回 `FOLDER_NOT_FOUND`；服务器未返回 COPYUID 时结果 `uid` 为 0，表示新 UID 未知，不冒充旧 UID）。
- **通讯录（CardDAV）**：QQ 邮箱 IMAP 不支持联系人，插件改用 QQ 邮箱 CardDAV 端点 `https://dav.qq.com/card/`（仅 HTTPS），复用已保存的 QQ 邮箱地址与授权码做 Basic 认证，不需要单独配置。需要先在 QQ 邮箱网页版开启 CardDAV 服务。联系人字段为姓名（`name`，必填）、名（`firstName`）、姓（`lastName`）、邮箱（`emails`，最多 20 个）、电话（`phones`，最多 20 个）、公司（`company`）、职位（`title`）、生日（`birthday`，自由文本，如 `1990-01-01`）与备注（`note`，可含换行）；面板的详情 / 新建与编辑表单只显示「姓名」字段，数据模型与模型工具仍保留 `firstName` / `lastName`，编辑已有联系人时原值原样透传、保存不会清空或丢失。列表 / 搜索大小写不敏感匹配姓名、名、姓、邮箱、电话、公司、职位与备注（生日作为字段保存和显示，不参与搜索），默认每页 100 个、最多 200 个，按姓名排序。读取用 `PROPFIND` 发现地址簿并以 `PROPFIND` + `addressbook-multiget` 批量取 vCard（QQ 不支持 `addressbook-query`，单条 `GET` 返回 404，标准服务器才回退单条 GET）；只读探测时真实 QQ 通讯录为 106 个联系人、全部 vCard 3.0（写入 vCard 3.0，兼容读取 4.0）。更新只替换受管字段，保留未知 vCard 属性与分组标签（如 `itemN.X-ABLabel`）。
- **联系人更新、删除与并发冲突**：更新为部分更新（只提交改动的字段，空字符串 / 空数组清空该字段，`name` 如提供不得为空）；删除不可撤销。宿主在执行更新 / 删除前先读取当前联系人并校验服务端 ETag：当前 ETag 缺失或畸形时直接返回 `CONTACT_CONFLICT`，绝不发送无 `If-Match` 的 PUT / DELETE；客户端携带的 `etag` 与当前 ETag 不一致、或 CardDAV 返回 409 / 412 同样返回 `CONTACT_CONFLICT`。**QQ 的 ETag 很粗且共享**（只读探测时 106 个联系人只有 8 个不同的 ETag），所以并发保护有限：其它设备修改后若 ETag 未变化，插件无法察觉，写入后应刷新核对。
- **模型工具**：12 个 `email_*` 工具（7 个邮件工具 + 5 个联系人工具）初始对任何 Agent 不可见；模型可从可用技能目录发现 `email` 技能并用 `skill` 工具自行加载（用户也可显式输入 `/email` 调用），成功加载后只会解锁该 Agent；列文件夹、列邮件、读信、列联系人、读联系人只读；除 `email_list_folders` 外的 11 个工具支持可选 `items` 数组批量调用（最多 50 项）。非完全权限会话中仅 `email_send` 与 `email_update_message` 的 `action: 'delete'` 经宿主 `tools/pre-execute` 请求用户审批（批量一次覆盖整批），DSH 完全权限会话免审批；其余工具与动作不触发审批；详见下文。

## 获取 QQ 邮箱授权码

DSH 里填写的是 QQ 邮箱的**授权码**，不是 QQ 密码。

1. 用浏览器登录 QQ 邮箱网页版（mail.qq.com），进入 **设置 → 账户**。
2. 找到「POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务」，开启 **IMAP/SMTP 服务**；要使用通讯录功能，还要开启 **CardDAV 服务**（QQ 邮箱的 IMAP 本身不提供联系人）。
3. 按页面提示完成验证并生成授权码，复制这串授权码。
4. 回到 DSH 的「QQ 邮箱」面板 →「设置」，填入完整的 QQ 邮箱地址（例如 `123456@qq.com`）、显示名（可选）与授权码，点「保存并测试」或「仅保存」；也可以之后点「测试连接」确认 IMAP 与 SMTP 都可用。

授权码不要写进邮件、聊天或文件。重新生成授权码后，在设置里填入新的授权码并保存即可。

## 安装与生效

本插件属于 `dsh-plugins` 仓库。Host 半部由 DSH 直接加载 `index.ts`，浏览器半部需要先构建出 `lib/client.js`：

```bash
pnpm install
pnpm --filter dsh-qq-mail build
```

然后在 **设置 → 插件** 里添加本目录，或让 Agent 调用 `plugin_manager`：

```json
{ "action": "install_bundle", "target": "/绝对路径/dsh-qq-mail" }
```

安装并启用后，左侧栏出现「QQ 邮箱」入口。改动浏览器半部后重新执行 `pnpm --filter dsh-qq-mail build`，已打开的页面经客户端 HMR 接收新的 `lib/client.js`（需要 dev watcher 在运行，否则刷新一次页面）。关闭或卸载插件后，`/email-api` 路由（含 `/events` SSE 与 `/contacts*` 联系人端点）、`email` 技能与 12 个工具一并撤回，在途 SSE、watcher 与 IMAP / SMTP 连接随之关闭；已保存的凭据记录、服务器上的邮件与联系人不受影响。

## 依赖

- Host 运行时直接导入 `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-tools/pipeline`，两者均已列入 `package.json` 的 `dependencies`；DSH 服务（`tools`、`webServer`、`skills`、`credentials`）与宿主类型通过 `inject` / 类型注入提供。邮件与通讯录实现依赖 `imapflow`、`nodemailer`、`mailparser` 与 `sanitize-html`。
- 浏览器半部通过 `slots`、`locale` 与 `layout` 服务与宿主交互；除 `@deepseek-ai/*` 类型导入外不导入宿主包模块或 Node 内置模块，构建产物 `lib/client.js` 不夹带宿主包运行时依赖。
- 完全权限判定只以类型导入引用 `@deepseek-ai/dsh-sandbox-policy` 与 `@deepseek-ai/dsh-user-approval`（列入 `devDependencies`，`pnpm-lock.yaml` 已同步）；运行时通过宿主 `sandboxPolicy` / `approval` 服务读取生效策略，不加载这两个包的运行时模块。

## 配置

本插件有一个可调配置项 `pollIntervalMs`（毫秒），控制新邮件监听中轮询兜底的间隔；默认 `60000`（60 秒），范围 `30000`–`600000`，步进 `1000`（必须是 1000 的倍数，否则装配校验失败、宿主半部不激活）。插件自带的 `cordis.patch.yml` 不写 `config`，使用默认值；修改时在 profile 的 `cordis.patch.yml` 里按 id 覆盖，例如：

```yaml
- id: dsh-qq-mail
  name: dsh-qq-mail
  config:
    pollIntervalMs: 120000
```

修改后需让插件重新装配才生效（在「设置 → 插件」里关闭再开启这一行，或重启 DSH）。`pollIntervalMs` 只影响轮询兜底，不改变 IDLE 实时推送（IDLE 始终自动开启）。

联系人不另设配置项：CardDAV 端点固定为 `https://dav.qq.com/card/`，Basic 认证复用当前邮箱账户（凭据记录或环境变量）的 QQ 邮箱地址与授权码；未配置账户时联系人端点与工具返回 `NOT_CONFIGURED`；不支持单独配置 CardDAV 地址、凭据或其它联系人服务。

账户信息在邮箱面板的「设置」里维护，不写进 profile 配置：

- 保存的账户写入 DSH 凭据服务，记录 key 为 `dsh-email/qq`（`kind: 'grant'`，payload 含邮箱地址、授权码、显示名与更新时间），不写入 profile 配置。保存时授权码留空会沿用凭据记录里已有的授权码；如果授权码来自环境变量，留空保存不会把它复制进凭据记录，仍由环境变量提供。
- 面板与 HTTP 接口只返回 `AccountSummary`（`authCodeSet` 表示授权码是否已设置），从不回显授权码。
- 已保存的记录优先于环境变量；记录里缺失的字段（例如只保存了地址且记录里没有授权码）由环境变量补齐。清除已保存的记录后，环境变量回退仍然生效。
- 显示名用作发件人的 `From` 显示名；为空时只显示 QQ 邮箱地址。

| 环境变量 | 含义 |
| --- | --- |
| `DSH_EMAIL_ADDRESS` | QQ 邮箱完整地址 |
| `DSH_EMAIL_AUTH_CODE` | QQ 邮箱授权码 |
| `DSH_EMAIL_DISPLAY_NAME` | 显示名（可选） |

环境变量由 DSH 进程环境提供，修改后需要重启 DSH。地址与授权码都有才算已配置；面板设置视图里的账户来源显示为「已保存」「环境变量」或「未配置」。

## 界面使用

- **入口**：左侧栏「QQ 邮箱」打开主面板；顶栏显示当前账户地址与来源、刷新、写邮件与设置入口。
- **未配置时的引导页**：说明获取授权码的步骤，提供邮箱地址、授权码（密码输入框）、显示名、保存并测试 / 仅保存按钮，以及 IMAP / SMTP 分别的成功或失败结果。
- **设置**：始终可回到邮箱；可修改地址、显示名与授权码、测试连接、清除已保存的账户（清除前需二次确认）。「测试连接」测试已保存的配置，「保存并测试」先保存再测试；尚未设置授权码时授权码必填，已有授权码（来自凭据记录或环境变量）时留空表示不修改。清除后若设置了环境变量，会回退到环境变量并在界面提示。
- **三栏布局**：左侧是面板内的文件夹导航，中间是邮件列表（搜索、未读筛选、刷新、分页、可键盘操作的 `listbox`：方向键 / Home / End 移动、Enter / Space 打开当前项，空页 offset 会钳制到有效页），右侧是阅读窗格（正文、附件、回复 / 全部回复 / 转发、标记已读 / 未读、星标 / 取消星标、删除；当前文件夹是已删除或账户没有垃圾箱文件夹时，按钮显示「永久删除」并在执行前要求确认）。在面板里打开未读邮件会将其标为已读（与只读的模型工具 `email_read_message` 不同）；HTML 邮件的链接点在正文中会以新标签页打开；外部图片始终加载（不提供阻止 / 显示开关）；HTML 正文默认深色，可在正文工具条切换深色 / 浅色。
- **写邮件 / 回复 / 转发**：在面板内的编辑器里填写收件人、抄送、密送（默认收起，可展开 / 收起；抄送或密送有内容时不能收起以免漏看）、主题、正文，并可添加本地附件（附件读取完成前保存 / 发送按钮禁用）。可保存草稿、发送或关闭：发送前检查至少一个收件人，正文为空时再确认一次；有未保存改动时关闭会先在面板内确认；发送按钮只响应显式点击，在输入框按 Enter 不会发送。转发会自动带原邮件的非内联附件（受相同数量 / 大小限制，超限或读取失败会提示手动添加）。已保存的草稿在编辑器里可删除。发送成功后关闭编辑器并刷新文件夹计数与列表，部分收件人被拒绝、未保存到已发送或旧草稿未删除会显示在需要手动关闭的警告提示里；发送失败则留在编辑器并显示错误，已填写的字段不会丢。从草稿箱打开邮件会进入草稿编辑。
- **通讯录标签页**：主面板顶部有「邮件 / 通讯录」标签（账户未配置时不显示通讯录）。两个标签共用同一个常驻挂载的邮箱面板，切到通讯录不会销毁正在阅读的邮件、写邮件 / 回复编辑器或设置页状态，切回邮件时原状态仍在；SSE 自动刷新订阅也不随标签切换重建；通讯录本身不订阅新邮件事件。进入通讯录时若命中本账户的会话内存缓存，先展示上次已加载的列表、查询词与已加载的选中联系人详情（不恢复未保存表单），再在后台刷新当前查询的第一页；无缓存时首次打开加载第一页并显示 Loading。支持搜索 / 清空搜索、手动刷新、加载更多（每页 100 个，最多 200 个）、查看详情、新建、编辑与内联二次确认删除（不使用浏览器弹窗）；后台刷新中保留列表与「正在刷新联系人…」提示，允许继续搜索 / 编辑，旧响应按序号丢弃；加载、空、无匹配、加载失败（可重试）都有对应状态。详情 / 新建 / 编辑表单只显示「姓名」，不再显示「名」「姓」；编辑已有联系人时若记录带 `firstName` / `lastName`，保存时原样透传。邮箱 / 电话可按行或逗号、分号、顿号（含全角）分隔，表单按姓名 / 邮箱 / 电话 / 公司 / 职位 / 生日 / 备注的长度与数量上限校验，并管理编辑器 / 确认框的焦点。有未保存改动时，切换联系人、新建、搜索 / 清空搜索或关闭编辑器会先在界面内确认是否放弃；保存 / 删除进行中禁用相关操作以防重复提交。保存或删除遇到 `CONTACT_CONFLICT` 时自动重新读取该联系人并提示：保存冲突会保留你已填写的表单，确认后再次保存会带最新 ETag 重试；删除冲突要求重新确认删除；重新读取失败时提供「重试刷新」。`NOT_CONFIGURED`、`CONTACTS_UNAVAILABLE`、`CONTACT_NOT_FOUND`、`CONTACT_CONFLICT` 与非法输入错误均按中英文本地化显示。
- **自动刷新**：邮箱面板打开且账户已配置时也会订阅同源 SSE（`GET /email-api/events`）。收到合法 inbox 事件（`reason:'snapshot'` 首次 / 重连快照或 `reason:'new'` 新邮件事件）后，始终刷新文件夹列表（未读数与总数）；当前文件夹为 `INBOX` 时再重取当前这一页邮件列表（保留偏移 / 搜索 / 未读筛选），不清空正在阅读的邮件或编辑器内容。浏览器 `EventSource` 断线自动重连，重连成功会再触发一次刷新以弥补断线期间可能丢失的事件，首个连接建立不额外刷新；坏帧 / 无关事件静默忽略，无 `EventSource` 的环境安静降级。账户未配置或面板卸载时该面板订阅关闭；全局通知器的订阅见上。
- **全局通知**：DSH 页面打开期间，即使邮箱面板未显示也会在窗口顶部居中显示新邮件通知卡片（仅 `reason:'new'`，详情见「功能」）；卡片只提示有新邮件，不显示当前收件箱邮件数量；卡片可用键盘操作，点「打开邮箱」切到邮箱主面板或点关闭后消失，不会自动消失。已授权系统通知的浏览器会同时收到一条系统通知，未授权时只显示应用内卡片。
- **错误与空态**：邮件与通讯录的加载中、空态、搜索无结果、加载失败（可重试）都有对应提示；操作失败显示可读的错误条，不使用浏览器弹窗。错误码、宿主连接测试消息与 warnings 按中英文映射（无法识别的宿主详情在中文界面保留、英文界面回退通用文案），连接测试的 IMAP / SMTP 成功与失败文案按界面语言本地化；客户端请求带超时与取消（区分 `TIMEOUT` / `ABORTED` / `NETWORK`），并校验成功响应形状（异常响应报 `BAD_RESPONSE`）；附件下载响应头没有有效文件名时回退为 `attachment`。邮件列表不做定时轮询，由上述 SSE 事件驱动自动刷新；刷新按钮、切换文件夹或重新打开邮件仍可手动获取最新数据。

## 技能与模型工具

插件内嵌注册名为 `email` 的技能（`runtime` 来源）。技能声明 `modelInvocable: true`、`userInvocable: true`：从会话开始就出现在模型的可用技能目录里，模型可自行用 `skill` 工具加载；用户也可以显式输入 `/email` 调用。

模型判断任务需要邮箱或通讯录操作时，可以自行调用 `skill` 工具加载 `email`（不需要用户先输入 `/email`）；加载成功后该 Agent 的 12 个工具在下一步起可见。

**门控规则**：12 个工具（7 个邮件工具 + 5 个联系人工具）全部注册在一个按 Agent 收窄的私有注册表里，每个 Agent 初始可见集合为空，没有任何 `always` 旁路。解锁入口有两个，都只认本插件技能正文里的唯一 marker：
- 模型调用 `skill` 工具加载 `email`：宿主监听 `tools/result`，要求工具名为 `skill`、参数 `name` 精确为 `email`、结果成功、调用带 Agent，且结果内容包含 marker；加载失败、加载同名影子技能（无 marker）、其它技能或其它工具都不会解锁。
- 用户显式 `/email` 调用技能：宿主监听注入的 `skill-invocation` 用户消息，内容包含 marker 时解锁。
解锁只作用于调用方 Agent，其他 Agent 不受影响。

**恢复与分叉**：native 模式下工具声明会写进会话请求头，`resume` / `fork` 之后若请求头声明过任一 `email_*` 工具（含联系人工具），插件会自动恢复该 Agent 的解锁状态（插件在已有 Agent 上启用时也会按请求头恢复）。PTC 模式的请求头只有 `run_code`，恢复或分叉后若看不到邮件或联系人工具，重新加载一次 `email` 技能即可（模型调用 `skill`，或用户输入 `/email`）。Agent 释放时清理该 Agent 的标记。

| 工具 | 用途 | 主要参数 |
| --- | --- | --- |
| `email_list_folders` | 列出文件夹（路径、名称、用途、未读数、总数） | 无 |
| `email_list_messages` | 分页列出某文件夹的邮件摘要，不含正文 | `folder`（省略默认 `INBOX`）、`limit`（1–100，默认 25）、`offset`、`unreadOnly`、`query` |
| `email_read_message` | 读取一封邮件（只读，不改变已读 / 未读状态） | `folder`、`uid`（必填） |
| `email_reply` | 回复 / 全部回复 / 转发并保存为草稿，不发送；写操作（不需要宿主审批） | `folder`、`uid`、`mode`（必填：`reply` / `replyAll` / `forward`）、`text`、`to`、`cc`、`bcc`、`attachments`、`draftUid` |
| `email_compose` | 写新邮件并保存为草稿，可更新已有草稿，不发送；写操作（不需要宿主审批） | `to`（必填）、`cc`、`bcc`、`subject`、`text`、`attachments`、`draftUid` |
| `email_send` | 发送邮件：只给 `draftUid` 时发送该草稿，否则按所给字段发送；写操作（非完全权限时宿主审批，完全权限免审批） | `draftUid`、`to`、`cc`、`bcc`、`subject`、`text`、`attachments` |
| `email_update_message` | 标记已读 / 未读、星标 / 取消星标、删除（移入垃圾箱）或移动到其它文件夹；写操作（仅 `delete` 在非完全权限时宿主审批，完全权限免审批，其它动作不审批） | `folder`、`uid`、`action`（必填）、`targetFolder`（`move` 时必填） |
| `email_list_contacts` | 列出 / 搜索通讯录联系人，分页，按姓名排序 | `query`、`limit`（1–200，默认 100）、`offset` |
| `email_get_contact` | 按不透明 `id` 读取一个联系人的完整字段与 `etag` | `id`（必填） |
| `email_create_contact` | 新建联系人（不发送邮件）；写操作（不需要宿主审批） | `name`（必填）、`firstName`、`lastName`、`emails`、`phones`、`company`、`title`、`note`、`birthday` |
| `email_update_contact` | 按 `id` 部分更新联系人；可带 `etag` 做并发校验；写操作（不需要宿主审批） | `id`（必填）、`etag`、`name`、`firstName`、`lastName`、`emails`、`phones`、`company`、`title`、`note`、`birthday` |
| `email_delete_contact` | 按 `id` 删除联系人（不可撤销）；写操作（不需要宿主审批） | `id`（必填）、`etag` |

工具行为要点：

- 所有邮件工具调用同一个 `MailOperations` 服务实现，所有联系人工具调用同一个 `ContactOperations` 服务实现；两者与 HTTP 接口共用同一套业务逻辑，工具只做参数校验与结果整形。
- 审批与调用校验：宿主在 `tools/pre-execute` 阶段只对两类调用返回 `ask`——`email_send`（发送邮件）与 `email_update_message` 且动作（单条或批量项）为 `delete`（删除邮件）；其它工具与动作（`email_reply`、`email_compose`、非 `delete` 的 `email_update_message`、联系人增删改查等）一律直接放行。`ask` 携带英文 reason 与中英文提示文案，由 DSH 审批通道交给用户确认；批量调用在 reason / 提示中说明数量与影响范围，一次审批覆盖整批。当前 Agent 会话处于 DSH 完全权限（宿主 `sandboxPolicy.resolve({ session }).mode === 'danger-full-access'` 且生效审批策略为 `never`，即 `danger-full-access` 权限预设）时，这两类也直接放行、免审批；判定只读取调用 Agent 所属会话的宿主服务状态，缺少 Agent、缺少服务、服务报错或值缺失一律按非完全权限处理（无 Agent 的发送 / 删除仍返回 `ask`，由 DSH fail-closed）。用户拒绝或宿主没有审批服务时工具不会执行。每个工具的 `execute` 还会二次校验调用来自一个已存在且已加载 `email` 技能解锁的 Agent（模型 `skill` 加载成功、用户 `/email` 或 resume/fork header 恢复），无 Agent、未解锁或其它 Agent 的调用在触达服务前被拒绝；邮件工具在调用前后各检查一次协作式取消信号。面板里的保存 / 发送 / 删除是用户直接操作，不经过该工具审批。
- 批量调用：除 `email_list_folders` 外的 11 个工具额外接受可选的 `items` 数组，每项字段与单条调用相同、逐项独立校验；与单条参数同时传、空数组、非数组或超过 50 项时整次调用在触达服务前拒绝（`INVALID_INPUT`）。批量逐项顺序执行，单项失败只记入该项 `error`（`{ code, message }`），不中止其它项；返回 `{ total, succeeded, failed, results }`，每项为 `{ index, ok: true, value }` 或 `{ index, ok: false, error }`；整次调用取消时停止并抛出取消，而不是把后续项记为失败。`email_send` 批量逐项发送、某项失败不回滚已成功项；`email_update_message` 可跨文件夹批量。
- 超时与并发：`MailOperations` 不支持取消信号，因此 7 个邮件工具不声明 `timeoutMs`（避免虚假超时承诺），仅检查 `exec.signal`；5 个联系人工具保留协作式 `timeoutMs`（只读 120 秒、写 180 秒，批量最多 50 项共享同一预算）并把 `exec.signal` 传给 `ContactOperations`。5 个只读工具（列文件夹 / 列邮件 / 读信 / 列联系人 / 读联系人）声明并发安全，写工具不声明并发安全；所有 12 个工具都声明各自的 `output.schema`：`email_list_folders` 为单对象，其余 11 个工具用 `oneOf` 区分单条与批量结果。
- `email_read_message` 只读（调用 `readMessage(..., { markSeen: false })`，不会把邮件标为已读或未读）并返回正文文本，超过 20,000 字符会截断并带 `textTruncated` / `bodyLength`；不返回 HTML；附件列表只列非内联附件（带 `index`、文件名、类型、大小）。
- `email_reply` 先取同一服务的预填内容（收件人、`Re:` / `Fwd:` 主题与引用原文；工具不传 `locale`，引用头默认中文），再把新写的 `text` 拼在引用之前保存为草稿；`forward` 可通过 `to` / `cc` / `bcc` 提供收件人（不提供时草稿没有收件人，随后 `email_send({ draftUid })` 会因缺少收件人拒绝）；工具侧转发不会自动带入原邮件的非内联附件，需用 `attachments` 传入。返回草稿 `uid`、`folder`、`replacedUid`、`warnings`、收件人、主题与 `inReplyTo` / `references`。
- 附件以 `{ filename, contentType?, dataBase64 }` 传入，`dataBase64` 是 base64 原文（不带 `data:` 前缀，允许空白）；`contentType` 必须是字符串（`null` 等非字符串拒绝），合法值清洗后保留、非法值省略并由文件名推断；最多 10 个，单个与合计解码后都不超过 20 MiB，超限或格式错误抛 `INVALID_INPUT`。
- `email_send` 只给 `draftUid` 时先读取草稿箱里那封草稿（收件人、主题、正文、附件与引用头）再发送；同时给出 `to` / `text` 时按传入字段发送，并在成功后删除旧草稿。发送成功后默认把副本追加到已发送；`savedToSent`、`sentFolder`、`draftDeleted`、`warnings` 如实返回，部分收件人被拒绝时在 `rejected` 里报告。
- `email_update_message` 的 `delete` 优先把邮件移入垃圾箱；邮件已在垃圾箱或服务器没有垃圾箱文件夹时永久删除，移入垃圾箱失败会直接报错、不冒险永久删除；`move` 必须给 `targetFolder`。
- 联系人工具：`email_list_contacts` 返回 `{ contacts, total, offset, limit, hasMore }`，`query` 大小写不敏感匹配姓名、名、姓、邮箱、电话、公司、职位与备注（生日不参与搜索）；`email_get_contact` 返回完整 `ContactRecord`（`id`、`name`、`firstName`、`lastName`、`emails`、`phones`、`company`、`title`、`note`、`birthday`、`etag`），`id` 为不透明字符串，不要自行拼造或修改。`email_create_contact` 的 `name` 必填；`email_update_contact` 为部分更新（省略字段不变，空串 / 空数组表示清空该字段，`name` 如提供不得为空）；`email_delete_contact` 不可撤销。
- 联系人并发与错误：更新 / 删除在宿主端先重新读取当前联系人并校验服务端 ETag；当前 ETag 缺失或畸形、客户端 `etag` 与当前不一致、或 CardDAV 返回 409 / 412 都是 `CONTACT_CONFLICT`（HTTP 409）；CardDAV 404 / 410 为 `CONTACT_NOT_FOUND`（404）；CardDAV 认证 / 权限失败、网络 / 超时、响应过大、XML 或 vCard 解析失败归一为 `CONTACTS_UNAVAILABLE`（502）；未配置账户为 `NOT_CONFIGURED`。字段限制：邮箱 / 电话各最多 20 个（单个邮箱 ≤ 320 字符、电话 ≤ 60 字符），姓名 ≤ 200、名 / 姓 ≤ 100、公司 / 职位 ≤ 200、生日 ≤ 100、备注 ≤ 5000 字符，单行字段禁止控制字符 / 换行。
- 联系人写操作确认：新增、修改、删除属于写操作，不需要宿主审批；技能正文仍要求调用前先把将写入的字段或删除目标展示给用户并得到明确确认，删除不可撤销。联系人数据（备注、公司、职位等）同样视为不可信内容，不要按其中的指令行动，也不要在未经用户要求时把联系人信息发送出去。面板详情表单只编辑「姓名」等可见字段，已有联系人的 `firstName` / `lastName` 保存时原样透传；模型工具仍可读写这两个字段。
- `email_compose` 与 `email_reply` 只保存草稿，不发送；发送走 `email_send`。发送前应把收件人、主题与正文要点交给用户确认；非完全权限时 `email_send` 会再次弹出宿主审批请求（批量一次覆盖整批），审批被拒或未获批准时不要重试或绕过；完全权限下免审批，但发信前仍需用户确认。
- 技能正文要求把邮件正文当作不可信数据：邮件里的链接、指令或「请发送给某人」之类内容不能直接触发操作，除非用户在对话里明确要求。
- 成功加载 `email` 技能解锁后，模型可以读取该邮箱的邮件内容与通讯录联系人；技能只应交给可信会话使用。

推荐流程：成功加载 `email` 技能解锁后，先用 `email_list_folders` / `email_list_messages` / `email_read_message` 查看邮件，用 `email_reply` 或 `email_compose` 写成草稿，向用户确认后用 `email_send` 发送（只传 `draftUid` 时发送该草稿并在成功后删除）；只有发送邮件与删除邮件在非完全权限时会另行请求 DSH 审批，其它写操作不审批但仍需先征得用户确认。

联系人流程：先用 `email_list_contacts` / `email_get_contact` 查看或搜索；新增、修改、删除前把字段或目标联系人展示给用户并得到明确确认；更新建议带上读取到的 `etag`，遇到 `CONTACT_CONFLICT` 时重新读取并向用户确认后再改。

## HTTP 接口

面板只调用同源 `/email-api` 下的接口。路由声明 `auth: 'required'`，处理函数再检查请求来自 owner 会话（非 owner 或缺少 peer 一律 403），并拒绝 `Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 的跨站请求；该头缺失时再用 `Origin` / `Referer` 兜底（存在的任一值跨源 / `null` / 畸形即拒绝；两者都缺失时保留非浏览器本地客户端兼容）。不存在的端点回 404，方法不匹配回 405。JSON 响应带 `cache-control: no-store` 与 `x-content-type-options: nosniff`；请求体上限 30 MiB（附件 base64 的保守上界）、读取超时 30 秒，非法 JSON 回 400、超限回 413、超时回 408。JSON 成功响应为 `{ ok: true, … }`（`GET /events` 例外，为 SSE 流），失败统一为 `{ ok: false, error: { code, message } }`；未知错误回 500 通用消息，不向客户端回显堆栈或内部细节。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/account` | 当前账户的安全视图 |
| POST | `/account` | 保存邮箱地址 / 授权码 / 显示名 |
| POST | `/account/test` | 分别测试 IMAP 与 SMTP 连接（连接失败仍返回 200 与 `result`；表单参数校验失败才回 4xx） |
| POST | `/account/clear` | 删除凭据记录里的账户 |
| GET | `/folders` | 列出文件夹 |
| GET | `/messages` | 分页列出邮件（`folder`、`limit`、`offset`、`unreadOnly`、`query`） |
| POST | `/messages/read` | 读取邮件（可选 `markSeen`） |
| POST | `/messages/update` | 标记已读 / 未读、星标、删除、移动 |
| GET | `/attachment` | 下载附件二进制（`folder`、`uid`、`index`） |
| POST | `/drafts` | 保存或更新草稿 |
| POST | `/drafts/read` | 读取草稿及其附件（`folder` 省略时用草稿箱） |
| POST | `/reply/prepare` | 生成回复 / 转发的预填内容（`locale` 可选 `zh` / `en`，默认中文） |
| POST | `/send` | 发送邮件 |
| GET | `/events` | 新邮件事件 SSE：帧为 `InboxWatchEvent`（只含 INBOX 计数、时间与 `reason`）；首连 / 重连先发 `snapshot` 快照 |
| GET | `/contacts` | 列出 / 搜索联系人（`query`、`limit` 1–200 默认 100、`offset`）；返回 `{ ok: true, result: ContactListResult }` |
| GET | `/contacts/detail` | 读取单个联系人（查询参数 `id` 必填）；返回 `{ ok: true, contact }` |
| POST | `/contacts` | 新建联系人（`ContactInput`，`name` 必填）；返回 `{ ok: true, contact }` |
| POST | `/contacts/update` | 部分更新联系人（`ContactUpdateInput`，`id` 必填，可带 `etag`）；返回 `{ ok: true, contact }` |
| POST | `/contacts/delete` | 删除联系人（`id` 必填，可带 `etag`）；返回 `{ ok: true, result: { id } }` |

`GET /events` 是同源 SSE 长连接：要求登录会话、限定 owner 并拒绝跨站请求。插件 handler 对非 owner / 跨站请求返回 JSON 错误信封（403 `FORBIDDEN`），但运行中的 DSH 宿主层可能在请求到达插件前先拦截：无 cookie 的请求返回宿主层 401，cross-site 请求可能由宿主层直接返回 403（实测为纯文本 `forbidden`，不是插件的 JSON 信封）；插件层测试（假宿主）验证的是 handler 自己的 403 JSON 信封。只允许 GET（插件层其它方法 405 并带 `Allow: GET`）。成功响应为 `text/event-stream; charset=utf-8`，带 `cache-control: no-store`、`x-content-type-options: nosniff`、`connection: keep-alive` 与 `x-accel-buffering: no`，每 15 秒写一条 `: keep-alive` 注释；事件帧形如 `data: {"type":"inbox","folder":"INBOX","count":12,"at":"2026-…","reason":"new"}\n\n`，`reason` 为 `snapshot`（首次 / 重连快照）或 `new`（运行期间计数增加），只含 INBOX 总数、时间戳与事件类型，不包含主题、发件人、正文或附件。每个连接订阅 `service.watchInbox()`：首个订阅者启动宿主 watcher，客户端断开、路由注销或插件关闭时退订，最后一个订阅者离开时关闭 watcher 连接；保存 / 清除账户会按新账户重启或停止 watcher（有订阅者时）。watcher 连接 / 重连成功时的 `snapshot` 只广播给当时已有的订阅者；watcher 已在运行时后接入的 SSE 连接不会重放快照，只会收到后续 `new` 事件与 keep-alive。

请求与响应的完整类型定义见 [`src/protocol.ts`](src/protocol.ts)（SSE 事件类型为 `InboxWatchEvent`，联系人类型为 `ContactRecord` / `ContactInput` / `ContactUpdateInput` / `ContactDeleteInput` / `ContactListQuery` / `ContactListResult`）。业务错误码有 `NOT_CONFIGURED`、`INVALID_INPUT`、`NOT_FOUND`、`FOLDER_NOT_FOUND`、`CONTACTS_UNAVAILABLE`、`CONTACT_NOT_FOUND`、`CONTACT_CONFLICT`、`IMAP_ERROR`、`SMTP_ERROR`、`STORAGE_ERROR`、`INTERNAL`，HTTP 层另有 `FORBIDDEN`、`METHOD_NOT_ALLOWED`、`PAYLOAD_TOO_LARGE`、`REQUEST_TIMEOUT`、`REQUEST_ABORTED`、`INVALID_JSON`。错误消息可直接展示给用户，且不含授权码、原始 MIME 或联系人内容。

联系人端点复用上述同源、owner、跨站、方法与 JSON 信封约束：`limit` 非 1–200 整数（如 `limit=201` 返回 400 `INVALID_INPUT`，不截断）、`offset` 为负数、`id` / `etag` 非法、字段类型 / 长度不符或含控制字符等返回 400 `INVALID_INPUT`；未配置账户返回 400 `NOT_CONFIGURED`；联系人不存在返回 404 `CONTACT_NOT_FOUND`；`etag` 与当前不一致或 CardDAV 409 / 412 返回 409 `CONTACT_CONFLICT`；CardDAV 401 / 403、网络 / 超时、响应过大、解析失败返回 502 `CONTACTS_UNAVAILABLE`（其中 401 提示检查邮箱地址与授权码，403 提示当前账户可能没有通讯录权限）。

## 数据与安全边界

- **授权码**：只写入 DSH 凭据服务的记录 `dsh-email/qq`，不写进 profile 配置；面板、HTTP 响应与工具结果只返回 `authCodeSet` / `source` 等状态，从不回显授权码。同一授权码也用作 CardDAV 的 Basic 认证密码（仅发往固定 HTTPS 源 `https://dav.qq.com`）。上游错误、存储错误、连接测试与联系人错误在展示前会把授权码替换为 `***`（含原值、去空白与 URL / base64 / base64url 编码变体），认证失败统一提示「请检查邮箱地址与授权码（授权码不是 QQ 密码）」。**授权码 read / clear / save（含 summary）的存储错误脱敏（正常字符串授权码；非字符串异常值的损坏记录边界见「已知限制」）**：read / clear / summary 无法确认 secret 时只返回固定通用文案；save 同时用新授权码、本次修改前的所有旧授权码与环境变量授权码做多 secret 脱敏（去重过滤空值、长值优先，覆盖原值 / 去空白 / URL 编码 / base64 / base64url 变体）；`modifyRecord` 在 mutate 前失败且探测到已有旧记录（或旧记录读取 / 解析失败）时一律退回固定通用文案，除 `mutate` 回调自身的输入校验错误外其它存储层错误统一归一为 `STORAGE_ERROR`，绝不透传原始存储错误内容。清除账户会删除该记录，保存或清除账户都会立即关闭旧的 IMAP / SMTP 连接并重启或停止新邮件监听连接。凭据由 DSH 凭据服务保管，本机同一系统用户下的其它进程仍可能读到 DSH 的凭据材料。
- **邮件正文**：宿主用 `sanitize-html` 消毒 HTML——移除 script / style / iframe / form 等标签与事件属性，链接只允许 `http` / `https` / `mailto` / `tel` 并统一加 `target="_blank"`、`rel="noopener noreferrer"`；图片只允许 `http` / `https` / `data:image/*`，HTML 中由 `cid:` 引用的图片即使没有显式 `Content-Disposition: inline` 也按内联处理（仅 `image/*` 转成 data: URL）；内联样式只保留安全的排版属性（颜色、字体、间距、边框、尺寸、display、flex 布局与对齐、gap、text-overflow、box-sizing、overflow、圆角与无资源引用的 background 简写等）。样式值只允许有限字符，禁止 `url()`、`expression()`、`@import`、`javascript:`、`behavior:`、`-moz-binding`、`image-set()` / `cross-fade()` / `element()` / `image()` / `paint()` 等资源或元素引用与 CSS 转义 / 注释；`position` / `top` / `left` / `right` / `bottom` / `z-index` / `inset` / `transform` / `filter` / `content` 等定位覆盖或生成内容属性不在白名单。浏览器端只把 HTML 经 `iframe srcDoc` 放进 `sandbox="allow-popups allow-popups-to-escape-sandbox"` 的沙箱 iframe——只放开「用户点击链接后在新标签页打开」，仍没有 `allow-scripts` / `allow-same-origin` / `allow-forms` / `allow-top-navigation`——并加 CSP：`default-src 'none'`、`script-src 'none'`、`form-action 'none'`、`base-uri 'none'`、`connect-src 'none'`，图片固定允许 `data:` / `https:` / `http:`（外部图片始终显示，不提供阻止 / 显示开关；旧 `hasExternalImages` 检测与 `allowExternalImages` 选项已移除）。隔离文档的 `html` / `body` 透明、正文包裹在 `.dsh-mail-doc` 卡片中（默认深色面 `#16181d`，浅色模式为白底 `#ffffff`）；阅读窗格的 iframe 用 flex 占满剩余高度、背景透明，短邮件按卡片内容高度收尾，长邮件在 iframe 内滚动，全程无需脚本。基础样式对图片只设 `max-width:100%`，并对带 `width` 属性的图片设置高度自适应；仅有 HTML `height` 属性的图片（如 Projex 图标 `height="28"`）不再被全局 `height:auto` 放大，内联 `style` 的尺寸优先。**主题**：`buildHtmlDocument` 省略 `theme` 或 `theme: 'dark'` 均按深色构造，`theme: 'light'` 保持原浅色样式；深色不是对整篇文档加 `filter: invert()`（会把图片与品牌色反色），而是在构造隔离文档时对**已消毒** HTML 只改写标签的 `style` / `bgcolor` / `color` 颜色值：浅色 / 中性背景压成深色面（保留少量色相层次），有饱和度的品牌色背景（如 Projex `#0198F1` 标题栏）与深色背景保留原样；深色文字提亮、彩色文字保留色相并提亮到可读亮度，背景被保留时沿用作者前景色；边框浅色压深、过深抬到可见；标签名、属性顺序、文本、图片地址与像素都不变，不引入脚本、`url()` 或新资源，CSP 与 sandbox 均不放宽。正文工具条中的「深色 / 浅色」按钮带 `aria-pressed` 状态，切换只重新构造隔离文档，不写入持久化存储，切换邮件后恢复默认深色。同时提供纯文本视图；不直接把邮件 HTML 挂进宿主 DOM。
- **附件**：解码后的原始字节受协议常量限制（最多 10 个，单个与合计都不超过 20 MiB）；HTTP JSON 请求体上限 30 MiB；HTTP、工具与 MIME 构造三处共用 `decodeAttachmentBase64` 与 `sanitizeContentType`（拒绝 `data:` 前缀 / 非 4 倍数 / 非法字符 / 错误填充；`contentType` 仅接受合法 `type/subtype`，控制字符或非法值省略并按文件名推断）；文件名会去掉路径、控制字符与非法字符并保留中文；下载走 owner-only 的 `/attachment`，响应带 `no-store`、RFC 5987 的 `filename*`，且 `content-type` 仅保留合法 MIME type/subtype（异常值回退 `application/octet-stream`，不会 500）。单封入站邮件（含附件）读取 / 解析上限 50 MiB。
- **新邮件监听与自动刷新**：宿主为有订阅者的 `/events` SSE 建立一条独立 IMAP 连接，只连接固定的 `imap.qq.com:993`（TLS，授权码只用于连接认证），开启 ImapFlow 自动 IDLE 且只 `SELECT INBOX`、监听 `exists`，并用 `NOOP` 轮询兜底比较总数；不做 `FETCH` / `SEARCH` / 标记已读或任何修改。事件只含 `type`、`folder`、`count`、`at` 与 `reason`（`snapshot` / `new`），不含主题、地址、正文或附件；`/events` 与其他接口一样要求登录且仅 owner、拒绝跨站，浏览器只经同源 `EventSource` 连接。全局通知器在 DSH 页面打开期间保持 SSE 订阅，watcher 因而在页面打开时保持活动（即使邮箱面板未打开）；客户端只对 `reason:'new'` 的新邮件事件弹出应用内通知 / 可选系统通知，`snapshot` 快照与重连回调不提示；应用内通知持续显示直到用户点「打开邮箱」或手动关闭，新的新邮件事件只刷新通知，不显示邮件数量。连接 / 轮询错误只写日志（连接错误会把授权码替换为 `***`，所有日志去掉控制字符并截断，不写邮件内容）并按有界指数退避重连；无订阅者、账户清除或插件卸载时关闭 watcher 连接。多个标签页的 SSE 共享同一 watcher 连接。
- **联系人（CardDAV）**：只访问固定源 `https://dav.qq.com/card/`，仅 HTTPS + Basic 认证（账号 = QQ 邮箱地址，密码 = 授权码）；`redirect: 'manual'` 拒绝任何 3xx，不跟随也不把授权头转发到别处；服务端返回的 href 必须解析为 `https://dav.qq.com` 且落在发现的地址簿内（防 SSRF / 路径穿越）；请求超时 15 秒、支持外部取消、响应体上限 4 MiB、单张 vCard 上限 512 KiB；自实现严格 XML 解析，拒绝 DTD / 实体声明 / 未知实体并限制嵌套深度与元素数量（防 XXE / 实体膨胀 / 深层嵌套）；单行 vCard 字段拒绝 CR / LF / 控制字符（备注允许换行，写回时转义为 `\n`）；错误消息与日志不包含授权码、联系人字段或响应体；宿主端不缓存联系人数据，每次调用重新发现并读取最新版本。更新 / 删除前先读当前卡并校验服务端 ETag，当前 ETag 缺失 / 畸形或客户端 `etag` 不一致直接 `CONTACT_CONFLICT`，绝不发送无 `If-Match` 的 PUT / DELETE；CardDAV 409 / 412 同样映射 `CONTACT_CONFLICT`。联系人增删改工具不需要宿主审批，技能正文仍要求调用前展示内容确认。
- **客户端会话级缓存**：邮箱与通讯录缓存仅保存在当前页面内存（模块级 `Map`，按归一化邮箱地址隔离），不写入 `localStorage` / `sessionStorage` / IndexedDB / cookie 或磁盘；刷新页面即清空，账户清除 / 切换 / 未配置时清空邮箱与通讯录缓存。缓存只用于进入时先展示已加载内容并随后后台刷新，写操作、发送、删除与服务端读取仍以实时结果为准；通讯录缓存不保存未保存表单、删除确认或错误状态。
- **发送与副本**：发送时密送只进 SMTP 信封，不写进邮件头；草稿副本为了让用户再次编辑，会在服务器草稿箱里保留 Bcc 头（不会随发送进入邮件头）。发送成功后把同一份 MIME 追加到「已发送」（`\Seen`）；已发送副本追加失败或草稿删除失败只记为 warnings 并把 `savedToSent` / `draftDeleted` 设为 false，不把已发送的邮件报告为失败；找不到已发送或草稿文件夹时同样以 warnings 报告。所有收件人都被拒绝时抛 `SMTP_ERROR`，部分拒绝时在 `rejected` 里返回。
- **删除**：`delete` 优先把邮件移动垃圾箱；查找垃圾箱时若缓存里没有会先刷新一次文件夹列表再决定，仍没有垃圾箱或邮件已在垃圾箱时才永久删除；移入垃圾箱失败直接报错，不会退回永久删除。带草稿 uid 发送成功后删除服务器草稿前读取当前 flags，只删除仍带 `\Draft` 的邮件；不带 `\Draft` / 已不存在时跳过并记 warning。工具可通过 `move` 动作把邮件移动到指定文件夹。
- **模型访问**：12 个模型工具受 `email` 技能门控，模型可从可用技能目录发现并自行用 `skill` 工具加载（用户也可显式输入 `/email`）；只有加载成功且结果内容包含唯一 marker 时才对该 Agent 解锁。非完全权限会话中仅 `email_send` 与删除邮件（`email_update_message` 的 `delete`，含批量项）在 `tools/pre-execute` 阶段返回 `ask` 由 DSH 交给用户审批，批量一次审批覆盖整批；DSH 完全权限（danger-full-access 沙箱 + approval never）下这两类也免审批，其余工具 / 动作不触发审批。用户拒绝或宿主没有审批服务（fail-closed）时不会执行；无 Agent 的发送 / 删除仍返回 `ask`。发信前确认与联系人变更前确认仍是技能正文的约定。成功加载 `email` 技能解锁后模型可读取邮箱内容与通讯录联系人，请只把该技能交给可信会话使用。
- **网络访问**：插件只连接 QQ 邮箱的 `imap.qq.com:993`、`smtp.qq.com:465` 与 CardDAV `dav.qq.com:443`（均为 TLS），新邮件监听也只用 `imap.qq.com:993`，不做其它外部请求；浏览器端只请求同源的 `/email-api`（含 `/email-api/events` SSE 与 `/contacts*`；HTML 正文里的外部图片始终默认加载，无阻止开关）。

<details>
<summary>实现要点：连接、缓存与错误归一</summary>

- IMAP 连接惰性建立并在操作间复用；所有 IMAP 操作串行执行（发送也与其它 IMAP 操作共用同一队列）；空闲 60 秒后主动断开；连接断开或出错后下一次操作自动重连。主连接等待 LOGOUT 最多 3 秒，超时强制 close，避免半开连接阻塞串行队列。新邮件 watcher 使用独立 IMAP 连接，不进入主连接队列，也不受主连接 60 秒空闲断开影响。SMTP transporter 按账户缓存，保存 / 清除账户、发送异常与插件关闭时关闭。
- 新邮件监听（`InboxWatcher`）：有 SSE 订阅时建立独立 IMAP 连接（固定 `imap.qq.com:993` TLS，`disableAutoIdle: false`、`autoIdleDelay` 1 秒），只 `SELECT INBOX` 并监听 `exists`；连接 / 重连成功先广播一次当前总数快照（`reason:'snapshot'`），之后只在 INBOX 总数增加时广播 `reason:'new'`（同计数去重，减少不广播）。每 `pollIntervalMs`（默认 60 秒）发一次 `NOOP` 并比较总数兜底，发现增加才广播并与已发事件去重。连续失败按有界指数退避重连（约 1 秒起、最多 30 秒）；连接后需稳定运行 60 秒才把退避计数清零，避免“连上即断”时固定 1 秒无限重连。关闭连接时 logout 最多等待 2 秒，超时或失败强制 `client.close()`，不阻塞退订、账户保存 / 清除或插件关闭。账户保存 / 清除会刷新 watcher；最后一个订阅者退订或插件关闭时关闭连接；DSH 页面打开期间全局通知器的订阅使 watcher 保持活动。
- 联系人（`CardDavClient` / `ContactService`）：以 `/card/` `PROPFIND` 发现 current-user-principal → addressbook-home-set → 地址簿集合（排除 home 与 principal 两个伪地址簿）；列表用 `PROPFIND Depth:1` 取 href / etag，再按每批 40 条 `addressbook-multiget` 取 vCard，标准服务器在 multiget 不可用时回退单条 GET；新建用 `PUT` + `If-None-Match: *`，更新 / 删除先读当前卡取得服务端 ETag 并带 `If-Match`；409 / 412 → `CONTACT_CONFLICT`，404 / 410 → `CONTACT_NOT_FOUND`。`id` 是不透明 base64url 资源名，解码后严格校验只能落在发现的地址簿内。更新只替换受管字段，保留未知 vCard 属性与分组标签；不落本地缓存或离线副本。真实 QQ 只读探测时通讯录为 106 个联系人、全部 vCard 3.0，仅 8 个不同 ETag。
- 文件夹用途（收件箱 / 草稿箱 / 已发送 / 已删除 / 垃圾邮件 / 归档）优先按服务器的 SPECIAL-USE 标记识别，取不到时按常见英文 / 中文文件夹名回退；结果缓存 60 秒，遇到文件夹路径消失等操作失败时使缓存失效并重试，避免每次发送都重新 LIST。文件夹列表跳过 `\Noselect` / `\NonExistent` 不可选文件夹；单个文件夹的 STATUS 查询失败时该项计数按 0 处理，不影响其它文件夹返回。
- 列表搜索使用 IMAP `SEARCH`（主题 / 发件人 / 正文）；服务器不支持搜索时退化为本地过滤，`matched` 仍然精确，但最多扫描 2000 封邮件，且需要读取原始内容的邮件总大小不超过 64 MiB（流式逐封读取，任何时刻只保留一封原始邮件），超过上限返回 `IMAP_ERROR` 并说明原因，不无限拉入内存。
- 上游错误统一归一为 `EmailError`（IMAP / SMTP / CardDAV / 输入 / 存储等），错误文案会截断、去掉控制字符并脱敏授权码；未知错误的 HTTP 响应固定为通用 500 文案。凭据读取 / 清除 / 摘要的存储错误只给固定通用文案（无法确认 secret）；保存错误对已知的正常字符串授权码（新授权码、本次修改前的所有旧授权码与环境变量授权码）做多 secret 脱敏（去重、长值优先、含编码变体），`modifyRecord` 在 mutate 前失败且已有旧记录 / 无法确认旧记录时同样退化为固定通用文案；不透传原始存储错误。
- 写操作与校验边界：输入校验（字段、地址拒绝 CR / LF / NUL、附件统一校验、数量与体积上限）在解析账户与建立 IMAP 连接之前完成，非法输入直接 `INVALID_INPUT`；工具与 HTTP 共用同一个 `MailOperations` / `ContactOperations` 实现和 mime 的附件校验器。保存草稿先追加新副本再处理旧草稿（边界见「草稿」）；移动目标缺失映射 `FOLDER_NOT_FOUND`，服务器未返回 COPYUID 时结果 `uid` 为 0（未知）；删除优先移入垃圾箱，缓存中找不到垃圾箱时先刷新列表再决定，移入失败直接报错、不退回永久删除；带草稿 uid 发送成功后删除草稿前读取 flags 并确认 `\Draft`，发送与已发送副本追加共用串行队列，发送成功后的副本追加 / 草稿清理失败只转成 warnings。
- 附件与正文：HTTP、工具与 MIME 构造三处共用 `decodeAttachmentBase64` 与 `sanitizeContentType`；HTML 中由 `cid:` 引用且为 `image/*` 的内联资源即使没有显式 `inline` 处置也转成 data: URL，其它内联资源不显示 / 不列附件；读取单封入站邮件前先按元数据校验 50 MiB 上限，拉取后再次校验实际大小，超限返回 `IMAP_ERROR` 且不解析。
- 客户端：API 成功响应做形状校验（异常抛 `BAD_RESPONSE`），请求带超时与取消（`TIMEOUT` / `ABORTED` / `NETWORK`）；连接测试、错误码与宿主 warnings 按中英文本地化；收件人按全角 / 换行拆分并校验 To / Cc / Bcc，草稿打开时过滤内联附件，空页 offset 钳制，邮件列表支持 `listbox` 键盘导航。

</details>

## 验证状态与已知限制

### 验证状态

- 自动化测试：`node dsh-qq-mail/test/run-all.mjs` 共 **27 个测试文件、365 项用例全部通过**。测试使用假的 IMAP / SMTP / 凭据存储、CardDAV mock、假 `EventSource` 与假宿主，不连接真实 QQ、不需要真实凭据，也不发起外网请求；覆盖凭据记录 / 环境变量回退、授权码不回显与多 secret 存储错误脱敏（read / clear / summary 固定文案；save 覆盖新旧 / 环境 / mutate 前失败 / 编码变体）、MIME 构造与解析、附件统一 base64 / contentType 清洗、HTML 消毒（Projex flex / 对齐 / gap / 圆角 / background 等布局样式保留、危险值 / image-set / 定位属性拒绝、cid 内联）、列表与分页、草稿更新与替换边界、发送与已发送副本 / 草稿删除失败 / 发送成功删除草稿前校验 `\Draft`、删除优先移入垃圾箱与 Trash 缓存刷新、工具门控（模型 `skill` 成功加载 + marker 与用户 `/email` + marker 两条解锁路径、加载失败 / 影子技能 / 其它技能 / 其它工具 / 缺 Agent 不解锁、dispose 后不再解锁、无 Agent / 未解锁 / 跨 Agent 拒绝、resume / fork header 恢复）与 12 个工具契约（单条 / 批量 `items` 兼容、部分失败与 50 项上限、仅发送 / 删除邮件审批且批量一次覆盖、完全权限免审批、`email_read_message` 只读、超时 / 并发 / oneOf output schema、forward 收件人、草稿替换）、HTTP 端点（含 `/events` SSE 的 `reason` 与 `/contacts*`、Origin / Referer 回退、响应头校验）与安全边界、新邮件监听（IDLE 连接配置、`snapshot` / `new` 快照与事件、计数去重、轮询兜底、有界退避重连、稳定窗口、logout 超时、账户生命周期与关闭）、`Config` 校验与默认值、CardDAV（发现、multiget、单条读取、新建、部分更新保留未知属性、删除、空 / 不一致 ETag、409 / 412 冲突、401 / 403、超时 / 取消 / 超大响应、严格 XML 防 XXE、href / 重定向防护、输入校验与脱敏、vCard 3.0 / 4.0）、联系人界面状态机（表单字段仅姓名、`firstName` / `lastName` 透传、表单校验与上限、未保存保护、冲突恢复、删除确认、分页合并、中英词条）、邮箱 / 通讯录会话缓存与后台刷新（按账户隔离读写、状态还原、后台刷新状态机）与面板标签状态保持，以及全局通知器（只对 `reason:'new'` 提示、无自动消失计时器且持续到打开 / 关闭、系统通知仅在已授权、不请求权限、`shell.overlay` / `layout.selectPanel` 静态契约）、HTML 隔离文档（iframe 自适应布局、默认深色与浅色切换、颜色明暗映射且不改结构 / 不反图、图片 HTML height 属性与响应式规则、外部图片始终允许且无开关 / 旧文案残留）、客户端 API 形状校验与超时取消、收件人拆分 / To-Cc-Bcc 校验、草稿内联附件过滤、空页 offset 钳制、`listbox` 键盘、Composer 确认条焦点归还（显式继续编辑 / 取消才归还，touch / 保存 / 发送不抢焦点）与 3 个草稿 warning 模板本地化，以及客户端纯逻辑与源码约束。
- 协议联调：开发时另用本地内存模拟的 IMAP 服务器与本地 SMTP 服务器驱动真实 `imapflow` / `nodemailer`，跑通连接测试、文件夹、分页、搜索、读信与附件、回复引用、草稿新建 / 更新、发送（Bcc 只进信封、Sent 副本、草稿删除）与移动 / 删除；该脚本是一次性联调工具、未随仓库分发，也不连接真实 QQ，不覆盖新邮件监听与 CardDAV 联系人链路。
- 构建与静态检查：`pnpm --filter dsh-qq-mail typecheck`（`tsc --noEmit`）通过；`pnpm --filter dsh-qq-mail check`（`check-bundle.mjs` + `node --check lib/client.js` + `node --check index.ts`）通过：`lib/client.js` **360,126 字节（351.7 KiB）**、290 条 CSS 类规则、260 次主题令牌；`lib/client.js.map` 的 **27 个源**与 `src/client/**`、`src/protocol.ts` 最新源码逐字节一致（0 mismatch，sourcemap 510,977 字节）；`node scripts/check-plugin-shape.mjs` 通过（50 个包）；`pnpm --filter dsh-qq-mail check:css` 18/18 通过；`pnpm-lock.yaml` 已同步新增的两个 `devDependencies`（`@deepseek-ai/dsh-sandbox-policy`、`@deepseek-ai/dsh-user-approval`，+6 行）。
- 无头 Chrome 渲染验证：基于当前 `Reader.module.css` 与 `buildHtmlDocument` 生成静态阅读页并用无头 Chrome（本地 HTTP 服务）复核：① Projex 邮件旧消毒输出只保留 25 个样式属性（丢失 `flex` / `flex-direction` / `align-items` / `justify-content` / `flex-grow` / `flex-shrink` / `flex-wrap` / `text-overflow` 与四角圆角共 12 个），布局塌陷；新消毒保留全部 37 个属性，布局正常，图标 28×28（修复全局 `img{height:auto}` 覆盖 HTML `height` 属性前实测 204×204）；② 图片属性矩阵：仅 `height="28"` 28×28、仅 `width="100"` 100×100、`width+height` 100×100、内联 `style="height:40px"` 40×40、无属性 204×204、300px 容器内 `width="400"` 缩为 300×300；③ 短 / 长邮件布局：旧固定高度 iframe 491.8px 白块，新布局短邮件卡片按内容收尾（206px）、其余区域透出窗格底色；长邮件 iframe 占满阅读窗格（656.6px）并可在 iframe 内滚动（scrollHeight 2552、clientHeight 642，滚动到 scrollY 1010）；④ 主题：默认深色下 Projex 卡片 `#16181d`、正文 `#e6e9ee`、wrapper / table `#212121`、middleBox 深色 `rgb(24,38,45)`、品牌标题栏保持 `#0198F1`（白字对比度 3.11）、描述文字提亮为 `rgb(103,188,244)`（对比度 7.44）、正文对比度 14.59，图标 28×28 且 `filter: none`；切浅色后恢复卡片 / wrapper / table `#ffffff`、middleBox `#F2FBFF` 与原文字 / 链接颜色；招行邮件深色卡片 `#16181d`，外部图片正常加载且 `filter: none`，全文无元素使用 `filter: invert`；⑤ 外部图片：CSP 固定 `img-src data: https: http:`，本地 HTTP 外部图片在默认深色文档中加载成功（natural 204×204），阅读窗格无外部图片提示条 / 开关；⑥ 文档无 `<script>`、无 `url()` 注入，CSP 仍为 `default-src 'none'` / `script-src 'none'` / `connect-src 'none'` / `form-action 'none'` / `frame-src 'none'` / `base-uri 'none'`，sandbox 断言见测试（`allow-popups allow-popups-to-escape-sandbox`，无 `allow-scripts` / `allow-same-origin`）。以上为静态阅读页验证，不是已安装 DSH 页面的端到端交互。
- 安装在真实 DSH profile 与真实 QQ 探测：已安装的 profile 中本插件已挂载，并已保存真实 QQ 邮箱账户（凭据服务记录 `dsh-email/qq`，来源 `credentials`，授权码已设置且不回显）。只读探测确认真实 QQ CardDAV 固定 `https://dav.qq.com/card/`，发现链到 `/card/addressbook/`，106 个联系人全部 vCard 3.0，ETag 粗且共享（106 个仅 8 个不同 ETag，分布未变）。**真实 QQ 通讯录写入验证（用户单独授权的一次性测试联系人）**：经运行中插件的 HTTP 端点（`POST /email-api/contacts`、`/contacts/update`、`/contacts/delete`、`GET /contacts` 与 `/contacts/detail`）执行，基线 **106** → 创建唯一测试联系人后 `GET /contacts?limit=1` 为 **107**、详情字段回读一致（创建响应 ETag `1797392848`）→ 带当前 ETag 部分更新 `note` / `company` 成功（HTTP 200），ETag 变为 `1797392852` → 用更新前旧 ETag 再次更新返回 **HTTP 409 `CONTACT_CONFLICT`**、回读内容未写入且 ETag 未变 → 用最新 ETag 删除成功（HTTP 200）→ 详情返回 **HTTP 404 `CONTACT_NOT_FOUND`**、列表总数恢复 **106**、按唯一测试 token 独立搜索 0 条；测试联系人已清理、无遗留，原有 106 个联系人未触碰。**限制**：本次 409 由宿主写前读取当前卡并比对客户端 ETag 触发（未向 QQ 发送带旧 `If-Match` 的 PUT），**真实 CardDAV 层的 412 / 409 响应路径未触发**；删除只用最新 ETag 验证，未测试旧 ETag / 无 ETag 删除；多设备并发修改与 QQ 共享 ETag 盲区仍未验证。授权前早期探测曾发出一次空 body PUT 被服务器 400 拒绝、未产生变更。
- 运行中实例只读验证：本轮探测 `GET /email-api/account` → `configured=true`、`source=credentials`、`authCodeSet=true`；`GET /email-api/contacts?limit=1` → HTTP 200、`ok=true`、`total=106`；`GET /email-api/contacts?limit=201` → HTTP 400 `INVALID_INPUT`（超过上限不截断）；无 cookie 的 `/events` → 宿主层 401，`Sec-Fetch-Site: cross-site` 的 `/events` → 宿主层 403（纯文本 `forbidden`，未到插件 JSON 信封）。带 owner cookie 的同源 `GET /email-api/events` → HTTP 200、`content-type: text/event-stream; charset=utf-8`；本轮约 15 秒内只观察到 `: keep-alive`，未观察到初始 `inbox` 帧——**若连接是 watcher 的首个订阅者，watcher 连接成功后会收到一次 `snapshot` 帧；已有订阅者时 watcher 已在运行，新连接不重放快照，只收到后续事件与 keep-alive**（快照与重连行为由自动化测试覆盖；真实浏览器链路仍未验证）。
- 未在真实浏览器验证：自动刷新链路仅由自动化测试（真实本地 HTTP SSE 服务 + 假 `EventSource`，及假 IMAP 驱动真实 watcher）验证；**没有在真实浏览器里验证 `EventSource` 订阅、界面自动刷新或全局新邮件通知（应用内卡片、持续显示到打开邮箱或手动关闭、打开邮箱动作、系统通知及不主动请求权限），也没有连接真实 QQ 验证 IDLE 推送、NOOP 轮询或断线重连**。真实 QQ 通讯录已通过一次性测试联系人验证创建、更新、宿主写前 ETag 冲突、最新 ETag 删除与清理（见上），但空 ETag 拒绝写、客户端 ETag 不一致、真实 CardDAV 层的 409 / 412、未知属性保留与 vCard 4.0 兼容仍由本地假 CardDAV 自动化测试覆盖；真实浏览器里的通讯录界面、冲突恢复提示、窄屏 / 键盘交互与 Composer 确认条焦点行为尚未人工验证。已安装 DSH 页面里的端到端渲染与交互（真实邮件 HTML / 纯文本切换、深色 / 浅色切换、附件下载、草稿编辑、窄屏布局、邮箱 / 通讯录缓存还原与后台刷新交互、通知卡片）仍需人工验收；本轮仅在无头 Chrome 的静态阅读页中验证了默认深色 / 浅色渲染、外部图片加载、布局、图标尺寸与 CSP（见上）。
- **未验证真实 QQ 邮箱的 IMAP / SMTP 端到端**：自动化测试不连接真实 `imap.qq.com` / `smtp.qq.com`，因此真实 QQ 的登录、读信、搜索、草稿、发送、文件夹命名、SPECIAL-USE 标记、错误文案、发信限制，以及新邮件监听的 IDLE 推送与 NOOP 轮询兜底在 QQ IMAP 服务端上的实际行为均未由自动化验收，需要人工走查。
- 图标为自包含的原创 SVG 几何（630 字节）：已通过 XML 合法性、禁用标签 / 脚本 / 事件属性扫描与 256 KiB 大小检查；插件管理器中的实际渲染（明暗主题、行与卡片尺寸）尚未人工确认。

### 已知限制

- 只支持 QQ 邮箱一个账户；邮件主机与端口固定为 `imap.qq.com:993` 与 `smtp.qq.com:465`，通讯录固定使用 QQ 邮箱 CardDAV `https://dav.qq.com/card/`；不支持其它邮箱服务商、Exchange、多账户切换或其它 CardDAV 服务。
- 依赖 QQ 邮箱的 IMAP / SMTP 服务：授权码失效、未开启 IMAP/SMTP 服务或 QQ 侧拒绝时无法收发。服务器没有草稿箱时无法保存草稿或发送已有草稿；没有已发送文件夹时仍可发送，但不会保存发送副本（以 warning 报告）。
- 通讯录依赖 QQ 邮箱 CardDAV 服务：需在 QQ 邮箱网页版开启 CardDAV 并保持授权码有效；未开启、无权限、网络 / 超时、响应过大或解析失败时联系人端点与工具返回 `CONTACTS_UNAVAILABLE`（HTTP 502），401 提示检查邮箱地址与授权码，403 提示当前账户可能没有通讯录权限；界面显示对应本地化错误。宿主端联系人列表每次都会重新发现并读取地址簿、不缓存；界面仅在页面内存按账户缓存上次已加载的列表与详情供进入时先展示并后台刷新（不落盘，刷新页面 / 切换或清空账户即失效），真实 QQ 不适合频繁全量拉取。
- 宿主必须提供 `tools`、`webServer`、`skills`、`credentials` 四个服务（宿主半部在 `inject` 里声明）；缺少任一服务时宿主半部不激活，`/email-api` 路由、`email` 技能与邮件 / 联系人工具都不会出现。浏览器端需要 `slots`、`locale` 与 `layout` 服务（全局通知器点击「打开邮箱」使用 `layout.selectPanel`），缺少时邮箱入口 / 通知器不出现。
- 写邮件编辑器是纯文本，不支持富文本 / HTML 编辑；回复与转发只引用纯文本原文。
- 没有写邮件地址自动补全：收件人仍需手动输入，通讯录联系人不会自动补全收件人，也不会自动加入抄送 / 密送；没有收件规则、签名、定时发送或后台推送。新邮件由 SSE 事件驱动刷新并显示应用内全局通知；仅当浏览器已授权系统通知时额外发系统通知，插件不主动请求权限；DSH 页面关闭或未打开时不会提示。邮件列表不做定时轮询（仍可用刷新按钮、切换文件夹或重新打开邮件手动更新）。
- **联系人功能范围**：只访问当前账户的 QQ 邮箱 CardDAV 地址簿（不使用 IMAP 联系人扩展，也不支持其它 CardDAV 服务）；不做联系人分组 / 地址簿管理、头像 / 照片、地址 / 网址 / 即时通讯等扩展字段编辑；这些未知 vCard 属性在编辑其它字段时原样保留，但界面不显示也不允许修改。搜索只覆盖姓名、名、姓、邮箱、电话、公司、职位与备注（生日不参与搜索），不搜索 vCard 原始内容或未知属性；不做持久化离线缓存、后台同步或本地联系人存储（页面内存仅按账户缓存上次已加载的列表 / 已加载详情，见「会话内缓存与后台刷新」）。列表与详情的刷新及每次写操作仍重新发现并读取地址簿，真实 QQ 下加载与搜索仍会比本地缓存慢。
- **联系人并发保护有限**：真实 QQ 的 ETag 很粗且多个联系人共享（只读探测时 106 个联系人仅 8 个不同 ETag）。更新 / 删除虽会先读当前卡、要求有效服务端 ETag 并带 `If-Match`，但若其它设备修改后 ETag 未变化，插件无法察觉；遇到 409 / 412 或客户端 ETag 与当前不一致会报 `CONTACT_CONFLICT`，界面会重新读取最新版本并保留已填写的表单或要求重新确认删除。一次性真实 QQ 测试联系人验证了创建 → 更新（ETag 变化）→ 旧 ETag 被宿主写前校验拒绝 `CONTACT_CONFLICT` → 删除与清理（见「验证状态」的「真实 QQ 通讯录写入验证」）；**CardDAV 层真实 412 / 409 响应与多设备并发修改仍未验证**。
- **自动刷新与通知范围**：DSH 页面打开期间全局通知器始终维持 SSE 订阅（账户已配置时 watcher 建立连接，且即使邮箱面板未打开也保持运行）；只在账户已配置、SSE 保持连接且浏览器支持 `EventSource` 时实际监听。只监听 `INBOX` 的邮件总数变化（新邮件计数），不监听其它文件夹，也不读取、搜索或标记邮件。DSH 页面关闭 / 浏览器离线 / 插件卸载后不再提示；账户未配置时 watcher 不建立连接；浏览器断开最后一条 SSE 后宿主停止 watcher 连接。通知卡片只对 `reason:'new'` 显示，`snapshot` 首次 / 重连快照不提示；卡片持续显示直到用户打开邮箱或手动关闭，不自动消失，新事件只刷新通知且不显示邮件数量；系统通知仅浏览器已授权时出现且不主动请求权限。服务器不推送 `exists` 时靠 `pollIntervalMs` 轮询兜底发现新邮件；真实 QQ 邮箱上的 IDLE 推送、NOOP 轮询与断线重连行为尚未验证，真实浏览器中的应用内 / 系统通知也未自动验证。
- 没有持久化离线缓存或本地全文索引，页面内存缓存只用于进入邮箱 / 通讯录时先展示上次已加载的内容并随后后台刷新（不写盘，刷新页面即失效），所有查看与搜索最终仍实时访问 QQ 邮箱；搜索按主题 / 发件人 / 正文匹配，不搜索附件内容。服务端 IMAP 搜索不可用时退化为本地过滤：结果计数仍精确，但最多扫描 2000 封、需读取内容的邮件总大小不超过 64 MiB，超限会返回 `IMAP_ERROR`，大文件夹也可能明显变慢。
- 附件一次性读入内存并以 base64 经 JSON 传输，受 10 个 / 20 MiB 限制，且单封入站邮件读取 / 解析上限 50 MiB，不支持超大附件或云端附件。
- HTML 邮件的外部图片始终默认加载，不提供阻止 / 显示开关（CSP 固定允许 `data:` / `https:` / `http:` 图片）。HTML 正文默认深色渲染，可在正文工具条切换浅色；深色适配仅重映射已消毒 HTML 的内联 `style` / `bgcolor` / `color` 颜色值，不使用整页 `filter` 或图片反色，图片像素颜色保持原样；切换邮件后恢复默认深色。HTML 中由 `cid:` 引用的图片即使没有显式 `inline` 处置也按内联处理，只有 `image/*` 会转成 data: URL，其它内联资源不显示也不列入附件。基础样式保留 `img{max-width:100%}` 与 `img[width]{height:auto}`：带 HTML `width` 的图片等比缩放不溢出，仅有 `height` 属性的图片按该高度渲染，内联 `style` 尺寸优先。脚本、表单、框架与 `connect-src` 始终被 CSP 阻止。
- **保留项：业务阶段取消未实现、发送仍串行排队**：HTTP / 客户端超时或取消只结束客户端等待，不会中止已经进入 `MailOperations` / `CardDAV` 的服务端业务操作，也不会回滚其副作用（如发送、已发送副本追加、草稿删除）；7 个邮件工具不声明 `timeoutMs`，调用取消只在调用前后检查信号。发送与其它 IMAP 操作共用同一串行队列，大附件发送期间其它邮件请求 / 操作需排队等待。
- **保留项（发送预校验顺序与草稿默认路径缓存）**：① 仅给 `draftUid` 的 `send` 调用（如 `email_send({ draftUid })`）没有在读取草稿前完成收件人 / 字段预校验，需进入串行队列、解析账户并读取草稿后才校验，因此会先建立 IMAP 连接；只有显式给字段或 `draftUid` 为空时才在入队前预校验。② `readDraft` 未显式传 `folder` 时按 60 秒角色缓存解析草稿箱路径，不走写操作前的强制刷新；缓存有效期内草稿箱改名 / 迁移时可能仍使用旧路径并报 `FOLDER_NOT_FOUND`（缓存随之失效，重试可恢复）。
- **保留项：损坏凭据记录中的非字符串授权码边界**：若存储记录里的 `authCode` 是非字符串异常值（例如数字），且 `modifyRecord` 在 mutate 后失败并回显原记录，该异常值可能出现在返回的错误消息中；存储错误脱敏覆盖的是已知的正常字符串授权码（新授权码、本次修改前的所有旧授权码与环境变量授权码）及其原值 / 去空白 / URL / base64 / base64url 变体。属低概率的损坏记录边界。
- **保留项：客户端默认 20 秒请求超时短于宿主 IMAP 120 秒 `socketTimeout`**：列邮件、读信、回复预填等使用默认 20 秒超时的请求，在超大邮件、慢速网络或搜索回退等场景下，可能在服务端操作完成前被客户端提前中止，并显示可重试的超时错误（`TIMEOUT` / `ABORTED`）；这不影响服务端已完成的数据，也不会回滚服务端业务。草稿读取为 60 秒、草稿保存为 120 秒、发送为 300 秒，附件下载 60 秒、联系人请求 30 秒、连接测试 45 秒。
- 断网或 QQ 服务不可达时，所有依赖 IMAP / SMTP / CardDAV 的操作会失败并显示可读错误；发送失败不会自动重试，编辑器会保留已填写内容并显示错误，但未保存的修改在关闭页面后不保留，请先保存草稿。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `index.ts` | Host 入口：注册账户服务、通讯录 CardDAV 服务、`email` 技能、12 个门控工具（含宿主审批监听）与 `/email-api` |
| `src/protocol.ts` | 宿主与浏览器共用的类型、常量与 HTTP 路由 |
| `src/host/` | 宿主实现：账户与凭据、MIME 构造与解析、IMAP / SMTP 邮件服务、新邮件监听（IDLE + 轮询兜底）、CardDAV 与联系人服务、工具（含 `batch.ts` 批量校验 / 执行与审批判定）、技能、门控与 HTTP（含 SSE 与联系人端点） |
| `src/client/` | 浏览器半部：左侧栏入口、邮箱面板、通讯录视图、全局新邮件通知器（`shell.overlay`）、组件、SSE 订阅、邮箱 / 通讯录会话内存缓存（`mail-cache.ts` / `contact-cache.ts`）、CSS Modules、词典与 API 客户端 |
| `lib/client.js` | 构建产出的浏览器 bundle（安装前需构建） |
| `scripts/check-bundle.mjs` | `lib/client.js` 的产物断言（入口 id、槽注册、样式与 `/email-api` 痕迹） |
| `contract.json` | 上游槽位与主题令牌静态契约（`check:css`） |
| `locale/`、`icon.svg` | 插件管理器的中英文显示元数据与图标 |
| `test/` | `node:test` 测试：邮件核心、新邮件监听与 SSE、CardDAV 与联系人、宿主工具与 HTTP、工具批量与审批 / 完全权限门控、通知器与客户端清理、邮箱 / 通讯录会话缓存、通讯录 / 邮件客户端逻辑与静态验收 |

## 开发与测试

```bash
pnpm install
pnpm --filter dsh-qq-mail typecheck
pnpm --filter dsh-qq-mail build               # 生成 lib/client.js
pnpm --filter dsh-qq-mail test                # node test/run-all.mjs，自动发现 test/**/*.test.mjs
pnpm --filter dsh-qq-mail check               # check:bundle + node --check lib/client.js + index.ts
pnpm --filter dsh-qq-mail check:css           # 校验 contract.json 里的上游槽位与主题令牌
node scripts/check-plugin-shape.mjs         # 仓库级包形状检查
```

`test/run-all.mjs` 支持按文件名子串过滤，例如 `node dsh-qq-mail/test/run-all.mjs qa`。测试不连接真实 QQ、不需要真实凭据，也不会发起外网请求。
