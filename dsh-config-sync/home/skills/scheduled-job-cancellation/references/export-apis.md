# 任务接口契约（ListExport / ListExportTypes / CancelExport）

三个接口在 `lz-gds-cms` 的 File 服务里（`pb/file/file.proto`，参考实现提交 `3a2ed0d4`），都不直接联系执行器：ListExport 查 `tbl_cms_file`，CancelExport 写 `tbl_cms_file`，ListExportTypes 返回静态类型表；取消由运行中任务的复查协程经数据库发现（见 `references/job-runner.go.txt`）。代码对应 `references/integration-points.md` 第 3、4 节。

文中路径相对技能目录，`references/...` 指技能包内的文件。

## 通用约定

| 项 | 约定 |
| --- | --- |
| 认证 | JWT；业务层用 `pkg.GetCurrentUser(ctx)` 取用户名，查询与取消都按 username 过滤 |
| HTTP 状态 | 恒为 `200`；成功与失败都看响应体的 `code`（`400`/`404`/`409` 是业务码，不是 HTTP 状态） |
| 任务 id | 字符串，`^[1-9][0-9]*$`；列表下发，取消原样回传 |
| 接口状态 | `1` 未处理、`2` 处理中、`3` 处理成功、`4` 处理失败 |
| 表状态 | `1` 未处理、`2` 处理中、`3` 已结束（参考实现注释里叫「处理完成」）；接口的 3/4 由表状态 3 加 `is_success` 拆出 |
| 分页 | `page` 默认 1（`0` 按 1，负值返回 `400`）；`page_size` 默认 20（`0` 按 20，负值或超过 100 返回 `400`） |
| 参数校验 | pb 的 validate 规则由 kratos `validate.Validator()` 中间件执行，失败返回 `400 VALIDATOR`；请求体无法解码返回 `400 CODEC` |
| 类型范围 | 只有 `ListExportTypes` 返回的导出类型可出现在列表、可被取消；导入类型两者都排除 |

## ListExport：当前用户的导出任务

| 项 | 值 |
| --- | --- |
| 方法 / 路径 | `GET /api/v2/cms/file/list_export` |
| 请求参数 | query string（字段名为 proto 的 snake_case） |
| 排序 | `created_at` 倒序，同一时间按 `id` 倒序 |

### 请求参数

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `type` | string | 否 | 空（不限） | 任务类型；非导出类型的值返回空列表 |
| `status` | int32 | 否 | `0` | `0` 不限；`1` 未处理、`2` 处理中、`3` 处理成功、`4` 处理失败 |
| `page` | int32 | 否 | `1` | 页码，`0` 按 `1` 处理；负值返回 `400` |
| `page_size` | int32 | 否 | `20` | 每页条数，`0–100`；超过 100 返回 `400` |

校验失败返回 `400 VALIDATOR`：`status ∈ [0,1,2,3,4]`、`page ≥ 0`、`page_size ∈ [0,100]`。

业务层还有分页兜底（页码小于 1 按 1、每页小于 1 按 20、超过 100 按 100），HTTP 请求会先被校验拦下，兜底只对直接调用业务层生效。

### 响应

