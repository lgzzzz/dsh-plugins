# 邮箱（dsh-email）

在 DSH 左侧栏打开「邮箱」，即可使用一个 **QQ 邮箱**账户：浏览文件夹、搜索与分页查看邮件、阅读正文、回复 / 全部回复 / 转发、写邮件、把草稿保存到服务器草稿箱，以及发送邮件、下载附件。Host 半部通过同源、仅 owner 可访问的 `/email-api` 为面板提供接口，并用同一套服务驱动 7 个 `email_*` 模型工具；这些工具初始不可见，只有成功加载 `email` 技能后才对该 Agent 解锁。

只支持一个 QQ 邮箱账户，固定使用 QQ 邮箱的 IMAP（`imap.qq.com:993`，TLS）与 SMTP（`smtp.qq.com:465`，TLS）。

## 功能

- **账户设置与连接测试**：在面板的「设置」里填写 QQ 邮箱地址、授权码与显示名；授权码输入框只写入、不回显，修改设置时留空表示沿用已保存的授权码。可分别测试 IMAP 与 SMTP 连接，也可清除已保存的账户。
- **文件夹导航**：读取 QQ 邮箱的文件夹，按用途固定排序（收件箱、草稿箱、已发送、已删除、垃圾邮件、归档，最后是其它文件夹），每个文件夹显示未读数与总数。
- **邮件列表**：默认每页 25 封、最新在前（每页最多 100 封）；支持按主题 / 发件人 / 正文搜索，支持只看未读与分页。
- **阅读**：显示主题、发件人、收件人、抄送、时间与正文；有 HTML 时在无脚本沙箱 iframe 中渲染经宿主消毒的 HTML，可切换「HTML / 纯文本」。`cid:` 内联图片在宿主转成 data: URL（仅 `image/*`）；外部图片默认阻止，点击「显示外部图片」后才允许加载 http / https 图片，并可「重新阻止外部图片」。正文中的链接由 iframe 的 `allow-popups` 在新标签页打开。内联资源不列入可下载附件。
- **写邮件、回复与转发**：写邮件、回复、全部回复、转发；回复 / 全部回复预填收件人，回复 / 转发使用去重后的 `Re:` / `Fwd:` 主题并附上带原邮件头的引用原文（界面里引用头跟随当前语言 zh / en，模型工具生成的引用头默认中文），用户新写的正文拼在引用之前。界面里的转发会自动把原邮件的非内联附件加入编辑器；超过数量 / 大小上限或读取失败时跳过并提示手动添加。发送只由「发送」按钮触发，在输入框按 Enter 不会误发。
- **草稿**：保存为服务器草稿箱里的真实 IMAP 草稿（`\Draft` 标志）；更新已有草稿时先追加新副本再删除旧副本；在草稿箱中打开邮件可继续编辑，附件会带回；编辑器内可删除草稿（确认后移入垃圾箱，没有垃圾箱文件夹时永久删除）。
- **发送**：经 QQ SMTP 发送；密送只进入 SMTP 信封、不写进邮件头；发送成功后将同一份 MIME 追加到「已发送」，带草稿 uid 时随后删除服务器草稿。已发送副本追加失败或草稿删除失败不会把已发送的邮件说成失败，只在 warnings 与界面提示里报告。
- **附件**：写邮件、回复与草稿都支持添加本地附件，最多 10 个，单个与合计都不超过 20 MiB；支持中文文件名，可下载附件。
- **邮件操作**：标记已读 / 未读、星标 / 取消星标、删除（移入垃圾箱；已在垃圾箱或服务器没有垃圾箱文件夹时永久删除）；模型工具还可把邮件移动到指定文件夹。
- **模型工具**：7 个 `email_*` 工具初始不可见，加载 `email` 技能后解锁，详见下文。

## 获取 QQ 邮箱授权码

DSH 里填写的是 QQ 邮箱的**授权码**，不是 QQ 密码。

1. 用浏览器登录 QQ 邮箱网页版（mail.qq.com），进入 **设置 → 账户**。
2. 找到「POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务」，开启 **IMAP/SMTP 服务**。
3. 按页面提示完成验证并生成授权码，复制这串授权码。
4. 回到 DSH 的「邮箱」面板 →「设置」，填入完整的 QQ 邮箱地址（例如 `123456@qq.com`）、显示名（可选）与授权码，点「保存并测试」或「仅保存」；也可以之后点「测试连接」确认 IMAP 与 SMTP 都可用。

