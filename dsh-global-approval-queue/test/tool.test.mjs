/**
 * sudo_bash 工具流程：探测分支、确认 / 密码提示、错误重试、取消、超时、中止、
 * 本地 / 远程目标与输出脱敏。用假执行器与真实提示表驱动，不需要真实密码或 sudo。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPasswordCache, passwordCacheKey } from '../src/host/password-cache.ts'
import { createPromptStore } from '../src/host/prompts.ts'
import { createSudoTool } from '../src/host/tool.ts'

const baseProbe = {
  platform: 'darwin',
  cwd: '/work',
  directory: true,
  uid: 1000,
  user: 'lz',
  sudo: true,
  passwordless: false,
  error: null,
}

const probeWith = (overrides = {}) => ({ ...baseProbe, ...overrides })

const runOk = (stdout = 'ok\n', overrides = {}) => ({
  completed: true,
  exitCode: 0,
  signal: null,
  timedOut: false,
  timeoutMs: 5000,
  stdout: { text: stdout, truncated: false },
  stderr: { text: '', truncated: false },
  ...overrides,
})

function makeExecutor(probe, runImpl) {
  const calls = { probeLocal: [], probeRemote: [], run: [] }
  const executor = {
    hostLabel: handle => handle === 'build' ? 'Build box' : handle,
    resolveTimeout: requested => Math.max(1000, Math.min(600000, Math.floor(requested ?? 5000))),
    probeLocal: async (cwd) => {
      calls.probeLocal.push({ cwd })
      return typeof probe === 'function' ? probe(cwd) : probe
    },
    probeRemote: async (handle, base, workdir) => {
      calls.probeRemote.push({ handle, base, workdir })
      return typeof probe === 'function' ? probe(handle) : probe
    },
    run: async (target, request) => {
      calls.run.push({ target, request })
      if (typeof runImpl === 'function') return runImpl(request, calls.run.length)
      return runOk()
    },
    runLocal: async () => { throw new Error('runLocal should not be called directly') },
    runRemote: async () => { throw new Error('runRemote should not be called directly') },
  }
  return { executor, calls }
}

const defaultConfig = {
  promptTimeoutMs: 5000,
  maxPasswordAttempts: 3,
  passwordCacheTtlMs: 900_000,
  confirmWithoutPassword: true,
  redirectBashSudo: true,
}

function toolWith({ store, config = {}, executor, workingDirectory, describeRequester, passwordCache }) {
  return createSudoTool({
    config: { ...defaultConfig, ...config },
    prompts: store,
    executor,
    getWorkingDirectory: () => workingDirectory,
    ...(describeRequester === undefined ? {} : { describeRequester }),
    ...(passwordCache === undefined ? {} : { passwordCache }),
  })
}

function execContext({ host, signal, agent } = {}) {
  return {
    name: 'sudo_bash',
    arguments: {},
    signal: signal ?? new AbortController().signal,
    ...(host === undefined ? {} : { host }),
    ...(agent === undefined ? {} : { agent }),
  }
}

const ARGS = { description: 'Show the root user id', command: 'id -u', timeoutMs: 5000 }

async function waitForPrompt(store, predicate = () => true, timeoutMs = 2000) {
  const start = Date.now()
  for (;;) {
    const found = store.pending().find(predicate)
    if (found !== undefined) return found
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for a prompt')
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

function renderOf(tool, value) {
  return tool.output.render(ARGS, value)[0].text
}

test('密码流程：生成完整命令的卡片，提交后以 sudo -S 执行并返回输出', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('0\n'))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})

  const prompt = await waitForPrompt(store)
  assert.equal(prompt.kind, 'password')
  assert.equal(prompt.command, 'id -u')
  assert.equal(prompt.cwd, '/work')
  assert.equal(prompt.user, 'lz')
  assert.equal(prompt.hostLabel, null)
  assert.equal(prompt.attempt, 1)
  assert.equal(prompt.maxAttempts, 3)
  assert.equal(prompt.reason, null)
  assert.equal(prompt.lastError, null)
  assert.equal(calls.run.length, 0, '用户提交前不得执行命令')
  assert.deepEqual(store.answer(prompt.id, 'submit', 'secret-pw'), { ok: true })

  const value = await done
  assert.equal(value.kind, 'foreground')
  assert.equal(value.cwd, '/work')
  assert.equal(value.exitCode, 0)
  assert.equal(value.stdout.text, '0\n')
  assert.equal(value.timedOut, false)
  assert.equal(renderOf(tool, value), '0\n')
  assert.equal(calls.run.length, 1)
  const { target, request } = calls.run[0]
  assert.equal(target, undefined)
  assert.equal(request.command, 'id -u')
  assert.equal(request.cwd, '/work')
  assert.equal(request.mode, 'sudo-S')
  assert.equal(request.password, 'secret-pw')
  assert.equal(request.timeoutMs, 5000)
  assert.ok(!renderOf(tool, value).includes('secret-pw'))
  store.dispose()
})

test('错误密码重试：新卡片带尝试次数与 sudo 错误，成功后结束', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(
    probeWith(),
    (_request, index) => index === 1
      ? runOk('', {
        completed: false,
        exitCode: 1,
        stderr: { text: 'Sorry, try again.\nsudo: 1 incorrect password attempt', truncated: false },
      })
      : runOk('0\n'),
  )
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})

  const first = await waitForPrompt(store)
  store.answer(first.id, 'submit', 'wrong-pw')
  const second = await waitForPrompt(store, prompt => prompt.id !== first.id)
  assert.equal(second.kind, 'password')
  assert.equal(second.attempt, 2)
  assert.equal(second.maxAttempts, 3)
  assert.match(second.lastError, /Sorry/)
  store.answer(second.id, 'submit', 'right-pw')

  const value = await done
  assert.equal(value.exitCode, 0)
  assert.equal(calls.run.length, 2)
  assert.equal(calls.run[0].request.password, 'wrong-pw')
  assert.equal(calls.run[1].request.password, 'right-pw')
  assert.equal(renderOf(tool, value), '0\n')
  assert.ok(!JSON.stringify(value).includes('wrong-pw'))
  assert.ok(!JSON.stringify(value).includes('right-pw'))
  store.dispose()
})

test('密码尝试耗尽：明确报错且不再生成卡片', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const authFailure = () => runOk('', {
    completed: false,
    exitCode: 1,
    stderr: { text: 'Sorry, try again.\nsudo: 1 incorrect password attempt', truncated: false },
  })
  const { executor, calls } = makeExecutor(probeWith(), authFailure)
  const tool = toolWith({ store, executor, config: { maxPasswordAttempts: 2 } })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})

  const first = await waitForPrompt(store)
  assert.equal(first.maxAttempts, 2)
  store.answer(first.id, 'submit', 'pw-one')
  const second = await waitForPrompt(store, prompt => prompt.attempt === 2)
  assert.equal(second.attempt, 2)
  store.answer(second.id, 'submit', 'pw-two')
  await assert.rejects(done, error => /authentication failed after 2 attempts/.test(error.message))
  assert.equal(calls.run.length, 2)
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('取消密码卡片：命令不执行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk())
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'cancel')
  await assert.rejects(done, error => /cancelled the root permission card/.test(error.message))
  assert.equal(calls.run.length, 0)
  store.dispose()
})

test('root 用户：确认卡片无密码，确认后直接运行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith({ uid: 0, user: 'root' }), () => runOk('0\n'))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.equal(prompt.kind, 'confirm')
  assert.equal(prompt.reason, 'root')
  assert.equal(prompt.user, 'root')
  assert.equal(calls.run.length, 0)
  store.answer(prompt.id, 'confirm')
  const value = await done
  assert.equal(value.exitCode, 0)
  assert.equal(calls.run.length, 1)
  assert.equal(calls.run[0].request.mode, 'root')
  assert.equal(calls.run[0].request.password, undefined)
  store.dispose()
})

test('root 用户 + confirmWithoutPassword=false：不弹卡片直接运行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith({ uid: 0, user: 'root' }), () => runOk('0\n'))
  const tool = toolWith({ store, executor, config: { confirmWithoutPassword: false } })
  const value = await tool.execute(ARGS, execContext())
  assert.equal(value.exitCode, 0)
  assert.equal(store.pending().length, 0)
  assert.equal(calls.run.length, 1)
  assert.equal(calls.run[0].request.mode, 'root')
  store.dispose()
})

test('免密 sudo：确认卡片 reason=passwordless，确认后 sudo -n 执行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith({ passwordless: true }), () => runOk('0\n'))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.equal(prompt.kind, 'confirm')
  assert.equal(prompt.reason, 'passwordless')
  store.answer(prompt.id, 'confirm')
  const value = await done
  assert.equal(value.exitCode, 0)
  assert.equal(calls.run[0].request.mode, 'sudo-n')
  assert.equal(calls.run[0].request.password, undefined)
  store.dispose()
})

test('免密缓存过期：sudo -n 报告需要密码后转入密码卡片', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(
    probeWith({ passwordless: true }),
    (_request, index) => index === 1
      ? runOk('', {
        completed: false,
        exitCode: 1,
        stderr: { text: 'sudo: a password is required', truncated: false },
      })
      : runOk('0\n'),
  )
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const confirm = await waitForPrompt(store)
  assert.equal(confirm.kind, 'confirm')
  store.answer(confirm.id, 'confirm')
  const passwordPrompt = await waitForPrompt(store, prompt => prompt.kind === 'password')
  assert.equal(passwordPrompt.attempt, 1)
  assert.match(passwordPrompt.lastError, /a password is required/)
  store.answer(passwordPrompt.id, 'submit', 'pw')
  const value = await done
  assert.equal(value.exitCode, 0)
  assert.deepEqual(calls.run.map(call => call.request.mode), ['sudo-n', 'sudo-S'])
  store.dispose()
})

test('命令已运行但以非零退出：返回结果，不当作密码错误重试', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('', {
    completed: true,
    exitCode: 2,
    stderr: { text: 'Sorry, try again.\nreal command error', truncated: false },
  }))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'submit', 'pw')
  const value = await done
  assert.equal(value.exitCode, 2)
  assert.match(renderOf(tool, value), /\[stderr\]\nSorry, try again\.\nreal command error/)
  assert.match(renderOf(tool, value), /\[exit code: 2\]$/)
  assert.equal(calls.run.length, 1)
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('sudo 需要交互终端：明确报错且不重试密码', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('', {
    completed: false,
    exitCode: 1,
    stderr: { text: 'sudo: a terminal is required to read the password', truncated: false },
  }))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'submit', 'pw')
  await assert.rejects(done, error => /interactive terminal or another authentication method/.test(error.message))
  assert.equal(calls.run.length, 1)
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('sudo 被拒（不在 sudoers）：直接报错，不重试密码', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor } = makeExecutor(probeWith(), () => runOk('', {
    completed: false,
    exitCode: 1,
    stderr: { text: 'lz is not in the sudoers file. This incident will be reported.', truncated: false },
  }))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'submit', 'pw')
  await assert.rejects(done, error => /sudo failed on the local machine: lz is not in the sudoers file/.test(error.message))
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('等待输入超时：报错且不执行', async () => {
  const store = createPromptStore({ timeoutMs: 25 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk())
  const tool = toolWith({ store, executor, config: { promptTimeoutMs: 25 } })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  await assert.rejects(done, error => /Timed out after 1s waiting for the user/.test(error.message))
  assert.equal(calls.run.length, 0)
  store.dispose()
})

test('工具调用被中止：提示撤下，命令不执行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk())
  const tool = toolWith({ store, executor })
  const controller = new AbortController()
  const done = tool.execute(ARGS, execContext({ signal: controller.signal }))
  done.catch(() => {})
  await waitForPrompt(store)
  const reason = Object.assign(new Error('user stopped the turn'), { name: 'AbortError' })
  controller.abort(reason)
  await assert.rejects(done, error => error === reason)
  assert.deepEqual(store.pending(), [])
  assert.equal(calls.run.length, 0)
  store.dispose()
})

test('本地目标：相对 workdir 按会话目录解析后再探测', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith({ cwd: '/session/sub' }), () => runOk())
  const workingDirectory = { ensure: async () => '/session' }
  const tool = toolWith({ store, executor, workingDirectory })
  const done = tool.execute({ ...ARGS, workdir: 'sub' }, execContext({ agent: { fake: true } }))
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.deepEqual(calls.probeLocal, [{ cwd: '/session/sub' }])
  assert.equal(prompt.cwd, '/session/sub')
  store.answer(prompt.id, 'cancel')
  await assert.rejects(done)
  store.dispose()
})

test('远程目标：探测与执行都带主机，卡片显示远程主机名', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith({ cwd: '/srv/app' }), () => runOk('remote\n'))
  const tool = toolWith({ store, executor })
  const host = { id: 'build', cwd: '/srv' }
  const done = tool.execute({ ...ARGS, workdir: 'app' }, execContext({ host }))
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.equal(prompt.hostLabel, 'Build box')
  assert.equal(prompt.cwd, '/srv/app')
  assert.deepEqual(calls.probeRemote, [{ handle: 'build', base: '/srv', workdir: 'app' }])
  assert.equal(calls.run.length, 0)
  store.answer(prompt.id, 'submit', 'pw')
  const value = await done
  assert.equal(value.stdout.text, 'remote\n')
  assert.equal(calls.run.length, 1)
  assert.deepEqual(calls.run[0].target, host)
  assert.equal(calls.run[0].request.cwd, '/srv/app')
  store.dispose()
})

test('探测拦截：Windows / 目录不存在 / 探测错误 / 没有 sudo', async () => {
  for (const [probe, pattern] of [
    [probeWith({ platform: 'win32' }), /not supported on Windows/],
    [probeWith({ directory: false, cwd: '/nope' }), /is not a directory/],
    [probeWith({ error: 'bash: not found' }), /Could not check root access.*bash: not found/],
    [probeWith({ sudo: false }), /sudo is not available/],
  ]) {
    const store = createPromptStore({ timeoutMs: 5000 })
    const { executor, calls } = makeExecutor(probe, () => runOk())
    const tool = toolWith({ store, executor })
    await assert.rejects(tool.execute(ARGS, execContext()), pattern)
    assert.equal(calls.run.length, 0)
    assert.deepEqual(store.pending(), [])
    store.dispose()
  }
})

test('输出脱敏：密码若意外出现在输出里会被擦除，且不再指向 spill 文件', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor } = makeExecutor(probeWith(), () => runOk('leaked secret-pw here\n', {
    stdout: { text: 'leaked secret-pw here\n', truncated: true, spillPath: '/tmp/spill' },
    stderr: { text: 'err secret-pw', truncated: false },
  }))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'submit', 'secret-pw')
  const value = await done
  assert.equal(value.stdout.text, 'leaked [redacted] here\n')
  assert.equal(value.stderr.text, 'err [redacted]')
  assert.equal(value.stdout.spillPath, undefined)
  const text = renderOf(tool, value)
  assert.ok(!text.includes('secret-pw'))
  assert.match(text, /\[redacted\]/)
  assert.match(text, /\[output truncated; full output: \(unavailable\)\]/)
  store.dispose()
})

test('超时结果与信号结果按 bash 风格渲染，不触发密码重试', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('partial\n', {
    completed: false,
    exitCode: null,
    timedOut: true,
    timeoutMs: 5000,
    stderr: { text: 'partial err', truncated: false },
  }))
  const tool = toolWith({ store, executor })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'submit', 'pw')
  const value = await done
  assert.equal(value.timedOut, true)
  const text = renderOf(tool, value)
  assert.match(text, /\[timed out after 5000ms\]/)
  assert.match(text, /\[exit code: null\]/)
  assert.equal(calls.run.length, 1)
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('请求者：没有 describeRequester 或没有 agent 时 requester 为 null', async () => {
  for (const withAgent of [false, true]) {
    const store = createPromptStore({ timeoutMs: 5000 })
    const { executor } = makeExecutor(probeWith())
    const tool = toolWith({ store, executor })
    const done = tool.execute(ARGS, execContext(withAgent ? { agent: { id: 'sess-1' } } : {}))
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    assert.equal(prompt.requester, null)
    store.answer(prompt.id, 'cancel')
    await assert.rejects(done, /cancelled the root permission card/)
    store.dispose()
  }

  // 提供了读取器但没有 agent：不调用它，requester 仍为 null。
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor } = makeExecutor(probeWith())
  let calls = 0
  const tool = toolWith({
    store,
    executor,
    describeRequester: () => {
      calls += 1
      return { sessionId: 'sess-1' }
    },
  })
  const done = tool.execute(ARGS, execContext())
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.equal(prompt.requester, null)
  assert.equal(calls, 0)
  store.answer(prompt.id, 'cancel')
  await assert.rejects(done, /cancelled the root permission card/)
  store.dispose()
})

test('请求者：root 确认、免密确认、密码三类卡片带同一份 requester 与 agent', async () => {
  const requester = { sessionId: 'sess-42' }
  const agent = { id: 'sess-42' }
  for (const probe of [
    probeWith({ uid: 0, user: 'root' }),
    probeWith({ passwordless: true }),
    probeWith(),
  ]) {
    const store = createPromptStore({ timeoutMs: 5000 })
    const { executor } = makeExecutor(probe)
    const seen = []
    const tool = toolWith({
      store,
      executor,
      describeRequester: (value) => {
        seen.push(value)
        return requester
      },
    })
    const done = tool.execute(ARGS, execContext({ agent }))
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    assert.equal(prompt.requester, requester, '卡片带同一个 requester 对象')
    assert.deepEqual(prompt.requester, requester)
    assert.deepEqual(seen, [agent], 'describeRequester 收到 exec.agent')
    store.answer(prompt.id, 'cancel')
    await assert.rejects(done, /cancelled the root permission card/)
    store.dispose()
  }
})

test('请求者：密码重试的新卡片仍带同一份 requester', async () => {
  const requester = {
    sessionId: 'child-7',
    parentSessionId: 'sess-1',
  }
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(
    probeWith(),
    (_request, index) => index === 1
      ? runOk('', {
        completed: false,
        exitCode: 1,
        stderr: { text: 'Sorry, try again.\nsudo: 1 incorrect password attempt', truncated: false },
      })
      : runOk('0\n'),
  )
  const tool = toolWith({ store, executor, describeRequester: () => requester })
  const done = tool.execute(ARGS, execContext({ agent: { id: 'child-7' } }))
  done.catch(() => {})
  const first = await waitForPrompt(store)
  assert.deepEqual(first.requester, requester)
  store.answer(first.id, 'submit', 'wrong-pw')
  const second = await waitForPrompt(store, prompt => prompt.id !== first.id)
  assert.deepEqual(second.requester, requester)
  assert.equal(second.requester, first.requester)
  store.answer(second.id, 'submit', 'right-pw')
  const value = await done
  assert.equal(value.exitCode, 0)
  assert.equal(calls.run.length, 2)
  store.dispose()
})

test('请求者：describeRequester 抛错时 requester 为 null，提示与执行不受影响', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('0\n'))
  const tool = toolWith({
    store,
    executor,
    describeRequester: () => {
      throw new Error('lookup failed')
    },
  })
  const done = tool.execute(ARGS, execContext({ agent: { id: 'sess-3' } }))
  done.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.equal(prompt.requester, null)
  store.answer(prompt.id, 'submit', 'pw')
  const value = await done
  assert.equal(value.exitCode, 0)
  assert.equal(calls.run.length, 1)
  store.dispose()
})

test('密码缓存：首次成功后在 TTL 内同主机同用户跳过卡片直接执行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const cache = createPasswordCache({ ttlMs: 900_000 })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('0\n'))
  const tool = toolWith({ store, executor, passwordCache: cache })

  const first = tool.execute(ARGS, execContext())
  first.catch(() => {})
  const prompt = await waitForPrompt(store)
  assert.equal(prompt.kind, 'password')
  store.answer(prompt.id, 'submit', 'secret-pw')
  const firstValue = await first
  assert.equal(firstValue.exitCode, 0)
  assert.equal(calls.run.length, 1)
  assert.equal(calls.run[0].request.mode, 'sudo-S')
  assert.equal(calls.run[0].request.password, 'secret-pw')
  assert.equal(cache.get(passwordCacheKey(undefined, 'lz')), 'secret-pw')

  const second = await tool.execute(ARGS, execContext())
  assert.equal(second.exitCode, 0)
  assert.equal(calls.run.length, 2)
  assert.equal(calls.run[1].request.mode, 'sudo-S')
  assert.equal(calls.run[1].request.password, 'secret-pw')
  assert.deepEqual(store.pending(), [], '缓存命中时不应再生成卡片')
  cache.dispose()
  store.dispose()
})

test('密码缓存：不同执行主机或不同用户仍弹密码卡', async () => {
  const cache = createPasswordCache({ ttlMs: 900_000 })
  const key = passwordCacheKey(undefined, 'lz')
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const { executor } = makeExecutor(probeWith(), () => runOk())
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    store.answer(prompt.id, 'submit', 'secret-pw')
    await done
    assert.equal(cache.get(key), 'secret-pw')
    store.dispose()
  }
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const { executor, calls } = makeExecutor(probeWith({ cwd: '/srv/app' }), () => runOk())
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext({ host: { id: 'build', cwd: '/srv' } }))
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    assert.equal(prompt.kind, 'password')
    assert.equal(prompt.hostLabel, 'Build box')
    assert.equal(calls.run.length, 0, '不同执行主机不应命中本地缓存')
    store.answer(prompt.id, 'cancel')
    await assert.rejects(done, /cancelled the root permission card/)
    store.dispose()
  }
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const { executor, calls } = makeExecutor(probeWith({ user: 'other' }), () => runOk())
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    assert.equal(prompt.kind, 'password')
    assert.equal(prompt.user, 'other')
    assert.equal(calls.run.length, 0, '不同用户不应命中 lz 的缓存')
    store.answer(prompt.id, 'cancel')
    await assert.rejects(done, /cancelled the root permission card/)
    store.dispose()
  }
  assert.equal(cache.get(key), 'secret-pw', '其它主机 / 用户的流程不应改动原缓存')
  cache.dispose()
})

test('密码缓存：缓存密码认证失败会删除并回落密码卡（attempt 从 1 起、带 lastError），新密码成功后重新缓存', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const cache = createPasswordCache({ ttlMs: 900_000 })
  const key = passwordCacheKey(undefined, 'lz')
  const { executor, calls } = makeExecutor(
    probeWith(),
    (_request, index) => index === 2
      ? runOk('', {
        completed: false,
        exitCode: 1,
        stderr: { text: 'Sorry, try again.\nsudo: 1 incorrect password attempt', truncated: false },
      })
      : runOk('0\n'),
  )
  const tool = toolWith({ store, executor, passwordCache: cache })

  const first = tool.execute(ARGS, execContext())
  first.catch(() => {})
  const firstPrompt = await waitForPrompt(store)
  store.answer(firstPrompt.id, 'submit', 'old-pw')
  await first
  assert.equal(cache.get(key), 'old-pw')

  const second = tool.execute(ARGS, execContext())
  second.catch(() => {})
  const retryPrompt = await waitForPrompt(store)
  assert.equal(retryPrompt.kind, 'password')
  assert.equal(retryPrompt.attempt, 1)
  assert.equal(retryPrompt.maxAttempts, 3)
  assert.match(retryPrompt.lastError, /Sorry/)
  assert.equal(calls.run.length, 2)
  assert.equal(calls.run[1].request.password, 'old-pw')
  assert.equal(cache.get(key), undefined, '认证失败后应立即删除旧缓存')
  store.answer(retryPrompt.id, 'submit', 'new-pw')
  const secondValue = await second
  assert.equal(secondValue.exitCode, 0)
  assert.equal(calls.run.length, 3)
  assert.equal(calls.run[2].request.password, 'new-pw')
  assert.equal(cache.get(key), 'new-pw', '成功的新密码应重新写入缓存')

  const third = await tool.execute(ARGS, execContext())
  assert.equal(third.exitCode, 0)
  assert.equal(calls.run.length, 4)
  assert.equal(calls.run[3].request.password, 'new-pw')
  assert.deepEqual(store.pending(), [])
  cache.dispose()
  store.dispose()
})

test('密码缓存：TTL 过期后重新弹卡，缓存命中不延长有效期', async () => {
  let now = 0
  const store = createPromptStore({ timeoutMs: 5000 })
  const cache = createPasswordCache({ ttlMs: 900_000, now: () => now })
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('0\n'))
  const tool = toolWith({ store, executor, passwordCache: cache })

  const first = tool.execute(ARGS, execContext())
  first.catch(() => {})
  const firstPrompt = await waitForPrompt(store)
  store.answer(firstPrompt.id, 'submit', 'pw-1')
  await first
  assert.equal(calls.run.length, 1)

  now = 899_999
  const second = await tool.execute(ARGS, execContext())
  assert.equal(second.exitCode, 0)
  assert.equal(calls.run.length, 2)
  assert.equal(calls.run[1].request.password, 'pw-1')
  assert.deepEqual(store.pending(), [])

  now = 900_000
  const third = tool.execute(ARGS, execContext())
  third.catch(() => {})
  const expiredPrompt = await waitForPrompt(store)
  assert.equal(expiredPrompt.kind, 'password')
  assert.equal(calls.run.length, 2, '缓存过期后不得再以旧密码执行')
  store.answer(expiredPrompt.id, 'submit', 'pw-2')
  const thirdValue = await third
  assert.equal(thirdValue.exitCode, 0)
  assert.equal(calls.run.length, 3)
  assert.equal(calls.run[2].request.password, 'pw-2')
  cache.dispose()
  store.dispose()
})

test('密码缓存：ttl=0 时不缓存，每次都需要密码卡', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const cache = createPasswordCache({ ttlMs: 0 })
  const key = passwordCacheKey(undefined, 'lz')
  const { executor, calls } = makeExecutor(probeWith(), () => runOk('0\n'))
  const tool = toolWith({ store, executor, passwordCache: cache })

  const first = tool.execute(ARGS, execContext())
  first.catch(() => {})
  const firstPrompt = await waitForPrompt(store)
  store.answer(firstPrompt.id, 'submit', 'secret-pw')
  await first
  assert.equal(calls.run.length, 1)
  assert.equal(cache.get(key), undefined)

  const second = tool.execute(ARGS, execContext())
  second.catch(() => {})
  const secondPrompt = await waitForPrompt(store)
  assert.equal(secondPrompt.kind, 'password')
  assert.equal(calls.run.length, 1, '关闭缓存时第二次也不应直接执行')
  store.answer(secondPrompt.id, 'cancel')
  await assert.rejects(second, /cancelled the root permission card/)
  cache.dispose()
  store.dispose()
})

test('密码缓存：缓存命中路径的输出仍脱敏缓存密码', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const cache = createPasswordCache({ ttlMs: 900_000 })
  const { executor, calls } = makeExecutor(
    probeWith(),
    (_request, index) => index === 2
      ? runOk('leaked secret-pw here\n', {
        stdout: { text: 'leaked secret-pw here\n', truncated: true, spillPath: '/tmp/spill' },
        stderr: { text: 'err secret-pw', truncated: false },
      })
      : runOk('0\n'),
  )
  const tool = toolWith({ store, executor, passwordCache: cache })
  const first = tool.execute(ARGS, execContext())
  first.catch(() => {})
  const prompt = await waitForPrompt(store)
  store.answer(prompt.id, 'submit', 'secret-pw')
  await first

  const second = await tool.execute(ARGS, execContext())
  assert.equal(calls.run.length, 2)
  assert.equal(second.stdout.text, 'leaked [redacted] here\n')
  assert.equal(second.stderr.text, 'err [redacted]')
  assert.equal(second.stdout.spillPath, undefined)
  const text = renderOf(tool, second)
  assert.ok(!text.includes('secret-pw'))
  assert.match(text, /\[redacted\]/)
  assert.match(text, /\[output truncated; full output: \(unavailable\)\]/)
  assert.deepEqual(store.pending(), [])
  cache.dispose()
  store.dispose()
})

test('密码缓存：取消、错误密码与执行失败都不会写入缓存', async () => {
  const key = passwordCacheKey(undefined, 'lz')
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const cache = createPasswordCache({ ttlMs: 900_000 })
    const { executor, calls } = makeExecutor(probeWith(), () => runOk())
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    store.answer(prompt.id, 'cancel')
    await assert.rejects(done, /cancelled the root permission card/)
    assert.equal(calls.run.length, 0)
    assert.equal(cache.get(key), undefined)
    cache.dispose()
    store.dispose()
  }
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const cache = createPasswordCache({ ttlMs: 900_000 })
    const { executor } = makeExecutor(probeWith(), () => runOk('', {
      completed: false,
      exitCode: 1,
      stderr: { text: 'Sorry, try again.\nsudo: 1 incorrect password attempt', truncated: false },
    }))
    const tool = toolWith({ store, executor, passwordCache: cache, config: { maxPasswordAttempts: 1 } })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    store.answer(prompt.id, 'submit', 'wrong-pw')
    await assert.rejects(done, /authentication failed after 1 attempt/)
    assert.equal(cache.get(key), undefined)
    cache.dispose()
    store.dispose()
  }
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const cache = createPasswordCache({ ttlMs: 900_000 })
    const { executor } = makeExecutor(probeWith(), () => runOk('', {
      completed: false,
      exitCode: 1,
      stderr: { text: 'lz is not in the sudoers file. This incident will be reported.', truncated: false },
    }))
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    store.answer(prompt.id, 'submit', 'some-pw')
    await assert.rejects(done, /sudo failed on the local machine/)
    assert.equal(cache.get(key), undefined)
    cache.dispose()
    store.dispose()
  }
})

test('密码缓存：超时 / 信号结果仅在 stderr 无认证或终端错误时缓存', async () => {
  const key = passwordCacheKey(undefined, 'lz')
  for (const [overrides, password] of [
    [{ completed: false, exitCode: null, timedOut: true, timeoutMs: 5000, stderr: { text: 'partial err', truncated: false } }, 'pw-timeout'],
    [{ completed: false, exitCode: null, signal: 'SIGKILL', timedOut: false, stderr: { text: 'killed', truncated: false } }, 'pw-signal'],
  ]) {
    const store = createPromptStore({ timeoutMs: 5000 })
    const cache = createPasswordCache({ ttlMs: 900_000 })
    const { executor } = makeExecutor(probeWith(), () => runOk('partial\n', overrides))
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    store.answer(prompt.id, 'submit', password)
    const value = await done
    assert.ok(value.timedOut || value.signal !== null)
    assert.equal(cache.get(key), password)
    cache.dispose()
    store.dispose()
  }
  {
    const store = createPromptStore({ timeoutMs: 5000 })
    const cache = createPasswordCache({ ttlMs: 900_000 })
    const { executor } = makeExecutor(probeWith(), () => runOk('', {
      completed: false,
      exitCode: null,
      signal: 'SIGKILL',
      timedOut: false,
      stderr: { text: 'sudo: a terminal is required to read the password', truncated: false },
    }))
    const tool = toolWith({ store, executor, passwordCache: cache })
    const done = tool.execute(ARGS, execContext())
    done.catch(() => {})
    const prompt = await waitForPrompt(store)
    store.answer(prompt.id, 'submit', 'pw-terminal')
    await assert.rejects(done, /interactive terminal or another authentication method/)
    assert.equal(cache.get(key), undefined)
    cache.dispose()
    store.dispose()
  }
})
