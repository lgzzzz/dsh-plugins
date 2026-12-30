/**
 * 宿主半部：默认值判定矩阵、`team/mode` 识别，以及跟随写入 / 新会话补写的装配。
 *
 * 装配用一只最小的假 Context：只实现本插件用到的 `on` / `get` / `fiber` /
 * `logger` / `agents`，以及带 `entries()` 与多行 `edit()` 的假 `configEditor`；
 * 事件回调由测试直接触发，不拉进整棵 cordis 树。
 *
 * 运行：`node test/default.test.mjs`（或 pnpm test 跑全部）。
 */
import { Config, apply, name } from '../index.ts'
import { shouldEnableDefault, teamModeOf } from '../src/team-default.ts'
import { TEAM_ROLE_PROMPT, TEAM_ROLE_SECTION } from '../src/team-prompt.ts'
import { check, checkTrue, finish, settle } from './helpers.mjs'

console.log('--- D① 新会话判定：只有「新建」与「恢复后仍空白」沿用默认 ---')
{
  const base = { preference: true, source: 'startup', subagent: false, blank: true, alreadyEnabled: false }
  check('默认关闭时不补写', shouldEnableDefault({ ...base, preference: false }), false)
  check('新建会话按默认开启', shouldEnableDefault(base), true)
  check('子代理会话不补写', shouldEnableDefault({ ...base, subagent: true }), false)
  check('已经开启不重复写', shouldEnableDefault({ ...base, alreadyEnabled: true }), false)
  check('恢复空白会话按默认开启', shouldEnableDefault({ ...base, source: 'resume' }), true)
  check('恢复有历史的会话不动', shouldEnableDefault({ ...base, source: 'resume', blank: false }), false)
  check('清空上下文不动', shouldEnableDefault({ ...base, source: 'clear' }), false)
  check('压缩不动', shouldEnableDefault({ ...base, source: 'compact' }), false)
}

console.log('--- D② 只认 team/mode 事件 ---')
{
  check('团队模式写入读得到', teamModeOf({ type: 'team/mode', data: { enabled: true } }), true)
  check('关闭同样读得到', teamModeOf({ type: 'team/mode', data: { enabled: false } }), false)
  check('别的会话事件返回 undefined', teamModeOf({ type: 'turn/start', data: {} }), undefined)
}

console.log('--- D③ 契约：插件名与配置 schema ---')
{
  check('插件名', name, 'dsh-new-session-team-mode')
  const json = Config.toJSON()
  const root = json.refs?.[json.uid]
  check('配置只有一条默认值', Object.keys(root?.dict ?? {}), ['defaultEnabled'])
  const field = json.refs?.[root?.dict?.defaultEnabled]
  check('字段是布尔', field?.type, 'boolean')
  check('默认关闭', field?.meta?.default, false)
  checkTrue('字段标了 volatile（保存不重挂插件）', field?.meta?.volatile === true)
}

/**
 * 造一只最小的假 Context；`preference` 由闭包读取，便于中途改默认值。
 *
 * @param options - 默认值、服务缺席、失败注入与空白态。
 * @returns 假 Context、事件回调表与可断言的调用记录。
 */
