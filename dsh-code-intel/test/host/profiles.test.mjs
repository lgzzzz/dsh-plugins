import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveProfileLaunch } from '../../src/host/profiles.ts'
import { resolveConfig } from '../../src/host/config.ts'
import { CodeIntelError } from '../../src/host/errors.ts'

const MODULES = {
  'typescript-language-server/lib/cli.mjs': '/nm/typescript-language-server/lib/cli.mjs',
  'typescript/lib/tsserver.js': '/nm/typescript/lib/tsserver.js',
  'pyright/langserver.index.js': '/nm/pyright/langserver.index.js',
}

function makeRuntime(options = {}) {
  const calls = []
  return {
    calls,
    execPath: '/usr/bin/node',
    homeDir: '/home/u',
    platform: 'darwin',
    resolveModule(specifier) {
      if (options.modules !== undefined && Object.prototype.hasOwnProperty.call(options.modules, specifier)) {
        const value = options.modules[specifier]
        if (value === undefined) throw new Error(`Cannot find module '${specifier}'`)
        return value
      }
      if (MODULES[specifier] !== undefined) return MODULES[specifier]
      throw new Error(`Cannot find module '${specifier}'`)
    },
    async resolveExecutable(command, env) {
      calls.push({ command, env })
      if (options.executables) {
        if (options.executables[command] instanceof Error) throw options.executables[command]
        if (typeof options.executables[command] === 'string') return options.executables[command]
      }
      if (command === 'gopls' && options.pathGopls) return options.pathGopls
      if (command === 'rust-analyzer' && options.pathRustAnalyzer) return options.pathRustAnalyzer
      throw new Error(`not found: ${command}`)
    },
  }
}

test('typescript 默认使用随包脚本与 --stdio；args 给出即整体替换', async () => {
  const runtime = makeRuntime()
  const defaults = await resolveProfileLaunch('typescript', {}, runtime)
  assert.deepEqual(defaults.argv, [
    '/usr/bin/node',
    '/nm/typescript-language-server/lib/cli.mjs',
    '--stdio',
  ])
  assert.deepEqual(defaults.initializationOptions, {
    tsserver: { path: '/nm/typescript/lib/tsserver.js' },
  })

  const emptyArgs = await resolveProfileLaunch('typescript', { args: [] }, runtime)
  assert.deepEqual(emptyArgs.argv, [
    '/usr/bin/node',
    '/nm/typescript-language-server/lib/cli.mjs',
  ])

  const replaced = await resolveProfileLaunch('typescript', { args: ['--stdio', '--log-level', '4'] }, runtime)
  assert.deepEqual(replaced.argv, [
    '/usr/bin/node',
    '/nm/typescript-language-server/lib/cli.mjs',
    '--stdio',
    '--log-level',
    '4',
  ])
})

test('typescript initializationOptions 与默认 tsserver.path 深合并', async () => {
  const runtime = makeRuntime()
  const launch = await resolveProfileLaunch('typescript', {
    initializationOptions: {
      tsserver: { trace: 'verbose' },
      hostInfo: 'custom-host',
    },
  }, runtime)
  assert.deepEqual(launch.initializationOptions, {
    tsserver: { path: '/nm/typescript/lib/tsserver.js', trace: 'verbose' },
    hostInfo: 'custom-host',
  })
})

test('python 默认使用随包 pyright 脚本；显式 command 时使用其 args 或默认 --stdio', async () => {
  const runtime = makeRuntime()
  const defaults = await resolveProfileLaunch('python', {}, runtime)
  assert.deepEqual(defaults.argv, [
    '/usr/bin/node',
    '/nm/pyright/langserver.index.js',
    '--stdio',
  ])
  assert.equal(defaults.initializationOptions, undefined)

  const customDefaultArgs = await resolveProfileLaunch('python', { command: '/custom/pyright-ls' }, makeRuntime({
    executables: { '/custom/pyright-ls': '/custom/pyright-ls' },
  }))
  assert.deepEqual(customDefaultArgs.argv, ['/custom/pyright-ls', '--stdio'])

  const customArgs = await resolveProfileLaunch('python', {
    command: '/custom/pyright-ls',
    args: ['--stdio', '--verbose'],
  }, makeRuntime({ executables: { '/custom/pyright-ls': '/custom/pyright-ls' } }))
  assert.deepEqual(customArgs.argv, ['/custom/pyright-ls', '--stdio', '--verbose'])
})

