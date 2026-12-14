/**
 * 宿主半部补丁：安装后走宽排序、不触发第二次索引 / 列举、卸载还原、锚点缺失只告警。
 */
import assert from 'node:assert/strict'
import { installFileSearchPatch } from '../src/file-patch.ts'
import { installSessionReferencePatch } from '../src/session-patch.ts'

const diagnostics = () => {
  const warnings = []
  return { warnings, warn: message => warnings.push(message) }
}

const signal = () => new AbortController().signal

// ---- @ 文件：宽排序用同一份索引，不额外遍历 ----

{
  const agent = {}
  const entries = [
    { path: 'docs/components/compact.md', kind: 'file' },
    { path: 'compact/main.ts', kind: 'file' },
  ]
  const calls = { list: [], index: 0 }
  const service = {
    config: { maxResults: 20 },
    searches: new Map([[agent, {
      search: {
        async indexFor() {
          calls.index += 1
          return entries
        },
      },
    }]]),
    async list(target, query) {
      calls.list.push(query)
      if (query === '') return [{ path: 'root.md', kind: 'file' }]
      if (query.includes('/')) return [{ path: 'compact/main.ts', kind: 'file' }]
      return [{ path: 'zzz-upstream.ts', kind: 'file' }]
    },
  }
  const dispose = installFileSearchPatch(service, diagnostics())
  const ranked = await service.list(agent, 'cmp', signal())
  assert.equal(ranked[0]?.path, 'docs/components/compact.md', '宽排序把文件名紧凑对齐排到第一')
  assert.ok(ranked.some(entry => entry.path === 'zzz-upstream.ts'), '上游直出里没被重排到的条目兜底保留')
  assert.equal(calls.index, 1, '只取一次索引，没有第二次遍历')
  assert.deepEqual(calls.list, ['cmp'], '只调用上游一次，没有额外 RPC / 列举')

  assert.deepEqual(await service.list(agent, '', signal()), [{ path: 'root.md', kind: 'file' }], '空查询原样交给上游')
  assert.deepEqual(
    await service.list(agent, 'compact/', signal()),
    [{ path: 'compact/main.ts', kind: 'file' }],
    '带斜杠的目录列举原样交给上游',
  )
  dispose()
}

// ---- @ 文件：卸载还原，且不覆盖后装的补丁 ----

// ---- @ 文件：索引已就绪时不再让上游重排一遍 ----

{
  const agent = {}
  const entries = [
    { path: 'docs/components/compact.md', kind: 'file' },
    { path: 'compact/main.ts', kind: 'file' },
  ]
  const calls = { list: 0, index: 0 }
  const service = {
    config: { maxResults: 20 },
    ctx: { workingDirectory: { async ensure() { return '/work' } } },
    searches: new Map([[agent, {
      cwd: '/work',
      search: {
        async indexFor() {
          calls.index += 1
          return entries
        },
      },
    }]]),
    async list() {
      calls.list += 1
      return []
    },
  }
  const dispose = installFileSearchPatch(service, diagnostics())
  const ranked = await service.list(agent, 'cmp', signal())
  assert.equal(ranked[0]?.path, 'docs/components/compact.md', '索引就绪时直接宽排序')
  assert.equal(calls.index, 1, '只取一次缓存索引')
  assert.equal(calls.list, 0, '索引就绪时不再调用上游排序')
  dispose()
}

// ---- @ 文件：工作目录变了就交回上游重建索引 ----

{
  const agent = {}
  const entries = [{ path: 'compact.md', kind: 'file' }]
  const calls = { list: 0 }
  const service = {
    config: { maxResults: 20 },
    ctx: { workingDirectory: { async ensure() { return '/moved' } } },
    searches: new Map([[agent, { cwd: '/work', search: { async indexFor() { return entries } } }]]),
    async list() {
      calls.list += 1
      return [{ path: 'stale.ts', kind: 'file' }]
    },
  }
  const dispose = installFileSearchPatch(service, diagnostics())
  await service.list(agent, 'cmp', signal())
  assert.equal(calls.list, 1, '工作目录对不上时走上游')
  dispose()
}

// ---- @ 文件：卸载还原，且不覆盖后装的补丁 ----

{
  const replacement = async () => [{ path: 'replaced.ts', kind: 'file' }]
  const service = {
    config: { maxResults: 20 },
    searches: new Map(),
    list: async () => [],
  }
  const diagnosticsLog = diagnostics()
  const dispose = installFileSearchPatch(service, diagnosticsLog)
  service.list = replacement
  dispose()
  assert.equal(service.list, replacement, '别的插件后装的补丁不被覆盖')
  assert.equal(diagnosticsLog.warnings.length, 1, '跳过还原时留一条诊断')
}

// ---- 锚点缺失只告警 ----

{
  const diagnosticsLog = diagnostics()
  const dispose = installFileSearchPatch({}, diagnosticsLog)
  assert.equal(typeof dispose, 'function')
  assert.equal(diagnosticsLog.warnings.length, 1, '服务不可用时告警')
  dispose()
}

// ---- @ 会话：宽排序 + 上游兜底 ----

{
  const agent = { session: { header: { cwd: '/work/current' } } }
  const items = [
    {
      record: { header: { id: 'sess-a', cwd: '/work/current', createdAt: 1 } },
      label: 'Input trigger menu',
      displayTitle: 'Input trigger menu',
    },
  ]
  const upstream = {
    sessionId: 'sess-upstream',
    label: 'Fallback',
    displayTitle: 'Fallback',
    sameWorkspace: true,
    createdAt: 2,
  }
  const calls = []
  const service = {
    config: { candidateLimit: 50 },
    candidateIndex: { search: query => (query === '' ? items : []) },
    async listCandidates(_agent, query, _limit) {
      calls.push(query)
      return query === '' ? [] : [upstream]
    },
  }
  const dispose = installSessionReferencePatch(service, diagnostics())
  const ranked = await service.listCandidates(agent, 'npu', 50, signal())
  assert.equal(ranked[0]?.sessionId, 'sess-a', '标题里的跳字母缩写命中并排前')
  assert.deepEqual(ranked[1], upstream, '上游直出里没被重排到的候选兜底保留')
  assert.deepEqual(calls, ['npu'], '只调用上游一次')
  assert.deepEqual(await service.listCandidates(agent, '', 50, signal()), [], '空查询原样交给上游')
  dispose()
}
