# 数据库连接（dsh-db-connections）

在 DSH 左侧栏里使用的数据库工作台：连接 **MySQL / PostgreSQL / SQLite / MongoDB / Redis**，浏览库表与键空间、执行查询、编辑数据。Host 半部提供同源 HTTP 接口与 19 个 Agent 工具，浏览器半部是完整的数据库面板。

## 功能

- **连接管理**：五种类型；新建 / 编辑 / 复制 / 删除 / 测试连通性；颜色标记；「允许写操作」开关（默认关闭）；密码只写入不回显。
- **结构浏览**：库 →（PostgreSQL 多一级 schema）→ 表 / 视图 / 集合；字段、索引、外键、集合选项。
- **SQL 工作台**：只读查询（SELECT / SHOW / DESCRIBE / EXPLAIN / WITH，拒绝多语句、锁读、`EXPLAIN ANALYZE`）；执行脚本（事务包裹、遇错停止、危险语句二次确认）；结果网格、耗时、行数、截断提示、查询历史。
- **表数据**：分页、列排序、筛选（列 / 运算符 / 值）；有主键的表支持行内编辑、新增行、删除行，保存前预览 SQL、事务提交、冲突检测；CSV / JSON 导入（预览 + 列映射 + 事务 + 逐行错误）；CSV / JSON / SQL 导出。
- **MongoDB**：集合浏览、JSON 过滤与排序、文档查看 / 编辑 / 新增 / 删除（EJSON）。
- **Redis**：0–15 库、SCAN 模式匹配、键类型与 TTL、按类型查看与编辑（string / hash / list / set / zset / stream 只读）、TTL / 重命名 / 删除、命令控制台（只读 / 写 / 高危分类）。
- **Agent 工具**：19 个 `db_*` 工具；写工具需要连接开启「允许写操作」，危险 SQL / 危险 Redis 命令 / 批量 Mongo 写会经 `tools/pre-execute` 请求用户批准。

## 连接字段

| 字段 | 说明 |
|---|---|
| `name` | 1–80 字符，大小写不敏感唯一 |
| `type` | `mysql` / `postgres` / `sqlite` / `mongodb` / `redis` |
| `host` | 主机名或 IP；SQLite 为数据库文件绝对路径（`~` 会展开） |
| `port` | 1–65535，默认 3306 / 5432 / 27017 / 6379 |
| `username` / `password` | 认证信息；Redis 为 ACL 用户名 |
| `database` | MySQL / PostgreSQL 默认库；MongoDB 认证库；Redis 库编号 0–15 |
| `schema` | 仅 PostgreSQL，默认 `public` |
| `sslMode` | `disable` / `prefer` / `require` / `verify-full`（真正生效，无自定义 CA） |
| `url` | 连接 URL，优先于 host / port：`mysql://`、`postgres://`、`mongodb://`、`redis://` / `rediss://` |
| `allowWrites` | 是否允许写操作，默认 `false`；SQLite 在关闭时以只读模式打开 |
| `color` | 侧栏颜色标记：default / blue / green / amber / red / purple |

## 工具（19 个）

| 工具 | 用途 | 读/写 |
|---|---|---|
| `db_connection_types` | 类型目录与字段能力矩阵 | 只读 |
| `db_connection_list` | 列连接（脱敏） | 只读 |
| `db_connection_get` | 单条脱敏详情 | 只读 |
| `db_connection_create` | 新建连接 | 写配置 |
| `db_connection_update` | 修改连接 | 写配置 |
| `db_connection_duplicate` | 复制连接 | 写配置 |
| `db_connection_delete` | 删除连接（需确认名） | 写配置 |
| `db_connection_test` | 测试连通性 / 版本 / 延迟 | 只读 |
| `db_list_databases` | 库列表（Redis 为 0–15） | 只读 |
| `db_list_tables` | 表 / 视图 / 集合 | 只读 |
| `db_describe_table` | 字段 / 索引 / 外键 / 集合选项 | 只读 |
| `db_schema_context` | 紧凑 schema 摘要 | 只读 |
| `db_query` | 只读 SQL 或 MongoDB 查询 | 只读 |
| `db_execute` | 写 SQL（默认事务） | 写 + 审批 |
| `db_mongo_write` | MongoDB 文档写入 | 写 + 审批 |
| `db_redis_scan` | SCAN 键（类型 + TTL） | 只读 |
| `db_redis_get` | 读取单键值 | 只读 |
| `db_redis_command` | 执行 Redis 命令 | 读 / 写 + 审批 |
| `db_query_history` | 最近查询历史 | 只读 |

