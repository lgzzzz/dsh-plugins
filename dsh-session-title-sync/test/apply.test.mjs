/**
 * index.ts 的装配测试：mock 共享 title-llm 的 bindSessionTitleModel（不调用真实
 * LLM），验证统一 apply 只做：校验配置 → 绑定 builtin 槽 → 安装统一直写控制器。
 * 不再注册 SessionTitleService provider，也不再安装 main-refresh 桥。
 */
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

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
  const state = { listed: 0 }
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
      list() {
        state.listed += 1
        return sessions
      },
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
  return { ctx, listeners, effects, registered, state }
}

test('apply：校验配置 → 绑定 builtin 槽 → 安装唯一统一直写控制器（不注册 provider / 无刷新桥）', async () => {
  bindings.length = 0
  const { ctx, listeners, effects, registered, state } = makeCtx()
  await plugin.apply(ctx, {})

  assert.equal(bindings.length, 1)
  assert.equal(bindings[0][0], ctx)
  assert.equal(bindings[0][1], 'builtin')

  // 不注册任何 SessionTitleService provider。
  assert.equal(registered.length, 0)
  // 只有统一直写控制器注册一份 session/event、session/disposed 监听与一个 effect。
  assert.equal(listeners.get('session/event')?.length, 1)
  assert.equal(listeners.get('session/disposed')?.length, 1)
  assert.deepEqual(effects.map(effect => effect.label), ['dsh-session-title-sync lifecycle'])
  assert.equal(state.listed, 1)
  for (const effect of effects) assert.equal(typeof effect.cleanup, 'function')
  for (const effect of effects) effect.cleanup()
})

test('apply：配置在绑定 / 安装之前校验，非法值不产生副作用', async () => {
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
    const { ctx, registered, listeners, effects, state } = makeCtx()
    await assert.rejects(() => plugin.apply(ctx, config), pattern)
    assert.equal(registered.length, 0, JSON.stringify(config))
    assert.equal(listeners.size, 0, JSON.stringify(config))
    assert.equal(effects.length, 0, JSON.stringify(config))
    assert.equal(state.listed, 0, JSON.stringify(config))
  }
  assert.equal(bindings.length, 0)
})

test('apply：显式完整配置（maxInputBytes 4096）也能装配', async () => {
  bindings.length = 0
  const { ctx, registered, listeners, effects } = makeCtx()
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
  assert.equal(registered.length, 0)
  assert.equal(listeners.get('session/event')?.length, 1)
  assert.deepEqual(effects.map(effect => effect.label), ['dsh-session-title-sync lifecycle'])
})
