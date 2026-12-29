/**
 * 提示表：提交 / 确认 / 取消、输入校验、超时、取消、卸载与一次回答语义。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPromptStore, PromptError } from '../src/host/prompts.ts'

const request = (overrides = {}) => ({
  kind: 'password',
  description: 'Show the user id',
  command: 'id',
  cwd: '/tmp',
  hostLabel: null,
  user: 'lz',
  attempt: 1,
  maxAttempts: 3,
  ...overrides,
})

const confirmRequest = (overrides = {}) => ({
  kind: 'confirm',
  description: 'Show the user id',
  command: 'id',
  cwd: '/tmp',
  hostLabel: null,
  user: 'lz',
  attempt: 1,
  maxAttempts: 1,
  reason: 'root',
  ...overrides,
})

test('密码提示：pending 可见时不含请求正文之外的秘密，提交后完成', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const answerPromise = store.ask(request(), new AbortController().signal)
  const pending = store.pending()
  assert.equal(pending.length, 1)
  const prompt = pending[0]
  assert.equal(prompt.kind, 'password')
  assert.equal(prompt.command, 'id')
  assert.equal(prompt.cwd, '/tmp')
  assert.equal(prompt.user, 'lz')
  assert.equal(prompt.attempt, 1)
  assert.equal(prompt.maxAttempts, 3)
  assert.equal(prompt.lastError, null)
  assert.equal(prompt.reason, null)
  assert.ok(prompt.remainingMs > 0 && prompt.remainingMs <= 5000)
  assert.ok(!JSON.stringify(pending).includes('secret-password'))
  const outcome = store.answer(prompt.id, 'submit', 'secret-password')
  assert.deepEqual(outcome, { ok: true })
  assert.deepEqual(await answerPromise, { action: 'submit', password: 'secret-password' })
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('取消解析为 cancel；重复 / 过期 id 为 NOT_FOUND', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const promise = store.ask(request(), new AbortController().signal)
  const id = store.pending()[0].id
  assert.deepEqual(store.answer(id, 'cancel'), { ok: true })
  assert.deepEqual(await promise, { action: 'cancel' })
  const again = store.answer(id, 'cancel')
  assert.equal(again.ok, false)
  assert.equal(again.code, 'NOT_FOUND')
  store.dispose()
})

test('确认提示只接受 confirm / cancel', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const promise = store.ask(confirmRequest(), new AbortController().signal)
  const id = store.pending()[0].id
  const submit = store.answer(id, 'submit', 'pw')
  assert.equal(submit.ok, false)
  assert.equal(submit.code, 'INVALID_ANSWER')
  assert.equal(store.pending().length, 1, '无效回答不能消耗提示')
  assert.deepEqual(store.answer(id, 'confirm'), { ok: true })
  assert.deepEqual(await promise, { action: 'confirm' })
  assert.equal(store.pending()[0]?.reason, undefined)
  store.dispose()
})

test('密码输入校验：空串、换行、NUL、超长都拒绝且保留提示', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const promise = store.ask(request(), new AbortController().signal)
  const id = store.pending()[0].id
  for (const password of ['', 'a\nb', 'a\rb', 'a\u0000b', 'x'.repeat(1025), undefined]) {
    const outcome = store.answer(id, 'submit', password)
    assert.equal(outcome.ok, false, `应拒绝 ${JSON.stringify(password)}`)
    assert.equal(outcome.code, 'INVALID_ANSWER')
  }
  assert.equal(store.pending().length, 1)
  // 1024 个字符本身合法。
  assert.deepEqual(store.answer(id, 'submit', 'x'.repeat(1024)), { ok: true })
  assert.equal((await promise).action, 'submit')
  store.dispose()
})

test('错误动作不消耗提示；提示的公开视图不会回显密码', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const promise = store.ask(request(), new AbortController().signal)
  const id = store.pending()[0].id
  assert.equal(store.answer(id, 'confirm').code, 'INVALID_ANSWER')
  const pending = store.pending()
  assert.equal(pending.length, 1)
  assert.ok(!Object.values(pending[0]).some(value => value === 'pw'))
  assert.deepEqual(store.answer(id, 'submit', 'pw'), { ok: true })
  await promise
  store.dispose()
})

test('超时以 PROMPT_TIMEOUT 拒绝并从表中移除', async () => {
  const store = createPromptStore({ timeoutMs: 30 })
  const promise = store.ask(request(), new AbortController().signal)
  const id = store.pending()[0].id
  await assert.rejects(promise, error => error instanceof PromptError && error.code === 'PROMPT_TIMEOUT')
  assert.deepEqual(store.pending(), [])
  assert.equal(store.answer(id, 'submit', 'pw').code, 'NOT_FOUND')
  store.dispose()
})

test('工具调用取消以 PROMPT_ABORTED 拒绝；已取消信号立即失败', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const controller = new AbortController()
  const promise = store.ask(request(), controller.signal)
  assert.equal(store.pending().length, 1)
  controller.abort()
  await assert.rejects(promise, error => error instanceof PromptError && error.code === 'PROMPT_ABORTED')
  assert.deepEqual(store.pending(), [])

  const already = new AbortController()
  already.abort()
  await assert.rejects(store.ask(request(), already.signal), error => error instanceof PromptError && error.code === 'PROMPT_ABORTED')
  assert.deepEqual(store.pending(), [])
  store.dispose()
})

test('卸载以 PROMPT_UNAVAILABLE 拒绝全部等待；之后 ask 立即失败', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const one = store.ask(request(), new AbortController().signal)
  const two = store.ask(confirmRequest(), new AbortController().signal)
  store.dispose()
  await assert.rejects(one, error => error instanceof PromptError && error.code === 'PROMPT_UNAVAILABLE')
  await assert.rejects(two, error => error instanceof PromptError && error.code === 'PROMPT_UNAVAILABLE')
  await assert.rejects(store.ask(request(), new AbortController().signal), error => error instanceof PromptError && error.code === 'PROMPT_UNAVAILABLE')
  assert.deepEqual(store.pending(), [])
})

test('多个提示按创建时间排序，带上次错误与尝试次数', async () => {
  let clock = 1000
  const store = createPromptStore({ timeoutMs: 10_000, now: () => clock })
  const first = store.ask(request({ attempt: 2, lastError: 'Sorry, try again.' }), new AbortController().signal)
  clock = 2000
  const second = store.ask(request({ command: 'whoami', attempt: 1 }), new AbortController().signal)
  const pending = store.pending()
  assert.equal(pending.length, 2)
  assert.equal(pending[0].command, 'id')
  assert.equal(pending[0].lastError, 'Sorry, try again.')
  assert.equal(pending[0].attempt, 2)
  assert.equal(pending[1].command, 'whoami')
  assert.equal(pending[0].remainingMs, 9000)
  assert.equal(pending[1].remainingMs, 10_000)
  store.answer(pending[0].id, 'cancel')
  assert.deepEqual(await first, { action: 'cancel' })
  store.answer(pending[1].id, 'submit', 'pw')
  assert.equal((await second).action, 'submit')
  store.dispose()
})

test('pending 带 requester：省略或 null 时为 null，传入时原样出现在公开视图', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const first = store.ask(request(), new AbortController().signal)
  const second = store.ask(request({ requester: null }), new AbortController().signal)
  const requester = {
    sessionId: 'sess-1',
    parentSessionId: 'parent-1',
  }
  const third = store.ask(request({ requester }), new AbortController().signal)
  const pending = store.pending()
  assert.equal(pending.length, 3)
  assert.equal(pending[0].requester, null)
  assert.equal(pending[1].requester, null)
  assert.deepEqual(pending[2].requester, requester)
  assert.equal(pending[2].requester, requester, '公开视图原样带出请求者对象')
  assert.deepEqual(Object.keys(pending[2].requester), ['sessionId', 'parentSessionId'])
  store.answer(pending[0].id, 'submit', 'pw-a')
  store.answer(pending[1].id, 'submit', 'pw-b')
  store.answer(pending[2].id, 'submit', 'pw-c')
  await Promise.all([first, second, third])
  store.dispose()
})
