# 接入点与代码片段

片段摘自参考实现（`lz-gds-cms-job` 与 `lz-gds-cms` 的 `feature/HGDS-1079`），变量名保持原样，迁移时按下面的对照表改名。文中路径相对技能目录。`JobRunner`、接口契约、接口文档与单测全文已收在技能目录：`references/job-runner.go.txt`、`references/repo-contract.go.txt`、`references/export-apis.md`、`references/runner_test.go.txt`。

## 目录

0. 适配对照：参考实现与目标仓库的对照表
1. 数据层：DB/Tx、领取、回写、只读状态查询
2. Run 的接入点：Track、置处理中、判取消、脱离 ctx 回写、检查点
3. 取消接口（CancelExport）：业务层与数据层
4. 列表与类型接口（可选）：参数、ListFiles、ListExport、类型表
5. 单测形状

## 0. 适配对照

| 参考实现 | 目标仓库换成 |
| --- | --- |
| `internal/job/common/runner.go` | 目标任务的公共包 |
| `model.TblCmsFile`、`*model.TblCmsFile` | 目标进程内任务记录类型 |
| `enum.CmsFileTaskDone`（= 3） | 目标「已结束」常量；取消接口、复查与回写共用同一个 |
| `mysqlKit.MysqlKit`、`models.Query`、`models.Use` | 目标 DB kit 与查询封装 |
| `xxlKit.Logger`、`*xxl.RunReq` | 目标日志与调度器入参 |
| `schema.ListFileParam`、`exportTypes` 白名单 | 目标列表查询参数与类型白名单 |

## 1. 数据层

### 1.1 绑定 ctx 的会话

```go
type Repo struct {
	mysqlKit *mysqlKit.MysqlKit
	redisCli *redis.Client
	uniNotif *uni_notif.Kit
}

func NewRepo(mysqlKit *mysqlKit.MysqlKit, redisKit *redisKit.RedisKit, uniNotif *uni_notif.Kit) common.Repo {
	return &Repo{
		mysqlKit: mysqlKit,
		redisCli: redisKit.Cli(),
		uniNotif: uniNotif,
	}
}

// DB 返回绑定 ctx 的 gorm 会话：mysqlKit.DbWithCtx 在事务外返回的是不带 ctx 的原始 db，
// 这里补上 ctx，任务取消/超时才能中断 MySQL 查询。
func (r Repo) DB(ctx context.Context) *gorm.DB {
	return r.mysqlKit.DbWithCtx(ctx).WithContext(ctx)
}

// Tx 以绑定 ctx 的会话开启事务：models.Tx 基于全局 db，Begin/Commit 拿不到调用方 ctx，
// 执行器取消时无法中断这些阶段。
func (r Repo) Tx(ctx context.Context, fn func(tx *models.Query) error) error {
	return models.Use(r.DB(ctx)).Transaction(fn)
}
```

构造函数加了 `mysqlKit` 参数后，wire 装配行也要改：`common.NewRepo(mysqlKitMysqlKit, redisKitRedisKit, kit)`。

### 1.2 领取任务：事务内加锁改状态

```go
func (r Repo) GetUnfinished(ctx context.Context, fileType string) (*model.TblCmsFile, error) {
	var file *model.TblCmsFile
	err := r.Tx(ctx, func(tx *models.Query) error {
		t := tx.TblCmsFile

		f, e := t.WithContext(ctx).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where(t.Type.Eq(fileType)).
			Where(t.Status.Eq(1)).
			First()
		if e != nil {
			return e
		}

		file = f

		_, e = t.WithContext(ctx).
			Where(t.Id.Eq(f.Id)).
			UpdateSimple(t.Status.Value(2))

		return e
	})
	// "record not found" 视为没有待处理任务
	...
}
```

### 1.3 回写结果：按记录状态写，且不覆盖取消