授权码不要写进邮件、聊天或文件。重新生成授权码后，在设置里填入新的授权码并保存即可。

## 安装与生效

本插件属于 `dsh-plugins` 仓库。Host 半部由 DSH 直接加载 `index.ts`，浏览器半部需要先构建出 `lib/client.js`：

```bash
pnpm install
pnpm --filter dsh-email build
```

然后在 **设置 → 插件** 里添加本目录，或让 Agent 调用 `plugin_manager`：

```json
{ "action": "install_bundle", "target": "/绝对路径/dsh-email" }
```

安装并启用后，左侧栏出现「邮箱」入口。改动浏览器半部后重新执行 `pnpm --filter dsh-email build`，已打开的页面经客户端 HMR 接收新的 `lib/client.js`（需要 dev watcher 在运行，否则刷新一次页面）。关闭或卸载插件后，`/email-api` 路由、`email` 技能与 7 个工具一并撤回，IMAP / SMTP 连接随之关闭；已保存的凭据记录与服务器上的邮件不受影响。

## 配置

本插件在 `cordis.patch.yml` 里没有配置项。账户信息在邮箱面板的「设置」里维护：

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

- **入口**：左侧栏「邮箱」打开主面板；顶栏显示当前账户地址与来源、刷新、写邮件与设置入口。
- **未配置时的引导页**：说明获取授权码的步骤，提供邮箱地址、授权码（密码输入框）、显示名、保存并测试 / 仅保存按钮，以及 IMAP / SMTP 分别的成功或失败结果。
- **设置**：始终可回到邮箱；可修改地址、显示名与授权码、测试连接、清除已保存的账户（清除前需二次确认）。「测试连接」测试已保存的配置，「保存并测试」先保存再测试；尚未设置授权码时授权码必填，已有授权码（来自凭据记录或环境变量）时留空表示不修改。清除后若设置了环境变量，会回退到环境变量并在界面提示。
- **三栏布局**：左侧是面板内的文件夹导航，中间是邮件列表（搜索、未读筛选、刷新、分页），右侧是阅读窗格（正文、附件、回复 / 全部回复 / 转发、标记已读 / 未读、星标 / 取消星标、删除；当前文件夹是已删除或账户没有垃圾箱文件夹时，按钮显示「永久删除」并在执行前要求确认）。HTML 邮件的链接点在正文中会以新标签页打开；外部图片始终需要手动放行。
- **写邮件 / 回复 / 转发**：在面板内的编辑器里填写收件人、抄送、密送（默认收起，可展开 / 收起；抄送或密送有内容时不能收起以免漏看）、主题、正文，并可添加本地附件（附件读取完成前保存 / 发送按钮禁用）。可保存草稿、发送或关闭：发送前检查至少一个收件人，正文为空时再确认一次；有未保存改动时关闭会先在面板内确认；发送按钮只响应显式点击，在输入框按 Enter 不会发送。转发会自动带原邮件的非内联附件（受相同数量 / 大小限制，超限或读取失败会提示手动添加）。已保存的草稿在编辑器里可删除。发送成功后关闭编辑器并刷新文件夹计数与列表，部分收件人被拒绝、未保存到已发送或旧草稿未删除会显示在需要手动关闭的警告提示里；发送失败则留在编辑器并显示错误，已填写的字段不会丢。从草稿箱打开邮件会进入草稿编辑。
- **错误与空态**：加载中、文件夹为空、搜索无结果、加载失败（可重试）都有对应提示；操作失败显示可读的错误条，不使用浏览器弹窗。列表不会后台轮询，用刷新按钮、切换文件夹或重新打开邮件获取最新数据。

## 技能与模型工具

插件内嵌注册名为 `email` 的技能（`runtime` 来源，模型与用户都可调用）。模型可通过 `skill` 工具加载，用户可以在对话里发送 `/email` 显式调用。

**门控规则**：7 个工具全部注册在一个按 Agent 收窄的私有注册表里，每个 Agent 初始可见集合为空，没有任何 `always` 旁路。成功加载 `email` 技能后才对该 Agent 解锁全部 7 个工具；加载失败、加载别的技能或调用别的工具都不会解锁，其他 Agent 也不受影响。

