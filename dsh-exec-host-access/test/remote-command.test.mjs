/**
 * 远程 bash 审批与自动提权：纯逻辑 + tools 钩子（pre-execute / execute / approval/request）。
 *
 * 覆盖：远程 / 本地 / 非 bash；deny / cancel / ask 合并；根调用合成重派发与防递归；
 * 拒绝不执行；与 dsh-restart-without-approval 的冲突；三种会话沙箱模式都需本插件审批；
 * 官方内部升级只在合成 callId 自动放行；PTC 嵌套 parent.token 覆盖与恢复；缺失沙箱服务 /
 * 工具不支持提权 / 手动补审批失败路径；卸载清理。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'

import { apply } from '../index.ts'
import { createHarness, makeAgent } from './helpers.mjs'
import {
  ASK_PREFIX,
  DANGER_FULL_ACCESS,
  ESCALATION_PREFIX,
  INTERNAL_ESCALATION_PREFIX,
  MAX_DISPLAY_COMMAND,
  bashSupportsEscalation,
  displayCommand,
  errorResult,
  escalatedArguments,
  executionDirectory,
  executionDirectoryEn,
  executionDirectoryZh,
  hostDirectoryLabel,
  isActiveOfficialEscalation,
  justificationFor,
  manualDenialMessage,
  remoteAskDecision,
  remoteAskText,
  remoteBashOf,
  syntheticCall,
  syntheticTargetMatches,
  syntheticTargetOf,
} from '../src/remote-command.ts'

/** 官方 bash 工具定义的最小形状；`escalation: false` 模拟不支持提权的定义。 */
function bashDefinition({ escalation = true, name = 'bash' } = {}) {
  const properties = {
    command: { type: 'string' },
    description: { type: 'string' },
    ...(escalation
      ? { sandbox_permissions: { type: 'string' }, justification: { type: 'string' } }
      : {}),
  }
  return {
    name,
    description: 'bash',
    parameters: { type: 'object', properties, required: ['description', 'command'] },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() { return '' },
  }
}

/** 构造一次远程 bash 的假执行对象。 */
function makeExec(overrides = {}) {
  const { agent } = makeAgent('s-remote')
  return {
    callId: 'call-remote-1',
    name: 'bash',
    arguments: {
      description: 'List home files',
      command: 'pwd && ls -la',
      workdir: '/home/lgz',
      run_in_background: false,
      timeoutMs: 5000,
    },
    agent,
    toolStep: { declarations: [] },
    signal: new AbortController().signal,
    parent: undefined,
    definition: bashDefinition(),
    host: { id: 'ssh-lgz', cwd: '/home/lgz' },
    ...overrides,
  }
}

/** 成功的工具结果。 */
function okResult(value = 'remote-output', extra = {}) {
  return { isError: false, value, content: [{ type: 'text', text: String(value) }], ...extra }
}

/** 假沙箱策略服务：`resolve` 优先级为 request.mode → parent 覆盖 → 会话模式 → 默认模式。 */
function makeSandboxPolicy({ sessionMode = 'workspace-write', defaultMode = 'read-only' } = {}) {
  const overrides = new Map()
  const registerCalls = []
  return {
    overrides,
    registerCalls,
    resolve(request = {}) {
      const parentMode = request.parent === undefined ? undefined : overrides.get(request.parent)
      const mode = request.mode ?? parentMode ?? (request.session === undefined ? defaultMode : sessionMode)
      return { mode, workspaceRoot: '/work' }
    },
    registerExecutionMode(token, mode) {
      registerCalls.push({ action: 'register', token, mode })
      overrides.set(token, mode)
      return () => {
        registerCalls.push({ action: 'dispose', token })
        overrides.delete(token)
      }
    },
  }
}

/** 假审批服务：按顺序返回 `outcomes`，并记录请求。 */
function makeApproval(outcomes = ['allowed-once'], { throws } = {}) {
  const calls = []
  let index = 0
  return {
    calls,
    async request(req) {
      calls.push(req)
      if (throws !== undefined) throw throws
      const outcome = outcomes[Math.min(index, outcomes.length - 1)]
      index += 1
      return outcome
    },
  }
}

/** 带 policy 读取的假 approval 服务（用于 approval=never 分支）；
 *  overrideOf 优先读取会话最新 approval/policy 事件（由假 Session.append 记录），否则退回静态 override。
 */
function makePolicyApproval({ override, configPolicy, outcomes = ['rejected'] } = {}) {
  const calls = []
  const policies = []
  let index = 0
  const service = {
    calls,
    policies,
    config: configPolicy === undefined ? {} : { policy: configPolicy },
    overrideOf(session) {
      const recorded = session?.approvalPolicy
      if (recorded !== undefined) return recorded
      return typeof override === 'function' ? override(session) : override
    },
    async request(req) {
      calls.push(req)
      policies.push(service.overrideOf(req.agent?.session) ?? service.config?.policy ?? 'ask')
      const outcome = outcomes[Math.min(index, outcomes.length - 1)]
      index += 1
      return outcome
    },
  }
  return service
}

/** 会话里 approval/policy 事件的顺序（只取 policy 值）。 */
function policyEvents(session) {
  return session.events.filter(event => event.type === 'approval/policy').map(event => event.data.policy)
}

/** 假 tools 服务：记录 `execute` 输入并交给 `handler` 产出结果。 */
function makeToolsService(handler) {
  const batches = []
  return {
    batches,
    async execute(input) {
      batches.push(input)
      if (handler !== undefined) return await handler(input, this)
      const call = input.calls[0]
      return { results: [{ callId: call.id, result: okResult() }], additionalContexts: [], concluded: false }
    },
  }
}

/** 装配带可观测 tools 钩子的 harness。 */
function setup({ sandboxPolicy, approval, toolsService } = {}) {
  const h = createHarness({ sandboxPolicy, approval, toolsService })
  apply(h.ctx, {})
  const pre = h.toolListener('tools/pre-execute')
  const exec = h.toolListener('tools/execute')
  const approvalRequest = h.toolListener('approval/request')
  assert.equal(typeof pre, 'function')
  assert.equal(typeof exec, 'function')
  assert.equal(typeof approvalRequest, 'function')
  return { h, pre, exec, approvalRequest }
}

// ---------- 纯逻辑 ----------

test('remoteBashOf：只认远程 bash；本地 / 非 bash / 非对象参数返回 undefined；description 仅保留非空字符串原文', () => {
  const remote = remoteBashOf(makeExec())
  assert.deepEqual(remote, {
    callId: 'call-remote-1',
    hostId: 'ssh-lgz',
    hostCwd: '/home/lgz',
    description: 'List home files',
    command: 'pwd && ls -la',
    workdir: '/home/lgz',
    runInBackground: false,
  })
  assert.equal(remoteBashOf(makeExec({ host: undefined })), undefined, '本地 bash 不归本插件')
  assert.equal(remoteBashOf(makeExec({ name: 'read' })), undefined, '非 bash 不归本插件')
  assert.equal(remoteBashOf(makeExec({ arguments: 'not-an-object' })), undefined, '参数非对象交给工具校验')
  assert.equal(remoteBashOf(makeExec({ arguments: { command: 'pwd' } })).description, undefined, '缺失 description')
  assert.equal(remoteBashOf(makeExec({ arguments: { description: '   ', command: 'pwd' } })).description, undefined, '空白 description')
  assert.equal(remoteBashOf(makeExec({ arguments: { description: 42, command: 'pwd' } })).description, undefined, '非字符串 description 忽略')
  assert.equal(
    remoteBashOf(makeExec({ arguments: { description: '  保留 前后空白、中文与特殊字符 & <tag> "引号"  ', command: 'pwd' } })).description,
    '  保留 前后空白、中文与特殊字符 & <tag> "引号"  ',
    'description 原样保留（只做非空判断）',
  )
  const noCwd = remoteBashOf(makeExec({ host: { id: 'ssh-lgz' } }))
  assert.equal(noCwd.hostCwd, undefined)
  assert.equal(hostDirectoryLabel(noCwd), '该主机默认目录')
  assert.equal(hostDirectoryLabel(remote), '/home/lgz')
})

test('displayCommand 截断超长命令并注明原长；escalatedArguments / syntheticCall 保留原参数', () => {
  const long = 'a'.repeat(MAX_DISPLAY_COMMAND + 5)
  const shown = displayCommand(long)
  assert.equal(shown.truncated, true)
  assert.ok(shown.text.includes(`原长 ${long.length} 字符`))
  assert.equal(displayCommand('pwd').truncated, false)

  const info = remoteBashOf(makeExec())
  const merged = escalatedArguments(makeExec().arguments, 'J')
  assert.equal(merged.sandbox_permissions, DANGER_FULL_ACCESS)
  assert.equal(merged.justification, 'J')
  assert.equal(merged.command, 'pwd && ls -la')
  assert.equal(merged.description, 'List home files')
  assert.equal(merged.workdir, '/home/lgz')
  assert.equal(merged.timeoutMs, 5000)
  assert.equal(escalatedArguments(null, 'J'), undefined)

  const original = makeExec()
  const built = syntheticCall(original, justificationFor(info))
  assert.equal(built.call.type, 'tool-call')
  assert.equal(built.call.id, 'call-remote-1')
  assert.equal(built.call.name, 'bash')
  const args = JSON.parse(built.call.arguments)
  assert.equal(args.sandbox_permissions, DANGER_FULL_ACCESS)
  assert.match(args.justification, /dsh-exec-host-access:/)
  assert.match(args.justification, /ssh-lgz/)
  assert.match(args.justification, /\/home\/lgz/)
  assert.equal(args.command, 'pwd && ls -la')
  assert.equal(syntheticCall({ callId: 'c', name: 'bash', arguments: 5 }, 'J'), undefined)
})

