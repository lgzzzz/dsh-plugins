---
name: scheduled-job-cancellation
description: 给 Go 定时任务（调度器拉取记录执行 + gorm/xxl-job）加运行期取消时使用：运行中按周期复查记录状态并取消任务 ctx、ctx 贯通数据库事务会话、开始执行置处理中且不覆盖取消、Run 的接入点、任务列表/类型/取消三个接口的契约与状态映射、跳过回写。只适用于有持久化任务记录、单次执行足够长的导出或批处理任务；同步小接口、无记录表的常驻消费不适用。
disable-model-invocation: true
user-invocable: true
---

<!-- 仅手动触发：disable-model-invocation 让本技能不进入模型目录、不被自动加载，
     只在你显式调用 skill 工具时加载。移除此键会让每个会话的 agent 都看到它。 -->

# 定时任务运行期取消：迁到其他仓库

## 这份技能解决什么问题

用户点「取消」之后，正在跑的定时任务要真的停下来，而且状态不能乱。这要求三件事同时成立，缺一条就会出现「接口返回成功、任务照旧跑完并覆盖状态」：

1. 取消信号落库——把任务记录置为已结束，不依赖进程内消息；
2. 运行中的任务能复查到信号，并通过 ctx 中断下游调用；
3. 中断之后不与结果回写打架。

下面是这三点在 Go + gorm + xxl-job 下的落地步骤。取消接口在 `lz-gds-cms`，任务分散在 `lz-gds-cms` 与 `lz-gds-cms-job` 两个进程，共用 `tbl_cms_file`，信号只能经数据库传播。

## 先判断是否适用

三条同时成立才值得做：

- 任务有持久化记录（表里有 status，创建与执行分属两个请求或两个进程）；
- 调度器周期性按记录拉取执行（xxl-job、cron + MQ 都行）；
- 单次执行足够长，中断有意义（导出、批量同步、跨服务分页拉取）。

另外还有一条范围限制：**只接用户触发、有取消入口的导出任务**。参考实现不给导入、定时对账、酒店自动下线日报这类系统定时作业接 `Track`——它们没有取消入口，被中断时写了一半的库也没有补偿，执行器超时打断只会留下半成品。判断标准是「有没有取消入口、被中断后有没有人补这一笔」；两条都不满足就只做结果回写适配（第 4 步）。

不适用：同步 HTTP 里的小查询；没有记录表的常驻消费；秒级完成、没有中间态的任务——加复查只会增加复杂度。

## 前置确认（缺哪个先补哪个）

| 依赖 | 要确认的事 | 缺失时怎么办 |
| --- | --- | --- |
| 调度器 ctx | 执行入口拿到的 ctx 在超时、手动终止、覆盖调度时会取消 | 自己用 `context.WithTimeout` 包一层 |
| ORM 会话 | 查询能接收 ctx（gorm 的 `WithContext`） | 包一层 DB 访问 |
| 任务记录表 | 有 status 字段，且「已结束」是单一值 | 新增列，或复用现有终态值 |
| 只读状态查询 | 能按主键查 status，且查询接收 ctx | 本技能第 2 步 |
| 取消入口 | 任务由用户触发，有对应的取消接口 | 见上一节的范围限制，不满足就只做回写适配 |

关键前提：**「已结束」必须是单一值**。状态只有 1 未处理、2 处理中、3 已结束时，「已取消」复用 `3` + 失败位 + message，不需要新增状态值，前端也不会因为新状态码不兼容。

一条调度约束决定实现形态：**调度器对同一任务串行执行时，运行期间没有下一次触发**，所以复查必须发生在任务内部（后台协程按周期查库），不能指望下一次触发来发现取消。

## 外部契约（换仓库前先对齐）

`JobRunner` 与 Run 接入只依赖这四样，名字可以换、语义不能变；完整声明见 `references/repo-contract.go.txt`。

