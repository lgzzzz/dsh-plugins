/**
 * 本插件读到的那部分上游结构面。
 *
 * 写成最小接口而不是引用上游包的类型：插件只读这几个字段，测试替身也只需实现它们；上游漂移由
 * contract.json 兜住（与 `dsh-changes-card-presentation` 的 `ClientModulesFace` 同一做法）。
 */

/** roster 里的一行（`JobView` 的子集；attached 前台行按同样形状从会话事件合成）。 */
export interface JobRowView {
  /** registry 分配的行 id；同一份 roster 里唯一。 */
  readonly id: unknown
  /** `running` / `stopping` / `completed` / `killed` / `failed`。 */
  readonly status: string
  /** 生产者种类（`bash` / `pwsh` / `workflow` / `pty-send`…）。 */
  readonly kind?: string
  /** 一行命令或任务名。 */
  readonly label?: string
  /** 登记时刻（宿主时钟，毫秒）。 */
  readonly startedAt?: number
  /** 结束时刻（宿主时钟，毫秒）；还在跑时缺席。 */
  readonly finishedAt?: number
  /** 终态原因（`exit code: 0`…）。 */
  readonly detail?: string
  /** 进程退出码。 */
  readonly exitCode?: number
  /** 输出环的坐标：`total` 为 0 时这一行没有可展开的输出。 */
  readonly output?: { readonly total: number; readonly earliest: number }
}

/** 按会话分组的 roster 快照。 */
export interface RosterSnapshot {
  /** 每个被观察会话可见的行；没有可见行的会话不出现这个键。 */
  readonly rows: Readonly<Record<string, readonly JobRowView[]>>
  /** 每个被观察任务的实时输出视图；本插件原样透传，只有前台输出面板读它。 */
  readonly observed: Readonly<Record<string, JobOutputView>>
}

/** 一条被观察任务的实时输出视图（`JobsSnapshot.observed` 的子集）。 */
export interface JobOutputView {
  /** 已累积的输出尾部；超出渲染上限时前面的字节被丢掉。 */
  readonly text: string
  /** 这段输出之前有字节被丢弃（驱逐 / 续传缺口 / 渲染上限）。 */
  readonly gapBefore: boolean
  /** 观测流仍然开着、任务也还没 settle。 */
  readonly streaming: boolean
  /** 观测流异常结束时的原因。 */
  readonly error?: string
}

/** 上游 client jobs 服务暴露给活动行的快照源（`useSyncExternalStore` 的契约面）。 */
export interface JobsSourceFace<S extends RosterSnapshot = RosterSnapshot> {
  getSnapshot(): S
  subscribe(listener: () => void): () => void
}
