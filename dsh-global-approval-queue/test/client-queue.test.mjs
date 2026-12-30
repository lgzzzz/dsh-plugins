/**
 * 统一全局等待队列的纯逻辑：候选合并、到队顺序、作答去重、原因与请求者标签、命令提取。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMPTY_QUEUE_ORDER,
  HIDDEN_APPROVAL_ARGUMENT_KEYS,
  MAX_APPROVAL_ARGUMENT_CHARS,
  approvalArguments,
  approvalCommandFromEntries,
  approvalFallbackToolCallFromEntries,
  approvalIntentAnswer,
  approvalIntentQuestionItem,
  approvalQueueKey,
  approvalReasonText,
  approvalRequester,
  approvalToolCallFromEntries,
  collectAllApprovals,
  collectApprovals,
  collectQueue,
  commandOfToolCall,
  createApprovalAnswerGate,
  isApprovalIntentQuestion,
  isExecutionHostTool,
  orderQueue,
  remoteHostOf,
  sourceWorkspaceOf,
  sudoQueueKey,
  watchApprovalToolCall,
} from '../src/client/queue.ts'

/** 一张最简 sudo 提示。 */
const prompt = (overrides = {}) => ({
  id: 'p1',
  kind: 'password',
  description: '查看目录',
  command: 'id',
  cwd: '/tmp',
  hostLabel: null,
  user: 'lz',
  attempt: 1,
  maxAttempts: 3,
  lastError: null,
  reason: null,
  createdAt: 1000,
  remainingMs: 5000,
  requester: null,
  ...overrides,
})

/** 一条最简审批（PendingApproval 的结构子集）。 */
const approval = (overrides = {}) => ({
  kind: 'approval',
  key: 'approval:1',
  sessionId: 's1',
  toolName: 'bash',
  callId: 'call-1',
  reason: '查看目录',
  displayReason: undefined,
  answerable: true,
  answer: async () => {},
  ...overrides,
})

/** 一条会话摘要（SessionSummary 的结构子集）。 */
const summary = (id, overrides = {}) => ({
  id,
  displayTitle: id,
  running: false,
  retainedBy: {},
  blank: false,
  updatedAt: 0,
  ...overrides,
})

/** 会话列表快照（SessionListState 的结构子集）。 */
const sessionList = (byId = {}, projectionsBySession = {}) => ({
  ids: Object.keys(byId),
  byId,
  phase: 'ready',
  projectionsBySession,
})

test('collectApprovals 保留工具审批与 approval-intent question，忽略普通 question / plan-review', () => {
  const a = approval({ sessionId: 's1', key: 'approval:1' })
  const questionApproval = {
    kind: 'question',
    key: 'question:approval:1',
    sessionId: 's2',
    questions: [{
      id: 'cua-app-access',
      question: '允许智能体自动操作此应用吗？',
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
    }],
  }
  const values = [
    { kind: 'question', key: 'q1', sessionId: 's1' },
    a,
    questionApproval,
    { kind: 'plan-review', key: 'pr1', sessionId: 's2' },
    { kind: 'question', key: 'q2', sessionId: 's2', questions: [{ id: 'q', question: '?', intent: { kind: 'plan-review' } }] },
    { kind: 'question', key: 'q3', sessionId: 's2', questions: [] },
  ]
  assert.deepEqual(collectApprovals(values), [a, questionApproval])
  const map = new Map([['s1', a], ['s2', { kind: 'question' }]])
  assert.deepEqual(collectApprovals(map.values()), [a])
  assert.deepEqual(collectApprovals([]), [])
  assert.equal(isApprovalIntentQuestion(questionApproval), true)
  assert.equal(isApprovalIntentQuestion({ kind: 'question', questions: [] }), false)
  assert.equal(approvalIntentQuestionItem(questionApproval).id, 'cua-app-access')
})

test('collectAllApprovals 补齐被同会话更高优先级 question 遮住的 approval 并去重', () => {
  const hidden = approval({ sessionId: 's1', key: 'approval:1' })
  const question = {
    kind: 'question',
    key: 'question:approval:1',
    sessionId: 's1',
    questions: [{ id: 'cua-app-access', question: '?', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }],
  }
  const plan = { kind: 'question', key: 'plan:1', sessionId: 's1', questions: [{ intent: { kind: 'plan-review' } }] }
  const selected = new Map([['s1', question]])
  const domains = [{ valuesSnapshot: () => [question, hidden, plan] }]
  assert.deepEqual(collectAllApprovals(selected.values(), domains), [question, hidden])
  assert.deepEqual(collectAllApprovals(selected.values(), undefined), [question])
  assert.deepEqual(collectAllApprovals([], [{ valuesSnapshot() { throw new Error('bad shape') } }]), [])
})