test('审批 reason 用本插件前缀（不是 escalate 前缀）；displayReason 以 bash description 为主描述且不重复主机/命令', () => {
  const info = remoteBashOf(makeExec())
  const ask = remoteAskDecision(info, { kind: 'allow' })
  assert.equal(ask.kind, 'ask')
  assert.ok(ask.reason.startsWith(ASK_PREFIX), 'reason 以本插件前缀开头')
  assert.ok(ask.reason.startsWith(`${ASK_PREFIX} List home files`), 'reason 以 description 为主描述')
  assert.equal(ask.reason.startsWith(ESCALATION_PREFIX), false, '绝不能用官方升级前缀')
  assert.match(ask.reason, /ssh-lgz/, '审计 reason 可保留主机 id')
  assert.match(ask.reason, /\/home\/lgz/)
  assert.match(ask.reason, /danger-full-access/)
  assert.match(ask.reason, /pwd && ls -la/)
  assert.match(ask.reason, /工作目录：\/home\/lgz/)
  assert.match(ask.reason, /后台执行：否/)

  assert.equal(
    ask.displayReason.zh,
    'List home files（工作目录：/home/lgz；后台执行：否；仅本次调用以 danger-full-access 运行，会话沙箱模式不变。）',
    '中文展示文案：description + 非重复安全信息',
  )
  assert.equal(
    ask.displayReason.en,
    'List home files (Working directory: /home/lgz; Runs in background: no; This call only runs with danger-full-access; the session\'s sandbox mode stays unchanged.)',
    '英文展示文案：description + 非重复安全信息',
  )
  for (const locale of ['en', 'zh']) {
    const text = ask.displayReason[locale]
    assert.ok(text.startsWith('List home files'), '主描述必须是 bash description 原文')
    assert.match(text, /\/home\/lgz/)
    assert.match(text, /danger-full-access/)
    assert.match(text, locale === 'zh' ? /会话沙箱模式不变/ : /session's sandbox mode stays unchanged/)
    assert.doesNotMatch(text, /ssh-lgz/, '不重复主机名')
    assert.doesNotMatch(text, /命令：|Command:/, '不重复命令前缀')
    assert.doesNotMatch(text, /pwd && ls -la/, '不重复原始命令文本')
  }
})

test('description 原样作为主描述（中英文/特殊字符）；缺失/空白/非字符串时用简洁兜底', () => {
  const special = '部署 “测试” & <tag> / $HOME `echo`；含 emoji 🚀'
  const withSpecial = remoteBashOf(makeExec({ arguments: { description: special, command: 'rm -rf /tmp/x', workdir: '/srv/app', run_in_background: true } }))
  const ask = remoteAskText(withSpecial, { kind: 'allow' })
  assert.ok(ask.displayReason.zh.startsWith(`${special}（工作目录：/srv/app；后台执行：是；`))
  assert.ok(ask.displayReason.en.startsWith(`${special} (Working directory: /srv/app; Runs in background: yes;`))
  assert.ok(ask.reason.startsWith(`${ASK_PREFIX} ${special}`))
  assert.doesNotMatch(ask.displayReason.zh, /ssh-lgz|rm -rf|命令：/)
  assert.doesNotMatch(ask.displayReason.en, /ssh-lgz|rm -rf|Command:/)

  for (const args of [
    { command: 'pwd && ls' },
    { description: '', command: 'pwd && ls' },
    { description: ' \t\n ', command: 'pwd && ls' },
    { description: ['not', 'string'], command: 'pwd && ls' },
  ]) {
    const info = remoteBashOf(makeExec({ arguments: args }))
    const text = remoteAskText(info, { kind: 'allow' })
    assert.ok(text.displayReason.zh.startsWith('远程 bash 命令需要你审批（工作目录：/home/lgz；后台执行：否；'))
    assert.ok(text.displayReason.en.startsWith('Remote bash command requires your approval (Working directory: /home/lgz; Runs in background: no;'))
    assert.match(text.displayReason.zh, /danger-full-access.*会话沙箱模式不变/)
    assert.match(text.displayReason.en, /danger-full-access.*session's sandbox mode stays unchanged/)
    for (const locale of ['en', 'zh']) {
      assert.doesNotMatch(text.displayReason[locale], /ssh-lgz/, '兜底不回退到主机名长句')
      assert.doesNotMatch(text.displayReason[locale], /pwd && ls/, '兜底不回退到原始命令')
      assert.doesNotMatch(text.displayReason[locale], /命令：|Command:/)
    }
    assert.ok(text.reason.startsWith(`${ASK_PREFIX} 远程 bash 命令需要你审批`), '审计 reason 使用同一 description / 兜底主描述')
    assert.match(text.reason, /ssh-lgz/)
    assert.match(text.reason, /pwd && ls/)
  }
})

test('工作目录展示：未给 / 相对 / 绝对 / hostCwd 缺省 / 后台标记都写进审批文案与 justification', () => {
  // 未给 workdir：用 exec.host.cwd。
  const noWorkdir = remoteBashOf(makeExec({ arguments: { description: 'p', command: 'pwd' } }))
  assert.deepEqual(executionDirectory(noWorkdir), { directory: '/home/lgz', relative: false })
  assert.equal(executionDirectoryZh(noWorkdir), '/home/lgz')
  assert.equal(executionDirectoryEn(noWorkdir), '/home/lgz')
  const noWorkdirAsk = remoteAskText(noWorkdir, { kind: 'allow' })
  assert.match(noWorkdirAsk.reason, /工作目录：\/home\/lgz/)
  assert.match(noWorkdirAsk.displayReason.zh, /后台执行：否/)
  assert.match(noWorkdirAsk.displayReason.en, /Working directory: \/home\/lgz; Runs in background: no/)

  // 相对 workdir：posix.join(hostCwd, workdir)。
  const relative = remoteBashOf(makeExec({ arguments: { description: 'p', command: 'ls', workdir: 'tmp/logs', run_in_background: true } }))
  assert.deepEqual(executionDirectory(relative), { directory: '/home/lgz/tmp/logs', relative: false })
  const relativeAsk = remoteAskText(relative, { kind: 'allow' })
  assert.match(relativeAsk.reason, /工作目录：\/home\/lgz\/tmp\/logs/)
  assert.match(relativeAsk.reason, /后台执行：是/)
  assert.match(relativeAsk.displayReason.en, /Working directory: \/home\/lgz\/tmp\/logs; Runs in background: yes/)
  assert.match(relativeAsk.displayReason.zh, /工作目录：\/home\/lgz\/tmp\/logs；后台执行：是/)

  // 绝对 workdir：直接用。
  const absolute = remoteBashOf(makeExec({ arguments: { description: 'p', command: 'ls', workdir: '/srv/app' } }))
  assert.deepEqual(executionDirectory(absolute), { directory: '/srv/app', relative: false })
  const absoluteAsk = remoteAskText(absolute, { kind: 'allow' })
  assert.match(absoluteAsk.reason, /工作目录：\/srv\/app/)
  assert.doesNotMatch(absoluteAsk.reason, /\/home\/lgz\/srv/)

  // hostCwd 缺省：未给 workdir 显示“该主机默认目录”；相对 workdir 保留原值并注明相对目标主机目录。
  const noHostCwd = remoteBashOf(makeExec({ host: { id: 'ssh-lgz' }, arguments: { description: 'p', command: 'pwd' } }))
  assert.deepEqual(executionDirectory(noHostCwd), { directory: undefined, relative: false })
  assert.equal(executionDirectoryZh(noHostCwd), '该主机默认目录')
  assert.equal(executionDirectoryEn(noHostCwd), 'the host default directory')
  const noHostCwdAsk = remoteAskText(noHostCwd, { kind: 'allow' })
  assert.match(noHostCwdAsk.reason, /工作目录：该主机默认目录/)
  assert.match(noHostCwdAsk.displayReason.en, /Working directory: the host default directory/)

  const noHostCwdRelative = remoteBashOf(makeExec({ host: { id: 'ssh-lgz' }, arguments: { description: 'p', command: 'ls', workdir: 'logs' } }))
  assert.deepEqual(executionDirectory(noHostCwdRelative), { directory: 'logs', relative: true })
  assert.equal(executionDirectoryZh(noHostCwdRelative), 'logs（相对目标主机目录）')
  assert.equal(executionDirectoryEn(noHostCwdRelative), 'logs (relative to the target host default directory)')
  const noHostCwdRelativeAsk = remoteAskText(noHostCwdRelative, { kind: 'allow' })
  assert.match(noHostCwdRelativeAsk.reason, /工作目录：logs（相对目标主机目录）/)
  assert.match(noHostCwdRelativeAsk.displayReason.en, /Working directory: logs \(relative to the target host default directory\)/)

  // justification 同样含实际工作目录与后台标记。
  const just = justificationFor(relative)
  assert.match(just, /工作目录 \/home\/lgz\/tmp\/logs/)
  assert.match(just, /后台执行：是/)
})

test('上游 ask 被合并进本插件 reason 与 en/zh displayReason', () => {
  const info = remoteBashOf(makeExec())
  const merged = remoteAskText(info, {
    kind: 'ask',
    reason: 'git push 需要你的许可。',
    displayReason: { en: 'git push needs your permission.', zh: 'git push 需要你的许可。' },
  })
  assert.ok(merged.reason.startsWith(ASK_PREFIX))
  assert.match(merged.reason, /List home files/)
  assert.match(merged.reason, /git push 需要你的许可/)
  assert.equal((merged.reason.match(/git push 需要你的许可/g) ?? []).length, 1, 'reason 与 displayReason.zh 相同时只追加一次')
  for (const locale of ['en', 'zh']) {
    const text = merged.displayReason[locale]
    assert.ok(text.startsWith('List home files'), '主描述仍是 bash description')
    assert.doesNotMatch(text, /ssh-lgz/)
    assert.match(merged.displayReason[locale], /danger-full-access/)
    assert.doesNotMatch(merged.displayReason[locale], /pwd && ls -la/)
    assert.match(merged.displayReason[locale], /git push/)
  }
  assert.equal((merged.displayReason.zh.match(/git push 需要你的许可/g) ?? []).length, 1, '上游 reason 与 zh 相同，只拼一次')
  assert.doesNotMatch(merged.displayReason.zh, /git push needs your permission/, '中文展示取上游 zh 文案')
  assert.equal((merged.displayReason.en.match(/git push needs your permission/g) ?? []).length, 1, '英文 displayReason 不重复')
  assert.match(merged.displayReason.en, /git push 需要你的许可/, '英文展示仍保留上游中文 reason 的理由，不丢信息')
  // 上游只有 reason 没有 displayReason：两种语言也都带上它。
  const onlyReason = remoteAskText(info, { kind: 'ask', reason: '其它 gate 的理由' })
  assert.match(onlyReason.displayReason.zh, /其它 gate 的理由/)
  assert.match(onlyReason.displayReason.en, /其它 gate 的理由/)
  assert.equal((onlyReason.displayReason.zh.match(/其它 gate 的理由/g) ?? []).length, 1)
  assert.equal((onlyReason.displayReason.en.match(/其它 gate 的理由/g) ?? []).length, 1)
  // 上游只有 displayReason、没有 reason：两种语言与审计 reason 都带上，不缺理由。
  const onlyDisplay = remoteAskText(info, { kind: 'ask', displayReason: { en: 'upstream display only', zh: '上游仅展示理由' } })
  assert.match(onlyDisplay.displayReason.zh, /上游仅展示理由/)
  assert.match(onlyDisplay.displayReason.en, /upstream display only/)
  assert.match(onlyDisplay.reason, /上游仅展示理由/)
  assert.ok(onlyDisplay.reason.startsWith(ASK_PREFIX))
  // 上游理由与本插件 description 相同：不重复拼接同一段内容。
  const same = remoteAskText(info, { kind: 'ask', reason: 'List home files' })
  assert.equal((same.displayReason.zh.match(/List home files/g) ?? []).length, 1)
  assert.equal((same.displayReason.en.match(/List home files/g) ?? []).length, 1)
})

test('isActiveOfficialEscalation：只对活动合成 callId + bash + danger-full-access 升级前缀为真', () => {
  const active = new Set(['call-1'])
  assert.equal(isActiveOfficialEscalation({ toolName: 'bash', reason: `${INTERNAL_ESCALATION_PREFIX}: j`, callId: 'call-1' }, active), true)
  assert.equal(isActiveOfficialEscalation({ toolName: 'bash', reason: `${INTERNAL_ESCALATION_PREFIX}: j`, callId: 'call-2' }, active), false)
  assert.equal(isActiveOfficialEscalation({ toolName: 'read', reason: `${INTERNAL_ESCALATION_PREFIX}: j`, callId: 'call-1' }, active), false)
  assert.equal(isActiveOfficialEscalation({ toolName: 'bash', reason: 'escalate sandbox to workspace-write: j', callId: 'call-1' }, active), false)
  assert.equal(isActiveOfficialEscalation({ toolName: 'bash', reason: `${ASK_PREFIX} 远程`, callId: 'call-1' }, active), false, '本插件 gate ask 绝不被自动放行')
  assert.equal(isActiveOfficialEscalation({ toolName: 'bash', reason: `${INTERNAL_ESCALATION_PREFIX}: j` }, active), false)
})

test('bashSupportsEscalation 检查定义中的 sandbox_permissions 与 justification；errorResult 结构明确', () => {
  assert.equal(bashSupportsEscalation(bashDefinition()), true)
  assert.equal(bashSupportsEscalation(bashDefinition({ escalation: false })), false)
  assert.equal(bashSupportsEscalation(undefined), false)
  assert.equal(bashSupportsEscalation({ parameters: { properties: { sandbox_permissions: {} } } }), false)
  assert.equal(bashSupportsEscalation({ parameters: {} }), false)

  const failure = errorResult('命令未执行')
  assert.equal(failure.isError, true)
  assert.deepEqual(failure.content, [{ type: 'text', text: 'Error: 命令未执行' }])
  assert.equal(failure.error.message, '命令未执行')
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    assert.match(manualDenialMessage(outcome), /未执行/)
  }
})

test('syntheticTargetMatches：工具名 / 主机 id / host.cwd（含 undefined 语义）都须匹配', () => {
  const withCwd = syntheticTargetOf(remoteBashOf(makeExec()))
  assert.equal(withCwd.name, 'bash')
  assert.equal(withCwd.hostId, 'ssh-lgz')
  assert.equal(withCwd.hostCwd, '/home/lgz')
  assert.equal(syntheticTargetMatches(makeExec(), withCwd), true)
  assert.equal(syntheticTargetMatches(makeExec({ host: { id: 'ssh-lgz', cwd: '/other' } }), withCwd), false, '同 host 不同 cwd')
  assert.equal(syntheticTargetMatches(makeExec({ host: { id: 'ssh-lgz' } }), withCwd), false, 'cwd 从定义值变 undefined')
  assert.equal(syntheticTargetMatches(makeExec({ host: { id: 'ssh-other', cwd: '/home/lgz' } }), withCwd), false, '不同 host')
  assert.equal(syntheticTargetMatches(makeExec({ name: 'read' }), withCwd), false, '不同工具名')

  const withoutCwd = syntheticTargetOf(remoteBashOf(makeExec({ host: { id: 'ssh-lgz' } })))
  assert.equal(withoutCwd.hostCwd, undefined)
  assert.equal(syntheticTargetMatches(makeExec({ host: { id: 'ssh-lgz' } }), withoutCwd), true, 'undefined 只匹配 undefined')
  assert.equal(syntheticTargetMatches(makeExec({ host: { id: 'ssh-lgz', cwd: '/home/lgz' } }), withoutCwd), false)
})

// ---------- pre-execute 钩子 ----------

test('pre-execute 以 prepend 注册；本地 bash / 非 bash 原样交给上游', async () => {
  const { h, pre } = setup()
  assert.equal(h.toolEntries('tools/pre-execute')[0].options.prepend, true)
  let calls = 0
  const upstream = { kind: 'allow' }
  const next = async () => { calls += 1; return upstream }

  const local = await pre(makeExec({ host: undefined }), next)
  assert.equal(local, upstream)
  const other = await pre(makeExec({ name: 'read' }), next)
  assert.equal(other, upstream)
  assert.equal(calls, 2)
})

test('远程 bash：上游 deny / cancel 原样返回；allow / ask 都转成本插件 ask', async () => {
  const { pre } = setup()
  const deny = { kind: 'deny', reason: 'upstream deny', info: { name: 'X', code: 'Y' } }
  assert.equal(await pre(makeExec(), async () => deny), deny)
  const cancel = { kind: 'cancel' }
  assert.equal(await pre(makeExec(), async () => cancel), cancel)

  const allowAsk = await pre(makeExec(), async () => ({ kind: 'allow' }))
  assert.equal(allowAsk.kind, 'ask')
  assert.ok(allowAsk.reason.startsWith(ASK_PREFIX))
  assert.equal(allowAsk.reason.startsWith(ESCALATION_PREFIX), false)
  assert.ok(allowAsk.displayReason.zh.startsWith('List home files（工作目录：/home/lgz；后台执行：否；'), 'displayReason 以 bash description 开头')
  assert.doesNotMatch(allowAsk.displayReason.zh, /ssh-lgz|pwd && ls -la|命令：/, '展示文案不重复主机名与命令')
  assert.match(allowAsk.displayReason.zh, /danger-full-access/)
  assert.match(allowAsk.displayReason.zh, /会话沙箱模式不变/)

  const merged = await pre(makeExec(), async () => ({
    kind: 'ask',
    reason: 'git push 需要许可',
    displayReason: { en: 'git push needs approval', zh: 'git push 需要许可' },
  }))
  assert.equal(merged.kind, 'ask')
  assert.ok(merged.reason.startsWith(ASK_PREFIX))
  assert.match(merged.reason, /List home files/)
  assert.match(merged.reason, /ssh-lgz/)
  assert.match(merged.reason, /git push 需要许可/)
  assert.match(merged.displayReason.en, /git push needs approval/)
  assert.match(merged.displayReason.zh, /git push 需要许可/)
  assert.doesNotMatch(merged.displayReason.zh, /ssh-lgz|pwd && ls -la|命令：/)
  assert.ok(merged.displayReason.zh.startsWith('List home files（工作目录：/home/lgz；后台执行：否；'))
})

test('read-only / workspace-write / danger-full-access 会话都先要本插件审批', async () => {
  for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
    const { pre } = setup({ sandboxPolicy: makeSandboxPolicy({ sessionMode: mode }) })
    const decision = await pre(makeExec(), async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'ask', `${mode} 仍应由本插件 ask`)
    assert.match(decision.reason, /danger-full-access/)
  }
})

