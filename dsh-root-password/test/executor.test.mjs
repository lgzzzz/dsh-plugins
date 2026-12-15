/**
 * 执行适配的纯逻辑：wrapper 构造 / 完成标记提取 / 探测解析 / 远端函数自包含。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import {
  buildWrapper,
  extractCompletion,
  localCommand,
  parseProbeOutput,
  remoteProbe,
  remoteRun,
} from '../src/host/executor.ts'

const TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2'

function runShell(script) {
  return spawnSync('/usr/bin/env', ['bash', '-c', script], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
}

test('wrapper 保留用户命令、忽略 stdin、打印随机完成标记', () => {
  const wrapper = buildWrapper("printf 'hi'; printf 'warn' >&2; exit 7", TOKEN)
  assert.match(wrapper, /exec <\/dev\/null/)
  assert.ok(wrapper.includes("printf '\\n__DSH_ROOT_DONE__"))
  const result = runShell(wrapper)
  assert.equal(result.status, 7)
  assert.equal(result.stdout, 'hi')
  assert.equal(result.stderr, 'warn\n__DSH_ROOT_DONE__' + TOKEN + ' 7\n')
  const completion = extractCompletion(result.stderr, TOKEN)
  assert.equal(completion.found, true)
  assert.equal(completion.exitCode, 7)
  assert.equal(completion.clean, 'warn')
})

test('wrapper 里执行失败 / 语法错误的命令也会由内层 bash 正常返回并打标记', () => {
  const wrapper = buildWrapper("if then", TOKEN)
  const result = runShell(wrapper)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /syntax error/i)
  const completion = extractCompletion(result.stderr, TOKEN)
  assert.equal(completion.found, true)
  assert.notEqual(completion.exitCode, 0)
})

test('wrapper 正确处理带单引号与换行的命令', () => {
  const command = "printf \"%s\\n\" \"it's fine\" \"second line\"\nexit 3"
  const wrapper = buildWrapper(command, TOKEN)
  const result = runShell(wrapper)
  assert.equal(result.status, 3)
  assert.equal(result.stdout, "it's fine\nsecond line\n")
  const completion = extractCompletion(result.stderr, TOKEN)
  assert.equal(completion.found, true)
  assert.equal(completion.exitCode, 3)
})

test('用户命令看不到 stdin（wrapper 先关闭 fd 0）', () => {
  const wrapper = buildWrapper('cat; echo done', TOKEN)
  const result = spawnSync('/usr/bin/env', ['bash', '-c', wrapper], {
    encoding: 'utf8',
    input: 'SUPPLIED-INPUT',
  })
  assert.equal(result.stdout, 'done\n')
  assert.ok(!result.stdout.includes('SUPPLIED-INPUT'))
  assert.equal(extractCompletion(result.stderr, TOKEN).found, true)
})

test('extractCompletion：仅识别末尾的、token 匹配的标记', () => {
  assert.deepEqual(extractCompletion('', TOKEN), { found: false, exitCode: null, clean: '' })
  assert.deepEqual(extractCompletion('plain error', TOKEN), { found: false, exitCode: null, clean: 'plain error' })
  const notAtEnd = 'err\n__DSH_ROOT_DONE__' + TOKEN + ' 0\nextra\n'
  assert.equal(extractCompletion(notAtEnd, TOKEN).found, false)
  const wrongToken = extractCompletion('err\n__DSH_ROOT_DONE__wrong 0\n', TOKEN)
  assert.equal(wrongToken.found, false)
  const negative = extractCompletion('x\n__DSH_ROOT_DONE__' + TOKEN + ' -1\n', TOKEN)
  assert.equal(negative.found, true)
  assert.equal(negative.exitCode, -1)
  assert.equal(negative.clean, 'x')
})

test('localCommand：密码永远不在命令字符串里，sudo 是 exec 的直接子进程', () => {
  const wrapper = buildWrapper('id', TOKEN)
  const root = localCommand('root', wrapper)
  const sudoN = localCommand('sudo-n', wrapper)
  const sudoS = localCommand('sudo-S', wrapper)
  assert.equal(root, `/usr/bin/env bash -c '${wrapper.replace(/'/g, "'\\''")}'`)
  assert.ok(sudoN.startsWith('exec sudo -n -- /usr/bin/env bash -c '))
  assert.ok(sudoS.startsWith("exec sudo -S -p '' -- /usr/bin/env bash -c "))
  for (const command of [root, sudoN, sudoS]) {
    assert.ok(!command.includes('secret-password'))
  }
})

test('localCommand 的 root 模式经真实 bash 执行：嵌套引号与退出码保持正确', () => {
  const wrapper = buildWrapper("printf \"%s\\n\" \"it's ok\"; exit 4", TOKEN)
  const command = localCommand('root', wrapper)
  const result = spawnSync('/usr/bin/env', ['bash', '-c', command], { encoding: 'utf8' })
  assert.equal(result.status, 4)
  assert.equal(result.stdout, "it's ok\n")
  const completion = extractCompletion(result.stderr, TOKEN)
  assert.equal(completion.found, true)
  assert.equal(completion.exitCode, 4)
  assert.equal(completion.clean, '')
})

test('parseProbeOutput 解析探测脚本输出', () => {
  const parsed = parseProbeOutput('darwin', '/tmp', 'uid=0\nuser=root\nsudo=1\npasswordless=1\n')
  assert.deepEqual(parsed, { uid: 0, user: 'root', sudo: true, passwordless: true })
  const noSudo = parseProbeOutput('linux', '/tmp', 'uid=1000\nuser=lz\nsudo=0\npasswordless=0\n')
  assert.deepEqual(noSudo, { uid: 1000, user: 'lz', sudo: false, passwordless: false })
  assert.equal(parseProbeOutput('linux', '/tmp', '').uid, null)
})

function fakeHost(overrides = {}) {
  const calls = { exec: [] }
  return {
    calls,
    host: {
      platform: 'linux',
      cwd: '/home/lz',
      path: { resolve: (base, relative) => `${base.replace(/\/$/, '')}/${relative === '.' ? '' : relative}`.replace(/\/$/, '') },
      fs: { stat: async () => ({ isDirectory: () => true }) },
      exec: async (argv, options) => {
        calls.exec.push({ argv, options })
        return {
          exitCode: 0,
          signal: null,
          stdout: 'uid=1000\nuser=lz\nsudo=1\npasswordless=0\n',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      },
      ...overrides,
    },
  }
}

test('remoteProbe 通过 host.exec 运行只读探测，不把工作目录写进 argv', async () => {
  const { host, calls } = fakeHost()
  const result = await remoteProbe({ base: '/srv', workdir: 'app' }, host)
  assert.equal(result.platform, 'linux')
  assert.equal(result.cwd, '/srv/app')
  assert.equal(result.directory, true)
  assert.equal(result.uid, 1000)
  assert.equal(result.user, 'lz')
  assert.equal(result.sudo, true)
  assert.equal(result.passwordless, false)
  assert.equal(result.error, null)
  assert.equal(calls.exec.length, 1)
  assert.deepEqual(calls.exec[0].argv.slice(0, 3), ['/usr/bin/env', 'bash', '-c'])
  assert.equal(calls.exec[0].options.cwd, '/srv/app')
  assert.ok(!calls.exec[0].argv.join(' ').includes('/srv/app'))
})

test('remoteProbe：目录不存在 / Windows / 探测失败', async () => {
  const missing = fakeHost({ fs: { stat: async () => ({ isDirectory: () => false }) } })
  const notDir = await remoteProbe({ base: '/srv' }, missing.host)
  assert.equal(notDir.directory, false)
  assert.equal(missing.calls.exec.length, 0)

  const windows = fakeHost({ platform: 'win32' })
  const win = await remoteProbe({ base: '/srv' }, windows.host)
  assert.equal(win.platform, 'win32')
  assert.equal(win.directory, true)
  assert.equal(windows.calls.exec.length, 0)

  const failing = fakeHost({
    exec: async () => ({
      exitCode: 127,
      signal: null,
      stdout: '',
      stderr: 'bash: not found',
      stdoutTruncated: false,
      stderrTruncated: false,
    }),
  })
  const failed = await remoteProbe({}, failing.host)
  assert.equal(failed.error, 'bash: not found')
})

test('remoteRun：sudo -S 只把密码放入 stdin，不进 argv', async () => {
  const { host, calls } = fakeHost({
    exec: async (argv, options) => {
      calls.exec.push({ argv, options })
      return {
        exitCode: 0,
        signal: null,
        stdout: 'ok\n',
        stderr: 'x\n__DSH_ROOT_DONE__tok 0\n',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    },
  })
  const wrapper = buildWrapper('id', 'tok')
  const result = await remoteRun({ cwd: '/srv', wrapper, mode: 'sudo-S', password: 'secret-password' }, host)
  assert.equal(result.kind, 'exited')
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'ok\n')
  const { argv, options } = calls.exec[0]
  assert.deepEqual(argv.slice(0, 6), ['/usr/bin/env', 'sudo', '-S', '-p', '', '--'])
  assert.ok(argv.includes('/usr/bin/env'))
  assert.ok(argv.includes('bash'))
  assert.ok(argv.includes(wrapper))
  assert.ok(!argv.join(' ').includes('secret-password'))
  assert.equal(options.cwd, '/srv')
  assert.equal(options.input, 'secret-password\n')
})

test('remoteRun：root / sudo -n 不带密码，Windows 返回 platform', async () => {
  const rootHost = fakeHost({
    exec: async (argv, options) => {
      rootHost.calls.exec.push({ argv, options })
      return { exitCode: 0, signal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false }
    },
  })
  const wrapper = buildWrapper('id', 'tok')
  await remoteRun({ cwd: '/srv', wrapper, mode: 'root' }, rootHost.host)
  assert.deepEqual(rootHost.calls.exec[0].argv.slice(0, 3), ['/usr/bin/env', 'bash', '-c'])
  assert.equal(rootHost.calls.exec[0].options.input, undefined)
  await remoteRun({ cwd: '/srv', wrapper, mode: 'sudo-n' }, rootHost.host)
  assert.deepEqual(rootHost.calls.exec[1].argv.slice(0, 4), ['/usr/bin/env', 'sudo', '-n', '--'])
  assert.equal(rootHost.calls.exec[1].options.input, undefined)
  const win = await remoteRun({ cwd: 'C:\\x', wrapper, mode: 'root' }, fakeHost({ platform: 'win32' }).host)
  assert.deepEqual(win, { kind: 'platform', platform: 'win32' })
})

test('远端函数自包含：源码丢进空的 vm 上下文仍可运行', async () => {
  const probeSource = `(${remoteProbe.toString()})`
  const runSource = `(${remoteRun.toString()})`
  const probeFn = runInNewContext(probeSource, {})
  const runFn = runInNewContext(runSource, {})
  const recorded = []
  const host = {
    platform: 'linux',
    cwd: '/home/lz',
    path: { resolve: (base, rel) => `${base}/${rel}` },
    fs: { stat: async () => ({ isDirectory: () => true }) },
    exec: async (argv, options) => {
      recorded.push({ argv, options })
      return {
        exitCode: 0,
        signal: null,
        stdout: 'uid=1000\nuser=lz\nsudo=1\npasswordless=1\n',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    },
  }
  const probe = await probeFn({ base: '/srv' }, host)
  assert.equal(probe.uid, 1000)
  assert.equal(probe.passwordless, true)
  const wrapper = buildWrapper('id', 'tok')
  const run = await runFn({ cwd: '/srv', wrapper, mode: 'root' }, host)
  assert.equal(run.kind, 'exited')
  assert.equal(recorded.length, 2)
  assert.equal(recorded[1].argv[0], '/usr/bin/env')
})