test('approvalIntentAnswer 写回原始标签，并支持 remember 持久标签', () => {
  const item = {
    id: 'cua-app-access',
    question: '?',
    intent: {
      kind: 'approval', approve: 'Allow for this session', reject: 'Deny',
      remember: { approve: 'Always allow', reject: 'Always deny' },
    },
  }
  assert.deepEqual(approvalIntentAnswer(item, 'allow', false), { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.deepEqual(approvalIntentAnswer(item, 'reject', false), { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.deepEqual(approvalIntentAnswer(item, 'allow', true), { answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] })
  assert.deepEqual(approvalIntentAnswer(item, 'reject', true), { answers: [{ id: 'cua-app-access', selected: ['Always deny'] }] })
  const noRemember = { ...item, intent: { kind: 'approval', approve: 'Go', reject: 'Stop' } }
  assert.deepEqual(approvalIntentAnswer(noRemember, 'allow', true), { answers: [{ id: 'cua-app-access', selected: ['Go'] }] })
  assert.equal(approvalIntentAnswer({ id: 'x', question: '?', intent: { kind: 'plan-review' } }, 'allow', false), null)
})

test('collectQueue 合并 sudo 与跨会话审批，键稳定且去重', () => {
  const p1 = prompt()
  const p2 = prompt({ id: 'p2' })
  const a = approval({ sessionId: 's1', key: 'approval:1' })
  const b = approval({ sessionId: 's2', key: 'approval:2', toolName: 'terminal_send' })
  const c = approval({ sessionId: 's3', key: 'approval:1' })
  const items = collectQueue([p1, p2], [a, b, c])
  assert.deepEqual(items.map(item => item.key).sort(), [
    approvalQueueKey('s1', 'approval:1'),
    approvalQueueKey('s2', 'approval:2'),
    approvalQueueKey('s3', 'approval:1'),
    sudoQueueKey('p1'),
    sudoQueueKey('p2'),
  ].sort())

  const sudoItem = items.find(item => item.key === sudoQueueKey('p1'))
  assert.equal(sudoItem.source, 'sudo')
  assert.equal(sudoItem.prompt, p1)
  const approvalItem = items.find(item => item.key === approvalQueueKey('s2', 'approval:2'))
  assert.equal(approvalItem.source, 'approval')
  assert.equal(approvalItem.approval, b)

  // 同一键只保留一份（避免同一次快照重复计数）。
  assert.equal(collectQueue([p1, p1], [a, a]).length, 2)
  assert.deepEqual(collectQueue([], []), [])
})

test('orderQueue 同一批新候选按到队时间排序并给出队首；没有候选时队首为 null', () => {
  const older = prompt({ id: 'older', createdAt: 1000 })
  const newer = prompt({ id: 'newer', createdAt: 2000 })
  const a = approval({ sessionId: 's1', key: 'approval:1' })
  const first = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([newer, older], [a]), 1500)
  assert.deepEqual(first.items.map(item => item.key), [
    sudoQueueKey('older'),
    approvalQueueKey('s1', 'approval:1'),
    sudoQueueKey('newer'),
  ])
  assert.equal(first.head.key, sudoQueueKey('older'))

  const none = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([], []), 1500)
  assert.equal(none.head, null)
  assert.deepEqual(none.items, [])
  assert.equal(none.state, EMPTY_QUEUE_ORDER)
})

test('orderQueue 保持审批首次出现的顺序；队首被别处答掉后自动前进', () => {
  const a1 = approval({ sessionId: 's1', key: 'approval:1' })
  const a2 = approval({ sessionId: 's2', key: 'approval:2' })
  const step1 = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([], [a1]), 100)
  const step2 = orderQueue(step1.state, collectQueue([], [a1, a2]), 200)
  assert.deepEqual(step2.items.map(item => item.approval.key), ['approval:1', 'approval:2'])
  assert.equal(step2.head.approval.key, 'approval:1')

  // a1 在别处被答掉：pendingInteractions 里消失 → 队列只剩 a2，队首换成 a2。
  const step3 = orderQueue(step2.state, collectQueue([], [a2]), 300)
  assert.equal(step3.head.approval.key, 'approval:2')
  assert.equal(step3.items.length, 1)

  // 短暂消失后又出现（例如被更高优先级交互遮住）：仍保留原来的到队位置。
  const a3 = approval({ sessionId: 's3', key: 'approval:3' })
  const step4 = orderQueue(step3.state, collectQueue([], [a1, a2, a3]), 400)
  assert.deepEqual(step4.items.map(item => item.approval.key), [
    'approval:1',
    'approval:2',
    'approval:3',
  ])
})

test('orderQueue 同一批、同一时间用队列键做确定性 tie-break', () => {
  const a = approval({ sessionId: 's1', key: 'approval:1' })
  const b = approval({ sessionId: 's2', key: 'approval:1' })
  const forward = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([], [a, b]), 500)
  const backward = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([], [b, a]), 500)
  assert.deepEqual(forward.items.map(item => item.key), [
    approvalQueueKey('s1', 'approval:1'),
    approvalQueueKey('s2', 'approval:1'),
  ])
  assert.deepEqual(backward.items.map(item => item.key), forward.items.map(item => item.key))

  // 同一 createdAt 的两条 sudo 也按 id 确定性排序。
  const p1 = prompt({ id: 'b', createdAt: 10 })
  const p2 = prompt({ id: 'a', createdAt: 10 })
  const sorted = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([p1, p2], []), 1000)
  assert.deepEqual(sorted.items.map(item => item.key), [sudoQueueKey('a'), sudoQueueKey('b')])
})

test('orderQueue 新候选排到队尾不抢占当前队首；同一批的 sudo 仍按 createdAt 排序', () => {
  const a1 = approval({ sessionId: 's1', key: 'approval:1' })
  const a2 = approval({ sessionId: 's2', key: 'approval:2' })
  let state = orderQueue(EMPTY_QUEUE_ORDER, collectQueue([], [a1]), 100).state
  state = orderQueue(state, collectQueue([], [a1, a2]), 200).state
  // 即使新发现的 sudo 有更早的 createdAt，也排到已经看到的审批之后。
  const early = prompt({ id: 'early', createdAt: 150 })
  const out = orderQueue(state, collectQueue([early], [a1, a2]), 300)
  assert.deepEqual(out.items.map(item => item.key), [
    approvalQueueKey('s1', 'approval:1'),
    approvalQueueKey('s2', 'approval:2'),
    sudoQueueKey('early'),
  ])
  // 同一批新到的 sudo 之间仍按 createdAt 排序。
  const late = prompt({ id: 'late', createdAt: 400 })
  const earliest = prompt({ id: 'earliest', createdAt: 10 })
  const next = orderQueue(out.state, collectQueue([early, late, earliest], [a1, a2]), 500)
  assert.deepEqual(next.items.map(item => item.key), [
    approvalQueueKey('s1', 'approval:1'),
    approvalQueueKey('s2', 'approval:2'),
    sudoQueueKey('early'),
    sudoQueueKey('earliest'),
    sudoQueueKey('late'),
  ])
})

test('createApprovalAnswerGate 对同一审批只转发一次 answer', async () => {
  const calls = []
  const gate = createApprovalAnswerGate()
  const a = approval({
    answer(outcome) {
      calls.push(outcome)
      return Promise.resolve()
    },
  })
  const first = gate.answer(a, 'allowed-once')
  assert.ok(first instanceof Promise)
  assert.equal(gate.answer(a, 'allowed-once'), undefined)
  assert.equal(gate.answer(a, 'rejected'), undefined)
  await first
  assert.deepEqual(calls, ['allowed-once'])
  assert.equal(gate.has(a), true)
  assert.equal(gate.answer(a, 'rejected'), undefined)
  assert.deepEqual(calls, ['allowed-once'])
})