test('approval 策略 never：pre-execute 临时切 ask 弹审批卡；allowed 记 gate、恢复 never 并继续合成执行；上游 ask 理由合并', async () => {
  const approvalNever = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const toolsService = makeToolsService()
  const { pre, exec } = setup({ approval: approvalNever, sandboxPolicy: makeSandboxPolicy({ sessionMode: 'danger-full-access' }), toolsService })
  const original = makeExec({ callId: 'call-never' })
  let nextCalls = 0
  const upstreamAsk = { kind: 'ask', reason: '上游审批理由', displayReason: { en: 'upstream reason', zh: '上游显示文案' } }
  const decision = await pre(original, async () => { nextCalls += 1; return upstreamAsk })
  assert.deepEqual(decision, { kind: 'allow' }, 'never 获批后直接 allow，不再走 pipeline 的 ask')
  assert.equal(nextCalls, 1, '仍先 await next()')
  assert.equal(approvalNever.calls.length, 1, '实际调用了 approval.request（会弹审批卡）')
  const request = approvalNever.calls[0]
  assert.equal(request.agent, original.agent)
  assert.equal(request.toolName, 'bash')
  assert.equal(request.callId, 'call-never')
  assert.equal(request.signal, original.signal)
  assert.ok(request.reason.startsWith(ASK_PREFIX))
  assert.match(request.reason, /上游审批理由/, '上游 ask 理由并入审计 reason')
  assert.match(request.displayReason.zh, /上游显示文案/, '上游 ask 文案并入卡片 displayReason')
  assert.match(request.displayReason.zh, /danger-full-access/)
  assert.deepEqual(approvalNever.policies, ['ask'], 'approval.request 调用期间会话策略为 ask')
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'], '请求前切 ask，结束后恢复 never')
  assert.equal(approvalNever.overrideOf(original.agent.session), 'never')

  // pre 已记 gate；wrapper 直接合成执行（danger-full-access 模式无需再临时切策略）。
  const result = await exec(original, async () => { throw new Error('不应调用原始 next') })
  assert.equal(result.isError, false)
  assert.equal(toolsService.batches.length, 1)
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'], 'danger-full-access 合成批次不额外切策略')
})

