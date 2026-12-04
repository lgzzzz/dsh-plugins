/**
 * `src/foreground.ts` 的行为测试：门槛、停留、终态合成与事件滞后的兜底。
 * 时间全部显式传入，不依赖真实时钟。
 */
import { projectForeground } from '../src/foreground.ts'
import { check, finish } from './helpers.mjs'

const SHOW = 1_000
const KEEP = 1_000

const row = (id, status = 'running', extra = {}) => ({
  id,
  status,
  kind: 'bash',
  label: 'ls -la',
  startedAt: 1_000,
  output: { total: 0, earliest: 0 },
  ...extra,
})

const settledFact = (id, finishedAt, extra = {}) => ({
  id,
  kind: 'bash',
  label: 'ls -la',
  startedAt: 1_000,
  settled: { status: 'completed', finishedAt, detail: 'exit code: 0' },
  ...extra,
})

/**
 * 造一次投影。
 * @param {object} options
 * @param {any[]} options.rows roster 候选行
 * @param {Map<string, any>} [options.clocks] 上次时间账
 * @param {Record<string, any>} [options.classes] jobId → 分类（默认前台）
 * @param {Record<string, any>} [options.jobs] jobId → 事实
 * @param {number} options.now 当前时刻
 */
const project = ({ rows, clocks = new Map(), classes = {}, jobs = {}, now }) => projectForeground({
  rows,
  clocks,
  factOf: (id) => ({
    cls: classes[id] ?? 'foreground',
    job: jobs[id],
  }),
  now,
  showAfterMs: SHOW,
  keepMs: KEEP,
})

const ids = (projection) => projection.rows.map((item) => item.id)

/**
 * 让 j1 走完门槛、已经露过面的时间账：t=0 第一次见到，t=1 秒出现。
 * @param {object} [extra] 出现那一帧的行（换输出坐标等）
 * @returns 时间账
 */
const shownClocks = (extra = {}) => {
  const first = project({ rows: [row('j1', 'running', extra)], now: 0 })
  return project({ rows: [row('j1', 'running', extra)], clocks: first.clocks, now: SHOW }).clocks
}

// 1. 门槛：刚出现不显示，满 1 秒出现
{
  const first = project({ rows: [row('j1')], now: 0 })
  check('t=0 不显示', ids(first), [])
  check('t=0 记下首次见到时刻', first.clocks.get('j1')?.firstSeen, 0)
  check('t=0 给出到期时刻', first.nextDeadline, SHOW)

  const before = project({ rows: [row('j1')], clocks: first.clocks, now: SHOW - 1 })
  check('差 1 毫秒仍不显示', ids(before), [])

  const ready = project({ rows: [row('j1')], clocks: before.clocks, now: SHOW })
  check('满 1 秒出现', ids(ready), ['j1'])
  check('记下首次出现时刻', ready.clocks.get('j1')?.visibleAt, SHOW)
  check('露面后没有再待到期的定时器', ready.nextDeadline, undefined)
}

// 2. 停留：从「首次出现」与「结束」取较晚者再停 1 秒
{
  const settled = { j1: settledFact('j1', 5_000) }
  const atSettle = project({ rows: [], clocks: shownClocks(), jobs: settled, now: 5_000 })
  check('结束时用真实终态合成一行', ids(atSettle), ['j1'])
  check('合成行的状态是真的', atSettle.rows[0]?.status, 'completed')
  check('合成行带真实结束时刻', atSettle.rows[0]?.finishedAt, 5_000)
  check('停留到期时刻 = 结束时刻 + 1 秒', atSettle.nextDeadline, 6_000)

  const justBefore = project({ rows: [], clocks: atSettle.clocks, jobs: settled, now: 5_999 })
  check('到期前还在', ids(justBefore), ['j1'])

  const gone = project({ rows: [], clocks: justBefore.clocks, jobs: settled, now: 6_000 })
  check('到期后消失', ids(gone), [])
  check('消失后清掉时间账', gone.clocks.size, 0)
}

// 3. 不到 1 秒就结束的任务：从不出现
{
  const atStart = project({ rows: [row('j1')], now: 0 })
  const quick = project({
    rows: [],
    clocks: atStart.clocks,
    jobs: { j1: settledFact('j1', 50) },
    now: 60,
  })
  check('短命任务不出现', ids(quick), [])
  check('短命任务不留下时间账', quick.clocks.size, 0)
}

// 4. 后台任务与待定任务不进这一栏
{
  const projection = project({
    rows: [row('bg'), row('pending')],
    classes: { bg: 'background', pending: 'pending' },
    now: 10_000,
  })
  check('后台与待定都不进前台任务', ids(projection), [])
  check('也不给它们留时间账', projection.clocks.size, 0)
}

// 5. 终态事件比移除来得晚：先用最后一帧撑住
{
  const registered = { id: 'j1', kind: 'bash', label: 'ls -la', startedAt: 1_000 }
  const lag = project({ rows: [], clocks: shownClocks(), jobs: { j1: registered }, now: 1_050 })
  check('事件没到时先用最后一帧撑住', ids(lag), ['j1'])
  check('撑到停留期限', lag.nextDeadline, SHOW + KEEP)

  const expired = project({ rows: [], clocks: lag.clocks, jobs: { j1: registered }, now: SHOW + KEEP })
  check('撑不住就放弃，不无限显示', ids(expired), [])
}

// 6. 合成行带上最后一次在线快照的输出坐标（展开着的输出不会在结束时丢掉）
{
  const settled = project({
    rows: [],
    clocks: shownClocks({ output: { total: 2_048, earliest: 0 } }),
    jobs: { j1: settledFact('j1', 2_000, { settled: { status: 'killed', finishedAt: 2_000, exitCode: 143 } }) },
    now: 2_000,
  })
  check('合成行保留输出坐标', settled.rows[0]?.output, { total: 2_048, earliest: 0 })
  check('合成行带上真实退出码', settled.rows[0]?.exitCode, 143)
  check('合成行状态是 killed', settled.rows[0]?.status, 'killed')
}

// 7. 已结束但还在 roster 里的行：按停留期限收尾
{
  const stillListed = project({
    rows: [row('j1', 'completed', { finishedAt: 1_500 })],
    clocks: shownClocks(),
    now: 1_500,
  })
  check('roster 里的结束行照常显示', ids(stillListed), ['j1'])
  check('停留到期时刻 = 结束时刻 + 1 秒', stillListed.nextDeadline, 2_500)
}

// 8. 同一个时间账重复投影：已结束的行第二次不再显示
{
  const once = project({
    rows: [row('j1', 'completed', { finishedAt: 1_200 })],
    clocks: shownClocks(),
    now: 1_200,
  })
  const twice = project({
    rows: [row('j1', 'completed', { finishedAt: 1_200 })],
    clocks: once.clocks,
    now: 2_200,
  })
  check('第一次显示', ids(once), ['j1'])
  check('到期后不再显示', ids(twice), [])
}

finish()