```go
// UpdateCmsFile 回写任务状态与结果：status 取 cmsFile.Status（开始执行时置 2-处理中，
// 结束时置 3-处理完成），成功/失败由 is_success 表达，同时写入 message/uri 并刷新更新时间。
// 写处理中时不会覆盖取消接口写入的处理完成，避免已取消的任务被重新置为执行中。
func (r Repo) UpdateCmsFile(ctx context.Context, cmsFile *model.TblCmsFile) error {
	t := models.TblCmsFile

	query := t.WithContext(ctx).Where(t.Id.Eq(cmsFile.Id))
	if cmsFile.Status != enum.CmsFileTaskDone {
		query = query.Where(t.Status.NotIn(enum.CmsFileTaskDone))
	}

	_, err := query.
		Select(t.Status, t.IsSuccess, t.Message, t.Uri, t.UpdatedAt).
		UpdateSimple(
			t.Status.Value(cmsFile.Status),
			t.IsSuccess.Value(cmsFile.IsSuccess),
			t.Message.Value(cmsFile.Message),
			t.Uri.Value(cmsFile.Uri),
			t.UpdatedAt.Value(time.Now()),
		)
	return err
}
```

调用点必须显式设置 `cmsFile.Status`：导出任务开始写 `2`、结束写 `enum.CmsFileTaskDone`；导入任务不接取消，结束时也要置终态。漏掉会写回内存里的旧值（领取时 1、开始执行后 2），任务被再次领取或停在处理中。

### 1.4 只读状态查询（复查用）

```go
// GetCmsFileStatus 查询任务状态，任务不存在时返回 gorm.ErrRecordNotFound。
func (r Repo) GetCmsFileStatus(ctx context.Context, id uint64) (int32, error) {
	t := models.TblCmsFile

	row, err := t.WithContext(ctx).Select(t.Status).Where(t.Id.Eq(id)).First()
	if err != nil {
		return 0, err
	}

	return row.Status, nil
}
```

`Repo` 接口同步加这个方法；完整接口、记录字段与常量契约见 `references/repo-contract.go.txt`：

```go
// GetCmsFileStatus 只查任务状态，记录不存在时返回 gorm.ErrRecordNotFound；
// 运行中任务的复查靠它判断是否已被外部取消。
GetCmsFileStatus(ctx context.Context, id uint64) (int32, error)
```

## 2. Run 的接入点

以分销商账单导出为例（`lz-gds-cms` `internal/job/distributor_bill_export/run.go`）。`Run` 的形状是「领取 → 包装 ctx → 置处理中 → 执行 → 判取消 → 脱离 ctx 回写」：

```go
// ① 领取：事务内 SELECT ... FOR UPDATE 锁住未处理记录，把 status 从 1 改成 2
cmsFile, e := j.commonRepo.GetUnfinished(ctx, "DistributorBillExport")
...
logger.Infof("用户名: %s; 条件: %s", cmsFile.Username, cmsFile.Args)

// ② 包装任务 ctx 并启动状态复查；cleanup 必须 defer 调用，保证 panic 时也能停止复查并释放 ctx
ctx, cleanup := j.runner.Track(ctx, cmsFile)
defer cleanup()

// ③ 任务开始执行，先把状态置为处理中（2）；写库带状态守卫，不会覆盖取消
cmsFile.Status = 2
if e = j.commonRepo.UpdateCmsFile(ctx, cmsFile); e != nil {
	logger.Errorf("更新任务状态为处理中失败: %v", e)
	return e.Error()
}

// ④ 执行期间所有长操作都用这个 ctx
err := j.process(ctx, logger, cmsFile)
if err != nil {
	cmsFile.IsSuccess = false
	cmsFile.Message = err.Error()
	logger.Errorf(err.Error())
} else {
	cmsFile.IsSuccess = true
	cmsFile.Message = "ok"
}

// ⑤ 任务 ctx 已结束：用户取消时保住接口写入的终态；执行器超时也走这里
if j.runner.Canceled(ctx) {
	// 内存结果同步为取消，避免残留 process 返回的取消错误或成功消息
	cmsFile.IsSuccess = false
	cmsFile.Message = "已取消"
	logger.Infof("任务已被取消，跳过结果回写，任务ID: %d", cmsFile.Id)
	return "已取消"
}

// ⑥ 回写与通知必须完成，用 WithoutCancel 隔离执行器取消，避免任务结果丢失
cmsFile.Status = enum.CmsFileTaskDone
if e = j.commonRepo.UpdateCmsFile(context.WithoutCancel(ctx), cmsFile); e != nil {
	logger.Errorf(e.Error())
	return e.Error()
}

if e = j.commonRepo.Notice(context.WithoutCancel(ctx), cmsFile, nil, nil); e != nil {
	logger.Errorf(e.Error())
	return e.Error()
}
```

