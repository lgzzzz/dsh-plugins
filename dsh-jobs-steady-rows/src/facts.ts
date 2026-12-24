/**
 * 「这条任务是前台还是后台」的判定，完全靠事件窗口里的持久会话事件 join：`tool/call` 给出调用名与
 * `run_in_background`，`job/registered` 把 `jobId` 接回创建它的调用，`job/settled` 给出真实终态；
 * 「超时转后台」另用 `tool/result`。字段级依据见 docs/dsh-jobs-steady-rows.md「为什么能分开」。
 *
 * 判定规则：
 * - 只有 `bash` / `pwsh` 会在前台调用时登记 job 并在 settle 后把记录删掉；
 * - `workflow` / `terminal` 的 job 只在 `run_in_background: true` 时才登记；
 * - 于是：`name ∈ {bash, pwsh}` 且 `run_in_background !== true` → 前台，其余 → 后台；
 * - 取不到创建调用（事件窗口之外） → 待定，由上层做兜底；
 * - 调用已经返回而任务还在跑（超时转后台）→ 后台。
 *
 * 纯数据：不碰 DOM、定时器与事件订阅，便于直接单测。
 */

/** 前台任务的工具白名单：只有它们的前台调用会在 settle 后被 `registry.remove`。 */
const FOREGROUND_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh'])

/** 一条任务的三分类：还没法判断时是 `pending`。 */
export type JobClass = 'foreground' | 'background' | 'pending'

/** 真实终态：只在 `job/settled` 里有。 */
export interface SettledFact {
  /** `completed` / `killed` / `failed`。 */
  readonly status: string
  /** 结束时刻（宿主时钟，毫秒）。 */
  readonly finishedAt: number
  /** 终态原因（`exit code: 0`…）。 */
  readonly detail?: string
  /** 进程退出码。 */
  readonly exitCode?: number
}

/** 一条任务的事实（登记字段 + 终态 + 转后台标记）。 */
export interface JobFact {
  /** registry 分配的行 id。 */
  readonly id: string
  /** 创建它的工具调用 id。 */
  readonly callId?: string
  /** 生产者种类（`bash` / `pwsh` / `workflow` / `pty-send`…）。 */
  readonly kind?: string
  /** 一行命令或任务名。 */
  readonly label?: string
  /** 登记时刻（宿主时钟，毫秒）。 */
  readonly startedAt?: number
  /** 真实终态；还在跑时缺席。 */
  readonly settled?: SettledFact
  /** 调用已返回而任务还在跑（超时转后台）：此后按后台处理。 */
  readonly promoted?: true
}

/** 一条工具调用的参数事实。 */
interface CallFact {
  readonly name: string
  readonly background: boolean
}

/** 一条会话事件的最外面两层（只读这两层，`data` 按事件类型再收窄）。 */
export interface FactEvent {
  readonly type?: string
  readonly data?: unknown
}

/** 记录字段的宽松读取：认不出就返回 undefined，不抛。 */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 数字字段的宽松读取。 */
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 从工具参数串里读 `run_in_background`。
 * @param value - `tool/call` 事件里的 `arguments`（JSON 串）。
 * @returns 是否显式要求后台执行；解析失败按 false 处理。
 */
function runInBackground(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null
      && (parsed as { run_in_background?: unknown }).run_in_background === true
  } catch {
    return false
  }
}

/**
 * 把事件数据里的终态取出来。
 * @param data - `job/settled` 的 `data`。
 * @returns 终态事实；缺 `status` / `finishedAt` 时返回 undefined。
 */
function settledOf(data: Record<string, unknown>): SettledFact | undefined {
  const status = text(data.status)
  const finishedAt = number(data.finishedAt)
  if (status === undefined || finishedAt === undefined) return undefined
  const detail = text(data.detail)
  const exitCode = number(data.exitCode)
  return {
    status,
    finishedAt,
    ...detail !== undefined ? { detail } : {},
    ...exitCode !== undefined ? { exitCode } : {},
  }
}

/** 一条任务的可变记录。 */
interface MutableJobFact {
  readonly id: string
  callId?: string
  kind?: string
  label?: string
  startedAt?: number
  settled?: SettledFact
  promoted?: true
}

