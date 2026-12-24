/**
 * `src/facts.ts` 的行为测试：三条会话事件 join 出「前台 / 后台 / 待定」。
 * 事件的形状照真实会话日志取（`tool/call` 的 `arguments` 是 JSON 串）。
 */
import { JobFacts } from '../src/facts.ts'
import { check, finish } from './helpers.mjs'

const call = (callId, name, args = {}) => ({
  type: 'tool/call',
  data: { callId, name, arguments: JSON.stringify(args) },
})

const registered = (jobId, callId, extra = {}) => ({
  type: 'job/registered',
  data: {
    jobId,
    kind: 'bash',
    label: 'ls -la',
    startedAt: 1_000,
    toolCall: { callId, rootCallId: callId },
    ...extra,
  },
})

const settled = (jobId, callId, extra = {}) => ({
  type: 'job/settled',
  data: {
    jobId,
    kind: 'bash',
    label: 'ls -la',
    startedAt: 1_000,
    toolCall: { callId, rootCallId: callId },
    finishedAt: 1_100,
    status: 'completed',
    detail: 'exit code: 0',
    ...extra,
  },
})

const result = callId => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId } } })

// 1. bash 前台调用：前台
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash'))
  facts.accept(registered('j1', 'c1'))
  check('bash 前台调用 → 前台', facts.classify('j1'), 'foreground')
  check('登记字段被记下来', facts.job('j1')?.label, 'ls -la')
}

// 2. 显式后台调用：后台
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash', { run_in_background: true }))
  facts.accept(registered('j1', 'c1'))
  check('run_in_background: true → 后台', facts.classify('j1'), 'background')
}

// 3. pwsh 与 bash 同待遇
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'pwsh'))
  facts.accept(registered('j1', 'c1', { kind: 'pwsh' }))
  check('pwsh 前台调用 → 前台', facts.classify('j1'), 'foreground')
}

// 4. 其它工具的 job（workflow / terminal）没有前台语义 → 后台
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'workflow', { meta: { name: 'wf' } }))
  facts.accept(registered('j1', 'c1', { kind: 'workflow', label: 'wf' }))
  check('workflow 的 job → 后台', facts.classify('j1'), 'background')

  const terminal = new JobFacts()
  terminal.accept(call('c2', 'terminal_send', { run_in_background: true }))
  terminal.accept(registered('j2', 'c2', { kind: 'pty-send' }))
  check('terminal 的后台 job → 后台', terminal.classify('j2'), 'background')
}

// 5. 只有登记、没有调用：待定
{
  const facts = new JobFacts()
  facts.accept(registered('j1', 'c1'))
  check('调用不在窗口里 → 待定', facts.classify('j1'), 'pending')
  check('完全没有登记 → 待定', facts.classify('unknown'), 'pending')
}

// 6. 调用事件晚到也能补上判定
{
  const facts = new JobFacts()
  facts.accept(registered('j1', 'c1'))
  check('补之前是待定', facts.classify('j1'), 'pending')
  facts.accept(call('c1', 'bash'))
  check('调用补上 → 前台', facts.classify('j1'), 'foreground')
}

// 7. 终态事实：真实状态、退出码与结束时刻
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash'))
  facts.accept(settled('j1', 'c1', { status: 'killed', detail: 'signal: SIGTERM', exitCode: 143 }))
  check('终态被记下来', facts.job('j1')?.settled?.status, 'killed')
  check('退出码被记下来', facts.job('j1')?.settled?.exitCode, 143)
  check('结束时刻被记下来', facts.job('j1')?.settled?.finishedAt, 1_100)
  check('只有终态事件也算登记过', facts.classify('j1'), 'foreground')
}

// 8. 超时转后台：调用先返回、任务还没结束 → 后台
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash'))
  facts.accept(registered('j1', 'c1'))
  facts.accept(result('c1'))
  check('调用返回而任务还在跑 → 后台', facts.classify('j1'), 'background')
}

// 9. 正常前台：先 settle 再返回，不算转后台
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash'))
  facts.accept(registered('j1', 'c1'))
  facts.accept(settled('j1', 'c1'))
  facts.accept(result('c1'))
  check('先结束后返回 → 仍是前台', facts.classify('j1'), 'foreground')
}

// 10. 畸形事件被忽略，不抛
{
  const facts = new JobFacts()
  check('没有 data 的事件被忽略', facts.accept({ type: 'job/registered' }), false)
  check('未知事件被忽略', facts.accept({ type: 'assistant/message', data: {} }), false)
  check('参数不是 JSON 串 → 按前台处理', (() => {
    facts.accept({ type: 'tool/call', data: { callId: 'c9', name: 'bash', arguments: 'not json' } })
    facts.accept(registered('j9', 'c9'))
    return facts.classify('j9')
  })(), 'foreground')
}

// 11. 重建：reset 之后一切待定
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash'))
  facts.accept(registered('j1', 'c1'))
  facts.reset()
  check('reset 后待定', facts.classify('j1'), 'pending')
}

// 12. 版本号随变化增长
{
  const facts = new JobFacts()
  const before = facts.revision()
  facts.accept(call('c1', 'bash'))
  check('版本号增加', facts.revision() > before, true)
}

// 13. list() 交出全部已登记事实：roster 里没有 attached 行时前台栏靠它合成
{
  const facts = new JobFacts()
  facts.accept(call('c1', 'bash'))
  facts.accept(registered('j1', 'c1'))
  facts.accept(call('c2', 'bash', { run_in_background: true }))
  facts.accept(registered('bg', 'c2'))
  check('list() 交出全部登记', facts.list().map(job => job.id), ['j1', 'bg'])
  check('list() 里的终态来自 job/settled', (() => {
    facts.accept(settled('j1', 'c1'))
    return facts.list().find(job => job.id === 'j1')?.settled?.status
  })(), 'completed')
}

finish()