`job.go` 构造函数里加：

```go
runner: common.NewJobRunner(commonRepo),
```

### 2.1 长操作内的检查点

上传对象存储时 SDK 不接 ctx，在序列化前后各查一次：

```go
func uploadExcel(ctx context.Context, file *excelize.File, filepath string, ossKit *ossKit.OssKit) (string, error) {
	// OSS SDK 不接收 ctx；序列化前后各检查一次执行器 ctx，任务取消/超时时尽快退出
	if err := ctx.Err(); err != nil {
		return "", err
	}

	buffer, err := file.WriteToBuffer()
	if err != nil {
		return "", err
	}

	// 上传前再复查一次，取消后不再上传文件
	if err := ctx.Err(); err != nil {
		return "", err
	}

	if err = ossKit.Upload(filepath, bufio.NewReader(buffer)); err != nil {
		return "", err
	}

	return ossKit.SignURL(filepath, 30*24*3600), nil
}
```

分页拉取在每次查询前检查：

```go
for pageIndex := 1; ; pageIndex++ {
	// 每页查询前检查 ctx，取消后不再继续翻页
	if err := ctx.Err(); err != nil {
		return err
	}

	orders, err := j.repo.ListOrder(ctx, cond, cursorOrderID, pageSize)
	...
}
```

逐行写大表时同样每行（或每 N 行）检查一次：

```go
for _, hotel := range hotelList {
	// 逐行写大表，取消后立即停止
	if err := ctx.Err(); err != nil {
		return err
	}
	...
}
```

数据层方法也要接 ctx：裸 SQL 用 `j.mysqlDb.WithContext(ctx).Raw(...)`，否则取消后仍在等查询返回。

协程池场景：提交前检查 ctx，进入任务后再检查一次，并给共享切片加锁、记录首个错误：

```go
var (
	wg       sync.WaitGroup
	mu       sync.Mutex
	firstErr error
)
setErr := func(err error) {
	if err == nil {
		return
	}
	mu.Lock()
	defer mu.Unlock()
	if firstErr == nil {
		firstErr = err
	}
}

for _, v := range values {
	// 任务取消/超时后不再提交新查询，已提交的由后面的 wg.Wait 收尾
	if err := ctx.Err(); err != nil {
		setErr(err)
		break
	}

	wg.Add(1)
	_ = pool.Submit(func() {
		defer wg.Done()

		// 进入查询前再确认一次，任务已取消则直接返回
		if err := ctx.Err(); err != nil {
			setErr(err)
			return
		}
		...
		mu.Lock()
		cols = append(cols, lineIn)
		mu.Unlock()
	})
}
wg.Wait()

if firstErr != nil {
	return nil, firstErr
}
```

## 3. 取消接口（CancelExport）

接口契约（路径、入参、错误码）见 `references/export-apis.md`。

### 3.1 业务层