function fakeContext(options = {}) {
  const handlers = new Map()
  const ownEntry = 'entry' in options
    ? options.entry
    : {
        options: {
          id: name,
          name: '@deepseek-ai/dsh-new-session-team-mode',
          config: {},
        },
      }
  const upstreamEntries = options.upstreamEntries ?? [
    {
      options: {
        id: 'agent-team',
        name: '@deepseek-ai/dsh-agent-team',
        config: { ...(options.upstreamConfig ?? { maxTasks: 256, defaultEnabled: false }) },
      },
    },
  ]
  const state = {
    preference: options.preference ?? false,
    enabled: options.enabled ?? false,
    blank: options.blank ?? true,
    teamCalls: [],
    isEnabledCalls: [],
    edits: [],
    upstreamEdits: [],
    upstreamEditCalls: [],
    warnings: [],
    sections: [],
  }
  const teams = {
    isEnabled: (caller) => {
      state.isEnabledCalls.push(caller)
      if (options.teamThrows === true) throw new Error('root unavailable')
      return state.enabled
    },
    setEnabled: async (...args) => {
      if (options.failTeam === true) throw new Error('flush failed')
      state.teamCalls.push(args)
    },
  }
  const editor = {
    entries: () => [ownEntry, ...upstreamEntries].filter(Boolean),
    edit: async (entry, change) => {
      if (entry === ownEntry && options.failOwnEdit === true) throw new Error('profile is read-only')
      if (entry !== ownEntry && options.failUpstreamEdit === true) throw new Error('agent-team row is read-only')
      const current = { ...(entry.options.config ?? {}) }
      const next = change(current, current)
      entry.options.config = next
      if (entry === ownEntry) {
        state.edits.push(next)
        return
      }
      state.upstreamEditCalls.push(entry.options.id)
      state.upstreamEdits.push(next)
    },
  }
  const ctx = {
    on: (event, callback, config) => {
      handlers.set(event, { callback, config })
    },
    get: (service) => {
      if (service === 'agentTeams') return options.noTeams === true ? undefined : teams
      if (service === 'configEditor') return options.noEditor === true ? undefined : editor
      if (service === 'agents') {
        if (options.noAgents === true) return undefined
        return {
          turnBoundaryOf: () => {
            if (options.failBoundary === true) throw new Error('session boundary unavailable')
            return state.blank
              ? { openTurnStartSeq: null, lastTurn: 0 }
              : { openTurnStartSeq: 7, lastTurn: 1 }
          },
        }
      }
      return undefined
    },
    fiber: { entry: ownEntry },
    logger: { warn: (message) => { state.warnings.push(String(message)) } },
    inject: (deps, callback) => {
      if (options.noSystemPrompt === true) return
      const scope = {
        systemPrompt: {
          section: (definition) => {
            state.sections.push({ deps, definition })
            return () => {}
          },
          getSectionOrder: (anchor) => (anchor === 'TEAM_POLICY' ? 600 : 0),
        },
        effect: (fn) => {
          const dispose = fn()
          return () => { if (typeof dispose === 'function') dispose() }
        },
      }
      callback(scope)
    },
  }
  apply(ctx, { defaultEnabled: { get: () => state.preference } })
  return { handlers, state }
}

/**
 * 造一个会话代理；`origin` 决定它是子代理还是普通会话。
 *
 * @param origin - 会话头里的来源标记。
 * @returns 只带本插件读取字段的假代理。
 */
function fakeAgent(origin) {
  return { session: { id: 'session-1', header: { origin } } }
}

console.log('--- D④ 模式写入成为新的默认值 ---')
{
  const fixture = fakeContext()
  fixture.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('开启写回默认值', fixture.state.edits, [{ defaultEnabled: true }])
  check('监听是全局的', fixture.handlers.get('session/event').config?.global, true)

  const same = fakeContext({ preference: true })
  same.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('与默认值相同不重复写', same.state.edits, [])

  const off = fakeContext({ preference: true })
  off.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: false } })
  await settle()
  check('关闭也写回', off.state.edits, [{ defaultEnabled: false }])

  const unrelated = fakeContext()
  unrelated.handlers.get('session/event').callback(undefined, { type: 'turn/start', data: {} })
  await settle()
  check('非模式事件不写回', unrelated.state.edits, [])
}

console.log('--- D⑤ 新会话按默认值补写 ---')
{
  const startup = fakeContext({ preference: true })
  await startup.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup' })
  check('新建会话补写一次', startup.state.teamCalls.length, 1)
  check('补写的取值是开启', startup.state.teamCalls[0]?.[1], true)

  const off = fakeContext({ preference: false })
  await off.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup' })
  check('默认关闭时不动', off.state.teamCalls, [])

  const resumed = fakeContext({ preference: true, blank: true })
  await resumed.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'resume' })
  check('恢复空白会话补写', resumed.state.teamCalls.length, 1)

  const history = fakeContext({ preference: true, blank: false })
  await history.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'resume' })
  check('恢复有历史的会话不动', history.state.teamCalls, [])

  const child = fakeContext({ preference: true })
  await child.handlers.get('agent/created').callback({ agent: fakeAgent('subagent'), source: 'startup' })
  check('子代理会话不动', child.state.teamCalls, [])

  const enabled = fakeContext({ preference: true, enabled: true })
  await enabled.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup' })
  check('已开启不重复写', enabled.state.teamCalls, [])

  const noTeams = fakeContext({ preference: true, noTeams: true })
  await noTeams.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup' })
  check('团队服务缺席时静默跳过', noTeams.state.teamCalls, [])
  check('团队服务缺席不告警', noTeams.state.warnings, [])

  const noAgents = fakeContext({ preference: true, noAgents: true })
  await noAgents.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'resume' })
  check('读不到会话边界时恢复路径不补写', noAgents.state.teamCalls, [])

  const signal = new AbortController().signal
  const withSignal = fakeContext({ preference: true })
  await withSignal.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup', signal })
  checkTrue('中止信号转发给 setEnabled', withSignal.state.teamCalls[0]?.[2] === signal)
}

