/**
 * `src/foreground.ts` 的行为测试：1 秒门槛、露面后一直显示、结束即消失。
 * 时间全部显式传入，不依赖真实时钟。
 */
import { projectForeground } from '../src/foreground.ts'
import { check, finish } from './helpers.mjs'

const SHOW = 1_000

const row = (id, status = 'running', extra = {}) => ({
  id,
  status,
  kind: 'bash',
  label: 'ls -la',
  startedAt: 1_000,
  output: { total: 0, earliest: 0 },
  ...extra,
})

/**
 * 造一次投影。
 * @param {object} options
 * @param {any[]} options.rows roster 候选行
 * @param {Map<string, any>} [options.clocks] 上次时间账
 * @param {Record<string, any>} [options.classes] jobId → 分类（默认前台）
 * @param {number} options.now 当前时刻
 */
const project = ({ rows, clocks = new Map(), classes = {}, now }) => projectForeground({
  rows,
  clocks,
  classOf: (id) => classes[id] ?? 'foreground',
  now,
  showAfterMs: SHOW,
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

// 2. 结束即消失：roster 里那一行转成完成态，下一帧就不显示
{
  const settled = project({
    rows: [row('j1', 'completed', { finishedAt: 2_000 })],
    clocks: shownClocks(),
    now: 2_000,
  })
  check('完成的行立刻不再显示', ids(settled), [])
  check('也不留下时间账', settled.clocks.size, 0)
  check('不需要再等定时器', settled.nextDeadline, undefined)
}

// 3. 不到 1 秒就结束的任务：从不出现，也不留时间账
{
  const atStart = project({ rows: [row('j1')], now: 0 })
  const quick = project({
    rows: [row('j1', 'completed', { finishedAt: 50 })],
    clocks: atStart.clocks,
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

// 5. 已露面的行离开 roster（上游在 settle 后删记录）：直接消失，不合成结束行
{
  const gone = project({ rows: [], clocks: shownClocks(), now: 5_000 })
  check('离开 roster 就不再显示', ids(gone), [])
  check('离开后清掉时间账', gone.clocks.size, 0)
  check('没有待办定时器', gone.nextDeadline, undefined)
}

// 6. 两个前台任务各自计时：晚到的那个还没到门槛
{
  const early = project({ rows: [row('early')], now: 0 })
  const both = project({ rows: [row('early'), row('late')], clocks: early.clocks, now: SHOW })
  check('早到的出现、晚到的还在门槛内', ids(both), ['early'])
  check('下一个到期时刻盯的是晚到的那个', both.nextDeadline, SHOW + SHOW)

  const later = project({ rows: [row('early'), row('late')], clocks: both.clocks, now: SHOW + SHOW })
  check('晚到的满 1 秒后一起显示', ids(later), ['early', 'late'])
}

finish()
