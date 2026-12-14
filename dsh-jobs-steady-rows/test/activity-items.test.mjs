/**
 * `src/activity-items.ts` 的行为测试：一行 roster 任务长成一个会话面板活动项。
 *
 * 断言的是面板要吃的那几项：id / status / text / time / onStop / action。活动项多一个字段、少一个字段，
 * 面板的画法就会变（没有 time 就不显示时长，没有 onStop 就没有停止键，没有 action 就点不开输出）。
 */
import { activityStatusOf, foregroundItemOf } from '../src/activity-items.ts'
import { check, checkTrue, finish } from './helpers.mjs'

const row = (extra = {}) => ({
  id: 'bash-1',
  status: 'running',
  kind: 'bash',
  label: 'pnpm build',
  startedAt: 1_700_000_000_000,
  output: { total: 0, earliest: 0 },
  ...extra,
})

const kill = async () => true

// 1. 运行中的行：命令文本、登记时刻、停止入口都在
{
  const item = foregroundItemOf(row(), { killJob: kill })
  check('id 取任务 id', item.id, 'bash-1')
  check('运行中的行是 running', item.status, 'running')
  check('行上的字是命令', item.text, 'pnpm build')
  check('时间取登记时刻', item.time, 1_700_000_000_000)
  check('运行中的行给停止入口', typeof item.onStop, 'function')
  check('运行中的行可以点开输出', item.action, { kind: 'expand' })
}

// 2. 停不下来的行没有停止入口
{
  const item = foregroundItemOf(row({ status: 'stopping' }), { killJob: kill })
  check('正在停止仍算运行中', item.status, 'running')
  checkTrue('正在停止不再给停止入口', item.onStop === undefined)
  check('正在停止仍可点开输出', item.action, { kind: 'expand' })
}

// 3. 没有命令文本时退回种类，再退回 id
{
  check('没有 label 退回 kind', foregroundItemOf(row({ label: undefined }), { killJob: kill }).text, 'bash')
  check(
    'label 与 kind 都没有时退回 id',
    foregroundItemOf(row({ label: undefined, kind: undefined }), { killJob: kill }).text,
    'bash-1',
  )
}

// 4. 没有登记时刻就不给 time（面板会自己补一个观察时刻）
{
  const item = foregroundItemOf(row({ startedAt: undefined }), { killJob: kill })
  checkTrue('没有 startedAt 时 time 缺席', item.time === undefined)
}

// 5. 各种任务状态到活动项状态的映射
{
  check('running', activityStatusOf('running'), 'running')
  check('stopping', activityStatusOf('stopping'), 'running')
  check('completed', activityStatusOf('completed'), 'done')
  check('killed', activityStatusOf('killed'), 'canceled')
  check('failed', activityStatusOf('failed'), 'failed')
  check('未知状态按 inactive', activityStatusOf('whatever'), 'inactive')
}

// 6. 停止入口把任务 id 交回给调用方
{
  const asked = []
  const item = foregroundItemOf(row(), { killJob: async (jobId) => { asked.push(jobId); return true } })
  check('停下来了', await item.onStop(), true)
  check('交回的就是这一行的 id', asked, ['bash-1'])
}

finish()