console.log('--- D⑥ 失败只记日志，不冒泡 ---')
{
  const failing = fakeContext({ preference: true, failTeam: true })
  await failing.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup' })
  check('补写失败留下一条告警', failing.state.warnings.length, 1)
  checkTrue('告警写明原因', failing.state.warnings[0].includes('flush failed'))

  const boundary = fakeContext({ preference: true, failBoundary: true })
  let escaped = false
  try {
    await boundary.handlers.get('agent/created').callback({ agent: fakeAgent(undefined), source: 'startup' })
  } catch {
    escaped = true
  }
  check('监听内部异常不会冒泡到会话创建', escaped, false)
  checkTrue('边界读取失败也留下告警', boundary.state.warnings[0]?.includes('session boundary unavailable'))

  const broken = fakeContext({ failOwnEdit: true })
  broken.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('保存失败留下一条告警', broken.state.warnings.length, 1)
  checkTrue('告警写明原因', broken.state.warnings[0].includes('profile is read-only'))

  const missing = fakeContext({ preference: false, noEditor: true })
  missing.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  missing.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: false } })
  missing.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('没有 configEditor 时只提醒一次', missing.state.warnings.length, 1)

  const noEntry = fakeContext({ preference: false, entry: undefined })
  noEntry.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('没有 loader 行时同样只提醒', noEntry.state.warnings.length, 1)
}

console.log('--- D⑦ 默认值同步上游 agent-team.defaultEnabled ---')
{
  const on = fakeContext({ preference: false, upstreamConfig: { maxTasks: 128, defaultEnabled: false } })
  on.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('开启时同步上游默认值', on.state.upstreamEdits, [{ maxTasks: 128, defaultEnabled: true }])
  check('开启时本插件默认值照常保存', on.state.edits, [{ defaultEnabled: true }])

  const off = fakeContext({ preference: true, upstreamConfig: { maxTasks: 128, defaultEnabled: true } })
  off.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: false } })
  await settle()
  check('关闭时同步上游默认值', off.state.upstreamEdits, [{ maxTasks: 128, defaultEnabled: false }])
  check('关闭时保留上游其它字段', off.state.upstreamEdits[0]?.maxTasks, 128)
  check('关闭时本插件默认值照常保存', off.state.edits, [{ defaultEnabled: false }])

  const byName = fakeContext({
    preference: false,
    upstreamEntries: [{
      options: { id: 'team-custom', name: '@deepseek-ai/dsh-agent-team', config: { maxTasks: 64, defaultEnabled: false } },
    }],
  })
  byName.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('按包名也能找到上游行', byName.state.upstreamEdits, [{ maxTasks: 64, defaultEnabled: true }])

  const missing = fakeContext({ preference: false, upstreamEntries: [] })
  missing.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('上游行缺失仍保存自身默认值', missing.state.edits, [{ defaultEnabled: true }])
  check('上游行缺失不告警', missing.state.warnings, [])

  const absent = fakeContext({ preference: true, upstreamConfig: { maxTasks: 128 } })
  absent.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: false } })
  await settle()
  check('上游没写过 defaultEnabled 时关闭也会写入', absent.state.upstreamEdits, [{ maxTasks: 128, defaultEnabled: false }])

  const same = fakeContext({ preference: false, upstreamConfig: { maxTasks: 128, defaultEnabled: true } })
  same.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('上游值相同仍保存自身默认值', same.state.edits, [{ defaultEnabled: true }])
  check('上游值相同不调用 edit', same.state.upstreamEditCalls, [])
  check('上游值相同不写上游配置', same.state.upstreamEdits, [])

  const fail = fakeContext({ preference: false, failUpstreamEdit: true })
  let escaped = false
  try {
    fail.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
    await settle()
  } catch {
    escaped = true
  }
  check('上游保存失败不冒泡', escaped, false)
  check('上游保存失败不影响自身保存', fail.state.edits, [{ defaultEnabled: true }])
  check('上游保存失败留下一条告警', fail.state.warnings.length, 1)
  checkTrue('上游失败告警写明原因', fail.state.warnings[0].includes('agent-team row is read-only'))
  checkTrue('上游失败告警带插件前缀', fail.state.warnings[0].includes(`[${name}]`))

  const repeat = fakeContext({ preference: false, failUpstreamEdit: true })
  repeat.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  repeat.handlers.get('session/event').callback(undefined, { type: 'team/mode', data: { enabled: true } })
  await settle()
  check('相同上游失败不重复告警', repeat.state.warnings.length, 1)
  check('重复失败仍各自保存自身默认值', repeat.state.edits.length, 2)
}