/** 一份会话里的任务事实索引：按事件顺序吃进去，随时回答「这条是前台还是后台」。 */
export class JobFacts {
  private readonly calls = new Map<string, CallFact>()
  private readonly jobs = new Map<string, MutableJobFact>()
  /** 已经返回的调用 id：用于识别「超时转后台」。 */
  private readonly returned = new Set<string>()
  private version = 0

  /**
   * 吃进一条会话事件。
   * @param event - 事件的最外两层。
   * @returns 索引是否发生了变化（供上层决定要不要通知）。
   */
  accept(event: FactEvent): boolean {
    const data = event.data
    if (typeof data !== 'object' || data === null) return false
    const record = data as Record<string, unknown>
    switch (event.type) {
      case 'tool/call': {
        const callId = text(record.callId)
        const name = text(record.name)
        if (callId === undefined || name === undefined) return false
        this.calls.set(callId, { name, background: runInBackground(record.arguments) })
        this.version += 1
        return true
      }
      case 'tool/result': {
        const message = record.message
        const callId = typeof message === 'object' && message !== null
          ? text((message as Record<string, unknown>).toolCallId)
          : undefined
        if (callId === undefined) return false
        this.returned.add(callId)
        return this.markPromoted(callId)
      }
      case 'job/registered':
        return this.record(record, undefined)
      case 'job/settled':
        return this.record(record, settledOf(record))
      default:
        return false
    }
  }

  /**
   * 判定一条任务的前后台。
   * @param jobId - registry 的行 id。
   * @returns 三分类；取不到登记事实时为 `pending`。
   */
  classify(jobId: string): JobClass {
    const job = this.jobs.get(jobId)
    if (job === undefined) return 'pending'
    if (job.promoted === true) return 'background'
    const call = job.callId === undefined ? undefined : this.calls.get(job.callId)
    if (call === undefined) return 'pending'
    if (call.background) return 'background'
    return FOREGROUND_TOOLS.has(call.name) ? 'foreground' : 'background'
  }

  /**
   * 读一条任务的事实。
   * @param jobId - registry 的行 id。
   * @returns 事实；没有登记事件时为 undefined。
   */
  job(jobId: string): JobFact | undefined {
    return this.jobs.get(jobId)
  }

  /**
   * 本会话里已经登记过的全部任务事实。
   *
   * 0.4 起 attached 的前台任务不进 `job.list` roster，前台栏只能靠这些事实合成候选行，
   * 所以这里按登记先后把全部记录交出去（含已有终态、留给上层按状态过滤的行）。
   * @returns 任务事实（只读视图）。
   */
  list(): readonly JobFact[] {
    return [...this.jobs.values()]
  }

  /** 索引版本：任何一次变化都会 +1，供快照缓存判新旧。 */
  revision(): number {
    return this.version
  }

  /** 丢掉全部事实（事件窗口换了内容时重建用）。 */
  reset(): void {
    this.calls.clear()
    this.jobs.clear()
    this.returned.clear()
    this.version += 1
  }

  /** 落一条登记 / 终态事实。 */
  private record(data: Record<string, unknown>, settled: SettledFact | undefined): boolean {
    const id = text(data.jobId)
    if (id === undefined) return false
    let job = this.jobs.get(id)
    if (job === undefined) {
      job = { id }
      this.jobs.set(id, job)
    }
    const toolCall = data.toolCall
    const callId = typeof toolCall === 'object' && toolCall !== null
      ? text((toolCall as Record<string, unknown>).callId)
      : undefined
    if (callId !== undefined) job.callId = callId
    const kind = text(data.kind)
    if (kind !== undefined) job.kind = kind
    const label = text(data.label)
    if (label !== undefined) job.label = label
    const startedAt = number(data.startedAt)
    if (startedAt !== undefined) job.startedAt = startedAt
    if (settled !== undefined) job.settled = settled
    this.version += 1
    return true
  }

  /**
   * 一条调用的结果返回了：还没 settle 的任务就是「超时转后台」。
   * @param callId - 返回的调用 id。
   * @returns 是否有任务的分类因此改变。
   */
  private markPromoted(callId: string): boolean {
    let changed = false
    for (const job of this.jobs.values()) {
      if (job.callId !== callId) continue
      if (job.settled !== undefined || job.promoted === true) continue
      job.promoted = true
      changed = true
    }
    if (changed) this.version += 1
    return changed
  }
}
