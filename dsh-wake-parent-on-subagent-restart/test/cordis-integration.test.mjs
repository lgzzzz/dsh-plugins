/**
 * 真实 Cordis Context + 假服务集成：验证账本跨重启、唤醒通知、跳过/清理与插件生命周期。
 * 假服务只提供插件实际调用的公开方法；真实投影折叠与账本逻辑由 turn / ledger 测试覆盖。
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.ts'
import { SubagentRestartWake } from '../src/service.ts'

const ROOT = 'root-1'
const CHILD = 'child-1'

function makeStorage() {
  const tables = new Map()
  const storage = {
    tables,
    closed: 0,
    async open() { return storage.domain },
    domain: {
      table(name) {
        if (!tables.has(name)) tables.set(name, new Map())
        const table = tables.get(name)
        return {
          get: key => table.get(key),
          entries: () => table.entries(),
          put: async (key, value) => { table.set(key, structuredClone(value)) },
          delete: async key => table.delete(key),
        }
      },
      async close() { storage.closed += 1 },
    },
  }
  return storage
}

function entriesOf(storage) {
  return storage.tables.get('pending') ?? new Map()
}

function makeHarness(options = {}) {
  const storage = options.storage ?? makeStorage()
  const root = new Context()
  const followups = []
  const flushes = []
  const live = options.live ?? new Map()
  const rootSession = {
    id: options.rootId ?? ROOT,
    header: { id: options.rootId ?? ROOT },
    seq: options.rootSeq ?? 10,
  }
  const sessions = new Map([[rootSession.id, rootSession]])
  const rootAgent = {
    id: rootSession.id,
    session: rootSession,
    status: 'idle',
    followup(message) { followups.push(message) },
  }
  const calls = { resolve: 0, list: 0 }
  const agents = {
    get: id => live.get(id),
    withoutInitiator: operation => operation(),
  }
  const sessionsService = {
    get: id => sessions.get(id),
    flush: async (session) => { flushes.push(session); return options.flushResult ?? true },
  }
  const sessionController = {
    resolveAgent: async (id) => {
      calls.resolve += 1
      if (options.resolveError !== undefined) return { error: options.resolveError }
      return { agent: rootAgent }
    },
  }
  const sessionProjections = {
    register: () => ({
      stateOf: session => (options.turns ?? new Map()).get(session.id) ?? { latestTurn: 'ended', lastTurnEndSeq: null },
      readerFor: () => () => ({ latestTurn: 'ended', lastTurnEndSeq: null }),
      dispose: async () => {},
    }),
  }
  const subagents = {
    rootOf: () => rootAgent,
    listDescendants: async () => {
      calls.list += 1
      return options.descendants ?? []
    },
  }
  const workspaceRegistry = { archivedSessionIds: options.archived ?? [] }

  root.provide('agents', agents)
  root.provide('sessions', sessionsService)
  root.provide('sessionController', sessionController)
  root.provide('sessionProjections', sessionProjections)
  root.provide('subagents', subagents)
  root.provide('storageDomain', storage)
  root.provide('workspaceRegistry', workspaceRegistry)

  const startInfo = (id, parent = ROOT) => ({
    runId: `run-${id}`, provider: 'spawn', parentSessionId: parent, id, local: true,
  })
  const endInfo = (id, stopReason = 'completed', lastAssistantMessage = undefined) => ({
    runId: `run-${id}`, provider: 'spawn', parentSessionId: ROOT, id, local: true,
    stopReason, ...(lastAssistantMessage === undefined ? {} : { lastAssistantMessage }),
  })
  const emitStart = (id, parent = ROOT) => { root.emit('subagent/start', startInfo(id, parent)) }
  const emitEnd = (id, stopReason = 'completed', lastAssistantMessage = undefined) => {
    root.emit('subagent/end', endInfo(id, stopReason, lastAssistantMessage))
  }
  const emitTurnEnd = (session = rootSession) => {
    root.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  return {
    root, storage, followups, flushes, calls, rootSession, emitStart, emitEnd, emitTurnEnd,
    async createService() {
      const service = new SubagentRestartWake(root)
      await service.start()
      return service
    },
    async dispose() { await root.fiber.dispose() },
  }
}

const tick = () => new Promise(resolve => setImmediate(resolve))
async function waitFor(predicate, message, turns = 100) {
  for (let i = 0; i < turns; i += 1) {
    if (predicate()) return
    await tick()
  }
  assert.fail(message)
}

// 1. 优雅重启：子智能体在关闭前收到 aborted end；重启后仍唤醒主会话，父回合结束后清账。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  await firstService.whenIdle()
  assert.equal(entriesOf(storage).get(CHILD)?.state, 'active')
  first.emitEnd(CHILD, 'aborted')
  await firstService.whenIdle()
  assert.equal(entriesOf(storage).get(CHILD)?.state, 'settled', '优雅关闭的 end 不能直接删账')
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({
    storage,
    descendants: [{ id: CHILD, parentId: ROOT, depth: 1, path: 'reviewer' }],
  })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 1, '每个父会话只发一条唤醒通知')
  assert.equal(second.flushes.length, 1)
  assert.equal(second.calls.resolve, 1)
  const notice = second.followups[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'subagent-restart-wake')
  assert.equal(notice.source.form, 'notice')
  const text = notice.content.map(block => block.text).join('')
  assert.ok(text.includes('reviewer (session child-1)'))
  assert.ok(text.includes('(aborted)'))
  assert.ok(text.includes('send_message'))
  assert.equal(entriesOf(storage).has(CHILD), true, '唤醒后等待父会话回合确认，不立即删账')

  second.emitTurnEnd(second.rootSession)
  await secondService.whenIdle()
  assert.equal(entriesOf(storage).has(CHILD), false, '父会话回合结束后清理冻结批次')
  await secondService.whenIdle()
  assert.equal(second.followups.length, 1, '同一父会话不重复唤醒')
  await secondService.stop()
  await second.dispose()
}

// 2. 硬崩溃：没有子智能体 end，父回合正常结束；重启后按“仍在运行”唤醒。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  await firstService.whenIdle()
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({ storage })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 1)
  const text = second.followups[0].content.map(block => block.text).join('')
  assert.ok(text.includes('was still running at restart'))
  await secondService.stop()
  await second.dispose()
}

// 3. 正常完成：父会话已处理子智能体结果，重启不再唤醒。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  first.emitEnd(CHILD, 'completed', [{ type: 'text', text: 'finished' }])
  await firstService.whenIdle()
  first.emitTurnEnd(first.rootSession)
  await firstService.whenIdle()
  assert.equal(entriesOf(storage).size, 0)
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({ storage })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 0)
  assert.equal(second.calls.resolve, 0, '没有冻结条目时不应加载任何主会话')
  await secondService.stop()
  await second.dispose()
}

// 4. 主会话自身回合被中断：交给官方会话续跑，本插件不重复唤醒并清掉冻结条目。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  await firstService.whenIdle()
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({
    storage,
    turns: new Map([[ROOT, { latestTurn: 'interrupted', lastTurnEndSeq: 4 }]]),
  })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 0)
  assert.equal(second.calls.resolve, 1)
  assert.equal(entriesOf(storage).size, 0)
  await secondService.stop()
  await second.dispose()
}

// 5. 归档父会话：不加载、不唤醒并清账。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  await firstService.whenIdle()
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({ storage, archived: [ROOT] })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 0)
  assert.equal(second.calls.resolve, 0)
  assert.equal(entriesOf(storage).size, 0)
  await secondService.stop()
  await second.dispose()
}

// 6. 另一进程持有会话写入权：保留账本，不丢失下次启动的恢复机会。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  await firstService.whenIdle()
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({ storage, resolveError: { code: 'session/writer-held', message: 'held' } })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 0)
  assert.equal(entriesOf(storage).has(CHILD), true)
  await secondService.stop()
  await second.dispose()
}

// 7. 多个子智能体：合并成一条通知。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart('child-a')
  first.emitStart('child-b')
  await firstService.whenIdle()
  await firstService.stop()
  await first.dispose()

  const second = makeHarness({ storage })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 1)
  const text = second.followups[0].content.map(block => block.text).join('')
  assert.ok(text.includes('child-a') && text.includes('child-b'))
  await secondService.stop()
  await second.dispose()
}

// 8. 插件重载/仍有存活子智能体：不把本进程内的运行误判为重启恢复。
{
  const storage = makeStorage()
  const first = makeHarness({ storage })
  const firstService = await first.createService()
  first.emitStart(CHILD)
  await firstService.whenIdle()
  await firstService.stop()
  await first.dispose()

  const live = new Map([[CHILD, { id: CHILD }]])
  const second = makeHarness({ storage, live })
  const secondService = await second.createService()
  await secondService.whenIdle()
  assert.equal(second.followups.length, 0)
  assert.equal(second.calls.resolve, 0)
  assert.equal(entriesOf(storage).get(CHILD)?.state, 'active')
  await secondService.stop()
  await second.dispose()
}

// 9. 插件装配：apply 启动服务，fiber 卸载时关闭持久域。
{
  const storage = makeStorage()
  const harness = makeHarness({ storage })
  const before = storage.closed
  const fiber = harness.root.plugin(plugin)
  await tick()
  await tick()
  harness.emitStart(CHILD)
  await waitFor(() => entriesOf(storage).has(CHILD), '插件 apply 后应记录子智能体')
  await fiber.dispose()
  await tick()
  assert.equal(storage.closed, before + 1, 'fiber 卸载应关闭持久域')
  await harness.dispose()
}

console.log('cordis integration checks passed')