test('approval 策略 never：rejected / unavailable 返回 deny，cancelled 返回 cancel；不记 gate；上游 deny/cancel 原样返回', async () => {
  for (const outcome of ['rejected', 'unavailable']) {
    const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: [outcome] })
    const toolsService = makeToolsService(async () => { throw new Error('不应合成执行') })
    const { pre, exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy(), toolsService })
    const original = makeExec({ callId: `call-never-${outcome}` })
    const decision = await pre(original, async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'deny', `${outcome} 失败关闭`)
    assert.ok(decision.reason.startsWith(ASK_PREFIX))
    assert.match(decision.reason, /未执行/)
    assert.equal(approval.calls.length, 1)
    assert.deepEqual(approval.policies, ['ask'])
    assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'])

    // 未记 gate：wrapper 被直接调用时也会重新临时切 ask 手动补审批并失败关闭，不执行。
    let wrapperNext = 0
    const result = await exec(original, async () => { wrapperNext += 1; return okResult('不应执行') })
    assert.equal(result.isError, true)
    assert.equal(approval.calls.length, 2)
    assert.deepEqual(approval.policies, ['ask', 'ask'])
    assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never', 'ask', 'never'])
    assert.equal(wrapperNext, 0)
    assert.equal(toolsService.batches.length, 0)
  }

  const cancelled = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['cancelled'] })
  const { pre: preCancelled, exec: execCancelled } = setup({ approval: cancelled, sandboxPolicy: makeSandboxPolicy() })
  const cancelledExec = makeExec({ callId: 'call-never-cancelled' })
  assert.deepEqual(await preCancelled(cancelledExec, async () => ({ kind: 'allow' })), { kind: 'cancel' })
  assert.deepEqual(policyEvents(cancelledExec.agent.session), ['ask', 'never'])
  let nextC = 0
  const cancelledResult = await execCancelled(cancelledExec, async () => { nextC += 1; return okResult('不应执行') })
  assert.equal(cancelledResult.isError, true)
  assert.equal(nextC, 0)

  // 上游 deny / cancel 原样返回，不弹审批。
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const { pre } = setup({ approval, sandboxPolicy: makeSandboxPolicy() })
  const upstreamDeny = { kind: 'deny', reason: 'upstream' }
  assert.equal(await pre(makeExec({ callId: 'call-never-upstream-deny' }), async () => upstreamDeny), upstreamDeny)
  const upstreamCancel = { kind: 'cancel' }
  assert.equal(await pre(makeExec({ callId: 'call-never-upstream-cancel' }), async () => upstreamCancel), upstreamCancel)
  assert.equal(approval.calls.length, 0, '上游 deny/cancel 不弹本插件审批')
})

test('approval 策略 never：无会话 override、部署 config.policy=never 也弹审批；override=ask 压过 config never 仍走 ask；approval 缺席保持 ask', async () => {
  const configNever = makePolicyApproval({ override: undefined, configPolicy: 'never', outcomes: ['allowed-once'] })
  const { pre: preConfig } = setup({ approval: configNever, sandboxPolicy: makeSandboxPolicy() })
  const configExec = makeExec({ callId: 'call-config-never' })
  const d2 = await preConfig(configExec, async () => ({ kind: 'allow' }))
  assert.deepEqual(d2, { kind: 'allow' })
  assert.equal(configNever.calls.length, 1)
  assert.deepEqual(configNever.policies, ['ask'])
  assert.deepEqual(policyEvents(configExec.agent.session), ['ask', 'never'])
  assert.equal(configNever.overrideOf(configExec.agent.session), 'never')

  // 上游本身是 ask：never 下仍弹卡并把上游理由并入请求。
  const configNever2 = makePolicyApproval({ override: undefined, configPolicy: 'never', outcomes: ['allowed-once'] })
  const { pre: preConfig2 } = setup({ approval: configNever2, sandboxPolicy: makeSandboxPolicy() })
  const d2b = await preConfig2(makeExec({ callId: 'call-config-never-upstream-ask' }), async () => ({ kind: 'ask', reason: '上游 ask' }))
  assert.deepEqual(d2b, { kind: 'allow' })
  assert.match(configNever2.calls[0].reason, /上游 ask/)

  // 会话 override=ask 压过 config never：保持现有 ask 路径（不提前调用 approval.request）。
  const overrideAsk = makePolicyApproval({ override: 'ask', configPolicy: 'never' })
  const { pre: preAsk } = setup({ approval: overrideAsk, sandboxPolicy: makeSandboxPolicy() })
  const overrideExec = makeExec({ callId: 'call-override-ask' })
  const d3 = await preAsk(overrideExec, async () => ({ kind: 'allow' }))
  assert.equal(d3.kind, 'ask')
  assert.equal(overrideAsk.calls.length, 0)
  assert.deepEqual(policyEvents(overrideExec.agent.session), [])

  // approval 服务缺席：保持现有行为（ask，由 pipeline 失败关闭）。
  const fourth = setup({ sandboxPolicy: makeSandboxPolicy() })
  const d4 = await fourth.pre(makeExec({ callId: 'call-no-approval-service' }), async () => ({ kind: 'allow' }))
  assert.equal(d4.kind, 'ask')
})

test('approval 策略 never：写入 approval/policy 失败时告警并失败关闭（不弹审批、不执行）', async () => {
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const toolsService = makeToolsService(async () => { throw new Error('不应合成执行') })
  const { h, pre, exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy(), toolsService })
  const original = makeExec({ callId: 'call-append-fail' })
  original.agent.session.append = () => { throw new Error('append boom') }
  const decision = await pre(original, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.ok(decision.reason.startsWith(ASK_PREFIX))
  assert.match(decision.reason, /append boom/)
  assert.equal(approval.calls.length, 0, '未切到 ask 不调用 approval.request')
  assert.ok(h.warnings.some(line => line.includes('append boom')), '写入失败告警')

  let wrapperNext = 0
  const wrapperResult = await exec(original, async () => { wrapperNext += 1; return okResult('不应执行') })
  assert.equal(wrapperResult.isError, true)
  assert.match(wrapperResult.content[0].text, /append boom/)
  assert.equal(approval.calls.length, 0)
  assert.equal(wrapperNext, 0)
  assert.equal(toolsService.batches.length, 0)
})

// ---------- approval/request 监听器 ----------