test('createApprovalAnswerGate 不转发不可作答的审批，失败后允许重试', async () => {
  const gate = createApprovalAnswerGate()
  const notAnswerable = approval({ answerable: false })
  assert.equal(gate.answer(notAnswerable, 'allowed-once'), undefined)

  let attempts = 0
  const flaky = approval({
    answer() {
      attempts += 1
      return attempts === 1
        ? Promise.reject(new Error('pending approval is already settled'))
        : Promise.resolve()
    },
  })
  await assert.rejects(gate.answer(flaky, 'allowed-once'), /already settled/)
  assert.equal(gate.has(flaky), false)
  await gate.answer(flaky, 'rejected')
  assert.equal(attempts, 2)
  assert.equal(gate.has(flaky), true)
})

test('approvalReasonText：displayReason 优先，其次 reason，最后兜底', () => {
  const resolve = text => text.zh ?? text.en
  assert.equal(
    approvalReasonText({ displayReason: { en: 'Allow?', zh: '允许？' }, reason: 'old' }, resolve, 'fallback'),
    '允许？',
  )
  assert.equal(approvalReasonText({ displayReason: { en: 'Only English' } }, resolve, 'fallback'), 'Only English')
  assert.equal(approvalReasonText({ reason: 'raw reason' }, resolve, 'fallback'), 'raw reason')
  assert.equal(approvalReasonText({}, resolve, 'fallback'), 'fallback')
  assert.equal(approvalReasonText({ reason: '   ' }, resolve, 'fallback'), 'fallback')
  assert.equal(
    approvalReasonText({ displayReason: { en: '' }, reason: 'raw reason' }, resolve, 'fallback'),
    'raw reason',
  )
  assert.equal(
    approvalReasonText({ displayReason: { en: 'x', zh: '' } }, resolve, 'fallback'),
    'fallback',
  )
  assert.equal(
    approvalReasonText({ displayReason: { en: 'x' }, reason: 'raw' }, () => { throw new Error('no locale') }, 'fallback'),
    'raw',
  )
})

test('approvalRequester：只返回 sessionId 与子会话的 parentSessionId', () => {
  const list = sessionList({
    'main-1': summary('main-1', { title: '主会话', displayTitle: '主会话' }),
    'sub-1': summary('sub-1', {
      title: '子会话标题', displayTitle: '子会话标题', origin: 'subagent', parentId: 'main-1',
    }),
    'sub-2': summary('sub-2', { displayTitle: 'sub-2', origin: 'subagent', parentId: 'main-1' }),
    'sub-orphan': summary('sub-orphan', { origin: 'subagent' }),
    'sub-moved': summary('sub-moved', { origin: 'subagent', parentId: 'main-2' }),
    'side-1': summary('side-1', { origin: 'side', parentId: 'main-1' }),
  }, {
    'main-1': {
      state: 'ready',
      error: null,
      values: {
        subagentCatalog: [
          { id: 'sub-1', createdAt: 1, mode: 'continuable', label: '整理日志', name: 'log-reader' },
          { id: 'sub-2', createdAt: 2, mode: 'one-shot', label: '一次性任务' },
          { id: 'sub-moved', createdAt: 3, mode: 'one-shot', name: 'log-reader' },
        ],
      },
    },
  })

  const mainReq = approvalRequester('main-1', list)
  assert.deepEqual(mainReq, { sessionId: 'main-1' })
  assert.ok(!('parentSessionId' in mainReq))
  assert.deepEqual(Object.keys(mainReq), ['sessionId'])
  for (const legacy of ['sessionTitle', 'agentName', 'agentKind', 'subagentLabel']) {
    assert.ok(!(legacy in mainReq), `不应携带旧展示字段 ${legacy}`)
  }

  // 子智能体：origin=subagent 时带 parentSessionId。
  assert.deepEqual(approvalRequester('sub-1', list), { sessionId: 'sub-1', parentSessionId: 'main-1' })
  assert.deepEqual(approvalRequester('sub-2', list), { sessionId: 'sub-2', parentSessionId: 'main-1' })
  // summary.parentId 优先于父会话 subagentCatalog 的定位。
  assert.deepEqual(approvalRequester('sub-moved', list), { sessionId: 'sub-moved', parentSessionId: 'main-2' })
  // origin=subagent 但没有父会话信息时只有 sessionId。
  const orphan = approvalRequester('sub-orphan', list)
  assert.deepEqual(orphan, { sessionId: 'sub-orphan' })
  assert.ok(!('parentSessionId' in orphan))
  // origin 不是 subagent 时即使 summary.parentId 存在也不带父会话。
  const side = approvalRequester('side-1', list)
  assert.deepEqual(side, { sessionId: 'side-1' })
  assert.ok(!('parentSessionId' in side))
  // 列表里找不到的会话与没有列表时只有 sessionId。
  assert.deepEqual(approvalRequester('ghost', list), { sessionId: 'ghost' })
  assert.deepEqual(approvalRequester('ghost', undefined), { sessionId: 'ghost' })
})

test('approvalRequester：summary 缺席时从父会话 subagentCatalog 定位父会话', () => {
  const list = sessionList({
    'main-1': summary('main-1', { title: '主会话', origin: 'main' }),
    'sub-1': summary('sub-1', { origin: 'subagent', parentId: 'main-1' }),
  }, {
    'main-1': {
      state: 'ready',
      error: null,
      values: {
        subagentCatalog: [
          { id: 'sub-1', createdAt: 1, mode: 'continuable', label: '整理日志', name: 'log-reader' },
          { id: 'sub-missing', createdAt: 2, mode: 'one-shot' },
        ],
      },
    },
  })
  // 有 summary 时优先用 summary.parentId。
  assert.deepEqual(approvalRequester('sub-1', list), { sessionId: 'sub-1', parentSessionId: 'main-1' })
  // summary 缺席但 catalog 有记录：兜底定位到父会话。
  assert.deepEqual(approvalRequester('sub-missing', list), {
    sessionId: 'sub-missing',
    parentSessionId: 'main-1',
  })
  // 没有任何记录时只有 sessionId。
  assert.deepEqual(approvalRequester('nowhere', list), { sessionId: 'nowhere' })
})

