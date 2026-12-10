# 数据库连接（dsh-db-connections）

在 DSH 左侧栏管理 **MySQL / Redis / MongoDB** 的连接配置。

本插件**只管理配置**：它不会连接数据库、不测试连通性、不执行 SQL，也不 import 任何数据库驱动或网络客户端。连接配置以 JSON 形式保存在本机 DSH 状态目录，密码永不回显。

## 功能

- 三种连接类型：MySQL（默认端口 3306）、Redis（6379）、MongoDB（27017）。
- 一个 Web 页面完成新建、查看、编辑、复制、删除，支持搜索与按类型筛选。
- 7 个模型工具，让 Agent 读写同一份配置；工具与页面共用同一套校验和存储逻辑。
- 密码只写入不回显：所有返回值只有 `hasPassword`；URL 里的 userinfo 显示为 `***:***`。
- 原子写 + 串行写队列；状态文件损坏时先改名留档，再以空列表启动，绝不静默覆盖。

## 入口

安装并启用插件后，左侧栏出现「数据库连接」（侧栏 id `db-connections`，order 45）。点开即为主面板：

1. 顶栏：连接计数、搜索框、类型筛选（全部 / MySQL / Redis / MongoDB）、新建按钮。
2. 列表：名称、类型、`host:port`（或脱敏 URL）、数据库、只读标记、更新时间。
3. 详情：脱敏字段、备注、创建/更新时间，以及编辑 / 复制 / 删除。
4. 新建 / 编辑：主机、端口、用户名、密码、数据库、SSL 模式、可选 URL、备注、只读。
5. 删除必须手动输入连接名，与服务端保存的名称完全一致。

## 工具（共 7 个）

| 工具 | 用途 | 读/写 |
|---|---|---|
| `db_connection_types` | 类型目录：默认端口与允许的 URL scheme；可按 key/显示名过滤 | 只读 |
| `db_connection_list` | 列出连接（脱敏视图），按更新时间倒序；可按类型和关键词过滤 | 只读 |
| `db_connection_get` | 取单条连接的脱敏详情 | 只读 |
| `db_connection_create` | 新建连接配置；`name`、`type` 必填，`host` 与 `url` 至少一个 | 写 |
| `db_connection_update` | 修改连接；省略的字段不改，`password: ""` 表示清除密码 | 写 |
| `db_connection_duplicate` | 复制连接（含密码）；默认名「原名 副本」，重名自动追加序号 | 写 |
| `db_connection_delete` | 删除连接；`confirmName` 必须与当前名称完全一致 | 写 |

工具统一返回 JSON：成功为 `{ ok: true, ... }`，业务失败为 `{ ok: false, error: { code, message, field? } }`。错误码：`INVALID_INPUT`、`UNKNOWN_TYPE`、`NAME_TAKEN`、`NOT_FOUND`、`CONFIRM_MISMATCH`、`LIMIT_REACHED`、`IO_ERROR`。

字段约束：

- `name`：1–80 字符，大小写不敏感唯一。
- `type`：只允许 `mysql` / `redis` / `mongodb`。
- `port`：1–65535；省略时取类型默认端口。
- `database`：≤128 字符。MySQL 为默认数据库；MongoDB 为认证数据库；Redis 为库编号（`0`–`15` 的整数字符串），可省略。
- `sslMode`：`disable` / `prefer` / `require` / `verify-full`，默认 `prefer`。
- `url`：≤2048 字符，scheme 必须与类型匹配；存在时优先于 `host` / `port`。
- `notes`：≤2000 字符；`readOnly` 仅用于展示。最多保存 200 条连接。

## 数据存储

- 位置：`$DSH_HOME/state/db-connections/connections.json`；`$DSH_HOME` 未设置时为 `~/.dsh/state/db-connections/connections.json`。
- 信封：`{ "version": 1, "updatedAt": "...", "connections": [ ... ] }`。
- 权限：目录 `0700`、文件 `0600`，只有当前系统用户可读写。
- 写入：先写同目录临时文件（`0600`）再 `rename` 覆盖，所有写操作串行排队。
- 损坏恢复：解析失败时把原文件改名为 `connections.corrupt-<时间戳>.json`，然后以空列表启动，并在 DSH 日志里告警。
- 不返回存储路径给模型或浏览器。

## HTTP 接口（Web UI 使用）

前缀 `/db-connections-api`，同源会话 cookie 认证，只接受 GET/POST，请求体上限 256 KiB：

- `GET /db-connections-api/state` → `{ ok, connections, types, stats }`
- `POST /db-connections-api/action`，body 为 `{ action: "create", profile }`、`{ action: "update", id, patch }`、`{ action: "delete", id, confirmName }` 或 `{ action: "duplicate", id, newName }`；成功时附最新 `connections`。

失败状态码：400（输入/类型/重名/确认名/上限）、404（找不到）、413（请求体超限）、405（方法不对）、500（IO 失败）。

## 限制

- **不连接数据库**：不建立 socket / TLS / DNS 连接，不 import 任何数据库驱动。
- **不测试连通性**：没有「测试连接」按钮或工具。
- **不执行 SQL、不浏览表、不导入导出**：本插件没有查询能力。
- 只支持 MySQL / Redis / MongoDB 三种类型；不支持 SSH 隧道、证书文件路径、驱动选择、分组/标签/颜色、连接测试。
- `sslMode` 只是记录偏好，插件不会实施 TLS 校验。
- **密码以明文保存在本机状态文件**：请勿保存生产环境密钥；同一系统用户（或 root）可以读到该文件。
- 运行期假设单进程写入；多进程同时写同一文件不受支持。

## 安装

本插件是 DSH bundle：零运行时依赖、无构建步骤、无安装脚本。用 DSH 的 `plugin_manager` 对插件目录的**绝对路径**执行 `install_bundle`，或用 `set_plugin` 启用 `db-connections` 条目。修改 Host 文件后，对同一插件条目执行一次 `set_plugin enabled: true` 即可触发重组加载。

## 卸载影响

- 禁用或卸载插件后，7 个工具与 `/db-connections-api` 路由被移除，左侧栏入口与主面板消失。
- `connections.json` **不会**被删除；重新启用/安装后可读回原有配置。
- 彻底清除：先卸载插件，再删除 `$DSH_HOME/state/db-connections/` 目录（其中包含明文密码）。插件不会删除任何数据库中的数据。