test('approval/request 以 prepend 注册；活动合成 callId 的官方升级才自动 allowed-once', async () => {
  let seenInside = null
  const toolsService = makeToolsService(async (input) => {
    const approvalEntry = h.toolEntries('approval/request')[0]
    assert.equal(approvalEntry.options.prepend, true, '内部升级自动放行必须 prepend 在官方 Web 转发之前')
    const approvalRequest = approvalEntry.callback
    let nextCalls = 0
    const next = async () => { nextCalls += 1; return 'unavailable' }
    seenInside = {
      active: await approvalRequest({ toolName: 'bash', reason: `${INTERNAL_ESCALATION_PREFIX}: ${JSON.parse(input.calls[0].arguments).justification}`, callId: 'call-remote-1' }, next),
      wrongCall: await approvalRequest({ toolName: 'bash', reason: `${INTERNAL_ESCALATION_PREFIX}: j`, callId: 'call-other' }, next),
      wrongTool: await approvalRequest({ toolName: 'read', reason: `${INTERNAL_ESCALATION_PREFIX}: j`, callId: 'call-remote-1' }, next),
      ownGate: await approvalRequest({ toolName: 'bash', reason: `${ASK_PREFIX} 远程`, callId: 'call-remote-1' }, next),
      nextCalls,
    }
    return { results: [{ callId: input.calls[0].id, result: okResult() }], additionalContexts: [], concluded: false }
  })
  const { h, pre, exec } = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService })
  assert.equal(h.toolEntries('approval/request')[0].options.prepend, true)
  const ask = await pre(makeExec(), async () => ({ kind: 'allow' }))
  assert.equal(ask.kind, 'ask')
  const result = await exec(makeExec(), async () => { throw new Error('原调用不应分发') })
  assert.equal(result.isError, false)
  assert.deepEqual(seenInside, {
    active: 'allowed-once',
    wrongCall: 'unavailable',
    wrongTool: 'unavailable',
    ownGate: 'unavailable',
    nextCalls: 3,
  })

  // 合成集合之外（活动集合为空）一律交给 next()。
  const approvalRequest = h.toolListener('approval/request')
  let outsideNext = 0
  const outside = await approvalRequest({ toolName: 'bash', reason: `${INTERNAL_ESCALATION_PREFIX}: j`, callId: 'call-remote-1' }, async () => { outsideNext += 1; return 'rejected' })
  assert.equal(outside, 'rejected')
  assert.equal(outsideNext, 1)

  // 本地 ds restart 的升级（callId 不在合成集合）交还 next()，仍由 dsh-restart-without-approval 认领。
  const localEscalation = await approvalRequest({ toolName: 'bash', reason: 'escalate sandbox to danger-full-access: ds restart', callId: 'local-call' }, async () => 'allowed-once-by-restart')
  assert.equal(localEscalation, 'allowed-once-by-restart')
})

// ---------- 根调用合成重派发 ----------

test('根远程 bash：同 callId、无 log、注入 danger-full-access，结果与 additionalContexts 传播；合成分支防递归', async () => {
  const { agent } = makeAgent('s-root')
  const original = makeExec({ callId: 'call-root', agent })
  const contexts = [{ role: 'user', content: 'ctx-from-batch' }]
  let syntheticResult = okResult('synthetic-ok')
  let innerSeen = null
  const toolsService = makeToolsService(async (input) => {
    const call = input.calls[0]
    const args = JSON.parse(call.arguments)
    innerSeen = { input, args }
    // 模拟真实 pipeline 对合成调用的二次分派：pre-execute 直接 allow（不调用 next），execute wrapper 直接 next()。
    let preNextCalls = 0
    const preDecision = await h.toolListener('tools/pre-execute')({
      ...original,
      arguments: args,
      callId: call.id,
      agent: input.agent,
      toolStep: input.toolStep,
      signal: input.signal,
    }, async () => { preNextCalls += 1; return { kind: 'ask', reason: '不应再问' } })
    let dispatchCalls = 0
    const wrapperResult = await h.toolListener('tools/execute')({
      ...original,
      arguments: args,
      callId: call.id,
      agent: input.agent,
      toolStep: input.toolStep,
      signal: input.signal,
    }, async () => { dispatchCalls += 1; return syntheticResult })
    innerSeen = { input, args, preDecision, preNextCalls, dispatchCalls, wrapperResult }
    return { results: [{ callId: call.id, result: okResult('synthetic-ok') }], additionalContexts: contexts, concluded: false }
  })
  const { h, pre, exec } = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService })
  assert.equal((await pre(original, async () => ({ kind: 'allow' }))).kind, 'ask')

  let originalNext = 0
  const result = await exec(original, async () => { originalNext += 1; return okResult('original') })

  assert.equal(originalNext, 0, '根调用不执行原来的分发分支')
  assert.equal(toolsService.batches.length, 1, '只合成一次，不递归')
  assert.equal(Object.hasOwn(innerSeen.input, 'log'), false, '合成调用无 log')
  assert.equal(innerSeen.input.agent, agent)
  assert.equal(innerSeen.input.toolStep, original.toolStep)
  assert.equal(innerSeen.input.signal, original.signal)
  assert.equal(innerSeen.input.calls.length, 1)
  assert.equal(innerSeen.input.calls[0].type, 'tool-call')
  assert.equal(innerSeen.input.calls[0].id, 'call-root')
  assert.equal(innerSeen.input.calls[0].name, 'bash')
  assert.equal(innerSeen.args.command, original.arguments.command)
  assert.equal(innerSeen.args.workdir, '/home/lgz')
  assert.equal(innerSeen.args.timeoutMs, 5000)
  assert.equal(innerSeen.args.sandbox_permissions, DANGER_FULL_ACCESS)
  assert.match(innerSeen.args.justification, /dsh-exec-host-access:/)
  assert.equal(innerSeen.preDecision.kind, 'allow', '合成调用在 pre-execute 直接 allow')
  assert.equal(innerSeen.preNextCalls, 0)
  assert.equal(innerSeen.dispatchCalls, 1, '合成调用 wrapper 只 next()，不再重派发')
  assert.equal(innerSeen.wrapperResult.isError, false)
  assert.equal(result.isError, false)
  assert.deepEqual(result.additionalContexts, contexts, 'batch.additionalContexts 传播到返回结果')
  assert.deepEqual(result.content, syntheticResult.content)
})

test('合成结果自带 additionalContexts 时不重复追加 batch 的同一上下文', async () => {
  const contexts = [{ role: 'user', content: 'same' }]
  const toolsService = makeToolsService(async (input) => ({
    results: [{ callId: input.calls[0].id, result: okResult('ok', { additionalContexts: contexts }) }],
    additionalContexts: contexts,
    concluded: false,
  }))
  const { pre, exec } = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService })
  const original = makeExec({ callId: 'call-ctx' })
  await pre(original, async () => ({ kind: 'allow' }))
  const result = await exec(original, async () => okResult('unused'))
  assert.deepEqual(result.additionalContexts, contexts)
})

test('合成调用的主机与原审批不一致时拒绝（pre-execute deny / wrapper 失败），不执行', async () => {
  let result = null
  const toolsService = makeToolsService(async (input) => {
    const args = JSON.parse(input.calls[0].arguments)
    // 模拟宿主在审批后把会话切到本机：合成调用 host 变成 undefined。
    const syntheticLocal = { ...makeExec(), arguments: args, callId: input.calls[0].id, host: undefined }
    let nextCalls = 0
    const preDecision = await h.toolListener('tools/pre-execute')(syntheticLocal, async () => { nextCalls += 1; return { kind: 'allow' } })
    const wrapperResult = await h.toolListener('tools/execute')(syntheticLocal, async () => { nextCalls += 1; return okResult('不应执行') })
    result = { preDecision, nextCalls, wrapperResult }
    return { results: [{ callId: input.calls[0].id, result: wrapperResult }], additionalContexts: [], concluded: false }
  })
  const { h, pre, exec } = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService })
  const original = makeExec({ callId: 'call-host-switch' })
  await pre(original, async () => ({ kind: 'allow' }))
  const out = await exec(original, async () => okResult('unused'))
  assert.equal(result.preDecision.kind, 'deny')
  assert.equal(result.nextCalls, 0, 'pre-execute deny 与 wrapper 失败都直接返回，均不调用 next()')
  assert.equal(result.wrapperResult.isError, true)
  assert.equal(out.isError, true)
  assert.match(out.content[0].text, /与原审批不一致/)
})

test('合成调用同 host 但 cwd 不同时拒绝（pre-execute deny / wrapper 失败），不执行', async () => {
  let seen = null
  let hRef = null
  const toolsService = makeToolsService(async (input) => {
    const args = JSON.parse(input.calls[0].arguments)
    const syntheticOtherCwd = { ...makeExec(), arguments: args, callId: input.calls[0].id, host: { id: 'ssh-lgz', cwd: '/tmp/other' } }
    let nextCalls = 0
    const preDecision = await hRef.toolListener('tools/pre-execute')(syntheticOtherCwd, async () => { nextCalls += 1; return { kind: 'allow' } })
    const wrapperResult = await hRef.toolListener('tools/execute')(syntheticOtherCwd, async () => { nextCalls += 1; return okResult('不应执行') })
    seen = { preDecision, nextCalls, wrapperResult }
    return { results: [{ callId: input.calls[0].id, result: wrapperResult }], additionalContexts: [], concluded: false }
  })
  const { h, pre, exec } = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService })
  hRef = h
  const original = makeExec({ callId: 'call-cwd-mismatch' })
  await pre(original, async () => ({ kind: 'allow' }))
  const out = await exec(original, async () => okResult('unused'))
  assert.equal(seen.preDecision.kind, 'deny')
  assert.match(seen.preDecision.reason, /工具名 \/ 主机 \/ 目录/)
  assert.equal(seen.nextCalls, 0)
  assert.equal(seen.wrapperResult.isError, true)
  assert.match(seen.wrapperResult.content[0].text, /目录/)
  assert.equal(out.isError, true)
})

// ---------- 拒绝 / 手动补审批 ----------

