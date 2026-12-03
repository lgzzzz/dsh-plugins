/**
 * 「跑过 3 秒才出现」的纯计算：从上游 roster 快照里滤掉刚出现、还在跑的行。
 *
 * 上游的前台命令会先登记成 job（为了超时转后台），完成后再把记录删掉；面板直接镜像 roster，
 * 于是一条几十毫秒到几秒的命令会「闪一下就没」。这里按**本页第一次见到这一行**的时刻计时，
 * 跑不满门槛的行不进快照——面板与标题圆点都读这份快照，一并安静下来。
 *
 * 只门控正在运行（`running` / `stopping`）的行：已结束的行不会闪、也不会消失，必须立即放行，
 * 否则重开页面后已有的已结束行会集体延迟一个门槛。
 *
 * 计时用「本页第一次见到」而不是上游的 `startedAt`：远程访问时浏览器与宿主的时钟可能不一致，
 * 拿宿主时间戳和浏览器当前时间相减没有意义。代价是页面重开时正在跑的行最多晚一个门槛出现。
 */

/** 门控认的上游状态：正在运行、正在停止。 */
const LIVE_STATUS: ReadonlySet<string> = new Set(['running', 'stopping'])

/** roster 快照里本插件读到的那部分行字段（最小结构面，见 contract.json）。 */
export interface RosterRow {
  /** registry 分配的行 id；同一份 roster 里唯一。 */
  readonly id: unknown
  /** 上游状态字面量：`running` / `stopping` / `completed` / `killed` / `failed`。 */
  readonly status: string
}

/** 按会话分组的一份 roster 快照。 */
export interface RosterSnapshot {
  /** 每个被观察会话可见的行；没有可见行的会话不出现这个键。 */
  readonly rows: Readonly<Record<string, readonly RosterRow[]>>
}

/** 一次门控的结果。 */
export interface GateResult<S extends RosterSnapshot> {
  /** 交给订阅者的快照；没有任何行被门住时就是上游那个对象本身（身份不变）。 */
  readonly snapshot: S
  /** 最早一行到达门槛的时刻（epoch ms）；没有等到期的行时为 `undefined`。 */
  readonly nextDeadline: number | undefined
}

/**
 * 过滤一份 roster 快照。
 * @param snapshot - 上游刚推来的整份快照。
 * @param seen - 行 id → 本页第一次见到它的时刻；原地更新，消失的行会被清掉。
 * @param now - 当前时刻（epoch ms）。
 * @param holdMs - 行要跑满多久才允许出现。
 * @returns 过滤后的快照与下一个到期待办。
 */
export function gateSnapshot<S extends RosterSnapshot>(
  snapshot: S,
  seen: Map<string, number>,
  now: number,
  holdMs: number,
): GateResult<S> {
  let nextDeadline: number | undefined
  let gated = false
  const alive = new Set<string>()
  const rows: Record<string, readonly RosterRow[]> = {}

  for (const sessionId of Object.keys(snapshot.rows)) {
    const list = snapshot.rows[sessionId] ?? []
    /** 出现第一行被门住的行之后，这里才接管；undefined 表示这一组原样保留。 */
    let out: RosterRow[] | undefined
    for (let index = 0; index < list.length; index += 1) {
      const row = list[index]
      const key = String(row.id)
      alive.add(key)
      if (!LIVE_STATUS.has(row.status)) {
        // 已结束的行立即放行；同一个 id 不会再变回运行中，顺手清掉计时。
        seen.delete(key)
        out?.push(row)
        continue
      }
      let firstSeen = seen.get(key)
      if (firstSeen === undefined) {
        firstSeen = now
        seen.set(key, firstSeen)
      }
      const readyAt = firstSeen + holdMs
      if (now >= readyAt) {
        out?.push(row)
        continue
      }
      if (out === undefined) out = list.slice(0, index)
      gated = true
      if (nextDeadline === undefined || readyAt < nextDeadline) nextDeadline = readyAt
    }
    if (out === undefined) {
      rows[sessionId] = list
    } else if (out.length > 0) {
      rows[sessionId] = out
    }
  }

  for (const key of seen.keys()) {
    if (!alive.has(key)) seen.delete(key)
  }

  if (!gated) return { snapshot, nextDeadline: undefined }
  return { snapshot: { ...snapshot, rows } as unknown as S, nextDeadline }
}
