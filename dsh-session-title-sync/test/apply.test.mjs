/**
 * index.ts 的装配测试：mock 共享 title-llm 的 bindSessionTitleModel（不调用真实
 * LLM），验证统一 apply 的调用顺序/元数据：绑定 builtin 槽、注册
 * dsh-session-title-sync provider、先安装主会话刷新桥再 await 安装子会话直写控制器。
 */
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { deferred, makeSession } from './helpers.mjs'

const LLM_MODULE = '@deepseek-ai/dsh-session-title-llm'
const realLlm = await import(LLM_MODULE)
const bindings = []

mock.module(LLM_MODULE, {
  exports: {
    ...realLlm,
    bindSessionTitleModel(ctx, page) {
      bindings.push([ctx, page])
      return { fakeSlot: true }
    },
  },
})

const plugin = await import('../index.ts')

function makeCtx(sessions = []) {
  const listeners = new Map()
  const effects = []
  const registered = []
  const ctx = {
    on(event, callback) {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(candidate => candidate !== callback))
      }
    },
    effect(callback, label) {
      const cleanup = callback()
      effects.push({ label, cleanup })
      return cleanup
    },
    sessions: {
      list: () => sessions,
      get(id) {
        return sessions.find(session => session.id === id)
      },
    },
    sessionTitle: {
      register(provider) {
        registered.push(provider)
        return async () => {}
      },
      get: () => undefined,
      refresh: async () => undefined,
    },
    llm: {},
    logger: { warn() {} },
  }
  return { ctx, listeners, effects, registered }
}

test('apply：校验配置 → 绑定 builtin 槽 → 注册 provider → 安装直写状态机与主会话刷新桥', async () => {
  bindings.length = 0
  const { ctx, listeners, effects, registered } = makeCtx()
  await plugin.apply(ctx, {})

  assert.equal(bindings.length, 1)
  assert.equal(bindings[0][0], ctx)
  assert.equal(bindings[0][1], 'builtin')

  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'dsh-session-title-sync')
  assert.equal(registered[0].automatic, 'all-prompts')
  assert.equal(typeof registered[0].generate, 'function')

  // 直写控制器与主会话刷新桥各注册一份 session/event、session/disposed 监听。
  assert.equal(listeners.get('session/event')?.length, 2)
  assert.equal(listeners.get('session/disposed')?.length, 2)
  assert.deepEqual(
    effects.map(effect => effect.label).sort(),
    ['dsh-session-title-sync lifecycle', 'dsh-session-title-sync main refresh lifecycle'],
  )
  for (const effect of effects) assert.equal(typeof effect.cleanup, 'function')
  // 卸载 cleanup 不抛。
  for (const effect of effects) effect.cleanup()
})

test('apply：配置在绑定 / 注册之前校验，非法值不产生副作用', async () => {
  bindings.length = 0
  const cases = [
    [{ targetWords: 0 }, /targetWords/],
    [{ targetCjkCharacters: 1.5 }, /targetCjkCharacters/],
    [{ maxInputBytes: 0 }, /maxInputBytes/],
    [{ maxInputBytes: 4097 }, /maxInputBytes/],
    [{ maxOutputTokens: 0 }, /maxOutputTokens/],
    [{ timeoutMs: 1.5 }, /timeoutMs/],
  ]
  for (const [config, pattern] of cases) {
    const { ctx, registered } = makeCtx()
    await assert.rejects(() => plugin.apply(ctx, config), pattern)
    assert.equal(registered.length, 0, JSON.stringify(config))
  }
  assert.equal(bindings.length, 0)
})

test('apply：显式完整配置（maxInputBytes 4096）也能装配', async () => {
  bindings.length = 0
  const { ctx, registered } = makeCtx()
  await plugin.apply(ctx, {
    targetWords: 5,
    targetCjkCharacters: 10,
    maxInputBytes: 4096,
    maxOutputTokens: 4096,
    timeoutMs: 60000,
    maxTitleBytes: 80,
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
  })
  assert.equal(bindings.length, 1)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'dsh-session-title-sync')
})

test('apply：先安装主会话刷新桥，再 await 启动补查（补查 await 期间两个监听都已就绪）', async () => {
  bindings.length = 0
  const gate = deferred()
  const session = makeSession('sub', { origin: 'subagent', events: [] })
  const originalRead = session.readEvents.bind(session)
  session.readEvents = async () => {
    await gate.promise
    return originalRead()
  }
  const { ctx, listeners, effects } = makeCtx([session])

  const applying = plugin.apply(ctx, {})
  // apply 正停在 installTitleSync 的启动补查 await 上；刷新桥监听此时应已注册。
  assert.equal(listeners.get('session/event')?.length, 2)
  assert.equal(listeners.get('session/disposed')?.length, 2)
  assert.deepEqual(
    effects.map(effect => effect.label).sort(),
    ['dsh-session-title-sync lifecycle', 'dsh-session-title-sync main refresh lifecycle'],
  )

  gate.resolve()
  await applying
  assert.equal(listeners.get('session/event')?.length, 2)
})