test('sourceWorkspaceOf：带 parentSessionId 时先父会话再请求会话，否则只用请求会话', () => {
  const workspaces = [
    { workspaceId: 'ws-main', title: '主会话工作区', path: '/Users/lz/main', sessionIds: ['main-1'] },
    { workspaceId: 'ws-sub', title: '子会话工作区', path: '/Users/lz/sub', sessionIds: ['sub-1', 'sub-2'] },
    { workspaceId: 'ws-empty', title: '空工作区', path: '/tmp/empty', sessionIds: [] },
  ]
  // 无 parentSessionId：只取请求会话本身。
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 'main-1' }, workspaces),
    { workspaceId: 'ws-main', title: '主会话工作区' },
  )
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 'sub-2' }, workspaces),
    { workspaceId: 'ws-sub', title: '子会话工作区' },
  )
  // 有父会话：即使请求会话本身归在别的工作区，也先取父会话的工作区。
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 'sub-1', parentSessionId: 'main-1' }, workspaces),
    { workspaceId: 'ws-main', title: '主会话工作区' },
  )
  // 父会话未归组时回退请求会话本身的工作区。
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 'sub-2', parentSessionId: 'ghost-main' }, workspaces),
    { workspaceId: 'ws-sub', title: '子会话工作区' },
  )
  // parentSessionId 为空串 / 空白时只试请求会话本身。
  for (const parentSessionId of ['', '   ', undefined]) {
    assert.deepEqual(
      sourceWorkspaceOf({ sessionId: 'sub-1', parentSessionId }, workspaces),
      { workspaceId: 'ws-sub', title: '子会话工作区' },
    )
  }
  // 候选都找不到归属时返回 null。
  assert.equal(sourceWorkspaceOf({ sessionId: 'main-unknown' }, workspaces), null)
  assert.equal(
    sourceWorkspaceOf({ sessionId: 'main-unknown', parentSessionId: 'main-unknown' }, workspaces),
    null,
  )
  // 没有 workspaceId 时只返回标题。
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 's-no-id' }, [
      { title: '无 id 工作区', sessionIds: ['s-no-id'] },
    ]),
    { title: '无 id 工作区' },
  )
})

test('sourceWorkspaceOf：标题为空用 path 末段 / 原 path 兜底，取不到归属返回 null', () => {
  const byPath = [
    { workspaceId: 'ws-slash', title: '   ', path: '/Users/lz/projects/demo/', sessionIds: ['s-path'] },
    { workspaceId: 'ws-root', title: '', path: '/', sessionIds: ['s-root'] },
    { workspaceId: 'ws-none', title: '', sessionIds: ['s-none'] },
  ]
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 's-path' }, byPath),
    { workspaceId: 'ws-slash', title: 'demo' },
  )
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 's-root' }, byPath),
    { workspaceId: 'ws-root', title: '/' },
  )
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 's-win' }, [
      { workspaceId: 'ws-win', path: 'C:\\work\\repo', sessionIds: ['s-win'] },
    ]),
    { workspaceId: 'ws-win', title: 'repo' },
  )
  // 父会话的工作区标题同样按 path 兜底。
  assert.deepEqual(
    sourceWorkspaceOf({ sessionId: 's-child', parentSessionId: 's-path' }, byPath),
    { workspaceId: 'ws-slash', title: 'demo' },
  )
  assert.equal(sourceWorkspaceOf({ sessionId: 's-none' }, byPath), null)
  assert.equal(sourceWorkspaceOf({ sessionId: 'missing' }, byPath), null)
  assert.equal(sourceWorkspaceOf({ sessionId: 'main-1' }, []), null)
  assert.equal(sourceWorkspaceOf({ sessionId: 'main-1' }, null), null)
  assert.equal(sourceWorkspaceOf({ sessionId: 'main-1' }, [{ workspaceId: 'ws', title: 'x' }]), null)
  assert.equal(sourceWorkspaceOf(null, byPath), null)
  assert.equal(sourceWorkspaceOf(undefined, byPath), null)
  // 畸形项不应抛错。
  assert.equal(sourceWorkspaceOf({ sessionId: 's-path' }, [null, { title: '坏项' }]), null)
})

test('commandOfToolCall：bash 取 command，terminal_send 取 text，坏 JSON / 缺失返回 null', () => {
  assert.equal(commandOfToolCall('bash', '{"command":"ls -la"}'), 'ls -la')
  assert.equal(commandOfToolCall('terminal_send', '{"text":"echo hi"}'), 'echo hi')
  assert.equal(commandOfToolCall('bash', '{"command":""}'), null)
  assert.equal(commandOfToolCall('bash', '{"command":123}'), null)
  assert.equal(commandOfToolCall('bash', '{not json'), null)
  assert.equal(commandOfToolCall('bash', 'null'), null)
  assert.equal(commandOfToolCall('bash', '[]'), null)
  assert.equal(commandOfToolCall('bash', '"just a string"'), null)
  assert.equal(commandOfToolCall('read_file', '{"path":"/tmp/x"}'), null)
  assert.equal(commandOfToolCall('bash', '{"text":"no command"}'), null)
})

test('approvalCommandFromEntries 按 callId 找 tool/call 并返回完整命令', () => {
  const call = (callId, name, args) => ({
    type: 'event',
    event: { type: 'tool/call', data: { callId, name, arguments: args } },
  })
  assert.equal(
    approvalCommandFromEntries([call('call-1', 'bash', '{"command":"echo ok"}')], 'call-1'),
    'echo ok',
  )
  assert.equal(
    approvalCommandFromEntries([
      call('other', 'bash', '{"command":"no"}'),
      call('call-1', 'terminal_send', '{"text":"pwd"}'),
    ], 'call-1'),
    'pwd',
  )
  assert.equal(approvalCommandFromEntries([call('other', 'bash', '{"command":"no"}')], 'call-1'), null)
  assert.equal(approvalCommandFromEntries([call('call-1', 'bash', '{bad')], 'call-1'), null)
  assert.equal(approvalCommandFromEntries([], 'call-1'), null)
  assert.equal(approvalCommandFromEntries([null, 'x', {}, { type: 'event' }], 'call-1'), null)
  assert.equal(
    approvalCommandFromEntries([{
      type: 'transient',
      event: { type: 'tool/call', data: { callId: 'call-1', name: 'bash', arguments: '{"command":"no"}' } },
    }], 'call-1'),
    null,
  )
  assert.equal(
    approvalCommandFromEntries([{
      type: 'event',
      event: { type: 'tool/call', data: { callId: 'call-1' } },
    }], 'call-1'),
    null,
  )
})