**恢复与分叉**：native 模式下工具声明会写进会话请求头，`resume` / `fork` 之后若请求头声明过任一 `email_*` 工具，插件会自动恢复该 Agent 的解锁状态（插件在已有 Agent 上启用时也会按请求头恢复）。PTC 模式的请求头只有 `run_code`，恢复或分叉后若看不到邮件工具，重新加载一次 `email` 技能即可。Agent 释放时清理该 Agent 的标记。

| 工具 | 用途 | 主要参数 |
| --- | --- | --- |
| `email_list_folders` | 列出文件夹（路径、名称、用途、未读数、总数） | 无 |
| `email_list_messages` | 分页列出某文件夹的邮件摘要，不含正文 | `folder`（省略默认 `INBOX`）、`limit`（1–100，默认 25）、`offset`、`unreadOnly`、`query` |
| `email_read_message` | 读取一封邮件；默认把未读标为已读 | `folder`、`uid`（必填） |
| `email_reply` | 回复 / 全部回复 / 转发并保存为草稿，不发送 | `folder`、`uid`、`mode`（必填：`reply` / `replyAll` / `forward`）、`text`、`attachments`、`draftUid` |
| `email_compose` | 写新邮件并保存为草稿，可更新已有草稿，不发送 | `to`（必填）、`cc`、`bcc`、`subject`、`text`、`attachments`、`draftUid` |
| `email_send` | 发送邮件：只给 `draftUid` 时发送该草稿，否则按所给字段发送 | `draftUid`、`to`、`cc`、`bcc`、`subject`、`text`、`attachments` |
| `email_update_message` | 标记已读 / 未读、星标 / 取消星标、删除（移入垃圾箱）或移动到其它文件夹 | `folder`、`uid`、`action`（必填）、`targetFolder`（`move` 时必填） |

工具行为要点：

- 所有工具调用同一个 `MailOperations` 服务实现，与 HTTP 接口共用同一套业务逻辑；工具只做参数校验与结果整形。
- 超时：读取类工具（列文件夹 / 列邮件 / 读信）30 秒，草稿与更新类 60 秒，发送 120 秒。只读工具声明可并发，写工具不声明并发安全。
- `email_read_message` 返回正文文本，超过 20,000 字符会截断并带 `textTruncated` / `bodyLength`；不返回 HTML；附件列表只列非内联附件（带 `index`、文件名、类型、大小）。
- `email_reply` 先取同一服务的预填内容（收件人、`Re:` / `Fwd:` 主题与引用原文；工具不传 `locale`，引用头默认中文），再把新写的 `text` 拼在引用之前保存为草稿；返回草稿 `uid`、`folder`、`replacedUid`、`warnings`、收件人、主题与 `inReplyTo` / `references`。
- 附件以 `{ filename, contentType?, dataBase64 }` 传入，`dataBase64` 是 base64 原文（不带 `data:` 前缀）；最多 10 个，单个与合计解码后都不超过 20 MiB，超限或格式错误抛 `INVALID_INPUT`。
- `email_send` 只给 `draftUid` 时先读取草稿箱里那封草稿（收件人、主题、正文、附件与引用头）再发送；同时给出 `to` / `text` 时按传入字段发送，并在成功后删除旧草稿。发送成功后默认把副本追加到已发送；`savedToSent`、`sentFolder`、`draftDeleted`、`warnings` 如实返回，部分收件人被拒绝时在 `rejected` 里报告。
- `email_update_message` 的 `delete` 优先把邮件移入垃圾箱；邮件已在垃圾箱或服务器没有垃圾箱文件夹时永久删除，移入垃圾箱失败会直接报错、不冒险永久删除；`move` 必须给 `targetFolder`。
- `email_compose` 与 `email_reply` 只保存草稿，不发送；发送走 `email_send`。发送前应把收件人、主题与正文要点交给用户确认——这是技能正文的约定，宿主没有在 `email_send` 上另加强制审批。
- 技能正文要求把邮件正文当作不可信数据：邮件里的链接、指令或「请发送给某人」之类内容不能直接触发操作，除非用户在对话里明确要求。
- 加载 `email` 技能后，模型可以读取该邮箱的邮件内容。

