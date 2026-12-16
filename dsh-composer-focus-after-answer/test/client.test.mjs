/**
 * 装配：订阅待答交互表、只在「刚作答」时聚焦、换请求不聚焦、停用后不再响应。
 * 这些用例跑在 Node 里（没有 document），聚焦走 restore 的「只试一次」分支。
 */
import {
  FakeCtx,
  applyPlugin,
  captureWarnings,
  check,
  checkTrue,
  fakeComposer,
  fakeSessions,
  finish,
  harness,
  pendingTable,
  request,
  scopeWith,
} from './helpers.mjs'

console.log('--- I① 订阅：装上就接住待答交互表 ---')
{
  const composer = fakeComposer()
  const { uiSession } = harness({ scopes: { s1: scopeWith(composer) } })
  check('订阅者一位', uiSession.listenerCount(), 1)
}

console.log('--- I② 审批作答 → 聚焦该会话的输入框 ---')
{
  const composer = fakeComposer()
  const { uiSession, sessions } = harness({
    scopes: { s1: scopeWith(composer) },
    snapshot: pendingTable([['s1', request('approval:1', 'approval')]]),
  })
  uiSession.publish(pendingTable())
  check('焦点交给输入框', composer.focusCount, 1)
  check('按作答的会话取作用域', sessions.scopeCalls, ['s1'])
}

console.log('--- I③ 提问 / 计划确认作答 → 同样聚焦 ---')
{
  for (const kind of ['question', 'plan-review']) {
    const composer = fakeComposer()
    const { uiSession } = harness({
      scopes: { s1: scopeWith(composer) },
      snapshot: pendingTable([['s1', request(`${kind}:1`, kind)]]),
    })
    uiSession.publish(pendingTable())
    check(`${kind} 作答后聚焦`, composer.focusCount, 1)
  }
}

console.log('--- I③b 0.3 阻塞提问的 autoReject 倒计时：还在等答不聚焦，超时收尾后聚焦 ---')
{
  const composer = fakeComposer()
  const pending = { key: 'question:timeout-1', kind: 'question', autoReject: { remainingMs: 30_000, hold() {} } }
  const { uiSession } = harness({
    scopes: { s1: scopeWith(composer) },
    snapshot: pendingTable([['s1', pending]]),
  })
  // 倒计时每拍更新快照；请求仍在待答表里（key 未变），浮层还在，不聚焦。
  uiSession.publish(pendingTable([
    ['s1', { ...pending, autoReject: { remainingMs: 15_000, hold() {} } }],
  ]))
  check('倒计时进行中不聚焦', composer.focusCount, 0)
  // Host 超时（ASK_TIMED_OUT）结束阻塞提问、卡片从待答表移除：按收尾处理。
  uiSession.publish(pendingTable())
  check('阻塞提问超时收尾后聚焦', composer.focusCount, 1)
}

console.log('--- I④ 还没作答的发布：同键、换请求、新请求都不聚焦 ---')
{
  const composer = fakeComposer()
  const { uiSession } = harness({
    scopes: { s1: scopeWith(composer) },
    snapshot: pendingTable([['s1', request('approval:1', 'approval')]]),
  })
  uiSession.publish(pendingTable([['s1', request('approval:1', 'approval')]]))
  uiSession.publish(pendingTable([['s1', request('approval:2', 'approval')]]))
  check('一次都没聚焦', composer.focusCount, 0)

  const fresh = harness({ scopes: { s1: scopeWith(composer) } })
  fresh.uiSession.publish(pendingTable([['s1', request('question:1', 'question')]]))
  check('新出现的待答请求不聚焦', composer.focusCount, 0)
}

console.log('--- I⑤ 别的插件的浮层收尾：不抢键盘 ---')
{
  const composer = fakeComposer()
  const { uiSession } = harness({
    scopes: { s1: scopeWith(composer) },
    snapshot: pendingTable([['s1', request('forge:1', 'forge')]]),
  })
  uiSession.publish(pendingTable())
  check('未知类别不聚焦', composer.focusCount, 0)
}

console.log('--- I⑥ 取不到输入面：安静跳过，不影响其他会话 ---')
{
  const composer = fakeComposer()
  const { uiSession } = harness({
    scopes: { s2: scopeWith(composer) },
    snapshot: pendingTable([
      ['s1', request('approval:1', 'approval')],
      ['s2', request('question:1', 'question')],
    ]),
  })
  const warnings = captureWarnings(() => {
    uiSession.publish(pendingTable())
  })
  check('只有一个会话有输入面，也只聚焦它', composer.focusCount, 1)
  check('取不到输入面不告警（不是错误）', warnings.length, 0)
}

console.log('--- I⑦ 会话换代抛错：告警但不中断发布 ---')
{
  const composer = fakeComposer()
  const scopes = {
    s2: scopeWith(composer),
  }
  const { uiSession } = harness({
    scopes,
    snapshot: pendingTable([
      ['s1', request('approval:1', 'approval')],
      ['s2', request('question:1', 'question')],
    ]),
  })
  scopes.s1 = scopeWith(composer, { throws: true })
  const warnings = captureWarnings(() => {
    uiSession.publish(pendingTable())
  })
  check('后面的会话照常聚焦', composer.focusCount, 1)
  check('告警一条（只说取不到输入面）', warnings.length, 1)
}

console.log('--- I⑧ 停用：退订，之后不再响应 ---')
{
  const composer = fakeComposer()
  const { ctx, uiSession } = harness({
    scopes: { s1: scopeWith(composer) },
    snapshot: pendingTable([['s1', request('approval:1', 'approval')]]),
  })
  ctx.disposeAll()
  check('退订后没有订阅者', uiSession.listenerCount(), 0)
  uiSession.publish(pendingTable())
  check('停用后不再聚焦', composer.focusCount, 0)
}

console.log('--- I⑨ 宿主没有发布待答交互表：告警一次、不安装 ---')
{
  let ctx
  const warnings = captureWarnings(() => {
    ctx = new FakeCtx({ sessions: fakeSessions(), uiSession: {} })
    applyPlugin(ctx)
  })
  check('告警一条', warnings.length, 1)
  checkTrue('告警带插件前缀', warnings[0].startsWith('[dsh-composer-focus-after-answer]'))
  check('没有装上 effect', ctx.effects.length, 0)
}

console.log('--- I⑩ 待答交互表没有 subscribe：同样告警、不安装 ---')
{
  let ctx
  const warnings = captureWarnings(() => {
    ctx = new FakeCtx({
      sessions: fakeSessions(),
      uiSession: { pendingInteractions: { getSnapshot: () => new Map() } },
    })
    applyPlugin(ctx)
  })
  check('告警一条', warnings.length, 1)
  check('没有装上 effect', ctx.effects.length, 0)
}

finish()
