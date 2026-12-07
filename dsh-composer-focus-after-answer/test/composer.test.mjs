/**
 * 按会话取输入面：缺会话 / 缺 conversation 服务 / 缺输入面注册表时安静跳过，
 * 会话换代抛错时只告警，取到时把 `focus()` 直接交给调用方。
 */
import { composerFocusFor } from '../src/composer.ts'
import {
  FakeCtx,
  captureWarnings,
  check,
  checkTrue,
  fakeComposer,
  fakeConversation,
  fakeScopedContext,
  fakeSessions,
  finish,
} from './helpers.mjs'

console.log('--- C① 取得到：scope → conversation.input → for() → focus() ---')
{
  const composer = fakeComposer()
  const scoped = fakeScopedContext({ conversation: fakeConversation({ facade: composer }) })
  const ctx = new FakeCtx({ sessions: fakeSessions({ scopes: { s1: scoped } }) })
  const focus = composerFocusFor(ctx, 's1')
  checkTrue('返回输入面', focus !== undefined)
  check('scope 按会话 id 取', ctx.sessions.scopeCalls, ['s1'])
  focus.focus()
  focus.focus()
  check('focus() 转交到输入面', composer.focusCount, 2)
}

console.log('--- C② 取不到：会话不在、conversation 缺席、输入面注册表缺席 ---')
{
  const ctx = new FakeCtx({ sessions: fakeSessions() })
  check('会话未保留（切换中 / 已移除）→ undefined', composerFocusFor(ctx, 's1'), undefined)

  const withoutConversation = new FakeCtx({
    sessions: fakeSessions({ scopes: { s1: fakeScopedContext() } }),
  })
  check('组合里没有会话 UI（conversation 缺席）→ undefined',
    composerFocusFor(withoutConversation, 's1'), undefined)

  const withoutResolver = new FakeCtx({
    sessions: fakeSessions({ scopes: { s1: fakeScopedContext({ conversation: { input: undefined } }) } }),
  })
  check('输入面注册表缺席 → undefined', composerFocusFor(withoutResolver, 's1'), undefined)

  const foreignResolver = new FakeCtx({
    sessions: fakeSessions({ scopes: { s1: fakeScopedContext({ conversation: { input: { for: 'no' } } }) } }),
  })
  check('输入面注册表没有 for() → undefined', composerFocusFor(foreignResolver, 's1'), undefined)

  const withoutSessions = new FakeCtx({})
  checkTrue('sessions 服务缺席 → 安静返回 undefined',
    composerFocusFor(withoutSessions, 's1') === undefined)
}

console.log('--- C③ 会话正在换代：for() 抛错只告警，不留异常 ---')
{
  const ctx = new FakeCtx({
    sessions: fakeSessions({
      scopes: { s1: fakeScopedContext({ conversation: fakeConversation({ throws: true }) }) },
    }),
  })
  let focus
  const warnings = captureWarnings(() => {
    focus = composerFocusFor(ctx, 's1')
  })
  check('换代时返回 undefined', focus, undefined)
  check('告警一条', warnings.length, 1)
  checkTrue('告警带插件前缀', warnings[0].startsWith('[dsh-composer-focus-after-answer]'))
}

finish()