test('approvalToolCallFromEntries 按 callId 返回工具名与原始 arguments', () => {
  const call = (callId, name, args) => ({
    type: 'event',
    event: { type: 'tool/call', data: { callId, name, arguments: args } },
  })
  assert.deepEqual(
    approvalToolCallFromEntries([
      call('other', 'bash', '{"command":"no"}'),
      call('call-1', 'read', '{"file_path":"/tmp/a.ts","offset":1}'),
    ], 'call-1'),
    { name: 'read', arguments: '{"file_path":"/tmp/a.ts","offset":1}' },
  )
  assert.equal(approvalToolCallFromEntries([call('other', 'bash', '{}')], 'call-1'), null)
  assert.equal(approvalToolCallFromEntries([call('call-1', 'bash', '{}')], 'other'), null)
  assert.equal(approvalToolCallFromEntries([{ type: 'event', event: { type: 'tool/call', data: { callId: 'call-1', name: 'bash' } } }], 'call-1'), null)
  assert.equal(approvalToolCallFromEntries([null, {}, { type: 'event' }, { type: 'event', event: { type: 'tool/call' } }], 'call-1'), null)
})

test('approvalToolCallFromEntries：从 PTC 子调用事件按 subCallId 解析，start 优先于 dispatch', () => {
  const ptc = (type, subCallId, name, args) => ({
    type: 'event',
    event: {
      type,
      data: { rootCallId: 'call_x', parentCallId: 'call_x', subCallId, name, arguments: args },
    },
  })
  const args = { command: 'git push', description: '推送分支' }
  assert.deepEqual(
    approvalToolCallFromEntries([ptc('tool/ptc-dispatch-start', 'call_x:ptc:1', 'bash', args)], 'call_x:ptc:1'),
    { name: 'bash', arguments: JSON.stringify(args) },
  )
  assert.deepEqual(
    approvalToolCallFromEntries([ptc('tool/ptc-dispatch', 'call_x:ptc:2', 'read', { file_path: '/tmp/a.ts' })], 'call_x:ptc:2'),
    { name: 'read', arguments: '{"file_path":"/tmp/a.ts"}' },
    '只有 tool/ptc-dispatch 时也能解析',
  )
  assert.deepEqual(
    approvalToolCallFromEntries([
      ptc('tool/ptc-dispatch', 'call_x:ptc:1', 'bash', { command: 'echo dispatch' }),
      ptc('tool/ptc-dispatch-start', 'call_x:ptc:1', 'bash', { command: 'echo start' }),
    ], 'call_x:ptc:1'),
    { name: 'bash', arguments: '{"command":"echo start"}' },
    'start 优先于 dispatch（即使 dispatch 在窗口里更靠前）',
  )
  assert.deepEqual(
    approvalToolCallFromEntries([
      ptc('tool/ptc-dispatch-start', 'call_x:ptc:3', 'bash', { command: 'echo start' }),
      ptc('tool/ptc-dispatch', 'call_x:ptc:3', 'bash', { command: 'echo dispatch' }),
    ], 'call_x:ptc:3'),
    { name: 'bash', arguments: '{"command":"echo start"}' },
  )
  assert.deepEqual(
    approvalToolCallFromEntries([
      { type: 'event', event: { type: 'tool/call', data: { callId: 'call-1', name: 'bash', arguments: '{"command":"top"}' } } },
      ptc('tool/ptc-dispatch-start', 'call-1', 'bash', { command: 'nested' }),
    ], 'call-1'),
    { name: 'bash', arguments: '{"command":"top"}' },
    '顶层 tool/call 匹配优先且行为不变',
  )
  assert.equal(
    approvalToolCallFromEntries([ptc('tool/ptc-dispatch-start', 'call_x:ptc:9', 'bash', { command: 'other' })], 'call_x:ptc:1'),
    null,
  )
})

test('approvalToolCallFromEntries：畸形 PTC 事件安全跳过并返回 null', () => {
  const ptc = (type, data) => ({ type: 'event', event: { type, data } })
  const circular = {}
  circular.self = circular
  const malformed = [
    ptc('tool/ptc-dispatch-start', { subCallId: 'call_x:ptc:1', name: 'bash' }),
    ptc('tool/ptc-dispatch-start', { subCallId: 'call_x:ptc:1', name: 42, arguments: { command: 'id' } }),
    ptc('tool/ptc-dispatch-start', { subCallId: 'call_x:ptc:1', arguments: { command: 'id' } }),
    ptc('tool/ptc-dispatch-start', { subCallId: 'call_x:ptc:1', name: 'bash', arguments: undefined }),
    ptc('tool/ptc-dispatch-start', { subCallId: 'call_x:ptc:1', name: 'bash', arguments: circular }),
    ptc('tool/ptc-dispatch-start', { subCallId: 'call_x:ptc:1', name: 'bash', arguments: 1n }),
    ptc('tool/ptc-dispatch', { subCallId: 'call_x:ptc:1', name: 'bash', arguments: undefined }),
    ptc('tool/ptc-dispatch-start', { subCallId: 42, name: 'bash', arguments: { command: 'id' } }),
    ptc('tool/ptc-dispatch-start', null),
    { type: 'transient', event: { type: 'tool/ptc-dispatch-start', data: { subCallId: 'call_x:ptc:1', name: 'bash', arguments: { command: 'id' } } } },
    { type: 'transient', event: { type: 'tool/ptc-dispatch', data: { subCallId: 'call_x:ptc:1', name: 'bash', arguments: { command: 'id' } } } },
  ]
  for (let index = 0; index < malformed.length; index += 1) {
    assert.equal(approvalToolCallFromEntries([malformed[index]], 'call_x:ptc:1'), null, `畸形 PTC 事件 #${index}`)
  }
  assert.equal(
    approvalToolCallFromEntries([null, 'x', {}, { type: 'event', event: { type: 'tool/ptc-dispatch-start' } }], 'call_x:ptc:1'),
    null,
  )
})