```go
func (b *Biz) CancelExport(ctx context.Context, request *filePb.CancelExportRequest) (*emptypb.Empty, error) {
	currentUser := pkg.GetCurrentUser(ctx)

	id, err := strconv.ParseUint(request.GetId(), 10, 64)
	if err != nil || id == 0 {
		return nil, errors.BadRequest("VALIDATOR", "id 无效")
	}

	f, err := b.repo.GetFile(ctx, currentUser.Username, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, errors.NotFound("NotFound", "任务不存在")
		}
		return nil, err
	}

	if !isCancelableTask(f) {
		return nil, errors.Conflict("Conflict", "任务不可取消")
	}

	affected, err := b.repo.CancelUnfinishedFileByID(ctx, currentUser.Username, id)
	if err != nil {
		return nil, err
	}

	if affected == 0 {
		return nil, errors.Conflict("Conflict", "任务不可取消")
	}

	return nil, nil
}

// isCancelableTask 只有未完成（status 不为 3）的导出类型任务可取消；导入任务即使未完成也不可取消
func isCancelableTask(file *model.TblCmsFile) bool {
	if file.Status == enum.CmsFileTaskDone {
		return false
	}

	_, ok := cancelableExportTypeSet[file.Type]

	return ok
}
```

取消白名单复用导出类型表：`cancelableExportTypeSet` 由 `exportTypeValues` 推导，两者都定义在 4.4 节。

### 3.2 数据层

```go
// GetFile 按任务 id 查询用户名下的导表任务，不存在时返回 gorm.ErrRecordNotFound
func (r Repo) GetFile(ctx context.Context, username string, id uint64) (*model.TblCmsFile, error) {
	t := models.TblCmsFile

	return t.WithContext(ctx).
		Where(t.Id.Eq(id)).
		Where(t.Username.Eq(username)).
		First()
}

// CancelUnfinishedFileByID 把用户名下未完成的任务置为已取消（status=3、is_success=false、message=已取消），
// 已完成的任务不更新；返回受影响行数，0 表示没有可取消的任务。
func (r Repo) CancelUnfinishedFileByID(ctx context.Context, username string, id uint64) (int64, error) {
	t := models.TblCmsFile

	info, err := t.WithContext(ctx).
		Where(t.Id.Eq(id)).
		Where(t.Username.Eq(username)).
		Where(t.Status.NotIn(enum.CmsFileTaskDone)).
		UpdateSimple(
			t.Status.Value(enum.CmsFileTaskDone),
			t.IsSuccess.Value(false),
			t.Message.Value("已取消"),
			t.UpdatedAt.Value(time.Now()),
		)
	if err != nil {
		return 0, err
	}

	return info.RowsAffected, nil
}
```

幂等来自 `WHERE status NOT IN (已结束)`：并发双击时只有一个请求 `affected == 1`，另一个拿到 409。接口只写库，运行中的任务由复查协程自己发现。

## 4. 列表与类型接口（可选）

契约（路径、参数、响应字段、错误码）见 `references/export-apis.md`。

### 4.1 查询参数与状态常量

```go
// internal/schema/file.go
// FileTaskExportStatus* 接口返回的任务状态，由 tbl_cms_file.status 与 is_success 映射得到
const (
	FileTaskExportStatusPending    int32 = 1 // 未处理
	FileTaskExportStatusProcessing int32 = 2 // 处理中
	FileTaskExportStatusSuccess    int32 = 3 // 处理成功
	FileTaskExportStatusFailed     int32 = 4 // 处理失败
)

// ListFileParam 当前用户异步导表任务列表查询条件
type ListFileParam struct {
	// Username 当前登录用户，只查询该用户创建的任务
	Username string
	// FileType 任务类型精确过滤，空表示不限
	FileType string
	// FileTypes 任务类型白名单，空表示不限；ListExport 只查导出类型，
	// 导入类型（如 MappingImport）不会出现在列表中
	FileTypes []string
	// Status 接口状态过滤：0 不限；1/2 对应表状态未处理/处理中，
	// 3/4 对应已完成且 is_success 为 true/false
	Status int32
	// PageParam 分页参数
	PageParam *PageParam
}
```