test('外层 ask 被拒绝（模拟 pipeline serviceAsk）：不进入 wrapper、不调用 tools.execute；拒绝后 gate 记录清除', async () => {
  const approval = makeApproval(['rejected', 'rejected'])
  const toolsService = makeToolsService(async () => { throw new Error('不应合成执行') })
  const { pre, exec, approvalRequest } = setup({ approval, sandboxPolicy: makeSandboxPolicy(), toolsService })
  const original = makeExec({ callId: 'call-rejected' })
  const ask = await pre(original, async () => ({ kind: 'allow' }))
  assert.equal(ask.kind, 'ask')
  // 模拟 ApprovalService.decide：本插件 approval/request 监听先跑（prepend），再交给浏览器应答者（这里用假 approval.request 结果代替）。
  const outcome = await approvalRequest(
    { agent: original.agent, toolName: 'bash', callId: original.callId, reason: ask.reason, displayReason: ask.displayReason, signal: original.signal },
    async () => await approval.request({ agent: original.agent, toolName: 'bash', callId: original.callId, reason: ask.reason, displayReason: ask.displayReason, signal: original.signal }),
  )
  assert.equal(outcome, 'rejected')
  // pipeline 只在 allowed-once 后进入 tools/execute；拒绝时 wrapper 不会运行。
  assert.equal(approval.calls.length, 1)
  assert.equal(toolsService.batches.length, 0)
  // 拒绝后本插件 gate 预记录已清除：即使 wrapper 被误调用，也会重新手动补审批并失败关闭，不会执行。
  let nextCalls = 0
  const wrapperOutcome = await exec(original, async () => { nextCalls += 1; return okResult('不应执行') })
  assert.equal(approval.calls.length, 2, '拒绝清记录后 wrapper 需重新手动审批')
  assert.equal(nextCalls, 0)
  assert.equal(wrapperOutcome.isError, true)
  assert.equal(toolsService.batches.length, 0)
})

test('wrapper 发现外层 gate 未记录：手动 ctx.approval.request 补一次；allowed-once 后继续，拒绝时失败关闭', async () => {
  const allowed = makeApproval(['allowed-once'])
  const toolsService = makeToolsService()
  const first = setup({ approval: allowed, sandboxPolicy: makeSandboxPolicy(), toolsService })
  const original = makeExec({ callId: 'call-manual-ok' })
  let nextCalls = 0
  const out = await first.exec(original, async () => { nextCalls += 1; return okResult('original') })
  assert.equal(out.isError, false)
  assert.equal(nextCalls, 0)
  assert.equal(allowed.calls.length, 1)
  assert.equal(allowed.calls[0].toolName, 'bash')
  assert.equal(allowed.calls[0].callId, 'call-manual-ok')
  assert.equal(allowed.calls[0].agent, original.agent)
  assert.equal(allowed.calls[0].signal, original.signal)
  assert.ok(allowed.calls[0].reason.startsWith(ASK_PREFIX))
  assert.equal(allowed.calls[0].reason.startsWith(ESCALATION_PREFIX), false)
  assert.match(allowed.calls[0].displayReason.zh, /danger-full-access/)
  assert.equal(toolsService.batches.length, 1, '补审批通过后照常合成执行')

  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    const approval = makeApproval([outcome])
    const service = makeToolsService(async () => { throw new Error('不应合成执行') })
    const { exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy(), toolsService: service })
    let nextC = 0
    const rejected = await exec(makeExec({ callId: `call-manual-${outcome}` }), async () => { nextC += 1; return okResult('不应执行') })
    assert.equal(rejected.isError, true, `${outcome} 失败关闭`)
    assert.match(rejected.content[0].text, /未执行/)
    assert.equal(approval.calls.length, 1)
    assert.equal(nextC, 0)
    assert.equal(service.batches.length, 0)
  }
})

test('手动补审批：缺少审批服务 / 缺少 Agent / approval.request 抛错都失败关闭，不执行', async () => {
  const service = makeToolsService(async () => { throw new Error('不应合成执行') })
  const missing = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService: service })
  let nextCalls = 0
  const noService = await missing.exec(makeExec({ callId: 'call-no-approval' }), async () => { nextCalls += 1; return okResult() })
  assert.equal(noService.isError, true)
  assert.match(noService.content[0].text, /审批/)

  const approval = makeApproval(['allowed-once'])
  const second = setup({ approval, sandboxPolicy: makeSandboxPolicy(), toolsService: service })
  const noAgent = await second.exec(makeExec({ callId: 'call-no-agent', agent: undefined }), async () => { nextCalls += 1; return okResult() })
  assert.equal(noAgent.isError, true)
  assert.equal(approval.calls.length, 0)

  const throwing = setup({ approval: makeApproval(['allowed-once'], { throws: new Error('no open turn') }), sandboxPolicy: makeSandboxPolicy(), toolsService: service })
  const threw = await throwing.exec(makeExec({ callId: 'call-throw' }), async () => { nextCalls += 1; return okResult() })
  assert.equal(threw.isError, true)
  assert.match(threw.content[0].text, /no open turn/)
  assert.equal(nextCalls, 0)
})

test('wrapper manualApproval 在 never 下临时切 ask 弹审批；allowed 继续、非 allowed 失败关闭，策略恢复 never', async () => {
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const toolsService = makeToolsService()
  const { exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy({ sessionMode: 'danger-full-access' }), toolsService })
  const original = makeExec({ callId: 'call-manual-never' })
  const out = await exec(original, async () => { throw new Error('原始调用不应执行') })
  assert.equal(out.isError, false)
  assert.equal(approval.calls.length, 1)
  assert.deepEqual(approval.policies, ['ask'])
  assert.equal(approval.calls[0].agent, original.agent)
  assert.equal(approval.calls[0].callId, 'call-manual-never')
  assert.equal(approval.calls[0].signal, original.signal)
  assert.ok(approval.calls[0].reason.startsWith(ASK_PREFIX))
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'])
  assert.equal(approval.overrideOf(original.agent.session), 'never')
  assert.equal(toolsService.batches.length, 1)

  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    const denyApproval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: [outcome] })
    const service = makeToolsService(async () => { throw new Error('不应合成执行') })
    const { exec: denyExec } = setup({ approval: denyApproval, sandboxPolicy: makeSandboxPolicy(), toolsService: service })
    const denyOriginal = makeExec({ callId: `call-manual-never-${outcome}` })
    const denied = await denyExec(denyOriginal, async () => { throw new Error('原始调用不应执行') })
    assert.equal(denied.isError, true, `${outcome} 失败关闭`)
    assert.match(denied.content[0].text, /未执行/)
    assert.equal(denyApproval.calls.length, 1)
    assert.deepEqual(denyApproval.policies, ['ask'])
    assert.deepEqual(policyEvents(denyOriginal.agent.session), ['ask', 'never'])
    assert.equal(denyApproval.overrideOf(denyOriginal.agent.session), 'never')
    assert.equal(service.batches.length, 0)
  }
})

test('根调用合成执行：workspace-write + never 时 batch 期间临时 ask，结束后恢复 never；batch 抛错也释放租约', async () => {
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  let original
  let policyDuringBatch = null
  const toolsService = makeToolsService(async (input) => {
    policyDuringBatch = approval.overrideOf(original.agent.session)
    return { results: [{ callId: input.calls[0].id, result: okResult() }], additionalContexts: [], concluded: false }
  })
  const { pre, exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy({ sessionMode: 'workspace-write' }), toolsService })
  original = makeExec({ callId: 'call-root-ws-never' })
  assert.deepEqual(await pre(original, async () => ({ kind: 'allow' })), { kind: 'allow' })
  assert.equal(approval.overrideOf(original.agent.session), 'never')
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'])

  const result = await exec(original, async () => { throw new Error('原始 next 不应执行') })
  assert.equal(result.isError, false)
  assert.equal(policyDuringBatch, 'ask', '合成批次期间会话策略为 ask')
  assert.equal(approval.overrideOf(original.agent.session), 'never', '批次结束后恢复 never')
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never', 'ask', 'never'])
  assert.equal(toolsService.batches.length, 1)

  // batch 抛错也要释放合成批次的 ask 租约。
  const failingApproval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const failingService = makeToolsService(async () => { throw new Error('batch boom') })
  const failing = setup({ approval: failingApproval, sandboxPolicy: makeSandboxPolicy({ sessionMode: 'workspace-write' }), toolsService: failingService })
  const failingOriginal = makeExec({ callId: 'call-root-ws-never-throw' })
  assert.deepEqual(await failing.pre(failingOriginal, async () => ({ kind: 'allow' })), { kind: 'allow' })
  await assert.rejects(failing.exec(failingOriginal, async () => { throw new Error('原始 next 不应执行') }), /batch boom/)
  assert.equal(failingApproval.overrideOf(failingOriginal.agent.session), 'never')
  assert.deepEqual(policyEvents(failingOriginal.agent.session), ['ask', 'never', 'ask', 'never'])
})

test('根调用合成执行：danger-full-access + never 时 batch 期间不额外切策略', async () => {
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  let original
  let policyDuringBatch = null
  const toolsService = makeToolsService(async (input) => {
    policyDuringBatch = approval.overrideOf(original.agent.session)
    return { results: [{ callId: input.calls[0].id, result: okResult() }], additionalContexts: [], concluded: false }
  })
  const { pre, exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy({ sessionMode: 'danger-full-access' }), toolsService })
  original = makeExec({ callId: 'call-root-full-never' })
  assert.deepEqual(await pre(original, async () => ({ kind: 'allow' })), { kind: 'allow' })
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'])
  const result = await exec(original, async () => { throw new Error('原始 next 不应执行') })
  assert.equal(result.isError, false)
  assert.equal(policyDuringBatch, 'never', 'danger-full-access 模式合成批次无需临时切 ask')
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'])
  assert.equal(approval.overrideOf(original.agent.session), 'never')
  assert.equal(toolsService.batches.length, 1)
})

