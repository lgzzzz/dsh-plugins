/**
 * 浏览器半部的行为验证：把 `lib/client.js` 放进一个最小 DOM 替身里跑起来，
 * 用假 `fetch` 验证「只拦 unary RPC」「失败后换新连接重发一次」「卸载还原」。
 *
 * 不验证 30s 兜底超时本身（那需要假时钟），它的阈值与判定已在 `rules.test.mjs` 覆盖。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bundle = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
const realFetch = globalThis.fetch

/** 最小 DOM / 页面替身，装出插件读的那几个全局。 */
function installPage() {
  globalThis.window = {
    __ModuleLoader__: { load: (spec) => { globalThis.__loaded = spec } },
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.location = { origin: 'http://127.0.0.1:3080' }
}

/** 加载打包产物，拿到它导出的插件面。 */
function loadPlugin() {
  new Function(bundle)()
  const spec = globalThis.__loaded
  assert.equal(spec.id, 'dsh-rpc-wake-recovery')
  return spec.factory(() => { throw new Error('no runtime requires needed') })
}

/** 最小 Cordis Context 替身：只要 `logger` 与 `effect`。 */
function fakeContext() {
  const disposers = []
  return {
    logger: { debug() {}, warn() {}, info() {}, error() {} },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return () => { dispose() }
    },
    disposeAll() { for (const dispose of disposers.reverse()) dispose() },
  }
}

/**
 * 装好页面替身与「插件眼里的原始 fetch」，再挂载插件，最后一定还原全局。
 * 假 fetch 必须在 `apply` 之前就位——插件在挂载时把当时的 `fetch` 记成 original。
 * @param originalFetch - 插件要包装的那个 fetch（测试用的假实现或真正的 fetch）。
 * @param run - 断言体，拿到插件导出、Context，以及挂载后被换上的包装函数。
 */
async function withPlugin(originalFetch, run) {
  installPage()
  globalThis.fetch = originalFetch
  const plugin = loadPlugin()
  const ctx = fakeContext()
  plugin.apply(ctx)
  try {
    await run(plugin, ctx, globalThis.fetch)
  } finally {
    ctx.disposeAll()
    globalThis.fetch = realFetch
  }
}

const cases = []
const test = (name, fn) => { cases.push({ name, fn }) }

test('POST /api 失败一次后自动重发，最终成功', async () => {
  const calls = []
  await withPlugin(async (input, init) => {
    calls.push({ input: String(input), hasSignal: init?.signal instanceof AbortSignal })
    if (calls.length === 1) throw new TypeError('fetch failed')
    return new Response('{"ok":true}', { status: 200 })
  }, async () => {
    const response = await globalThis.fetch('api/session/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"args":[]}',
    })
    assert.equal(response.status, 200)
    assert.equal(calls.length, 2, '应当正好重发一次')
    assert.ok(calls.every((call) => call.hasSignal), '每次都要带上中止信号')
  })
})

test('GET 与非 /api 请求原样透传，不重发', async () => {
  let count = 0
  await withPlugin(async () => {
    count += 1
    throw new TypeError('fetch failed')
  }, async () => {
    await assert.rejects(() => globalThis.fetch('api/session/list', { method: 'GET' }))
    await assert.rejects(() => globalThis.fetch('assets/app.js', { method: 'POST' }))
    assert.equal(count, 2, '两条都不该重发')
  })
})

test('不可重放的正文不重发', async () => {
  let count = 0
  await withPlugin(async () => {
    count += 1
    throw new TypeError('fetch failed')
  }, async () => {
    await assert.rejects(() => globalThis.fetch('api/attachment/upload', {
      method: 'POST',
      body: new FormData(),
    }))
    assert.equal(count, 1)
  })
})

test('调用方自己取消时不重发', async () => {
  let count = 0
  await withPlugin(async () => {
    count += 1
    throw new DOMException('aborted', 'AbortError')
  }, async () => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(() => globalThis.fetch('api/session/create', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    }))
    assert.equal(count, 1)
  })
})

test('卸载后还原原始 fetch', async () => {
  await withPlugin(realFetch, async (plugin, ctx, patched) => {
    assert.notEqual(patched, realFetch)
    ctx.disposeAll()
    assert.equal(globalThis.fetch, realFetch)
  })
})

let failed = 0
for (const { name, fn } of cases) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`)
if (failed > 0) process.exitCode = 1
