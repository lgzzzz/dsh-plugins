/**
 * 浏览器半部的安装：包住已注册与之后注册的触发源，跳过 `@reference`，卸载还原。
 */
import assert from 'node:assert/strict'
import { apply } from '../src/client.ts'

/** 造一个最小的输入触发服务：名册 + registerSource。 */
function harness() {
  const sources = []
  const disposers = []
  const service = {
    live: { sources },
    registerSource(source) {
      sources.push(source)
      const dispose = () => {
        const at = sources.indexOf(source)
        if (at >= 0) sources.splice(at, 1)
      }
      disposers.push(dispose)
      return dispose
    },
  }
  let disposeScope
  const context = {
    inputTriggers: service,
    effect(callback) {
      disposeScope = callback()
    },
  }
  const dispose = () => { disposeScope?.() }
  return { sources, service, context, dispose }
}

/** 造一个按查询返回固定清单的触发源。 */
function source(trigger, name, rows) {
  return {
    trigger,
    name,
    async candidates(_session, request) {
      if (request.query === '') return rows
      return rows.filter(row => row.name.includes(request.query))
    },
  }
}

const session = { sessionId: 'sess-1' }
const request = query => ({ query, position: 'leading', drilled: false, signal: new AbortController().signal })

// ---- 已注册的源被包住 ----

{
  const { sources, context, dispose: disposePlugin } = harness()
  sources.push(source('/', 'command', [{ name: 'compact' }, { name: 'stats-ttft' }]))
  sources.push(source('@', 'reference', [{ name: 'ref' }]))
  apply(context)
  const merged = await sources[0].candidates(session, request('stft'))
  assert.deepEqual(merged.map(row => row.name), ['stats-ttft'], '跳字母缩写补进候选')
  const reference = sources[1].candidates.toString()
  assert.equal(reference.includes('patchedCandidates'), false, '@reference 不被包装')
  disposePlugin()
}

// ---- 之后注册的源也被包住，并随卸载还原 ----

{
  const { sources, service, context, dispose: disposePlugin } = harness()
  const originalRegister = service.registerSource
  apply(context)
  const late = source('/', 'skill', [{ name: 'doc' }, { name: 'technical-doc' }])
  service.registerSource(late)
  const merged = await late.candidates(session, request('tcd'))
  assert.deepEqual(merged.map(row => row.name), ['technical-doc'], '后注册的源同样补宽松命中')
  disposePlugin()
  assert.equal(service.registerSource, originalRegister, '卸载还原 registerSource')
  const restored = source('/', 'later', [{ name: 'alpha' }, { name: 'beta' }])
  service.registerSource(restored)
  const plain = await restored.candidates(session, request('bt'))
  assert.deepEqual(plain.map(row => row.name), [], '还原后不再补宽松命中')
}

// ---- 空查询与上游异常都保持原样 ----

{
  const { sources, context, dispose: disposePlugin } = harness()
  const rows = [{ name: 'compact' }, { name: 'stats-ttft' }]
  sources.push({
    trigger: '/',
    name: 'flaky',
    async candidates(_session, req) {
      if (req.query === '') throw new Error('pool unavailable')
      return rows
    },
  })
  apply(context)
  const direct = await sources[0].candidates(session, request('cmp'))
  assert.deepEqual(direct, rows, '候选池取不到时保持上游直出结果')
  disposePlugin()
}