工具统一返回 JSON：成功 `{ ok:true, … }`，失败 `{ ok:false, error:{ code, message, field?, hint? } }`。

## HTTP 接口（Web UI 使用）

前缀 `/db-connections-api`，同源会话 cookie 认证，只接受 GET / POST；普通请求体上限 256 KiB，导入 / 脚本 8 MiB。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/state` | 连接、类型目录、计数、最近历史 |
| POST | `/action` | create / update / delete / duplicate |
| POST | `/test` | 测试连接（支持未保存的表单） |
| GET | `/databases`、`/schemas`、`/tables` | 浏览 |
| POST | `/describe` | 表结构 |
| POST | `/query` | 只读 SQL / Mongo 查询 |
| POST | `/rows`、`/rows/insert`、`/rows/update`、`/rows/delete` | 表数据与行编辑（支持 `dryRun` 预览） |
| POST | `/import`、`/script` | 导入与脚本执行 |
| POST | `/mongo/query`、`/mongo/write` | MongoDB |
| GET | `/redis/keys` | SCAN |
| POST | `/redis/value`、`/redis/command`、`/redis/write` | Redis |
| GET | `/history`、POST `/history/clear` | 查询历史 |
| POST | `/sqlite/create` | 显式创建空 SQLite 文件 |

错误码：`INVALID_INPUT`、`UNKNOWN_TYPE`、`NAME_TAKEN`、`NOT_FOUND`、`CONFIRM_MISMATCH`、`LIMIT_REACHED`、`IO_ERROR`、`DRIVER_UNAVAILABLE`、`CONNECTION_FAILED`、`AUTH_FAILED`、`TIMEOUT`、`CANCELLED`、`BUSY`、`WRITES_DISABLED`、`DANGEROUS_SQL`、`DANGEROUS_COMMAND`、`MULTIPLE_STATEMENTS`、`QUERY_FAILED`、`CONFLICT`、`IMPORT_FAILED`、`SQLITE_NOT_FOUND`、`APPROVAL_REQUIRED`、`UNSUPPORTED_OPERATION`。

## 数据存储

- 连接：`$DSH_HOME/state/db-connections/connections.json`（`$DSH_HOME` 未设置时为 `~/.dsh`）。
- 历史：同目录 `history.json`，最多 500 条，单条文本截断 8 KiB。
- 目录 `0700`、文件 `0600`；原子写（临时文件 + rename）；损坏文件改名为 `*.corrupt-<时间戳>.json` 后以空状态启动。
- **密码以明文保存在本机状态文件**（与旧版一致）：请勿保存生产环境密钥；同一系统用户可以读到该文件。所有 HTTP / 工具 / 日志输出都不回显密码。

## 安装与构建

本插件是 DSH bundle：

```bash
cd /Users/lz/dsh-plugins
pnpm install          # 安装驱动（mysql2 / pg / pg-cursor / mongodb / ioredis）
pnpm -r build         # 生成 lib/client.js（浏览器半部）
```

然后用 DSH 的 `plugin_manager` 对插件目录的绝对路径执行 `install_bundle`，或对 profile 里已有的 `db-connections` 条目执行 `set_plugin enabled: true` 触发重组加载；浏览器半部更新后刷新页面。

驱动全部懒加载：缺依赖时工具与接口返回 `DRIVER_UNAVAILABLE` 并提示执行 `pnpm install`，插件本身仍可加载。

## 开发

```bash
pnpm -r typecheck
pnpm --filter dsh-db-connections test   # node:test：模型 / SQL 安全 / Redis / 存储 / HTTP / 工具 / SQLite 端到端
pnpm check && pnpm check:css && pnpm check:shape
```

## 限制

- 不支持 SSH 隧道、自定义 CA、Redis Cluster / Sentinel、JDBC / Agent 数据库。
- MySQL 的 DDL 会隐式提交，事务包裹对 DDL 不成立；MongoDB 批量写非事务。
- 没有主键的表不能行内编辑 / 删除。
- 导入只支持 CSV / JSON（无 XLSX）；导出上限 20000 行。
- SQL 编辑器是纯文本（无语法高亮 / 自动补全）；MongoDB 只支持结构化 JSON 操作，不支持 shell 语法。
- 没有 ER 图、执行计划、结构 / 数据对比、整库 dump、存储过程浏览。
- 每个请求独立执行，没有常驻执行会话。
- 插件不删除任何数据库中的数据；禁用 / 卸载后连接配置与历史保留在状态目录。
