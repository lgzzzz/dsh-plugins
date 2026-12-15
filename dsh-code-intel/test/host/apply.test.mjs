import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject, Config, createCodeIntelHost } from '../../src/host/index.ts'
import { createFakeWorkspace } from './fake-workspace.mjs'
import { createFakeSubprocess } from './fake-subprocess.mjs'
import { makeConfig } from './helpers.mjs'

test('Host 入口导出 inject/Config/apply，注册 required 升级路由并在卸载时清理', async () => {
  assert.deepEqual(inject, ['webServer', 'workspaceFiles', 'subprocess'])
  assert.equal(typeof Config, 'function')

  const workspace = createFakeWorkspace()
  const subprocess = createFakeSubprocess()
  const effects = []
  let route
  let routeDisposed = false
  const ctx = {
    effect(callback, label) {
      effects.push({ cleanup: callback(), label })
    },
    logger: { warn() {}, info() {}, debug() {} },
    webServer: {
      registerUpgrade(candidate) {
        route = candidate
        return () => { routeDisposed = true }
      },
    },
    workspaceFiles: workspace.workspaceFiles,
    subprocess,
  }
  apply(ctx, makeConfig({ initializationOptions: { targetFile: 'target.go' } }))
  assert.equal(effects.length, 1)
  assert.match(effects[0].label, /code-intel\/lsp/)
  assert.equal(route.path, '/code-intel/lsp')
  assert.equal(route.auth, 'required')
  assert.equal(typeof route.handler, 'function')
  await effects[0].cleanup()
  assert.equal(routeDisposed, true)

  const host = createCodeIntelHost({
    subprocess,
    workspaceFiles: workspace.workspaceFiles,
    config: { servers: { go: { command: process.execPath } } },
  })
  assert.equal(host.config.requestTimeoutMs, 30_000)
  assert.equal(host.config.serverIdleMs, 600_000)
  await host.shutdown()
})
