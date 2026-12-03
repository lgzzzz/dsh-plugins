/**
 * `src/gate.ts` 的行为测试：按「本页第一次见到」的时刻滤掉还在跑、没跑满门槛的行。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { gateSnapshot } from '../src/gate.ts'
import { check, checkTrue, finish } from './helpers.mjs'

const HOLD = 3_000
const NOW = 5_000_000

const running = id => ({ id, status: 'running' })
const stopping = id => ({ id, status: 'stopping' })
const completed = id => ({ id, status: 'completed' })
const snapshotOf = rows => ({ rows, observed: {} })

// 1. 第一次见到、还在跑：不进快照，并给出到期时刻
{
  const seen = new Map()
  const result = gateSnapshot(snapshotOf({ s1: [running('a')] }), seen, NOW, HOLD)
  check('运行中、第一次见到：不出现在快照里', result.snapshot.rows.s1, undefined)
  check('运行中、第一次见到：记下首次见到时刻', seen.get('a'), NOW)
  check('运行中、第一次见到：到期时刻是 now + 门槛', result.nextDeadline, NOW + HOLD)
}

// 2. 已满门槛：放行，且快照身份不变（同一个上游对象）
{
  const original = snapshotOf({ s1: [running('a')] })
  const seen = new Map([['a', NOW - HOLD]])
  const result = gateSnapshot(original, seen, NOW, HOLD)
  checkTrue('已满门槛：直接返回上游快照对象', result.snapshot === original)
  check('已满门槛：不留下到期待办', result.nextDeadline, undefined)
}

// 3. 「正在停止」与「运行中」同待遇
{
  const seen = new Map()
  const result = gateSnapshot(snapshotOf({ s1: [stopping('a')] }), seen, NOW, HOLD)
  check('正在停止：同样被门住', result.snapshot.rows.s1, undefined)
}

// 4. 已结束的行立即放行，并且清掉它的计时
{
  const original = snapshotOf({ s1: [completed('a')] })
  const seen = new Map([['a', NOW]])
  const result = gateSnapshot(original, seen, NOW, HOLD)
  checkTrue('已结束：直接返回上游快照对象', result.snapshot === original)
  check('已结束：清掉首次见到记录', seen.has('a'), false)
}

// 5. 空快照：原样返回
{
  const original = snapshotOf({})
  const result = gateSnapshot(original, new Map(), NOW, HOLD)
  checkTrue('空快照：原样返回', result.snapshot === original)
}

// 6. 多会话：门住的会话键整组消失，放行的会话原样保留
{
  const settle = [completed('b')]
  const original = snapshotOf({ s1: [running('a')], s2: settle })
  const result = gateSnapshot(original, new Map(), NOW, HOLD)
  check('多会话：整组被门住的会话不出现这个键', Object.keys(result.snapshot.rows), ['s2'])
  checkTrue('多会话：放行的会话保留原数组', result.snapshot.rows.s2 === settle)
}

// 7. 行消失后清掉它的记录
{
  const seen = new Map([['gone', NOW - HOLD]])
  gateSnapshot(snapshotOf({ s1: [completed('a')] }), seen, NOW, HOLD)
  check('行消失：清掉首次见到记录', seen.has('gone'), false)
}

// 8. 同一会话里一行够龄、一行年轻：只剔除年轻的那一行，顺序不变
{
  const seen = new Map([['old', NOW - HOLD]])
  const result = gateSnapshot(
    snapshotOf({ s1: [completed('done'), running('old'), running('young')] }),
    seen,
    NOW,
    HOLD,
  )
  check('混合：只留下够龄与已结束的行', result.snapshot.rows.s1.map(row => row.id), ['done', 'old'])
  check('混合：到期时刻指向年轻的那一行', result.nextDeadline, NOW + HOLD)
}

// 9. 多行待到期：取最早的那个时刻
{
  const seen = new Map([['late', NOW - 500], ['early', NOW - 2_500]])
  const result = gateSnapshot(
    snapshotOf({ s1: [running('late'), running('early')] }),
    seen,
    NOW,
    HOLD,
  )
  check('多行待到期：取最早', result.nextDeadline, NOW + 500)
}

finish()