test('approvalCommandFromEntries：从 PTC bash 子调用提取完整 command', () => {
  const command = 'git add -A && git commit -m "修复审批卡"'
  const start = {
    type: 'event',
    event: {
      type: 'tool/ptc-dispatch-start',
      data: {
        subCallId: 'call_x:ptc:1',
        name: 'bash',
        arguments: { description: '提交改动', command, timeoutMs: 30000, justification: '需要提交' },
      },
    },
  }
  assert.equal(approvalCommandFromEntries([start], 'call_x:ptc:1'), command)
  const multiline = `${'echo line\n'.repeat(10)}echo end`
  const dispatch = {
    type: 'event',
    event: {
      type: 'tool/ptc-dispatch',
      data: {
        subCallId: 'call_x:ptc:2',
        name: 'bash',
        arguments: { command: multiline, description: '多行命令' },
      },
    },
  }
  assert.equal(approvalCommandFromEntries([dispatch], 'call_x:ptc:2'), multiline)
  const terminal = {
    type: 'event',
    event: {
      type: 'tool/ptc-dispatch-start',
      data: { subCallId: 'call_x:ptc:3', name: 'terminal_send', arguments: { text: 'npm test\n', submit: true } },
    },
  }
  assert.equal(approvalCommandFromEntries([terminal], 'call_x:ptc:3'), 'npm test\n')
  assert.equal(approvalCommandFromEntries([{
    type: 'event',
    event: {
      type: 'tool/ptc-dispatch-start',
      data: { subCallId: 'call_x:ptc:1', name: 'bash', arguments: { description: '缺 command' } },
    },
  }], 'call_x:ptc:1'), null)
})

test('approvalArguments：按顶层参数顺序显示字符串、标量、对象与数组', () => {
  const view = approvalArguments(JSON.stringify({
    label: '查看文件',
    file_path: '/tmp/a b.ts',
    offset: 1,
    replace_all: false,
    nil: null,
    queries: ['a', 'b'],
    options: { deep: true },
    empty_content: '',
    multiline: 'one\ntwo',
  }))
  assert.equal(view.rawFallback, false)
  assert.equal(view.malformed, false)
  assert.equal(view.empty, false)
  assert.deepEqual(view.rows.map(row => row.key), [
    'label', 'file_path', 'offset', 'replace_all', 'nil', 'queries', 'options', 'empty_content', 'multiline',
  ])
  const row = key => view.rows.find(item => item.key === key)
  assert.equal(row('label').text, '查看文件')
  assert.equal(row('file_path').text, '/tmp/a b.ts')
  assert.equal(row('offset').text, '1')
  assert.equal(row('replace_all').text, 'false')
  assert.equal(row('nil').text, 'null')
  assert.equal(row('queries').text, '[\n  "a",\n  "b"\n]')
  assert.equal(row('queries').block, true)
  assert.equal(row('options').text, '{\n  "deep": true\n}')
  assert.equal(row('options').block, true)
  assert.equal(row('empty_content').text, '""')
  assert.equal(row('multiline').text, 'one\ntwo')
  assert.equal(row('multiline').block, true)
  for (const item of view.rows) {
    assert.equal(item.truncated, false)
    assert.equal(item.totalChars, item.text.length)
  }
})

test('approvalArguments：实际 bash / read / write / edit / apply_patch / terminal_send 参数夹具', () => {
  const fixtures = [
    ['bash', {
      description: '列出目录',
      command: 'ls -la',
      timeoutMs: 30000,
      sandbox_permissions: 'danger-full-access',
      justification: '需要读取目录内容',
    }, 'ls -la', ['command']],
    ['read', { file_path: '/Users/lz/demo/src/index.ts', offset: 10, limit: 50 }, null],
    ['write', { file_path: '/tmp/example.ts', content: 'export const value = 1\n' }, null],
    ['edit', { file_path: '/tmp/example.ts', old_string: 'const value = 1', new_string: 'const value = 2', replace_all: false }, null],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: /tmp/example.ts\n@@\n-old\n+new\n*** End Patch' }, null],
    ['terminal_send', { sessionId: 'term-1', text: 'npm test\n', submit: true }, 'npm test\n'],
  ]
  for (const [name, args, command, expectedKeys] of fixtures) {
    const view = approvalArguments(JSON.stringify(args))
    assert.equal(view.rawFallback, false, name)
    assert.deepEqual(view.rows.map(row => row.key), expectedKeys ?? Object.keys(args), name)
    if (command !== null) assert.equal(commandOfToolCall(name, JSON.stringify(args)), command)
  }
  const readView = approvalArguments(JSON.stringify(fixtures[1][1]))
  assert.equal(readView.rows.find(row => row.key === 'file_path').text, '/Users/lz/demo/src/index.ts')
  const patchView = approvalArguments(JSON.stringify(fixtures[4][1]))
  assert.equal(patchView.rows.find(row => row.key === 'input').block, true)
  const editView = approvalArguments(JSON.stringify(fixtures[3][1]))
  assert.equal(editView.rows.find(row => row.key === 'old_string').text, 'const value = 1')
  assert.equal(editView.rows.find(row => row.key === 'new_string').text, 'const value = 2')
})

test('approvalArguments：隐藏顶层 description / sandbox_permissions / justification / timeoutMs，其余键顺序不变', () => {
  assert.deepEqual(
    [...HIDDEN_APPROVAL_ARGUMENT_KEYS].sort(),
    ['description', 'justification', 'sandbox_permissions', 'timeoutMs'],
  )
  const view = approvalArguments(JSON.stringify({
    justification: '为了安装依赖',
    file_path: '/tmp/demo.ts',
    description: '读取示例文件',
    sandbox_permissions: 'danger-full-access',
    timeoutMs: 5000,
    nested: {
      description: '嵌套的说明',
      justification: '嵌套理由',
      sandbox_permissions: 'read-only',
      timeoutMs: 6000,
    },
  }))
  assert.equal(view.empty, false)
  assert.equal(view.rawFallback, false)
  assert.equal(view.malformed, false)
  assert.deepEqual(view.rows.map(row => row.key), ['file_path', 'nested'])
  const nested = view.rows.find(row => row.key === 'nested')
  assert.ok(nested.text.includes('"description": "嵌套的说明"'))
  assert.ok(nested.text.includes('"justification": "嵌套理由"'))
  assert.ok(nested.text.includes('"sandbox_permissions": "read-only"'))
  assert.ok(nested.text.includes('"timeoutMs": 6000'))
  for (const hidden of ['为了安装依赖', '读取示例文件', 'danger-full-access', '5000']) {
    assert.ok(!view.rows.some(row => row.text.includes(hidden)), `不应出现隐藏键的值：${hidden}`)
  }
})

