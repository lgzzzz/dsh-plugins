/**
 * 本地执行适配的真实 bash 集成测试（不触发真实 sudo）：
 * 用一个临时的假 `sudo` 程序验证探测、`sudo -n`、`sudo -S` 与密码只进 stdin。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createExecutor } from '../src/host/executor.ts'

const FAKE_SUDO = `#!/usr/bin/env bash
need=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -n) need=0; shift ;;
    -S) need=1; shift ;;
    -p) shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ "$need" = "1" ]; then
  IFS= read -r pw || pw=""
  if [ "$pw" != "right-pw" ]; then
    printf 'Sorry, try again.\\nsudo: 1 incorrect password attempt\\n' >&2
    exit 1
  fi
elif [ "\${FAKE_SUDO_PASSWORDLESS:-0}" != "1" ]; then
  printf 'sudo: a password is required\\n' >&2
  exit 1
fi
exec "$@"
`

async function withFakeSudo(fn) {
  const dir = await mkdtemp('/private/tmp/dsh-root-password-test-')
  const bin = join(dir, 'sudo')
  await writeFile(bin, FAKE_SUDO, 'utf8')
  await chmod(bin, 0o755)
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` }
  try {
    return await fn(env)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeShell(env) {
  return {
    resolve(request) {
      return {
        ...request,
        timeoutMs: request.timeoutMs ?? 120_000,
        onExpiry: request.onExpiry ?? 'kill',
        stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      }
    },
    async execute(spec) {
      const child = spawnSync('/usr/bin/env', ['bash', '-c', spec.command], {
        encoding: 'utf8',
        input: spec.stdin,
        cwd: spec.workdir,
        env: spec.env === undefined ? env : { ...env, ...spec.env },
        timeout: spec.timeoutMs,
      })
      const timedOut = child.error?.code === 'ETIMEDOUT'
      return {
        async result() {
          return {
            exitCode: child.status,
            signal: child.signal,
            timedOut,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: child.stdout ?? '', truncated: false },
            stderr: { text: child.stderr ?? '', truncated: false },
          }
        },
      }
    },
  }
}

function makeContext(shell) {
  const scope = {
    get: name => name === 'shell' ? shell : undefined,
    effect() {},
    inject() {},
    on() { return () => {} },
    tools: { register: () => () => {} },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {} },
  }
  return {
    ...scope,
    effect() {},
    inject(_names, callback) { callback(scope) },
  }
}

const request = (mode, command, extra = {}) => ({
  cwd: '/private/tmp',
  command,
  mode,
  timeoutMs: 10_000,
  signal: new AbortController().signal,
  ...extra,
})

test('probeLocal 用真实 bash 读取用户 / sudo 状态', async () => {
  await withFakeSudo(async env => {
    const executor = createExecutor(makeContext(makeShell(env)))
    const probe = await executor.probeLocal('/private/tmp', new AbortController().signal)
    assert.equal(probe.platform, process.platform)
    assert.equal(probe.directory, true)
    assert.equal(probe.error, null)
    assert.ok(Number.isInteger(probe.uid))
    assert.ok(probe.user.length > 0)
    assert.equal(probe.sudo, true)
    assert.equal(probe.passwordless, false)

    const passwordlessEnv = { ...env, FAKE_SUDO_PASSWORDLESS: '1' }
    const passwordless = createExecutor(makeContext(makeShell(passwordlessEnv)))
    const probe2 = await passwordless.probeLocal('/private/tmp', new AbortController().signal)
    assert.equal(probe2.passwordless, true)
  })
})

test('probeLocal 识别不存在的目录', async () => {
  await withFakeSudo(async env => {
    const executor = createExecutor(makeContext(makeShell(env)))
    const probe = await executor.probeLocal('/private/tmp/definitely-not-here-xyz', new AbortController().signal)
    assert.equal(probe.directory, false)
  })
})

test('runLocal root：wrapper 执行命令并剥离完成标记', async () => {
  await withFakeSudo(async env => {
    const executor = createExecutor(makeContext(makeShell(env)))
    const result = await executor.runLocal(request('root', "printf 'hello\\n'; printf 'warn' >&2; exit 3"))
    assert.equal(result.completed, true)
    assert.equal(result.exitCode, 3)
    assert.equal(result.stdout.text, 'hello\n')
    assert.equal(result.stderr.text, 'warn')
    assert.equal(result.timedOut, false)
  })
})

test('runLocal sudo -S：错误密码不执行命令，正确密码执行且密码对命令不可见', async () => {
  await withFakeSudo(async env => {
    const executor = createExecutor(makeContext(makeShell(env)))
    const wrong = await executor.runLocal(request('sudo-S', 'printf ran', { password: 'wrong-pw' }))
    assert.equal(wrong.completed, false)
    assert.equal(wrong.exitCode, 1)
    assert.match(wrong.stderr.text, /Sorry, try again/)
    assert.equal(wrong.stdout.text, '')

    const right = await executor.runLocal(request('sudo-S', 'cat; printf done', { password: 'right-pw' }))
    assert.equal(right.completed, true)
    assert.equal(right.exitCode, 0)
    assert.equal(right.stdout.text, 'done')
    assert.equal(right.stderr.text, '')
  })
})

test('runLocal sudo -S：命令退出码保留，密码串不出现在输出 / 错误里', async () => {
  await withFakeSudo(async env => {
    const executor = createExecutor(makeContext(makeShell(env)))
    const result = await executor.runLocal(request('sudo-S', "printf 'ok\\n'; printf 'cmd-err' >&2; exit 7", { password: 'right-pw' }))
    assert.equal(result.completed, true)
    assert.equal(result.exitCode, 7)
    assert.equal(result.stdout.text, 'ok\n')
    assert.equal(result.stderr.text, 'cmd-err')
    assert.ok(!result.stdout.text.includes('right-pw'))
    assert.ok(!result.stderr.text.includes('right-pw'))
  })
})

test('runLocal sudo -n：免密成功 / 需要密码失败', async () => {
  await withFakeSudo(async env => {
    const deniedExecutor = createExecutor(makeContext(makeShell(env)))
    const denied = await deniedExecutor.runLocal(request('sudo-n', 'printf no'))
    assert.equal(denied.completed, false)
    assert.match(denied.stderr.text, /a password is required/)

    const allowedExecutor = createExecutor(makeContext(makeShell({ ...env, FAKE_SUDO_PASSWORDLESS: '1' })))
    const allowed = await allowedExecutor.runLocal(request('sudo-n', 'printf yes'))
    assert.equal(allowed.completed, true)
    assert.equal(allowed.stdout.text, 'yes')
  })
})