- `Repo` 的四个方法：`GetUnfinished`、`UpdateCmsFile`、`Notice`、`GetCmsFileStatus`；
- 记录字段：`Id`、`Username`、`Type`、`Args`、`Status`、`IsSuccess`、`Message`、`Uri`、`CreatedAt`、`UpdatedAt`；
- 一个「已结束」常量，取值与取消接口一致（参考实现 `enum.CmsFileTaskDone = 3`，代码注释里叫「处理完成」）；
- 绑定 ctx 的 DB 会话与事务（第 3 步）。

参考仓库的 `Repo` 接口还带与取消无关的方法（如推送在线队列），按原样保留即可。

## 迁移步骤

### 1. 落地 JobRunner

从 `references/job-runner.go.txt` 复制，按 `references/repo-contract.go.txt` 对齐 `Repo`、记录类型与「已结束」常量；三个方法的语义不能改：

- `Track`：包装执行 ctx，按复查周期启动复查协程，返回随取消结束的 ctx 与清理函数；记录为空（nil 或主键 0）时原样返回父 ctx、不启动协程。清理函数必须由调用方 `defer`——它是 `context.CancelFunc`，重复调用安全，panic 时也停止复查。
- `watchStatus`（内部协程）：每个周期只读查一次任务状态。读到已结束 → 取消任务 ctx 并退出；`gorm.ErrRecordNotFound` → 视为取消并退出；其他查询错误跳过，下一个周期重试。
- `Canceled`：只看 `ctx.Err() != nil`，不区分取消来源。

取消生效延迟约等于一个复查周期，加上下游在检查点返回的时间。默认 `DefaultStatusPollInterval` 为 1 秒；周期越短越及时，代价是每个运行中任务每周期一次状态查询。周期 `<= 0` 关闭复查、只保留执行器取消（单测传 0 即可不启动复查协程）。

复查只认一个取消信号：**记录状态等于已结束**（记录被删除同样视为取消）。复查与回写必须取同一个常量：有共享枚举就用共享枚举（`enum.CmsFileTaskDone`），没有就只定义一处，让取消接口与回写都引用它——两处定义漂移会让取消永久失效。

### 2. Repo 增加只读状态查询

```go
GetCmsFileStatus(ctx context.Context, id uint64) (int32, error)
```

只 `Select(status)`，记录不存在返回 `gorm.ErrRecordNotFound`。这一步决定「记录被删也算取消」能否成立。

### 3. 数据库访问绑定 ctx（最容易漏）

如果项目用 `mysqlKit.DbWithCtx` 这类封装，注意它在事务外返回的是**不带 ctx** 的 db；如果事务走全局 db（`models.Tx()`），Begin/Commit 也拿不到调用方的 ctx。补两个方法，全仓统一走它们：

```go
func (r Repo) DB(ctx context.Context) *gorm.DB {
	return r.mysqlKit.DbWithCtx(ctx).WithContext(ctx)
}

func (r Repo) Tx(ctx context.Context, fn func(tx *models.Query) error) error {
	return models.Use(r.DB(ctx)).Transaction(fn)
}
```

判断标准：取消之后数据库还在执行长查询（processlist 或慢日志可见），就是漏了这一步。

### 4. 结果回写按记录状态写

```go
query := t.WithContext(ctx).Where(t.Id.Eq(cmsFile.Id))
if cmsFile.Status != enum.CmsFileTaskDone {
	query = query.Where(t.Status.NotIn(enum.CmsFileTaskDone))
}
```

完整方法（字段、`updated_at`）见 `references/integration-points.md` 1.3。

- 写入的状态取 `cmsFile.Status`：开始执行写 2（处理中），结束写已结束值；
- 非终态写入带 `status <> 已结束`：取消恰好落在「领取」与「开始执行」之间时，不会被「处理中」覆盖回 2；
- 同时刷新 `updated_at`，列表的更新时间才反映实际执行时间；
- 所有调用点先给 `cmsFile.Status` 赋值。导入类任务不接取消，也要显式置终态；漏掉会把内存里的旧值写回（领取时 1、开始执行后 2），任务被再次领取或停在处理中。

### 5. Run 接接入点