test('合成批次内部升级自动放行后立即释放 ask 租约（命令期间已恢复 never），finally 不重复写事件', async () => {
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  let original
  let hRef
  let escalationOutcome = null
  let policyAfterEscalation = null
  const toolsService = makeToolsService(async (input) => {
    // 模拟合成 bash 执行前的官方沙箱升级审批：由本插件 approval/request 监听器自动放行。
    const approvalRequest = hRef.toolListener('approval/request')
    escalationOutcome = await approvalRequest(
      {
        agent: original.agent,
        toolName: 'bash',
        callId: original.callId,
        reason: `${ESCALATION_PREFIX}${DANGER_FULL_ACCESS}: 合成远程 bash`,
      },
      async () => 'unavailable',
    )
    policyAfterEscalation = approval.overrideOf(original.agent.session)
    return { results: [{ callId: input.calls[0].id, result: okResult() }], additionalContexts: [], concluded: false }
  })
  const { h, pre, exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy({ sessionMode: 'workspace-write' }), toolsService })
  hRef = h
  original = makeExec({ callId: 'call-early-release' })
  h.attachSession(original.agent.session)
  assert.deepEqual(await pre(original, async () => ({ kind: 'allow' })), { kind: 'allow' })
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never'])
  const result = await exec(original, async () => { throw new Error('原始 next 不应执行') })
  assert.equal(result.isError, false)
  assert.equal(escalationOutcome, 'allowed-once')
  assert.equal(policyAfterEscalation, 'never', '自动放行内部升级后立即恢复 never，命令执行期间不再保持 ask')
  assert.deepEqual(policyEvents(original.agent.session), ['ask', 'never', 'ask', 'never'], 'finally 幂等兜底，不重复写事件')
  assert.equal(approval.overrideOf(original.agent.session), 'never')
})

