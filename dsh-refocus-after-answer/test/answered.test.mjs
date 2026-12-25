/**
 * 「哪个会话刚被作答」的纯判定：三种类别都算、换请求不算、新请求不算、
 * 别的插件的浮层不算，以及表本身的畸形形状。
 */
import { ANSWERED_KINDS, answeredSessions } from '../src/answered.ts'
import { check, checkTrue, finish, pendingTable, request } from './helpers.mjs'

console.log('--- A① 三种作答类别：审批 / 提问 / 计划确认 ---')
{
  check('审批从表里消失 → 该会话作答完毕', answeredSessions(
    pendingTable([['s1', request('approval:1', 'approval')]]),
    pendingTable(),
  ), ['s1'])
  check('提问从表里消失 → 该会话作答完毕', answeredSessions(
    pendingTable([['s1', request('question:1', 'question')]]),
    pendingTable(),
  ), ['s1'])
  check('计划确认从表里消失 → 该会话作答完毕', answeredSessions(
    pendingTable([['s1', request('plan:1', 'plan-review')]]),
    pendingTable(),
  ), ['s1'])
  check('三者同帧消失 → 都算（按上一帧顺序）', answeredSessions(
    pendingTable([
      ['s1', request('approval:1', 'approval')],
      ['s2', request('question:2', 'question')],
      ['s3', request('plan:3', 'plan-review')],
    ]),
    pendingTable(),
  ), ['s1', 's2', 's3'])
}

console.log('--- A② 还没作答的三种情形：同一请求还在、换了下一个请求、新冒出来的请求 ---')
{
  check('同一个 key 还在等 → 不算', answeredSessions(
    pendingTable([['s1', request('approval:1', 'approval')]]),
    pendingTable([['s1', request('approval:1', 'approval')]]),
  ), [])
  check('换成同一回合的下一个请求（key 变了）→ 不算（浮层还在）', answeredSessions(
    pendingTable([['s1', request('approval:1', 'approval')]]),
    pendingTable([['s1', request('approval:2', 'approval')]]),
  ), [])
  check('换成另一类请求 → 不算', answeredSessions(
    pendingTable([['s1', request('approval:1', 'approval')]]),
    pendingTable([['s1', request('question:1', 'question')]]),
  ), [])
  check('上一帧没有、这一帧新出现 → 不算（这是刚开始等答）', answeredSessions(
    pendingTable(),
    pendingTable([['s1', request('approval:1', 'approval')]]),
  ), [])
  check('空表到空表 → 什么都不算', answeredSessions(pendingTable(), pendingTable()), [])
}

console.log('--- A③ 只认本插件的三类：别的插件发布的浮层收尾时不抢键盘 ---')
{
  check('未知类别的请求消失 → 不算', answeredSessions(
    pendingTable([['s1', request('forge:1', 'forge')]]),
    pendingTable(),
  ), [])
  check('同一帧里已知类别与未知类别都消失 → 只算已知的', answeredSessions(
    pendingTable([
      ['s1', request('approval:1', 'approval')],
      ['s2', request('forge:1', 'forge')],
    ]),
    pendingTable(),
  ), ['s1'])
  checkTrue('审批在类别白名单里', ANSWERED_KINDS.has('approval'))
  checkTrue('提问在类别白名单里', ANSWERED_KINDS.has('question'))
  checkTrue('计划确认在类别白名单里', ANSWERED_KINDS.has('plan-review'))
  check('类别白名单只有这三项', [...ANSWERED_KINDS], ['approval', 'question', 'plan-review'])
}

console.log('--- A④ 多会话：只算真正消失的那些 ---')
{
  check('一个作答、一个还在等、一个不受影响 → 只给作答的', answeredSessions(
    pendingTable([
      ['s1', request('approval:1', 'approval')],
      ['s2', request('question:2', 'question')],
      ['s3', request('approval:3', 'approval')],
    ]),
    pendingTable([
      ['s2', request('question:2', 'question')],
      ['s3', request('approval:4', 'approval')],
    ]),
  ), ['s1'])
}

finish()