console.log('--- D⑧ 团队模式开启时注入 Lead 分工提示词 ---')
{
  const fixture = fakeContext({ enabled: true })
  check('注册了一个提示词区段', fixture.state.sections.length, 1)
  const { deps, definition } = fixture.state.sections[0]
  check('只现取 systemPrompt 服务', deps, ['systemPrompt'])
  check('区段名', definition.name, TEAM_ROLE_SECTION)
  check('紧跟在 TEAM_POLICY 之后', definition.order, 601)
  check('有退役提示', definition.retirement, 'The team role guidance is no longer available.')
  checkTrue('文本按组装时现算（函数而不是常量）', typeof definition.text === 'function')
  const root = fakeAgent(undefined)
  check('开启时返回分工提示词', definition.text({ agent: root }), TEAM_ROLE_PROMPT)
  checkTrue('提示词要求组建团队', TEAM_ROLE_PROMPT.includes('组建团队'))
  checkTrue('提示词限定 Lead 只调度', TEAM_ROLE_PROMPT.includes('Team Lead 只负责调度'))
  checkTrue('提示词要求成员执行实际任务', TEAM_ROLE_PROMPT.includes('实际任务由其他团队成员完成'))
  check('模式取自 agentTeams.isEnabled(调用者)', fixture.state.isEnabledCalls, [root])

  // 同一会话里模式先开后关再开：每次组装重新读取，区段文本随当前模式变化。
  fixture.state.enabled = false
  const closed = definition.text({ agent: root })
  check('关闭后同一区段文本变空', closed, '')
  checkTrue('关闭后不再包含分工提示词', !closed.includes(TEAM_ROLE_PROMPT))
  fixture.state.enabled = true
  check('重新开启后恢复提示词', definition.text({ agent: root }), TEAM_ROLE_PROMPT)

  // 子代理跟随根模式：插件把调用者原样交给 isEnabled（上游按根会话判定）。
  const child = fakeAgent('subagent')
  check('根开启时子代理同样注入', definition.text({ agent: child }), TEAM_ROLE_PROMPT)
  checkTrue('子代理也原样交给 isEnabled', fixture.state.isEnabledCalls.at(-1) === child)
  fixture.state.enabled = false
  check('根关闭时子代理也不注入', definition.text({ agent: child }), '')

  const off = fakeContext({ enabled: false })
  check('关闭时区段文本为空', off.state.sections[0].definition.text({ agent: fakeAgent(undefined) }), '')

  const prefOn = fakeContext({ preference: true, enabled: false })
  check('仅默认值开启但当前会话关闭时不注入', prefOn.state.sections[0].definition.text({ agent: fakeAgent(undefined) }), '')

  const noAgent = fakeContext({ enabled: true })
  check('没有调用者时不注入', noAgent.state.sections[0].definition.text({}), '')
  check('没有调用者时不查模式', noAgent.state.isEnabledCalls, [])

  const noTeams = fakeContext({ enabled: true, noTeams: true })
  check('团队服务缺席时不注入', noTeams.state.sections[0].definition.text({ agent: fakeAgent(undefined) }), '')

  const threw = fakeContext({ enabled: true, teamThrows: true })
  check('读不到模式时不注入', threw.state.sections[0].definition.text({ agent: fakeAgent('subagent') }), '')

  const noPrompt = fakeContext({ enabled: true, noSystemPrompt: true })
  check('没有 systemPrompt 服务时静默跳过', noPrompt.state.sections, [])
}

finish()