`PageParam`（`internal/schema/common.go`）提供 `Offset()` / `Limit()`；页码或每页条数小于 1 时返回 -1，gorm 视为不限制。

### 4.2 数据层：ListFiles

```go
// ListFiles 按条件分页查询用户创建的异步导表任务，按创建时间倒序（同一时间按 id 倒序，保证分页稳定）
func (r Repo) ListFiles(ctx context.Context, param *schema.ListFileParam) ([]*model.TblCmsFile, int64, error) {
	t := models.TblCmsFile

	query := t.WithContext(ctx).Where(t.Username.Eq(param.Username))
	if param.FileType != "" {
		query = query.Where(t.Type.Eq(param.FileType))
	}
	if len(param.FileTypes) > 0 {
		query = query.Where(t.Type.In(param.FileTypes...))
	}
	// 接口状态与表状态不同：表中 status=3 表示已完成，接口再按 is_success 把它拆成成功/失败两种状态
	if param.Status > 0 {
		switch param.Status {
		case schema.FileTaskExportStatusSuccess:
			query = query.Where(t.Status.Eq(enum.CmsFileTaskDone)).Where(t.IsSuccess.Is(true))
		case schema.FileTaskExportStatusFailed:
			query = query.Where(t.Status.Eq(enum.CmsFileTaskDone)).Where(t.IsSuccess.Is(false))
		default:
			query = query.Where(t.Status.Eq(param.Status))
		}
	}

	return query.
		Order(t.CreatedAt.Desc(), t.Id.Desc()).
		FindByPage(param.PageParam.Offset(), param.PageParam.Limit())
}
```

### 4.3 业务层：ListExport

```go
// ListExport 分页查询当前用户创建的导出任务（tbl_cms_file），按创建时间倒序，导入任务不在返回范围内。
// 返回的 status 为 1/2（未处理/处理中）时可调用 CancelExport 取消；响应不下发 cancelable 字段，由前端按 status 判断。
func (b *Biz) ListExport(ctx context.Context, request *filePb.ListExportRequest) (*filePb.ListExportReply, error) {
	currentUser := pkg.GetCurrentUser(ctx)

	pageIndex, pageSize := normalizeListExportPage(request.GetPage(), request.GetPageSize())

	param := &schema.ListFileParam{
		Username:  currentUser.Username,
		FileType:  request.GetType(),
		FileTypes: exportTypeValues,
		Status:    request.GetStatus(),
		PageParam: &schema.PageParam{
			PageIndex: &pageIndex,
			PageSize:  &pageSize,
		},
	}

	rows, count, err := b.repo.ListFiles(ctx, param)
	if err != nil {
		return nil, err
	}

	reply := &filePb.ListExportReply{
		Count: int32(count),
		Rows:  make([]*filePb.ListExportRow, 0, len(rows)),
	}

	for _, row := range rows {
		args, argErr := structpb.NewStruct(row.Args)
		if argErr != nil {
			return nil, argErr
		}

		reply.Rows = append(reply.Rows, &filePb.ListExportRow{
			Id:        strconv.FormatUint(row.Id, 10),
			Type:      row.Type,
			Status:    clientStatus(row.Status, row.IsSuccess),
			Message:   row.Message,
			Uri:       row.Uri,
			Args:      args,
			CreatedAt: row.CreatedAt.Format(time.DateTime),
			UpdatedAt: row.UpdatedAt.Format(time.DateTime),
		})
	}

	return reply, nil
}

// normalizeListExportPage 分页参数兜底：页码小于 1 按 1；每页条数小于 1 用 defaultListExportPageSize，超过 maxListExportPageSize 按上限。
func normalizeListExportPage(page, pageSize int32) (int32, int32) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = defaultListExportPageSize
	}
	if pageSize > maxListExportPageSize {
		pageSize = maxListExportPageSize
	}

	return page, pageSize
}
```

`defaultListExportPageSize = 20`、`maxListExportPageSize = 100`。

### 4.4 导出类型表与 ListExportTypes