test('never 租约期间外部 approval/policy / permission/preset / sandbox/mode 变更：释放不写回 never，保留外部策略', async () => {
  for (const externalEvent of ['approval/policy', 'permission/preset', 'sandbox/mode']) {
    const deferred = []
    const approval = {
      config: { policy: 'ask' },
      overrideOf(session) { return session?.approvalPolicy ?? 'never' },
      request(req) {
        return new Promise((resolve) => { deferred.push({ req, resolve }) })
      },
    }
    const { h, pre } = setup({ approval, sandboxPolicy: makeSandboxPolicy() })
    const { agent } = makeAgent(`s-ext-${externalEvent.replace('/', '-')}`)
    h.attachSession(agent.session)
    const original = makeExec({ callId: `call-ext-${externalEvent.replace('/', '-')}`, agent })
    const pending = pre(original, async () => ({ kind: 'allow' }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(agent.session.approvalPolicy, 'ask')
    assert.equal(deferred.length, 1)
    // 审批等待期间模拟用户切换权限预设或外部写入策略：外部状态改为 ask（如 workspace-write 预设），
    // 并派发一条外部权限事件。
    agent.session.approvalPolicy = 'ask'
    const data = externalEvent === 'approval/policy'
      ? { policy: 'ask' }
      : externalEvent === 'permission/preset'
        ? { preset: 'workspace-write' }
        : { mode: 'workspace-write' }
    h.emit('session/event', agent.session, { type: externalEvent, data })
    deferred[0].resolve('allowed-once')
    assert.deepEqual(await pending, { kind: 'allow' })
    assert.equal(agent.session.approvalPolicy, 'ask', '不覆盖外部切换后的策略')
    assert.deepEqual(policyEvents(agent.session), ['ask'], '不写回 never')
    assert.ok(h.warnings.some(line => line.includes('不写回 never')), '记录保留外部策略的日志')
  }
})

test('never 租约归还保留原 approval/policy 的 delegation source；未知来源不带 source', async () => {
  const approval = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const { h, pre } = setup({ approval, sandboxPolicy: makeSandboxPolicy() })
  const original = makeExec({ callId: 'call-delegation-source' })
  h.attachSession(original.agent.session)
  const delegation = { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }
  original.agent.session.events.push(delegation)
  original.agent.session.approvalPolicy = 'never'
  h.emit('session/event', original.agent.session, delegation)
  assert.deepEqual(await pre(original, async () => ({ kind: 'allow' })), { kind: 'allow' })
  const restored = original.agent.session.events
    .filter(event => event.type === 'approval/policy')
    .map(event => event.data)
  assert.deepEqual(restored, [
    { policy: 'never', source: 'delegation' },
    { policy: 'ask' },
    { policy: 'never', source: 'delegation' },
  ])

  // 没有跟踪到来源时，恢复事件不带 source。
  const approval2 = makePolicyApproval({ override: 'never', configPolicy: 'ask', outcomes: ['allowed-once'] })
  const second = setup({ approval: approval2, sandboxPolicy: makeSandboxPolicy() })
  const original2 = makeExec({ callId: 'call-source-unknown' })
  second.h.attachSession(original2.agent.session)
  assert.deepEqual(await second.pre(original2, async () => ({ kind: 'allow' })), { kind: 'allow' })
  const restored2 = original2.agent.session.events
    .filter(event => event.type === 'approval/policy')
    .map(event => event.data)
  assert.deepEqual(restored2, [{ policy: 'ask' }, { policy: 'never' }])
  assert.equal(Object.hasOwn(restored2[1], 'source'), false)
})

test('never 租约按会话引用计数：并发审批期间保持 ask，最后一个批复后才恢复 never', async () => {
  const deferred = []
  const approval = {
    config: { policy: 'ask' },
    overrideOf(session) { return session?.approvalPolicy ?? 'never' },
    request(req) {
      return new Promise((resolve) => {
        deferred.push({ req, resolve, policy: approval.overrideOf(req.agent.session) })
      })
    },
  }
  const { pre } = setup({ approval, sandboxPolicy: makeSandboxPolicy() })
  const { agent } = makeAgent('s-concurrent')
  const first = makeExec({ callId: 'call-concurrent-1', agent })
  const second = makeExec({ callId: 'call-concurrent-2', agent })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const p1 = pre(first, async () => ({ kind: 'allow' }))
  await tick()
  assert.equal(agent.session.approvalPolicy, 'ask')
  const p2 = pre(second, async () => ({ kind: 'allow' }))
  await tick()
  assert.equal(deferred.length, 2)
  assert.deepEqual(deferred.map(item => item.policy), ['ask', 'ask'])
  assert.equal(agent.session.approvalPolicy, 'ask')

  deferred[0].resolve('allowed-once')
  assert.deepEqual(await p1, { kind: 'allow' })
  assert.equal(agent.session.approvalPolicy, 'ask', '另一个租约还在，保持 ask')
  deferred[1].resolve('rejected')
  assert.equal((await p2).kind, 'deny')
  assert.equal(agent.session.approvalPolicy, 'never', '最后一个租约释放后恢复 never')
  assert.deepEqual(policyEvents(agent.session), ['ask', 'never'])
})

// ---------- 与 dsh-restart-without-approval 的冲突 ----------

test('远程 ds restart：先得到本插件 ask；内层官方升级只放行一次、不再弹第二张卡；本地 ds restart 仍交给 restart 插件', async () => {
  // 模拟 dsh-restart-without-approval：pre-execute 记命令；approval/request（prepend）认领自己的 ds restart 升级。
  const restartPending = new Map()
  const restartPre = async (exec, next) => {
    if (exec.name === 'bash' && typeof exec.arguments?.command === 'string') restartPending.set(String(exec.callId), exec.arguments.command)
    return next()
  }
  const restartApproval = (request, next) => {
    if (request.toolName === 'bash' && request.reason?.startsWith(ESCALATION_PREFIX)
      && request.callId !== undefined && restartPending.get(String(request.callId)) === 'ds restart') {
      return Promise.resolve('allowed-once')
    }
    return next()
  }
  const browserCards = []
  const browser = async (request) => {
    browserCards.push(request)
    return 'allowed-once'
  }

  // 先取到本插件自己的 approval 监听器（prepend），再把它和 fake restart / browser 组成 waterfall。
  let approvalHandler = null
  let preHandler = null
  let execHandler = null
  const toolsService = makeToolsService(async (input) => {
    const call = input.calls[0]
    const args = JSON.parse(call.arguments)
    // 合成 bash 调用内部：官方 approveEscalation 向 approval/request 发出升级请求。
    const escalationRequest = {
      toolName: 'bash',
      reason: `${ESCALATION_PREFIX}${DANGER_FULL_ACCESS}: ${args.justification}`,
      callId: call.id,
    }
    const outcome = await approvalHandler(escalationRequest, () => restartApproval(escalationRequest, () => browser(escalationRequest)))
    return { results: [{ callId: call.id, result: okResult(`allowed:${outcome}`) }], additionalContexts: [], concluded: false }
  })
  const { h, pre, exec, approvalRequest } = setup({ sandboxPolicy: makeSandboxPolicy(), toolsService })
  approvalHandler = approvalRequest
  preHandler = pre
  execHandler = exec
  void h

  // 远程 ds restart：restart 的 pre-execute 先记录命令，本插件 gate 仍返回自己的 ask（不是 escalation 前缀，restart 不会在 approval/request 认领它）。
  const remoteRestart = makeExec({ callId: 'call-remote-restart', arguments: { description: 'restart', command: 'ds restart' } })
  const upstream = await restartPre(remoteRestart, async () => ({ kind: 'allow' }))
  const ask = await preHandler(remoteRestart, async () => upstream)
  assert.equal(ask.kind, 'ask')
  assert.ok(ask.reason.startsWith(ASK_PREFIX))
  assert.equal(ask.reason.startsWith(ESCALATION_PREFIX), false)
  assert.equal(restartPending.get('call-remote-restart'), 'ds restart')

  // 外层 gate ask 走 approval/request：restart 不认领（reason 不是 escalation 前缀），浏览器看到一张本插件的卡。
  const outerOutcome = await approvalHandler(
    { toolName: 'bash', reason: ask.reason, callId: 'call-remote-restart' },
    () => restartApproval({ toolName: 'bash', reason: ask.reason, callId: 'call-remote-restart' }, () => browser({ toolName: 'bash', reason: ask.reason, callId: 'call-remote-restart' })),
  )
  assert.equal(outerOutcome, 'allowed-once')
  assert.equal(browserCards.length, 1, '远程 ds restart 先弹本插件的卡')
  assert.ok(browserCards[0].reason.startsWith(ASK_PREFIX))

  const result = await execHandler(remoteRestart, async () => { throw new Error('不应直接分发') })
  assert.equal(result.isError, false)
  assert.equal(browserCards.length, 1, '内层官方升级不再转发浏览器（无第二张卡）')
  assert.match(result.content[0].text, /allowed:allowed-once/)

  // 本地 ds restart：本插件不介入；approval/request 的官方升级仍由 fake restart 认领，不弹浏览器卡。
  const localRestart = makeExec({ callId: 'call-local-restart', host: undefined, arguments: { description: 'restart', command: 'ds restart' } })
  await restartPre(localRestart, async () => ({ kind: 'allow' }))
  const localDecision = await preHandler(localRestart, async () => ({ kind: 'allow' }))
  assert.deepEqual(localDecision, { kind: 'allow' }, '本地 bash 不被本插件 gate 拦截')
  const localEscalation = { toolName: 'bash', reason: `${ESCALATION_PREFIX}${DANGER_FULL_ACCESS}: ds restart`, callId: 'call-local-restart' }
  const localOutcome = await approvalHandler(localEscalation, () => restartApproval(localEscalation, () => browser(localEscalation)))
  assert.equal(localOutcome, 'allowed-once')
  assert.equal(browserCards.length, 1, '本地 ds restart 仍由 restart 插件自动放行')
})

// ---------- PTC 嵌套 ----------

test('PTC 嵌套：临时给 parent.token 注册 danger-full-access，next() 后清理且无残留', async () => {
  const outerToken = Symbol('outer-run-code')
  const sandboxPolicy = makeSandboxPolicy({ sessionMode: 'read-only' })
  const { agent } = makeAgent('s-ptc')
  let seenMode = null
  const { pre, exec } = setup({ sandboxPolicy })
  const nested = makeExec({
    callId: 'call-nested-bash',
    agent,
    parent: { token: outerToken, host: { id: 'ssh-lgz', cwd: '/home/lgz' } },
  })
  assert.equal((await pre(nested, async () => ({ kind: 'allow' }))).kind, 'ask')
  const result = await exec(nested, async () => {
    seenMode = sandboxPolicy.resolve({ session: agent.session, parent: outerToken }).mode
    return okResult('nested-ok')
  })
  assert.equal(result.isError, false)
  assert.equal(seenMode, DANGER_FULL_ACCESS, '嵌套调用 next() 时父令牌已提升')
  assert.equal(sandboxPolicy.overrides.size, 0, '结束后无残留')
  assert.deepEqual(sandboxPolicy.registerCalls, [
    { action: 'register', token: outerToken, mode: DANGER_FULL_ACCESS },
    { action: 'dispose', token: outerToken },
  ])
})

test('PTC 嵌套：已有 parent 覆盖时临时提升并在 finally 恢复旧覆盖', async () => {
  const outerToken = Symbol('outer-escalated')
  const sandboxPolicy = makeSandboxPolicy({ sessionMode: 'read-only' })
  sandboxPolicy.overrides.set(outerToken, 'workspace-write')
  const { agent } = makeAgent('s-ptc-2')
  const { pre, exec } = setup({ sandboxPolicy })
  const nested = makeExec({
    callId: 'call-nested-restore',
    agent,
    parent: { token: outerToken, host: { id: 'ssh-lgz', cwd: '/home/lgz' } },
  })
  await pre(nested, async () => ({ kind: 'allow' }))
  let seenMode = null
  const result = await exec(nested, async () => {
    seenMode = sandboxPolicy.resolve({ session: agent.session, parent: outerToken }).mode
    return okResult()
  })
  assert.equal(result.isError, false)
  assert.equal(seenMode, DANGER_FULL_ACCESS)
  assert.equal(sandboxPolicy.overrides.get(outerToken), 'workspace-write', '旧 parent 覆盖被恢复')
  assert.equal(sandboxPolicy.resolve({ session: agent.session, parent: outerToken }).mode, 'workspace-write')
  assert.deepEqual(sandboxPolicy.registerCalls.map(item => item.action), ['register', 'dispose', 'register'])
  assert.equal(sandboxPolicy.registerCalls[2].mode, 'workspace-write')
})

test('PTC 嵌套：已有覆盖等于会话模式时不重建；next() 抛错也清理覆盖', async () => {
  const outerToken = Symbol('outer-same')
  const sandboxPolicy = makeSandboxPolicy({ sessionMode: 'read-only' })
  sandboxPolicy.overrides.set(outerToken, 'read-only')
  const { agent } = makeAgent('s-ptc-3')
  const { pre, exec } = setup({ sandboxPolicy })
  const nested = makeExec({ callId: 'call-nested-same', agent, parent: { token: outerToken, host: { id: 'ssh-lgz' } } })
  await pre(nested, async () => ({ kind: 'allow' }))
  await assert.rejects(exec(nested, async () => { throw new Error('dispatch boom') }), /dispatch boom/)
  assert.equal(sandboxPolicy.overrides.size, 0, '抛错后也清理')
  assert.equal(sandboxPolicy.registerCalls.some(item => item.mode === 'read-only'), false, '无需重建与会话模式相同的旧覆盖')
})

// ---------- 沙箱服务缺失 / 工具不支持提权 ----------

test('sandboxPolicy 缺失：审批后直接 next()，不合成重派发也不注册执行模式', async () => {
  const toolsService = makeToolsService(async () => { throw new Error('不应合成执行') })
  const { pre, exec } = setup({ sandboxPolicy: undefined, toolsService })
  const original = makeExec({ callId: 'call-no-policy' })
  assert.equal((await pre(original, async () => ({ kind: 'allow' }))).kind, 'ask')
  let nextCalls = 0
  const out = await exec(original, async () => { nextCalls += 1; return okResult('original') })
  assert.equal(out.isError, false)
  assert.equal(nextCalls, 1)
  assert.equal(toolsService.batches.length, 0)

  // 无 gate 记录且无 sandboxPolicy：手动补审批通过后直接 next()。
  const approval = makeApproval(['allowed-once'])
  const second = setup({ approval, sandboxPolicy: undefined, toolsService })
  let next2 = 0
  const out2 = await second.exec(makeExec({ callId: 'call-no-policy-manual' }), async () => { next2 += 1; return okResult('manual') })
  assert.equal(out2.isError, false)
  assert.equal(next2, 1)
  assert.equal(approval.calls.length, 1)
  assert.equal(toolsService.batches.length, 0)
})

test('sandboxPolicy 存在但 bash 定义不支持提权：明确失败、不执行、不手动补审批', async () => {
  const approval = makeApproval(['allowed-once'])
  const toolsService = makeToolsService(async () => { throw new Error('不应合成执行') })
  const { pre, exec } = setup({ approval, sandboxPolicy: makeSandboxPolicy(), toolsService })
  const original = makeExec({ callId: 'call-no-escalation', definition: bashDefinition({ escalation: false }) })
  // gate 仍可问，但 wrapper 必须明确失败。
  assert.equal((await pre(original, async () => ({ kind: 'allow' }))).kind, 'ask')
  let nextCalls = 0
  const out = await exec(original, async () => { nextCalls += 1; return okResult() })
  assert.equal(out.isError, true)
  assert.match(out.content[0].text, /sandbox_permissions/)
  assert.equal(nextCalls, 0)
  assert.equal(toolsService.batches.length, 0)

  // gate 未记录（被别的 prepend 短路）：先发现不支持提权，直接失败，不向用户补卡。
  const out2 = await exec(makeExec({ callId: 'call-no-escalation-bypass', definition: bashDefinition({ escalation: false }) }), async () => { nextCalls += 1; return okResult() })
  assert.equal(out2.isError, true)
  assert.equal(approval.calls.length, 0)
  assert.equal(nextCalls, 0)
})

// ---------- 卸载清理 ----------

test('真实 Cordis：tools 钩子随插件卸载移除，远程 bash 不再被本插件询问', async () => {
  const root = new Context()
  root.provide('execHostPolicy', {
    localAlias: 'local',
    allowedHosts: () => [{ kind: 'local' }],
    setAllowedHosts: () => {},
  })
  root.provide('tools', { execute: async () => ({ results: [], additionalContexts: [], concluded: false }) })
  const fiber = root.plugin({ name: 'dsh-exec-host-access', inject: ['execHostPolicy'], apply })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const exec = makeExec({ callId: 'call-cordis' })
  const inner = async () => ({ kind: 'allow' })
  const asked = await root.waterfall('tools/pre-execute', exec, inner)
  assert.equal(asked.kind, 'ask', 'tools 服务就绪后钩子生效')

  await fiber.dispose()
  await new Promise(resolve => setImmediate(resolve))
  const after = await root.waterfall('tools/pre-execute', exec, inner)
  assert.deepEqual(after, { kind: 'allow' }, '插件卸载后钩子被移除')
  await root.fiber.dispose()
})