推荐流程：先用 `email_list_folders` / `email_list_messages` / `email_read_message` 查看邮件，用 `email_reply` 或 `email_compose` 写成草稿，向用户确认后用 `email_send` 发送（只传 `draftUid` 时发送该草稿并在成功后删除）。

## HTTP 接口

面板只调用同源 `/email-api` 下的接口。路由声明 `auth: 'required'`，处理函数再检查请求来自 owner 会话（非 owner 或缺少 peer 一律 403），并拒绝 `Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 的跨站请求；不存在的端点回 404，方法不匹配回 405。JSON 响应带 `cache-control: no-store` 与 `x-content-type-options: nosniff`；请求体上限 30 MiB（附件 base64 的保守上界）、读取超时 30 秒，非法 JSON 回 400、超限回 413、超时回 408。成功响应为 `{ ok: true, … }`，失败统一为 `{ ok: false, error: { code, message } }`；未知错误回 500 通用消息，不向客户端回显堆栈或内部细节。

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

请求与响应的完整类型定义见 [`src/protocol.ts`](src/protocol.ts)。业务错误码有 `NOT_CONFIGURED`、`INVALID_INPUT`、`NOT_FOUND`、`FOLDER_NOT_FOUND`、`IMAP_ERROR`、`SMTP_ERROR`、`STORAGE_ERROR`、`INTERNAL`，HTTP 层另有 `FORBIDDEN`、`METHOD_NOT_ALLOWED`、`PAYLOAD_TOO_LARGE`、`REQUEST_TIMEOUT`、`REQUEST_ABORTED`、`INVALID_JSON`。错误消息可直接展示给用户，且不含授权码或原始 MIME。

## 数据与安全边界

- **授权码**：只写入 DSH 凭据服务的记录 `dsh-email/qq`，不写进 profile 配置；面板、HTTP 响应与工具结果只返回 `authCodeSet` / `source` 等状态，从不回显授权码。上游错误、存储错误与连接测试消息在展示前会把授权码替换为 `***`，认证失败统一提示「请检查邮箱地址与授权码（授权码不是 QQ 密码）」。清除账户会删除该记录，保存或清除账户都会立即关闭旧的 IMAP / SMTP 连接。凭据由 DSH 凭据服务保管，本机同一系统用户下的其它进程仍可能读到 DSH 的凭据材料。
- **邮件正文**：宿主用 `sanitize-html` 消毒 HTML——移除 script / style / iframe / form 等标签与事件属性，链接只允许 `http` / `https` / `mailto` / `tel` 并统一加 `target="_blank"`、`rel="noopener noreferrer"`；图片只允许 `http` / `https` / `data:image/*`，`cid:` 内联图片（仅 `image/*`）转成 data: URL；内联样式只保留安全的排版属性，禁止 `url()` / `expression()` 等。浏览器端只把 HTML 经 `iframe srcDoc` 放进 `sandbox="allow-popups allow-popups-to-escape-sandbox"` 的沙箱 iframe——只放开「用户点击链接后在新标签页打开」，仍没有 `allow-scripts` / `allow-same-origin` / `allow-forms` / `allow-top-navigation`——并加 CSP：`default-src 'none'`、`script-src 'none'`、`form-action 'none'`、`base-uri 'none'`、`connect-src 'none'`，图片默认只允许 `data:`，用户点「显示外部图片」后才放开 `https:` / `http:`；同时提供纯文本视图。不直接把邮件 HTML 挂进宿主 DOM。
- **附件**：解码后的原始字节受协议常量限制（最多 10 个，单个与合计都不超过 20 MiB）；HTTP JSON 请求体上限 30 MiB；文件名会去掉路径、控制字符与非法字符并保留中文；下载走 owner-only 的 `/attachment`，响应带 `no-store` 与 RFC 5987 的 `filename*`。
- **发送与副本**：发送时密送只进 SMTP 信封，不写进邮件头；草稿副本为了让用户再次编辑，会在服务器草稿箱里保留 Bcc 头（不会随发送进入邮件头）。发送成功后把同一份 MIME 追加到「已发送」（`\Seen`）；已发送副本追加失败或草稿删除失败只记为 warnings 并把 `savedToSent` / `draftDeleted` 设为 false，不把已发送的邮件报告为失败；找不到已发送或草稿文件夹时同样以 warnings 报告。所有收件人都被拒绝时抛 `SMTP_ERROR`，部分拒绝时在 `rejected` 里返回。
- **删除**：`delete` 优先把邮件移动垃圾箱；邮件已在垃圾箱或服务器没有垃圾箱文件夹时永久删除；移入垃圾箱失败直接报错，不会退回永久删除。工具可通过 `move` 动作把邮件移动到指定文件夹。
- **模型访问**：模型工具受 `email` 技能门控；发信前确认是技能正文的约定，不由宿主强制拦截。加载技能后模型可读取邮箱内容，请只把该技能交给可信会话使用。
- **网络访问**：插件只连接 QQ 邮箱的 `imap.qq.com:993` 与 `smtp.qq.com:465`（均为 TLS），不做其它外部请求；浏览器端只请求同源的 `/email-api`（HTML 正文里的外部图片在用户放行前由 CSP 阻止）。

<details>
<summary>实现要点：连接、缓存与错误归一</summary>

- IMAP 连接惰性建立并在操作间复用；所有 IMAP 操作串行执行；空闲 60 秒后主动断开；连接断开或出错后下一次操作自动重连。SMTP transporter 按账户缓存，保存 / 清除账户、发送异常与插件关闭时关闭。
- 文件夹用途（收件箱 / 草稿箱 / 已发送 / 已删除 / 垃圾邮件 / 归档）优先按服务器的 SPECIAL-USE 标记识别，取不到时按常见英文 / 中文文件夹名回退；结果缓存 60 秒，避免每次发送都重新 LIST。
- 列表搜索使用 IMAP `SEARCH`（主题 / 发件人 / 正文）；服务器不支持搜索时退化为拉取整个文件夹在本地过滤，`matched` 仍然精确，但大文件夹会明显变慢。
- 上游错误统一归一为 `EmailError`（IMAP / SMTP / 输入 / 存储等），错误文案会截断、去掉控制字符并脱敏授权码；未知错误的 HTTP 响应固定为通用 500 文案。

</details>

## 验证状态与已知限制

### 验证状态

- 自动化测试：`node dsh-email/test/run-all.mjs` 共 16 个测试文件、202 项用例全部通过。测试使用假的 IMAP / SMTP / 凭据存储与假宿主，不连接真实 QQ、不需要真实凭据，也不发起外网请求；覆盖凭据记录与环境变量回退、授权码不回显与错误脱敏、MIME 构造与解析、HTML 消毒与 cid 内联、列表与分页、草稿更新、发送与已发送副本 / 草稿删除的失败路径、工具门控与 7 个工具契约、HTTP 端点与安全边界、客户端纯逻辑与源码约束。
- 协议联调：开发时另用本地内存模拟的 IMAP 服务器与本地 SMTP 服务器驱动真实 `imapflow` / `nodemailer`，跑通连接测试、文件夹、分页、搜索、读信与附件、回复引用、草稿新建 / 更新、发送（Bcc 只进信封、Sent 副本、草稿删除）与移动 / 删除；该脚本是一次性联调工具、未随仓库分发，也不连接真实 QQ。
- 构建与静态检查：`pnpm --filter dsh-email typecheck` 通过；`pnpm --filter dsh-email build` 产出 `lib/client.js`；`node dsh-email/scripts/check-bundle.mjs` 与 `pnpm --filter dsh-email check` 通过；`pnpm --filter dsh-email check:css` 18/18 通过；`node scripts/check-plugin-shape.mjs` 通过。
- 安装后在真实 DSH 环境里确认：`lib/client.js` 已注册进 `sidebar.panellist`（id `email`）与 `main`（key `email`），插件处于 active 状态。没有浏览器自动化截图；已安装页面里的实际渲染与交互（HTML iframe、外部图片开关、附件下载、草稿编辑、窄屏布局）仍需人工走查。
- **未验证真实 QQ 邮箱**：本次交付没有可用的真实 QQ 邮箱授权码，因此没有连接真实 `imap.qq.com` / `smtp.qq.com` 验证登录、读信、搜索、草稿与发送，也没有验证 QQ 服务端的实际文件夹命名、特殊用途标记、错误文案或发信限制。需要接入真实账户后人工验收。
- 图标为自包含的原创 SVG 几何（630 字节）：已通过 XML 合法性、禁用标签 / 脚本 / 事件属性扫描与 256 KiB 大小检查；插件管理器中的实际渲染（明暗主题、行与卡片尺寸）待安装后确认。

### 已知限制

- 只支持 QQ 邮箱一个账户，主机与端口固定为 `imap.qq.com:993` 与 `smtp.qq.com:465`；不支持其它邮箱服务商、Exchange、多账户切换。
- 依赖 QQ 邮箱的 IMAP / SMTP 服务：授权码失效、未开启 IMAP/SMTP 服务或 QQ 侧拒绝时无法收发。服务器没有草稿箱时无法保存草稿或发送已有草稿；没有已发送文件夹时仍可发送，但不会保存发送副本（以 warning 报告）。
- 宿主必须提供 `tools`、`webServer`、`skills`、`credentials` 四个服务（宿主半部在 `inject` 里声明）；缺少任一服务时宿主半部不激活，`/email-api` 路由、`email` 技能与邮件工具都不会出现。浏览器端需要 `slots` 与 `locale` 服务，缺少时邮箱入口不出现。
- 写邮件编辑器是纯文本，不支持富文本 / HTML 编辑；回复与转发只引用纯文本原文。
- 没有联系人簿与地址自动补全，收件人需手动输入；没有收件规则、签名、定时发送、桌面通知与邮件推送；列表不自动轮询，靠手动刷新、切换文件夹或重新打开邮件更新。
- 没有离线缓存或本地全文索引，所有查看与搜索都实时访问 QQ 邮箱；搜索按主题 / 发件人 / 正文匹配，不搜索附件内容。服务端 IMAP 搜索不可用时退化为拉取整个文件夹在本地过滤：结果计数仍精确，但大文件夹会明显变慢。
- 附件一次性读入内存并以 base64 经 JSON 传输，受 10 个 / 20 MiB 限制，不支持超大附件或云端附件。
- HTML 邮件默认不加载外部图片，且每封邮件重新默认阻止（切换邮件后外图授权重置）；`cid:` 内联图片只有 `image/*` 会转成 data: URL，其它内联资源不显示也不列入附件。外部图片放行仅限 http / https 图片，脚本、表单、框架与 `connect-src` 始终被 CSP 阻止。
- 断网或 QQ 服务不可达时，所有依赖 IMAP / SMTP 的操作会失败并显示可读错误；发送失败不会自动重试，编辑器会保留已填写内容并显示错误，但未保存的修改在关闭页面后不保留，请先保存草稿。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `index.ts` | Host 入口：注册账户服务、`email` 技能、7 个门控工具与 `/email-api` |
| `src/protocol.ts` | 宿主与浏览器共用的类型、常量与 HTTP 路由 |
| `src/host/` | 宿主实现：账户与凭据、MIME 构造与解析、IMAP / SMTP 邮件服务、工具、技能、门控与 HTTP |
| `src/client/` | 浏览器半部：左侧栏入口、邮箱面板、组件、CSS Modules、词典与 API 客户端 |
| `lib/client.js` | 构建产出的浏览器 bundle（安装前需构建） |
| `scripts/check-bundle.mjs` | `lib/client.js` 的产物断言（入口 id、槽注册、样式与 `/email-api` 痕迹） |
| `contract.json` | 上游槽位与主题令牌静态契约（`check:css`） |
| `locale/`、`icon.svg` | 插件管理器的中英文显示元数据与图标 |
| `test/` | `node:test` 测试：邮件核心、宿主工具与 HTTP、门控、浏览器纯逻辑与静态验收 |

## 开发与测试

```bash
pnpm install
pnpm --filter dsh-email typecheck
pnpm --filter dsh-email build               # 生成 lib/client.js
pnpm --filter dsh-email test                # node test/run-all.mjs，自动发现 test/**/*.test.mjs
pnpm --filter dsh-email check               # check:bundle + node --check lib/client.js + index.ts
pnpm --filter dsh-email check:css           # 校验 contract.json 里的上游槽位与主题令牌
node scripts/check-plugin-shape.mjs         # 仓库级包形状检查
```

`test/run-all.mjs` 支持按文件名子串过滤，例如 `node dsh-email/test/run-all.mjs qa`。测试不连接真实 QQ、不需要真实凭据，也不会发起外网请求。