test('approvalArguments：只含隐藏键时 rows 为空且 empty 仍为 false（参数区不渲染）', () => {
  const view = approvalArguments(JSON.stringify({
    description: '只给模型看的说明',
    sandbox_permissions: 'danger-full-access',
    justification: '只给模型看的理由',
    timeoutMs: 30000,
  }))
  assert.deepEqual(view, { rows: [], rawFallback: false, malformed: false, empty: false })
  for (const raw of ['{}', '', '   ']) {
    assert.deepEqual(approvalArguments(raw), { rows: [], rawFallback: false, malformed: false, empty: true })
  }
})

test('approvalArguments：坏 JSON / 非对象回退保留原文，顶层过滤不影响回退', () => {
  const raw = '{"description":"原始文本","file_path":'
  const bad = approvalArguments(raw)
  assert.equal(bad.rawFallback, true)
  assert.equal(bad.malformed, true)
  assert.equal(bad.empty, false)
  assert.equal(bad.rows.length, 1)
  assert.equal(bad.rows[0].key, 'arguments')
  assert.equal(bad.rows[0].text, raw)
  const array = approvalArguments('[{"description":"保留在原始值里"}]')
  assert.equal(array.rawFallback, true)
  assert.ok(array.rows[0].text.includes('"description": "保留在原始值里"'))
})

test('approvalArguments：空参数、坏 JSON、非对象 JSON 与超长值边界', () => {
  for (const raw of ['', '   ', '{}']) {
    assert.deepEqual(approvalArguments(raw), { rows: [], rawFallback: false, malformed: false, empty: true })
  }
  const bad = approvalArguments('{"file_path":')
  assert.equal(bad.malformed, true)
  assert.equal(bad.rawFallback, true)
  assert.equal(bad.empty, false)
  assert.equal(bad.rows.length, 1)
  assert.equal(bad.rows[0].key, 'arguments')
  assert.equal(bad.rows[0].text, '{"file_path":')
  assert.equal(bad.rows[0].block, true)
  const array = approvalArguments('[1,2]')
  assert.equal(array.malformed, false)
  assert.equal(array.rawFallback, true)
  assert.equal(array.rows[0].text, '[\n  1,\n  2\n]')
  assert.equal(array.rows[0].block, true)
  assert.equal(approvalArguments('null').rows[0].text, 'null')
  assert.equal(approvalArguments('"text"').rows[0].text, '"text"')

  const content = 'x'.repeat(MAX_APPROVAL_ARGUMENT_CHARS + 25)
  const long = approvalArguments(JSON.stringify({ file_path: '/tmp/big.txt', content }))
  const row = long.rows.find(item => item.key === 'content')
  assert.equal(row.text.length, MAX_APPROVAL_ARGUMENT_CHARS)
  assert.equal(row.truncated, true)
  assert.equal(row.totalChars, MAX_APPROVAL_ARGUMENT_CHARS + 25)
  assert.equal(row.block, false)
  const command = `echo ${'y'.repeat(MAX_APPROVAL_ARGUMENT_CHARS + 100)}`
  assert.equal(commandOfToolCall('bash', JSON.stringify({ command })), command, '命令提取保持完整，不受参数展示上限影响')
})