```go
// ① 领取：事务内 SELECT ... FOR UPDATE 锁住未处理记录，把 status 从 1 改成 2
task := 领取未处理记录(...)

// ② 领到任务立刻包装 ctx 并启动复查；cleanup 必须 defer
ctx, cleanup := j.runner.Track(ctx, task)
defer cleanup()

// ③ 开始执行：显式置处理中，写库带状态守卫，不会覆盖取消
task.Status = 2
repo.UpdateCmsFile(ctx, task)

// ④ 执行期间所有长操作都用这个 ctx
err := j.process(ctx, ...)

// ⑤ 任务 ctx 已结束：用户取消时保住接口写入的终态；执行器超时也走这里
if j.runner.Canceled(ctx) {
	return "已取消"
}

// ⑥ 回写与通知必须完成，脱离执行器 ctx
task.Status = enum.CmsFileTaskDone
repo.UpdateCmsFile(context.WithoutCancel(ctx), task)
repo.Notice(context.WithoutCancel(ctx), task, ...)
```

② 要在 ③ 之前：取消落在两步之间时，守卫挡住数据库回退，复查协程取消 ctx。① 已在事务里把 1 改成 2；③ 再写一次 2 用来刷新 `updated_at`，同时让状态守卫覆盖「领取后、开始前被取消」的窗口。⑤ 里可把内存结果同步为失败/「已取消」，避免残留 `process` 返回的取消错误（参考实现如此）。

循环提交前、外部调用前后各查一次 `ctx.Err()`。不接收 ctx 的 SDK（对象存储上传、第三方批量接口）只能在调用边界检查，进行中的调用无法中断。

### 6. 取消接口

`POST /api/v2/cms/file/cancel_export`，请求体 `{"id": "<列表返回的 id>"}`，成功返回空 `data`。三个任务接口的完整契约见 `references/export-apis.md`。

- 取记录限定「id + 当前用户」，不存在返回 404；
- 校验：未结束、且在允许取消的类型白名单内，否则 409；
- `UPDATE ... WHERE id = ? AND username = ? AND status <> 已结束`，`affected == 0` 时再返回 409——幂等兜底靠 SQL 条件；前置查询只用于 404 与白名单判断，不能当作幂等依据；
- 写入 `status = 已结束`、`is_success = false`、`message = 已取消`、`updated_at = now`；
- 列表与取消的 `id` 统一用字符串（`^[1-9][0-9]*$`）：列表原样下发，取消按同一规范校验后解析回 `uint64`；
- 接口只写库，不向执行器发指令：运行中的任务由复查协程自己发现。

### 7. 列表与类型接口（可选）

`GET /api/v2/cms/file/list_export` 按 `type`/`status`/`page`/`page_size` 分页返回当前用户的导出任务；`GET /api/v2/cms/file/export_types` 返回类型与展示名。契约见 `references/export-apis.md`。

只有前端要看任务列表时才做：表状态 3 按 `is_success` 映射成接口 3（成功）或 4（失败）；「已取消」显示为失败 + message，前端不需要新状态码。导入类任务按类型白名单排除在导出列表之外。

同一份导出类型表同时驱动列表过滤、取消白名单和 `ListExportTypes` 接口，类型只维护一处，前端不用硬编码。

按接口状态过滤时不能直接 `WHERE status = 3/4`：3/4 要拆成「已完成且 is_success 为真/假」两个条件。

## 陷阱与后果

| 做法 | 后果 |
| --- | --- |
| 两处「已结束」常量取值不一致 | 取消永久失效，复查永远匹配不上 |
| 取消之后仍回写结果 | 已取消被覆盖成成功或失败 |
| 开始执行写「处理中」不带状态守卫 | 恰好在领取后取消的任务被改回处理中，取消丢失 |
| 回写没给 `cmsFile.Status` 赋值 | 把内存里的旧值（1 或 2）写回，任务被再次领取或停在处理中 |
| 回写用执行器 ctx | 恰好在超时或取消瞬间丢结果 |
| 事务用全局 db | 取消后查询继续跑，看起来「取消无效」 |
| `cleanup` 不 `defer` | 复查协程泄露，任务结束后仍按周期查库 |
| 查询错误也当成取消 | 一次状态查询抖动就误杀正常任务 |
| 跳过回写只看 `ctx.Err()` | 执行器超时也走同一分支，记录停在处理中（见边界） |
| 复查周期过长 | 取消延迟超过可接受范围 |