```json
{
  "code": 200,
  "reason": "成功",
  "message": "OK",
  "data": {
    "count": 1,
    "rows": [
      {
        "id": "1024",
        "type": "OrderExport",
        "status": 1,
        "message": "",
        "uri": "",
        "args": {},
        "created_at": "2026-11-24 15:20:31",
        "updated_at": "2026-11-24 15:20:31"
      }
    ]
  }
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `data.count` | int32 | 满足条件的总条数（跨页） |
| `data.rows` | array | 当前页任务，无数据为 `[]` |
| `rows[].id` | string | 任务 ID，原样回传给 CancelExport |
| `rows[].type` | string | 任务类型 |
| `rows[].status` | int32 | 接口状态，`1`/`2` 可取消 |
| `rows[].message` | string | 成功说明、失败原因或「已取消」 |
| `rows[].uri` | string | 下载地址；未生成为空串 |
| `rows[].args` | object | 创建任务时的查询条件，无条件是 `{}` |
| `rows[].created_at` | string | `YYYY-MM-DD HH:mm:ss` |
| `rows[].updated_at` | string | `YYYY-MM-DD HH:mm:ss` |

响应不下发 `cancelable` 字段：前端按 `status` 为 1/2 判断可取消。

### 错误码

| `code` | `reason` | 场景 |
| --- | --- | --- |
| `200` | `成功` | 成功 |
| `400` | `VALIDATOR` | `status`/`page`/`page_size` 越界 |
| `400` | `CODEC` | 参数无法解析（如 `status=abc`） |
| `401` | `Unauthorized` | 未带 token 或 token 失效 |
| `500` | 可能为空 | 服务端异常，`message` 为原始错误 |

## ListExportTypes：导出类型与展示名

| 项 | 值 |
| --- | --- |
| 方法 / 路径 | `GET /api/v2/cms/file/export_types` |
| 请求参数 | 无，因此没有入参校验；仍可能返回 `401` 或 `500` |

```json
{
  "code": 200,
  "reason": "成功",
  "message": "OK",
  "data": {
    "rows": [
      { "type": "OrderExport", "name": "订单导出" },
      { "type": "MappingExport", "name": "酒店匹配导出" }
    ]
  }
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `data.rows` | array | 全部导出类型，顺序固定 |
| `rows[].type` | string | 类型值，可直接用于 ListExport 的 `type` 过滤与取消白名单 |
| `rows[].name` | string | 展示名，供筛选下拉与类型展示使用 |

| `code` | `reason` | 场景 |
| --- | --- | --- |
| `200` | `成功` | 成功 |
| `401` | `Unauthorized` | 未带 token 或 token 失效 |
| `500` | 可能为空 | 服务端异常，`message` 为原始错误 |

参考实现的类型清单由 `exportTypes` 定义（完整 Go 定义见 `references/integration-points.md` 4.4 节），顺序即返回顺序；迁移时换成目标仓库自己的类型表即可。

## CancelExport：取消一条未完成任务

| 项 | 值 |
| --- | --- |
| 方法 / 路径 | `POST /api/v2/cms/file/cancel_export` |
| 请求体 | `{ "id": "1024" }` |
| 成功 | `{ "code": 200, "reason": "成功", "message": "OK", "data": {} }` |

判定顺序：解析 `id`（`^[1-9][0-9]*$`，否则 `400 VALIDATOR`）→ 按「id + 当前用户」取记录（不存在 `404`）→ 校验未结束且在导出类型白名单内（否则 `409`）→ 条件更新（`affected == 0` 再 `409`）。

生效方式：写库 `status = 已结束`、`is_success = false`、`message = 已取消`、`updated_at = now`；运行中任务的复查协程在一个周期内读到「已结束」后取消任务 ctx，任务跳过结果回写。任务已完成时不会被更新（前置校验或 `affected == 0`），返回 `409`。

| `code` | `reason` | 场景 |
| --- | --- | --- |
| `200` | `成功` | 取消成功 |
| `400` | `VALIDATOR` | `id` 不匹配 `^[1-9][0-9]*$`（`"0"`、`"01"`、`"-1"`、`"abc"`、空串等） |
| `400` | `CODEC` | `id` 不是 JSON 字符串（如 `1024`） |
| `401` | `Unauthorized` | 未带 token 或 token 失效 |
| `404` | `NotFound` | 任务不存在，或不属于当前用户 |
| `409` | `Conflict` | 任务已结束，或类型不在导出白名单内 |
| `500` | 可能为空 | 服务端异常，`message` 为原始错误 |

取消后的列表表现：`status = 4`、`message = 已取消`、`updated_at` 为取消时间，`uri` 不变（未生成时为空串）。取消未处理（`status = 1`）的任务同样直接落终态，该任务不会再被领取。

## 实现映射

| 层 | 参考实现位置 | 内容 |
| --- | --- | --- |
| proto | `pb/file/file.proto` | 三个 rpc 与 `ListExportRequest/Reply/Row`、`ListExportTypesReply`、`ExportType`、`CancelExportRequest` |
| 服务层 | `internal/service/file/file.go` | 三个薄封装，`ListExportTypes` 无入参校验 |
| 业务层 | `internal/biz/file/file.go` | `ListExport`、`ListExportTypes`、`CancelExport`、`exportTypes`、`clientStatus`、`isCancelableTask` |
| 数据层 | `internal/data/file/file.go` | `ListFiles`、`GetFile`、`CancelUnfinishedFileByID` |
| 查询参数 | `internal/schema/file.go`、`internal/schema/common.go` | `ListFileParam`、接口状态常量、`PageParam` |

服务层只是转发，三个方法写在 `Service` 上：

```go
func (s *Service) CancelExport(ctx context.Context, request *filePb.CancelExportRequest) (*emptypb.Empty, error) {
	return s.biz.CancelExport(ctx, request)
}

func (s *Service) ListExport(ctx context.Context, request *filePb.ListExportRequest) (*filePb.ListExportReply, error) {
	return s.biz.ListExport(ctx, request)
}

// ListExportTypes 无查询参数，无需入参校验
func (s *Service) ListExportTypes(ctx context.Context, request *emptypb.Empty) (*filePb.ListExportTypesReply, error) {
	return s.biz.ListExportTypes(ctx, request)
}
```