test('watchApprovalToolCall：审批先到、tool/call 后 append 的时序也能拿到命令并解除订阅', () => {
  let entries = []
  const listeners = new Set()
  const source = {
    getSnapshot: () => ({ entries }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const found = []
  const stop = watchApprovalToolCall(
    source,
    list => approvalToolCallFromEntries(list, 'call-1'),
    call => found.push(call),
  )
  assert.equal(listeners.size, 1)
  assert.deepEqual(found, [])
  entries = [{
    type: 'event',
    event: { type: 'tool/call', data: { callId: 'call-1', name: 'bash', arguments: '{"command":"git push"}' } },
  }]
  for (const listener of [...listeners]) listener()
  assert.deepEqual(found, [{ name: 'bash', arguments: '{"command":"git push"}' }])
  assert.equal(listeners.size, 0, '找到后应自动解除订阅')
  stop()
  assert.equal(listeners.size, 0)

  let entries2 = []
  const listeners2 = new Set()
  const source2 = {
    getSnapshot: () => ({ entries: entries2 }),
    subscribe(listener) { listeners2.add(listener); return () => listeners2.delete(listener) },
  }
  const found2 = []
  const stop2 = watchApprovalToolCall(source2, list => approvalToolCallFromEntries(list, 'call-2'), call => found2.push(call))
  stop2()
  assert.equal(listeners2.size, 0, '清理函数必须解除未找到前的订阅')
  entries2 = [{ type: 'event', event: { type: 'tool/call', data: { callId: 'call-2', name: 'bash', arguments: '{"command":"late"}' } } }]
  for (const listener of [...listeners2]) listener()
  assert.deepEqual(found2, [], '清理后晚到的事件不应再触发回调')
})

test('watchApprovalToolCall：审批先到、PTC start 后 append 的时序也能拿到子调用并解除订阅', () => {
  let entries = []
  const listeners = new Set()
  const source = {
    getSnapshot: () => ({ entries }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const found = []
  const stop = watchApprovalToolCall(
    source,
    list => approvalToolCallFromEntries(list, 'call_x:ptc:1'),
    call => found.push(call),
  )
  assert.equal(listeners.size, 1)
  assert.deepEqual(found, [])
  entries = [{
    type: 'event',
    event: {
      type: 'tool/ptc-dispatch-start',
      data: { subCallId: 'call_x:ptc:1', name: 'bash', arguments: { command: 'git diff --stat' } },
    },
  }]
  for (const listener of [...listeners]) listener()
  assert.deepEqual(found, [{ name: 'bash', arguments: '{"command":"git diff --stat"}' }])
  assert.equal(listeners.size, 0, '找到后应自动解除订阅')
  stop()
  assert.equal(listeners.size, 0)
})

test('approvalFallbackToolCallFromEntries：仅在缺少 callId 时取最近未结算的同名工具调用', () => {
  const call = (callId, name, args) => ({
    type: 'event', event: { type: 'tool/call', data: { callId, name, arguments: args } },
  })
  const result = toolCallId => ({
    type: 'event', event: { type: 'tool/result', data: { message: { toolCallId } } },
  })
  assert.deepEqual(
    approvalFallbackToolCallFromEntries([
      call('old', 'bash', '{"command":"echo old"}'),
      call('other', 'read', '{"file_path":"/a"}'),
      call('new', 'bash', '{"command":"git push"}'),
      result('other'),
    ], 'bash'),
    { name: 'bash', arguments: '{"command":"git push"}' },
  )
  assert.deepEqual(
    approvalFallbackToolCallFromEntries([
      call('old', 'bash', '{"command":"echo old"}'),
      call('new', 'bash', '{"command":"git push"}'),
      result('new'),
    ], 'bash'),
    { name: 'bash', arguments: '{"command":"echo old"}' },
  )
  assert.equal(approvalFallbackToolCallFromEntries([
    call('old', 'bash', '{"command":"echo old"}'),
    result('old'),
  ], 'bash'), null)
  assert.equal(approvalFallbackToolCallFromEntries([null, {}, { type: 'event' }], 'bash'), null)
})

test('approvalFallbackToolCallFromEntries：支持未结算的 PTC 同名调用并与 tool/call 按窗口顺序取最近', () => {
  const call = (callId, name, args) => ({
    type: 'event', event: { type: 'tool/call', data: { callId, name, arguments: args } },
  })
  const result = toolCallId => ({
    type: 'event', event: { type: 'tool/result', data: { message: { toolCallId } } },
  })
  const ptcStart = (subCallId, name, args) => ({
    type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { subCallId, name, arguments: args } },
  })
  const ptcDispatch = subCallId => ({
    type: 'event', event: { type: 'tool/ptc-dispatch', data: { subCallId } },
  })
  assert.deepEqual(
    approvalFallbackToolCallFromEntries([
      call('old', 'bash', '{"command":"echo old"}'),
      ptcStart('call_x:ptc:1', 'bash', { command: 'git status' }),
    ], 'bash'),
    { name: 'bash', arguments: '{"command":"git status"}' },
    '取未结算的同名 PTC 子调用',
  )
  assert.deepEqual(
    approvalFallbackToolCallFromEntries([
      ptcStart('call_x:ptc:1', 'bash', { command: 'git status' }),
      call('new', 'bash', '{"command":"git push"}'),
    ], 'bash'),
    { name: 'bash', arguments: '{"command":"git push"}' },
    '后出现的直接 tool/call 更近',
  )
  assert.deepEqual(
    approvalFallbackToolCallFromEntries([
      call('old', 'bash', '{"command":"echo old"}'),
      ptcStart('call_x:ptc:1', 'bash', { command: 'git status' }),
      ptcStart('call_x:ptc:2', 'read', { file_path: '/tmp/a' }),
      call('newer', 'bash', '{"command":"git push"}'),
      result('newer'),
    ], 'bash'),
    { name: 'bash', arguments: '{"command":"git status"}' },
    '已结算的最近直接调用跳过，留下同名的 PTC 子调用',
  )
  assert.equal(
    approvalFallbackToolCallFromEntries([
      ptcStart('call_x:ptc:1', 'bash', { command: 'git status' }),
      ptcDispatch('call_x:ptc:1'),
    ], 'bash'),
    null,
    '被 tool/ptc-dispatch 结算后不再返回',
  )
  assert.deepEqual(
    approvalFallbackToolCallFromEntries([
      call('old', 'bash', '{"command":"echo old"}'),
      ptcStart('call_x:ptc:1', 'bash', { command: 'git status' }),
      ptcDispatch('call_x:ptc:1'),
    ], 'bash'),
    { name: 'bash', arguments: '{"command":"echo old"}' },
    '结算 PTC 子调用后回退到更早的未结算直接调用',
  )
  assert.equal(
    approvalFallbackToolCallFromEntries([
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { subCallId: 'call_x:ptc:1', name: 'bash', arguments: undefined } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { subCallId: 7, name: 'bash', arguments: { command: 'x' } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { subCallId: 'call_x:ptc:2', name: 'read', arguments: { file_path: '/a' } } } },
      { type: 'transient', event: { type: 'tool/ptc-dispatch-start', data: { subCallId: 'call_x:ptc:3', name: 'bash', arguments: { command: 'x' } } } },
    ], 'bash'),
    null,
    '畸形或非持久 PTC 事件不作候选',
  )
})

test('remoteHostOf：合法投影解析 host id 与可选 cwd；null / 缺 id / 空 id / 坏值返回 null', () => {
  assert.deepEqual(remoteHostOf({ id: 'ssh-lgz', cwd: '/home/lgz' }), { id: 'ssh-lgz', cwd: '/home/lgz' })
  assert.deepEqual(remoteHostOf({ id: 'ssh-lgz' }), { id: 'ssh-lgz' })
  assert.deepEqual(remoteHostOf({ id: 'ssh-lgz', cwd: 42 }), { id: 'ssh-lgz' }, '非字符串 cwd 忽略，仍保留主机')
  assert.deepEqual(remoteHostOf({ id: 'ssh-lgz', cwd: '' }), { id: 'ssh-lgz' }, '空 cwd 不附带')
  assert.deepEqual(remoteHostOf({ id: 'ssh-lgz', cwd: null }), { id: 'ssh-lgz' })
  assert.equal(remoteHostOf(null), null, '本地主机投影为 null')
  assert.equal(remoteHostOf(undefined), null)
  assert.equal(remoteHostOf({}), null, '缺 id')
  assert.equal(remoteHostOf({ id: '' }), null, '空 id')
  assert.equal(remoteHostOf({ id: '   ' }).id, '   ', '非空字符串（official 判据为 length > 0）')
  assert.equal(remoteHostOf({ id: 123 }), null, 'id 非字符串')
  assert.equal(remoteHostOf('ssh-lgz'), null)
  assert.equal(remoteHostOf(['ssh-lgz']), null)
})

test('isExecutionHostTool：绑定执行主机的工具为 true，本地 / 独立工具为 false', () => {
  for (const name of ['bash', 'pwsh', 'run_code', 'sudo_bash', 'read', 'write', 'edit', 'apply_patch', 'grep', 'glob', 'read_image']) {
    assert.equal(isExecutionHostTool(name), true, `${name} 应显示远程主机行`)
  }
  for (const name of ['terminal_send', 'plugin_manager', 'db_query', 'bash_persistent', 'pwsh_persistent', 'job_output', 'change_host']) {
    assert.equal(isExecutionHostTool(name), false, `${name} 不应显示远程主机行`)
  }
})
