/**
 * 装配：装上就包住 `sessions.create`、超时后下一次调用重新发请求、停用后还原。
 */
import { SessionCreateTimeoutError } from '../src/timeout.ts'
import { check, checkTrue, fakeSessions, finish, harness } from './helpers.mjs'

console.log('--- I① 装上：包住 create，健康调用透传 ---')
{
  const { sessions } = harness()
  const result = sessions.create({ workspaceId: 'w1' })
  checkTrue('返回 Promise', result instanceof Promise)
  sessions.pending[0].resolve('session-1')
  check('结果透传', await result, 'session-1')
  check('包住的调用计数', sessions.created.length, 1)
}

console.log('--- I② 超时：本次 create 失败；下一次是全新请求 ---')
{
  const { sessions } = harness()
  const first = sessions.create({ workspaceId: 'w1' })
  let caught
  try {
    await first
  } catch (error) {
    caught = error
  }
  checkTrue('第一次以超时失败', caught instanceof SessionCreateTimeoutError)
  check('提示文案带秒数', caught.message.includes('0.02'), true)
  const second = sessions.create({ workspaceId: 'w1' })
  check('第二次确实发了新请求', sessions.created.length, 2)
  sessions.pending[1].resolve('session-2')
  check('第二次正常返回', await second, 'session-2')
}

console.log('--- I③ 停用：还原成原型（或原有）入口 ---')
{
  const sessions = fakeSessions()
  const original = sessions.create
  const { ctx } = harness({ sessions })
  checkTrue('安装后换了一层', sessions.create !== original)
  ctx.disposeAll()
  checkTrue('卸下后回到原入口', sessions.create === original)
}

console.log('--- I④ sessions 的 create 不成形：不装、不崩、只留一条告警 ---')
{
  const { sessions, warnings } = harness({ sessions: {} })
  checkTrue('没有 create 可包', typeof sessions.create !== 'function')
  checkTrue('留下告警', warnings.some(line => line.includes('sessions.create')))
}

finish()