## 必须一起迁移的边界

- **执行器自身取消 ≠ 用户取消**：超时、覆盖调度、kill 接口都会让 `ctx.Err()` 非空，走同一个「跳过回写」分支。此时没有取消接口写入的终态，记录停在「处理中」，而领取逻辑只取「未处理」。要么补一个超时任务把卡住的记录标失败，要么在回写前区分取消来源。参考实现没有补偿，这是已知缺口。
- **取消与完成撞在一起**：`Canceled` 检查与终态回写之间没有事务，取消接口恰好在这个窗口写库时，终态回写会把它覆盖成成功或失败（终态写入不带守卫）。要严格「取消优先」，终态回写也加 `status <> 已结束` 条件；不加就是最后写库者生效，接口的 409 只覆盖已经落库的完成。
- **取消是协作式的**：延迟受复查周期与下游 ctx 覆盖范围限制；卡在不接收 ctx 的调用里（对象存储上传、第三方批量接口）只能等调用返回。
- **多进程/多实例**：信号经数据库传播；每个实例只复查自己正在运行的任务，不依赖实例间通信。
- **复查开销**：每个运行中任务每周期一次状态查询（默认 1 次/秒）；同一任务串行执行，同时运行的任务数受调度器并发限制。

## 验证

单测形状：假 Repo + 7 个用例（被置完成即取消（含处理中不误杀）、记录被删即取消、查询出错重试、cleanup 后停止复查、父 ctx 透传、空记录不启动复查、`Canceled` 只看 ctx）。复查协程会并发查状态，假 Repo 的状态与计数都要加锁；完整用例见 `references/runner_test.go.txt`（即仓库里的 `internal/job/common/runner_test.go`），把复查周期调到 2ms，不依赖数据库。

端到端：

1. 建任务，等记录变成表状态 2（接了列表接口看 `status=2`，没接就直接查库）；
2. 调取消接口，记录变成表状态 3、`is_success=false`、`message=已取消`（列表接口视角是 `status=4`）；
3. 一个复查周期内任务退出，日志出现「任务已被取消，跳过结果回写」；
4. 取消后下游查询不再出现该任务（processlist 或慢日志）。

任务本身太快看不到效果时，临时在执行路径里插一段 30 秒以上的可控耗时再点取消，观察退出延迟；验证完删除。

交付前至少跑：`go build ./...` 与改动包的 `go test`。

## 参考

- `references/job-runner.go.txt`——完整 `JobRunner` 源码。
- `references/repo-contract.go.txt`——`JobRunner` 与 Run 接入依赖的 `Repo` 接口、记录字段与「已结束」常量。
- `references/export-apis.md`——ListExport、ListExportTypes、CancelExport 的请求参数、响应字段、错误码与实现映射。
- `references/runner_test.go.txt`——7 个用例的完整单测，替换类型与常量后可直接用。
- `references/integration-points.md`——接入点、数据层、三个任务接口的实现片段与适配说明。
- 参考实现（外部事实来源，可按下面的提交在仓库里核对）：`lz-gds-cms-job` `feature/HGDS-1079`（`4d72e05`，10 个导出任务）与 `lz-gds-cms` `feature/HGDS-1079`（`3a2ed0d4`，3 个导出任务 + 取消/列表接口）。`JobRunner` 在两者 `internal/job/common/`，技能收录的是 `lz-gds-cms-job` 版（用 `enum.CmsFileTaskDone`）；`lz-gds-cms` 的同名文件仍用本地 `CmsFileStatusDone = 3`，取值相同，迁移时收敛到一处。Repo 实现分别在 `lz-gds-cms-job` 的 `internal/data/common/` 与 `lz-gds-cms` 的 `internal/job/data/common/`；取消与列表接口在 `lz-gds-cms` 的 `internal/biz/file/`、`internal/data/file/`。