```go
// exportType 导出类型及其展示名
type exportType struct {
	// Type 类型值，与 ExportRequest、ExportV3Request 的 type 校验枚举一致
	Type string
	Name string
}

// exportTypes 全部已支持的导出类型，顺序即 ListExportTypes 的返回顺序。
var exportTypes = []exportType{
	{Type: "OrderExport", Name: "订单导出"},
	{Type: "MappingExport", Name: "酒店匹配导出"},
	{Type: "MappingHotelExport", Name: "匹配酒店导表"},
	{Type: "DistributorHotelExport", Name: "分销商酒店导出"},
	{Type: "TreasuryExport", Name: "账单导出"},
	{Type: "TreasuryAllExport", Name: "账单全量导出"},
	{Type: "DistributorHotelPriceExport", Name: "分销酒店价格导出"},
	{Type: "OrderAbnormalRemarkExport", Name: "订单异常备注导出"},
	{Type: "DistributorRoomExport", Name: "分销商房型导出"},
	{Type: "SupplierHotelDistributorExport", Name: "供应商酒店分销导出"},
	{Type: "SupplierActiveHotelExport", Name: "供应商动销酒店导出"},
	{Type: "DistributorBillExport", Name: "分销商账单导出"},
}

// exportTypeValues exportTypes 的类型值，作为只允许导出类型的白名单：
// ListExport 只返回其中的类型，CancelExport 也只允许取消其中的类型。
var exportTypeValues = func() []string {
	fileTypes := make([]string, 0, len(exportTypes))
	for _, t := range exportTypes {
		fileTypes = append(fileTypes, t.Type)
	}
	return fileTypes
}()

var cancelableExportTypeSet = func() map[string]struct{} {
	set := make(map[string]struct{}, len(exportTypeValues))
	for _, fileType := range exportTypeValues {
		set[fileType] = struct{}{}
	}
	return set
}()

// ListExportTypes 返回全部导出类型及其展示名，顺序与 exportTypes 一致；
// 前端可据此渲染筛选，无需硬编码类型表。
func (b *Biz) ListExportTypes(_ context.Context, _ *emptypb.Empty) (*filePb.ListExportTypesReply, error) {
	rows := make([]*filePb.ExportType, 0, len(exportTypes))
	for _, t := range exportTypes {
		rows = append(rows, &filePb.ExportType{Type: t.Type, Name: t.Name})
	}

	return &filePb.ListExportTypesReply{Rows: rows}, nil
}
```

同一份表驱动 `ListExport` 的类型过滤、`CancelExport` 的白名单和 `ListExportTypes` 的返回，只维护一处。

### 4.5 状态映射

表状态 3 表示「已结束」，接口再按 `is_success` 拆成 3 成功 / 4 失败：

```go
func clientStatus(status int32, isSuccess bool) int32 {
	if status != enum.CmsFileTaskDone {
		return status
	}

	if isSuccess {
		return schema.FileTaskExportStatusSuccess // 3
	}

	return schema.FileTaskExportStatusFailed // 4
}
```

状态过滤在 4.2 的 `ListFiles` 里：3/4 要拆成「已完成且 is_success 为真/假」两个条件；排序同时带上 `id`，保证分页稳定。

## 5. 单测形状

假 Repo 只实现复查需要的方法，其余用内嵌接口占位，因此不依赖数据库。复查协程会并发调用 `GetCmsFileStatus`，状态、错误与计数都要加锁。完整假实现与辅助函数见 `references/runner_test.go.txt`。

用 `newJobRunner(repo, 2*time.Millisecond)` 把周期调小。用例清单（7 个）：被置完成即取消（含处理中不误杀）、记录被删即取消、查询出错重试、cleanup 后停止复查、父 ctx 透传、空记录不启动复查、`Canceled` 只看 ctx 状态。完整用例与 `waitCanceled`、`setStatus`、`setErr`、`callCount` 等辅助函数见 `references/runner_test.go.txt`。