test('go 在 PATH 失败后探测 ~/go/bin/gopls，并传递 env 与 args 替换', async () => {
  const runtime = makeRuntime({ executables: { '/home/u/go/bin/gopls': '/home/u/go/bin/gopls' } })
  const env = { GOPATH: '/tmp/gopath' }
  const launch = await resolveProfileLaunch('go', { env }, runtime)
  assert.deepEqual(launch.argv, ['/home/u/go/bin/gopls'])
  assert.deepEqual(launch.env, env)
  assert.ok(runtime.calls.some(call => call.command === 'gopls'))
  assert.ok(runtime.calls.some(call => call.command === '/home/u/go/bin/gopls' && call.env?.GOPATH === '/tmp/gopath'))

  const withArgs = await resolveProfileLaunch('go', { args: ['serve', '-rpc.trace'] }, runtime)
  assert.deepEqual(withArgs.argv, ['/home/u/go/bin/gopls', 'serve', '-rpc.trace'])
})

test('rust 优先 PATH；显式 command 支持 ~/ 展开', async () => {
  const runtime = makeRuntime({ pathRustAnalyzer: '/usr/local/bin/rust-analyzer', executables: { '/home/u/tools/gopls': '/home/u/tools/gopls' } })
  const rust = await resolveProfileLaunch('rust', { args: ['-v'] }, runtime)
  assert.deepEqual(rust.argv, ['/usr/local/bin/rust-analyzer', '-v'])

  const explicit = await resolveProfileLaunch('go', { command: '~/tools/gopls' }, runtime)
  assert.deepEqual(explicit.argv, ['/home/u/tools/gopls'])
  assert.ok(runtime.calls.some(call => call.command === '/home/u/tools/gopls'))
})

test('缺失可执行文件或随包依赖报 server-not-found', async () => {
  const runtime = makeRuntime()
  await assert.rejects(
    () => resolveProfileLaunch('go', {}, runtime),
    (error) => error instanceof CodeIntelError && error.code === 'server-not-found' && /gopls/.test(error.message),
  )
  await assert.rejects(
    () => resolveProfileLaunch('rust', {}, runtime),
    (error) => error instanceof CodeIntelError && error.code === 'server-not-found' && /rust-analyzer/.test(error.message),
  )
  await assert.rejects(
    () => resolveProfileLaunch('python', {}, makeRuntime({ modules: { 'pyright/langserver.index.js': undefined } })),
    (error) => error instanceof CodeIntelError && error.code === 'server-not-found' && /pyright/.test(error.message),
  )
  await assert.rejects(
    () => resolveProfileLaunch('typescript', {}, makeRuntime({ modules: { 'typescript/lib/tsserver.js': undefined } })),
    (error) => error instanceof CodeIntelError && error.code === 'server-not-found' && /typescript/.test(error.message),
  )
})

test('Config schema 默认值与 min/max 校验', () => {
  const config = resolveConfig({})
  assert.equal(config.maxFileBytes, 2_097_152)
  assert.equal(config.maxFileLines, 20_000)
  assert.equal(config.requestTimeoutMs, 30_000)
  assert.equal(config.serverIdleMs, 600_000)
  assert.deepEqual(Object.keys(config.servers).sort(), ['go', 'python', 'rust', 'typescript'])
  assert.deepEqual(config.servers.rust, {})
  assert.equal(config.servers.typescript.args, undefined)

  const explicitEmptyArgs = resolveConfig({ servers: { typescript: { args: [] }, go: { env: { A: '1' }, initializationOptions: { x: 1 } } } })
  assert.deepEqual(explicitEmptyArgs.servers.typescript.args, [])
  assert.deepEqual(explicitEmptyArgs.servers.go.env, { A: '1' })
  assert.deepEqual(explicitEmptyArgs.servers.go.initializationOptions, { x: 1 })
  assert.equal(explicitEmptyArgs.servers.go.args, undefined)

  assert.throws(() => resolveConfig({ maxFileBytes: 0 }))
  assert.throws(() => resolveConfig({ maxFileLines: 0 }))
  assert.throws(() => resolveConfig({ requestTimeoutMs: 50 }))
  assert.throws(() => resolveConfig({ serverIdleMs: 0 }))
  assert.throws(() => resolveConfig({ servers: { go: { command: '' } } }))
  assert.equal(resolveConfig({ requestTimeoutMs: 100, serverIdleMs: 100 }).requestTimeoutMs, 100)
})
