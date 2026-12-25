/**
 * 浏览器半部纯模块的覆盖率补充测试：api.ts / format.ts / export-formats.ts /
 * confirm-text.ts / locale.ts。
 *
 * 这些模块不依赖 React 与 DOM，可直接在 Node 里 import；组件（.tsx）不在此覆盖范围。
 * 与 `client-fixes.test.mjs` 不重复：那边测「契约与回归口径」，这里补「端点全量、
 * 错误分支、浏览器 API 适配层、极端数值与导出边界」。
 *
 * 所有网络请求都由注入的假 fetch 完成，绝不发真实请求。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  API_MESSAGES,
  ApiError,
  createDataApi,
  defaultApiMessages,
  isConfirmationRequired,
  isScriptFailureEnvelope,
  runConfirmed,
} from '../src/client/api.ts'
import {
  cellText,
  copyText,
  downloadText,
  formatDuration,
  formatTtl,
  formatValue,
  isBinaryValue,
  isPrimaryKeyColumn,
  primaryKeyColumnNames,
  readFileText,
  timestampSuffix,
} from '../src/client/format.ts'
import {
  base64ToHex,
  rowsToObjects,
  toCsv,
  toJson,
  toSqlInsert,
} from '../src/client/export-formats.ts'
import {
  buildDeleteRowsMessage,
  deleteRowsToast,
  isHistoryTruncated,
  mongoReplaceToast,
  primaryKeySamples,
  qualifiedTableName,
  redisWriteNeedsTicket,
  scriptBannerText,
  scriptConfirmSummaryLines,
  scriptFailedCount,
  scriptRunOutcome,
} from '../src/client/confirm-text.ts'
import { EN, ZH } from '../src/client/locale.ts'

/** 词条函数：只实现测试用到的 key，缺键时回退到 key 本身。 */
function translator(dictionary = {}) {
  return (key, params = {}) => String(dictionary[key] ?? key)
    .replaceAll(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
}

const t = translator(ZH)

/** 构造一个最小的 fetch 响应；`json` 可替换为抛错实现以模拟非 JSON。 */
function response(body, status = 200, jsonImpl) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jsonImpl ?? (async () => body),
  }
}

/** 记录请求并永远返回给定响应。 */
function capture(body, status = 200) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return response(body, status)
  }
  return { calls, impl }
}

/**
 * 临时替换全局对象，结束后按属性描述符恢复。
 *
 * `downloadText` / `copyText` / `readFileText` 直接使用浏览器全局，只能在测试里注入假实现。
 */
async function withGlobals(overrides, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  try {
    return await fn()
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  }
}

// ---------------------------------------------------------------------------
// api.ts：默认文案选择
// ---------------------------------------------------------------------------

test('api.ts：defaultApiMessages 按 navigator.language 选中英文案', async () => {
  await withGlobals({ navigator: { language: 'en-US' } }, () => {
    assert.equal(defaultApiMessages(), API_MESSAGES.en)
    assert.equal(defaultApiMessages().badResponse, 'The server response is not JSON')
  })
  await withGlobals({ navigator: { language: 'ZH-tw' } }, () => {
    assert.equal(defaultApiMessages(), API_MESSAGES.zh)
    assert.equal(defaultApiMessages().requestFailed(500), '请求失败（500）')
  })
  await withGlobals({ navigator: { language: 'fr-FR' } }, () => {
    assert.equal(defaultApiMessages().badResponse, 'The server response is not JSON')
  })
})

test('api.ts：没有 navigator（非浏览器环境）时按英文处理', async () => {
  await withGlobals({ navigator: undefined }, () => {
    assert.equal(defaultApiMessages(), API_MESSAGES.en)
  })
})

// 回归：`navigator.language` 缺失时 defaultApiMessages 曾直接 `.toLowerCase()` 抛 TypeError。
test('api.ts：navigator 存在但没有 language 字段时也不抛错', async () => {
  await withGlobals({ navigator: {} }, () => {
    assert.equal(defaultApiMessages(), API_MESSAGES.en)
  })
})

// ---------------------------------------------------------------------------
// api.ts：全部端点
// ---------------------------------------------------------------------------

test('api.ts：所有端点都拼出正确路径 / 方法 / 请求体', async () => {
  const { calls, impl } = capture({ ok: true })
  const api = createDataApi(impl, API_MESSAGES.en)

  await api.state()
  await api.state({})
  await api.action({ action: 'create', name: 'n' })
  await api.test({ id: 'c1' })
  await api.databases('c1')
  await api.schemas('c1', 'db')
  await api.schemas('c1')
  await api.tables('c1', 'db', 'public', 'u')
  await api.tables('c1')
  await api.describe({ connectionId: 'c1', table: 'users' })
  await api.query({ connectionId: 'c1', sql: 'SELECT 1' })
  await api.rows({ connectionId: 'c1', table: 'users', page: 2 })
  await api.insertRow({ connectionId: 'c1', table: 'users', values: { a: 1 } })
  await api.updateRow({ connectionId: 'c1', table: 'users', key: { id: 1 } })
  await api.deleteRow({ connectionId: 'c1', table: 'users', key: { id: 1 } })
  await api.importRows({ connectionId: 'c1', table: 'users', columns: ['a'] })
  await api.script({ connectionId: 'c1', sql: 'SELECT 1' })
  await api.mongoQuery({ connectionId: 'c1', operation: { op: 'find' } })
  await api.mongoWrite({ connectionId: 'c1', operation: { op: 'deleteOne' }, confirm: true })
  await api.redisKeys({ connectionId: 'c1', database: '0', pattern: 'u', cursor: '5', count: 10 })
  await api.redisKeys({ connectionId: 'c1' })
  await api.redisValue({ connectionId: 'c1', key: 'k' })
  await api.redisCommand({ connectionId: 'c1', command: 'PING' })
  await api.redisWrite({ connectionId: 'c1', operation: { op: 'set' } })
  await api.history()
  await api.history({ connectionId: 'c1', limit: 5 })
  await api.clearHistory()
  await api.clearHistory('c1', {}, { confirm: true, ticket: 't-1' })
  await api.sqliteCreate('/tmp/demo.db')
  await api.issueConfirmation({ connectionId: 'c1', command: 'FLUSHDB' }, { kind: 'redis-command' })

  const summary = calls.map(call => `${call.init.method} ${call.url}`)
  assert.deepEqual(summary, [
    'GET /db-connections-api/state',
    'GET /db-connections-api/state',
    'POST /db-connections-api/action',
    'POST /db-connections-api/test',
    'GET /db-connections-api/databases?connectionId=c1',
    'GET /db-connections-api/schemas?connectionId=c1&database=db',
    'GET /db-connections-api/schemas?connectionId=c1',
    'GET /db-connections-api/tables?connectionId=c1&database=db&schema=public&like=u',
    'GET /db-connections-api/tables?connectionId=c1',
    'POST /db-connections-api/describe',
    'POST /db-connections-api/query',
    'POST /db-connections-api/rows',
    'POST /db-connections-api/rows/insert',
    'POST /db-connections-api/rows/update',
    'POST /db-connections-api/rows/delete',
    'POST /db-connections-api/import',
    'POST /db-connections-api/script',
    'POST /db-connections-api/mongo/query',
    'POST /db-connections-api/mongo/write',
    'GET /db-connections-api/redis/keys?connectionId=c1&database=0&pattern=u&cursor=5&count=10',
    'GET /db-connections-api/redis/keys?connectionId=c1',
    'POST /db-connections-api/redis/value',
    'POST /db-connections-api/redis/command',
    'POST /db-connections-api/redis/write',
    'GET /db-connections-api/history',
    'GET /db-connections-api/history?connectionId=c1&limit=5',
    'POST /db-connections-api/history/clear',
    'POST /db-connections-api/history/clear',
    'POST /db-connections-api/sqlite/create',
    'POST /db-connections-api/confirm/issue',
  ])

  // 每个请求都带同源凭据；GET 不带 body / headers，POST 带 JSON。
  for (const call of calls) assert.equal(call.init.credentials, 'same-origin')
  assert.equal(calls[0].init.body, undefined)
  assert.equal(calls[0].init.headers, undefined)
  assert.equal(calls[2].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[2].init.body), { action: 'create', name: 'n' })
  assert.deepEqual(JSON.parse(calls[22].init.body), { connectionId: 'c1', command: 'PING' })
  assert.deepEqual(JSON.parse(calls[26].init.body), {})
  assert.deepEqual(JSON.parse(calls[27].init.body), { connectionId: 'c1', confirm: true, ticket: 't-1' })
  assert.deepEqual(JSON.parse(calls[28].init.body), { path: '/tmp/demo.db', confirm: true })
  assert.deepEqual(JSON.parse(calls[29].init.body), { connectionId: 'c1', command: 'FLUSHDB', kind: 'redis-command' })
})

test('api.ts：signal 在所有端点形态（GET / POST / 签票据）都原样透传', async () => {
  const { calls, impl } = capture({ ok: true })
  const api = createDataApi(impl, API_MESSAGES.en)
  const controller = new AbortController()
  await api.state({ signal: controller.signal })
  await api.redisKeys({ connectionId: 'c1' }, { signal: controller.signal })
  await api.history({}, { signal: controller.signal })
  await api.clearHistory('c1', { signal: controller.signal })
  await api.issueConfirmation({ connectionId: 'c1' }, { kind: 'config', signal: controller.signal })
  for (const call of calls) assert.equal(call.init.signal, controller.signal)
})

test('api.ts：查询串跳过 undefined、保留 0 与空串，空查询串不加问号', async () => {
  const { calls, impl } = capture({ ok: true })
  const api = createDataApi(impl, API_MESSAGES.en)
  await api.history({ connectionId: undefined, limit: 0 })
  await api.schemas('c1', '')
  assert.equal(calls[0].url, '/db-connections-api/history?limit=0')
  assert.equal(calls[1].url, '/db-connections-api/schemas?connectionId=c1&database=')
})

test('api.ts：成功响应原样返回（含超大 body，不做二次裁剪）', async () => {
  const connections = Array.from({ length: 2000 }, (_, index) => ({ id: `c${index}`, name: 'x'.repeat(100) }))
  const { impl } = capture({ ok: true, connections, types: [], stats: { count: 2000, byType: {} }, history: [] })
  const api = createDataApi(impl, API_MESSAGES.en)
  const state = await api.state()
  assert.equal(state.connections.length, 2000)
  assert.equal(state.connections[1999].name.length, 100)
})

// ---------------------------------------------------------------------------
// api.ts：错误映射边界
// ---------------------------------------------------------------------------

test('api.ts：fetch 抛普通 Error 映射为 NETWORK_ERROR(status 0, 保留 message)', async () => {
  const impl = async () => { throw new Error('boom') }
  const api = createDataApi(impl, API_MESSAGES.en)
  await assert.rejects(api.query({ connectionId: 'c1', sql: 'SELECT 1' }), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'NETWORK_ERROR')
    assert.equal(error.status, 0)
    assert.equal(error.message, 'boom')
    return true
  })
})

test('api.ts：fetch 抛非 Error 值时用 String(error) 作为 message', async () => {
  const impl = async () => { throw 'plain-failure' }
  const api = createDataApi(impl, API_MESSAGES.zh)
  await assert.rejects(api.state(), error => {
    assert.equal(error.code, 'NETWORK_ERROR')
    assert.equal(error.message, 'plain-failure')
    return true
  })
})

test('api.ts：非 JSON / 空 body 都是 BAD_RESPONSE，并保留 HTTP 状态码', async () => {
  const notJson = async () => response(null, 502, async () => { throw new SyntaxError('Unexpected end of JSON input') })
  await assert.rejects(createDataApi(notJson, API_MESSAGES.zh).state(), error => {
    assert.equal(error.code, 'BAD_RESPONSE')
    assert.equal(error.status, 502)
    assert.equal(error.message, '服务端返回的不是 JSON')
    return true
  })
  await assert.rejects(createDataApi(notJson, API_MESSAGES.en).state(), error => {
    assert.equal(error.status, 502)
    assert.equal(error.message, 'The server response is not JSON')
    return true
  })
})

test('api.ts：HTTP 失败且 body 为 null 时用状态码兜底文案', async () => {
  const { impl } = capture(null, 503)
  await assert.rejects(createDataApi(impl, API_MESSAGES.en).state(), error => {
    assert.equal(error.code, 'HTTP_ERROR')
    assert.equal(error.status, 503)
    assert.equal(error.message, 'Request failed (503)')
    assert.equal(error.field, undefined)
    assert.equal(error.hint, undefined)
    return true
  })
})

test('api.ts：错误信封缺 message 时用 requestFailed 兜底，code 缺失时用 HTTP_ERROR', async () => {
  const { impl } = capture({ ok: false, error: { code: 'NO_SUCH_THING' } }, 404)
  await assert.rejects(createDataApi(impl, API_MESSAGES.en).state(), error => {
    assert.equal(error.code, 'NO_SUCH_THING')
    assert.equal(error.message, 'Request failed (404)')
    return true
  })
  const { impl: impl2 } = capture({ ok: false }, 400)
  await assert.rejects(createDataApi(impl2, API_MESSAGES.en).state(), error => {
    assert.equal(error.code, 'HTTP_ERROR')
    assert.equal(error.message, 'Request failed (400)')
    return true
  })
})

test('api.ts：HTTP 200 但信封 ok:false 也按错误处理（状态码保留 200）', async () => {
  const { impl } = capture({ ok: false, error: { code: 'INVALID_INPUT', message: '参数不合法', field: 'sql' } }, 200)
  await assert.rejects(createDataApi(impl, API_MESSAGES.en).query({ connectionId: 'c1' }), error => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.equal(error.status, 200)
    assert.equal(error.field, 'sql')
    return true
  })
})

test('api.ts：响应体是数组 / 字符串时按无错误信封处理', async () => {
  const { impl: arrayImpl } = capture([{ a: 1 }])
  assert.deepEqual(await createDataApi(arrayImpl, API_MESSAGES.en).state(), [{ a: 1 }])
  const { impl: stringImpl } = capture('not-an-object')
  assert.equal(await createDataApi(stringImpl, API_MESSAGES.en).state(), 'not-an-object')
})

test('api.ts：ApiError 是 Error 子类，name/code/status/message 齐备', () => {
  const error = new ApiError('X', 418, 'teapot')
  assert.ok(error instanceof Error)
  assert.equal(error.name, 'ApiError')
  assert.equal(error.message, 'teapot')
  assert.equal(String(error), 'ApiError: teapot')
})

test('api.ts：isConfirmationRequired 只认 ApiError，普通对象同名 code 不算', () => {
  assert.equal(isConfirmationRequired(null), false)
  assert.equal(isConfirmationRequired(new Error('APPROVAL_REQUIRED')), false)
  assert.equal(isConfirmationRequired({ code: 'APPROVAL_REQUIRED', name: 'ApiError' }), false)
  assert.equal(isConfirmationRequired(new ApiError('APPROVAL_REQUIRED', 403, 'x')), true)
})

// ---------------------------------------------------------------------------
// api.ts：确认票据（契约 B）
// ---------------------------------------------------------------------------

test('api.ts：runConfirmed 签票失败时不执行，原样抛出', async () => {
  let ran = false
  await assert.rejects(
    runConfirmed(
      async () => { throw new ApiError('CONFIRM_REQUIRED', 403, '签票失败') },
      async () => { ran = true },
    ),
    error => error instanceof ApiError && error.code === 'CONFIRM_REQUIRED',
  )
  assert.equal(ran, false)
})

test('api.ts：runConfirmed 遇到非票据错误不补签，直接抛', async () => {
  let issueCount = 0
  const failure = new ApiError('SCRIPT_FAILED', 500, '连接断开')
  await assert.rejects(
    runConfirmed(
      async () => ({ ticket: `t-${++issueCount}`, expiresAt: 1 }),
      async () => { throw failure },
    ),
    error => error === failure,
  )
  assert.equal(issueCount, 1)
})

test('api.ts：runConfirmed 重试后仍失败只补签一次，不无限重试', async () => {
  let issueCount = 0
  let runCount = 0
  await assert.rejects(
    runConfirmed(
      async () => ({ ticket: `t-${++issueCount}`, expiresAt: 1 }),
      async () => {
        runCount += 1
        throw new ApiError('CONFIRM_EXPIRED', 403, '票据已过期')
      },
    ),
    error => error instanceof ApiError && error.code === 'CONFIRM_EXPIRED',
  )
  assert.equal(issueCount, 2)
  assert.equal(runCount, 2)
})

test('api.ts：服务端判定票据重放（CONFIRM_INVALID）时不补签', async () => {
  let issueCount = 0
  let runCount = 0
  await assert.rejects(
    runConfirmed(
      async () => ({ ticket: `t-${++issueCount}`, expiresAt: 1 }),
      async () => {
        runCount += 1
        // 票据已被使用（重放），补签也救不回来。
        throw new ApiError('CONFIRM_INVALID', 403, '票据已被使用')
      },
    ),
    error => error instanceof ApiError && error.code === 'CONFIRM_INVALID',
  )
  assert.equal(issueCount, 1)
  assert.equal(runCount, 1)
})

test('api.ts：isScriptFailureEnvelope 只认 ok:false + statements 数组 + SCRIPT_PARTIAL_FAILURE', () => {
  const base = { ok: false, error: { code: 'SCRIPT_PARTIAL_FAILURE' }, statements: [] }
  assert.equal(isScriptFailureEnvelope(base), true)
  assert.equal(isScriptFailureEnvelope({ ...base, statements: undefined }), false)
  assert.equal(isScriptFailureEnvelope({ ...base, error: null }), false)
  assert.equal(isScriptFailureEnvelope({ ...base, error: { code: 'SCRIPT_FAILED' } }), false)
  assert.equal(isScriptFailureEnvelope({ ...base, ok: true }), false)
  assert.equal(isScriptFailureEnvelope([]), false)
  assert.equal(isScriptFailureEnvelope('x'), false)
  assert.equal(isScriptFailureEnvelope(undefined), false)
})

// ---------------------------------------------------------------------------
// format.ts：展示格式边界
// ---------------------------------------------------------------------------

test('format.ts：字符串截断边界（恰好等于上限不截断，上限 0 只剩省略号）', () => {
  assert.equal(formatValue('abcd', t, 4), 'abcd')
  assert.equal(formatValue('abcde', t, 4), 'abcd…')
  assert.equal(formatValue('abc', t, 0), '…')
  assert.equal(formatValue('', t, 0), '')
})

test('format.ts：数字 / 布尔 / 极大极小 / -0 / NaN / Infinity 都按 String 输出', () => {
  assert.equal(formatValue(0, t), '0')
  assert.equal(formatValue(-0, t), '0')
  assert.equal(formatValue(-42, t), '-42')
  assert.equal(formatValue(Number.MAX_SAFE_INTEGER, t), '9007199254740991')
  assert.equal(formatValue(1e308, t), '1e+308')
  assert.equal(formatValue(Number.MIN_VALUE, t), '5e-324')
  assert.equal(formatValue(Number.NaN, t), 'NaN')
  assert.equal(formatValue(Number.POSITIVE_INFINITY, t), 'Infinity')
  assert.equal(formatValue(Number.NEGATIVE_INFINITY, t), '-Infinity')
  assert.equal(formatValue(false, t), 'false')
})

test('format.ts：二进制预览按 48 字符截断并标注字节数', () => {
  const preview = { type: 'binary', bytes: 100, base64: 'A'.repeat(48) }
  assert.equal(formatValue(preview, t), `0x${'A'.repeat(48)} (100 B)`)
  const long = { type: 'binary', bytes: 0, base64: 'B'.repeat(49) }
  assert.equal(formatValue(long, t), `0x${'B'.repeat(48)}… (0 B)`)
  assert.equal(isBinaryValue({ type: 'binary' }), true)
  assert.equal(isBinaryValue({ type: 'text' }), false)
  assert.equal(isBinaryValue(null), false)
  assert.equal(isBinaryValue('binary'), false)
})

test('format.ts：对象 JSON 化超长时截断，循环引用退回 String(value)', () => {
  const wide = { text: 'x'.repeat(300) }
  assert.equal(formatValue(wide, t), `${JSON.stringify(wide).slice(0, 240)}…`)
  const circular = {}
  circular.self = circular
  assert.equal(formatValue(circular, t), '[object Object]')
  const throwing = { toJSON() { throw new Error('no-json') } }
  assert.equal(formatValue(throwing, t), '[object Object]')
})

test('format.ts：cellText 的复制口径（数字 / 布尔 / 空 / 循环引用）', () => {
  assert.equal(cellText(0), '0')
  assert.equal(cellText(-1), '-1')
  assert.equal(cellText(true), 'true')
  assert.equal(cellText(undefined), '')
  assert.equal(cellText('  raw  '), '  raw  ')
  const circular = { list: [] }
  circular.self = circular
  assert.equal(cellText(circular), '[object Object]')
})

test('format.ts：formatDuration 负数钳到 0，四舍五入与词条注入', () => {
  assert.equal(formatDuration(-12.7, t), '0 ms')
  assert.equal(formatDuration(0, t), '0 ms')
  assert.equal(formatDuration(0.4, t), '0 ms')
  assert.equal(formatDuration(0.5, t), '1 ms')
  assert.equal(formatDuration(999.6, t), '1000 ms')
  assert.equal(formatDuration(Number.NaN, t), 'NaN ms')
})

test('format.ts：formatTtl 覆盖 0 / 毫秒 / 秒 / 分 / 时 / 负值 / 非有限值', () => {
  assert.equal(formatTtl(0, t), '0 ms')
  assert.equal(formatTtl(999, t), '999 ms')
  assert.equal(formatTtl(1000, t), '1 s')
  assert.equal(formatTtl(59_999, t), '60 s')
  assert.equal(formatTtl(60_000, t), '1 min')
  assert.equal(formatTtl(3_599_999, t), '60 min')
  assert.equal(formatTtl(3_600_000, t), '1 h')
  assert.equal(formatTtl(86_400_000, t), '24 h')
  assert.equal(formatTtl(-0.5, t), '不过期')
  assert.equal(formatTtl(Number.NEGATIVE_INFINITY, t), '不过期')
  assert.equal(formatTtl(Number.NaN, t), 'NaN h')
})

test('format.ts：timestampSuffix 跨日 / 跨年 / 补零（本地时区口径）', () => {
  assert.equal(timestampSuffix(new Date(2026, 0, 2, 3, 4, 5)), '20260102-030405')
  assert.equal(timestampSuffix(new Date(2025, 11, 31, 23, 59, 59)), '20251231-235959')
  assert.equal(timestampSuffix(new Date(2026, 6, 1, 0, 0, 0)), '20260701-000000')
  assert.match(timestampSuffix(), /^\d{8}-\d{6}$/)
})

test('format.ts：downloadText 走 Blob / 锚点点击 / 延时回收 URL', async () => {
  const created = []
  const appended = []
  const revoked = []
  const timers = []
  const anchor = {
    href: '',
    download: '',
    rel: '',
    clicks: 0,
    removed: false,
    click() { this.clicks += 1 },
    remove() { this.removed = true },
  }
  const blobUrls = []

  await withGlobals({
    document: {
      createElement: tag => { created.push(tag); return anchor },
      body: { appendChild: element => appended.push(element) },
    },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return 1 },
  }, async () => {
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    URL.createObjectURL = blob => { blobUrls.push(blob); return 'blob:fake-url' }
    URL.revokeObjectURL = url => revoked.push(url)
    try {
      downloadText('rows.csv', 'a,b\r\n1,2', 'text/csv')
      // 延时回收发生在 1s 后；这里直接触发捕获到的回调，断言 revoke 被调用。
      timers[0].callback()
    } finally {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }
  })

  assert.deepEqual(created, ['a'])
  assert.equal(anchor.href, 'blob:fake-url')
  assert.equal(anchor.download, 'rows.csv')
  assert.equal(anchor.rel, 'noopener')
  assert.equal(anchor.clicks, 1)
  assert.equal(anchor.removed, true)
  assert.deepEqual(appended, [anchor])
  assert.equal(blobUrls.length, 1)
  assert.equal(blobUrls[0].type, 'text/csv;charset=utf-8')
  assert.equal(await blobUrls[0].text(), 'a,b\r\n1,2')
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delay, 1000)
  assert.deepEqual(revoked, ['blob:fake-url'])
})

test('format.ts：copyText 调用 navigator.clipboard.writeText，失败时向上抛', async () => {
  const written = []
  await withGlobals({
    navigator: { clipboard: { writeText: async value => { written.push(value) } } },
  }, async () => {
    await copyText('hello')
    await copyText('')
  })
  assert.deepEqual(written, ['hello', ''])

  const denied = new Error('denied')
  await withGlobals({
    navigator: { clipboard: { writeText: async () => { throw denied } } },
  }, async () => {
    await assert.rejects(copyText('x'), error => error === denied)
  })
})

test('format.ts：readFileText 成功 / 非字符串结果 / 读取失败（带与不带词条）', async () => {
  class FakeFileReader {
    constructor() {
      this.result = null
      this.error = null
      this.onload = null
      this.onerror = null
    }

    readAsText(file) {
      if (file.failure !== undefined) {
        this.error = file.failure
        this.onerror?.()
        return
      }
      this.result = file.content
      this.onload?.()
    }
  }

  await withGlobals({ FileReader: FakeFileReader }, async () => {
    assert.equal(await readFileText({ content: 'a,b\r\n1,2' }), 'a,b\r\n1,2')
    assert.equal(await readFileText({ content: new Uint8Array([1, 2]) }), '')

    const boom = new Error('disk on fire')
    await assert.rejects(readFileText({ failure: boom }), error => error === boom)
    await assert.rejects(readFileText({ failure: null }), error => error.message === 'Failed to read file')
    await assert.rejects(
      readFileText({ failure: null }, translator({ fileReadFailed: '读取文件失败' })),
      error => error.message === '读取文件失败',
    )
  })
})

// ---------------------------------------------------------------------------
// export-formats.ts：导出边界
// ---------------------------------------------------------------------------

test('export-formats.ts：CSV 的空表头 / 重复列名 / 空表 / 缺列', () => {
  assert.equal(toCsv([], []), '')
  assert.equal(toCsv([{ name: 'a' }, { name: 'a' }], [[1, 2]]), 'a,a\r\n1,2')
  assert.equal(toCsv([{ name: '' }], [['x']]), '\r\nx')
  // 行比列短时只输出已有单元格（不会补分隔符）。
  assert.equal(toCsv([{ name: 'a' }, { name: 'b' }], [[1]]), 'a,b\r\n1')
  assert.equal(toCsv([{ name: 'a' }], [[undefined], [null]]), 'a\r\n\r\n')
})

test('export-formats.ts：CSV 的 Date / 非法 Date / 对象 / 布尔 / 数字', () => {
  assert.equal(toCsv([{ name: 'd' }], [[new Date('2026-01-02T03:04:05.000Z')]]), 'd\r\n2026-01-02T03:04:05.000Z')
  assert.equal(toCsv([{ name: 'd' }], [[new Date(Number.NaN)]]), 'd\r\n')
  assert.equal(toCsv([{ name: 'o' }], [[{ a: 1, b: 'x,y' }]]), 'o\r\n"{""a"":1,""b"":""x,y""}"')
  // JSON.stringify 对 Symbol 返回 undefined，退回 String(value)，不能输出 "undefined"。
  assert.equal(toCsv([{ name: 's' }], [[Symbol('s')]]), 's\r\nSymbol(s)')
  assert.equal(toCsv([{ name: 'v' }], [[true], [false], [0], [-0], [Number.NaN]]), 'v\r\ntrue\r\nfalse\r\n0\r\n0\r\nNaN')
})

test('export-formats.ts：CSV 的 JSON 列不做公式前缀，非法 JSON 字符串按 JSON 字面量序列化', () => {
  const json = { name: 'j', dataType: '245' }
  assert.equal(toCsv([json], [['{"a":1}']]), 'j\r\n"{""a"":1}"')
  assert.equal(toCsv([json], [['plain']]), 'j\r\n"""plain"""')
  assert.equal(toCsv([json], [[{ a: 1 }]]), 'j\r\n"{""a"":1}"')
  assert.equal(toCsv([json], [[42], [true]]), 'j\r\n42\r\ntrue')
  assert.equal(toCsv([json], [[Symbol('s')]]), 'j\r\n')
  assert.equal(toCsv([{ name: 'j', dataType: 'JSON' }], [['{"a":1}']]), 'j\r\n"{""a"":1}"')
  // 非 JSON 列的字符串仍做公式注入防护。
  assert.equal(toCsv([{ name: 'v' }], [['=1+1']]), "v\r\n'=1+1")
})

test('export-formats.ts：CSV 公式注入对 + - @ 与换行 / 制表符的组合', () => {
  assert.equal(toCsv([{ name: 'v' }], [['+1']]), "v\r\n'+1")
  assert.equal(toCsv([{ name: 'v' }], [['-x']]), "v\r\n'-x")
  assert.equal(toCsv([{ name: 'v' }], [['@SUM']]), "v\r\n'@SUM")
  assert.equal(toCsv([{ name: 'v' }], [['a\nb']]), 'v\r\n"a\nb"')
  assert.equal(toCsv([{ name: 'v' }], [['a\tb']]), 'v\r\na\tb')
})

test('export-formats.ts：rowsToObjects / toJson 的重复列名、缺列、二进制文本', () => {
  assert.deepEqual(rowsToObjects([{ name: 'a' }, { name: 'a' }], [[1, 2]]), [{ a: 2 }])
  assert.deepEqual(rowsToObjects([{ name: 'a' }, { name: 'b' }], [[1]]), [{ a: 1, b: null }])
  assert.deepEqual(
    rowsToObjects([{ name: 'b' }], [[{ type: 'binary', bytes: 3, base64: 'AP8Q' }]]),
    [{ b: '0x00ff10' }],
  )
  assert.equal(toJson([{ name: 'a' }], []), '[]')
  assert.equal(toJson([{ name: 'a' }], [[undefined]]), '[\n  {\n    "a": null\n  }\n]')
})

test('export-formats.ts：SQL 空行 / 空列 / 标识符引号转义', () => {
  assert.equal(toSqlInsert('t', [{ name: 'a' }], [], 'postgres'), '')
  assert.equal(toSqlInsert('t', [], [[1]], 'postgres'), 'INSERT INTO "t" () VALUES (1);')
  assert.equal(
    toSqlInsert('t"x', [{ name: 'c"d' }], [[1]], 'postgres'),
    'INSERT INTO "t""x" ("c""d") VALUES (1);',
  )
  assert.equal(
    toSqlInsert('t`x', [{ name: 'c`d' }], [[1]], 'mysql'),
    'INSERT INTO `t``x` (`c``d`) VALUES (1);',
  )
})

test('export-formats.ts：SQL 的 JSON 列 / BigInt / Symbol / 非有限数 / 二进制', () => {
  const json = { name: 'j', dataType: '245' }
  assert.equal(
    toSqlInsert('t', [json], [[{ a: 1 }], ['{"a":1}'], ['plain'], [null]], 'postgres'),
    'INSERT INTO "t" ("j") VALUES (\'{"a":1}\');\n'
    + 'INSERT INTO "t" ("j") VALUES (\'{"a":1}\');\n'
    + 'INSERT INTO "t" ("j") VALUES (\'"plain"\');\n'
    + 'INSERT INTO "t" ("j") VALUES (NULL);',
  )
  assert.equal(toSqlInsert('t', [{ name: 'v' }], [[10n]], 'postgres'), 'INSERT INTO "t" ("v") VALUES (\'10\');')
  assert.equal(toSqlInsert('t', [{ name: 'v' }], [[Symbol('s')]], 'postgres'), 'INSERT INTO "t" ("v") VALUES (\'Symbol(s)\');')
  assert.equal(
    toSqlInsert('t', [{ name: 'v' }], [[Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]], 'mysql'),
    'INSERT INTO `t` (`v`) VALUES (NULL);\nINSERT INTO `t` (`v`) VALUES (NULL);',
  )
  assert.equal(
    toSqlInsert('t', [{ name: 'b' }], [[{ type: 'binary', bytes: 1, base64: 'AA==' }]], 'sqlite'),
    'INSERT INTO "t" ("b") VALUES (X\'00\');',
  )
})

test('export-formats.ts：base64ToHex 忽略非法字符 / 空白，遇 = 停止，残组不输出', () => {
  assert.equal(base64ToHex('A'), '')
  assert.equal(base64ToHex('AA'), '00')
  assert.equal(base64ToHex('AAA'), '0000')
  assert.equal(base64ToHex('A! P-_8Q'), '00ff10')
  assert.equal(base64ToHex('AP8Q===='), '00ff10')
  assert.equal(base64ToHex('AP8Q\nAP8Q'), '00ff1000ff10')
})

test('export-formats.ts：toSqlInsert 的 MySQL 字符串字面量同时转义反斜杠与单引号', () => {
  assert.equal(
    toSqlInsert('t', [{ name: 's' }], [["a\\'b"]], 'mysql'),
    "INSERT INTO `t` (`s`) VALUES ('a\\\\''b');",
  )
  assert.equal(
    toSqlInsert('t', [{ name: 's' }], [["a\\'b"]], 'postgres'),
    'INSERT INTO "t" ("s") VALUES (\'a\\\'\'b\');',
  )
})

// ---------------------------------------------------------------------------
// confirm-text.ts：展示判定边界
// ---------------------------------------------------------------------------

test('confirm-text.ts：primaryKeySamples 对循环引用 / BigInt 退回 String，超长逐条截断', () => {
  const circular = {}
  circular.self = circular
  assert.equal(primaryKeySamples([circular]), '[object Object]')
  assert.equal(primaryKeySamples([{ a: 1n }]), '[object Object]')
  assert.equal(primaryKeySamples([{ id: 1 }], 3, 5), '{"id"…')
  assert.equal(primaryKeySamples([{ id: 1 }, { id: 2 }], 5), '{"id":1}, {"id":2}')
  assert.equal(primaryKeySamples([{ id: 1 }, { id: 2 }], 1), '{"id":1}, …')
})

test('confirm-text.ts：qualifiedTableName 跳过空串缺层，全空时只剩表名', () => {
  assert.equal(qualifiedTableName({ database: '', schema: '', table: 't' }), 't')
  assert.equal(qualifiedTableName({ schema: 'public', table: 't' }), 'public.t')
  assert.equal(qualifiedTableName({ database: 'app', schema: '', table: 't' }), 'app.t')
})

test('confirm-text.ts：buildDeleteRowsMessage 的 sampleLimit 生效', () => {
  const message = buildDeleteRowsMessage(t, {
    table: 'users',
    count: 2,
    keys: [{ id: 1 }, { id: 2 }],
    sampleLimit: 1,
  })
  assert.match(message, /主键样本：\{"id":1\}, …/)
})

test('confirm-text.ts：scriptFailedCount 负值钳 0，服务端字段优先于 results', () => {
  assert.equal(scriptFailedCount({ failedCount: -3, results: [{ ok: false }] }), 0)
  assert.equal(scriptFailedCount({ failedCount: 0, results: [{ ok: false }] }), 0)
  assert.equal(scriptFailedCount({ results: [{ ok: true }, { ok: undefined }] }), 0)
  assert.equal(scriptFailedCount({}), 0)
})

test('confirm-text.ts：scriptRunOutcome 的 irreversible 优先于 rolledBack', () => {
  assert.equal(scriptRunOutcome({ failedCount: 1, rolledBack: true, irreversible: true }), 'irreversible')
  assert.equal(scriptRunOutcome({ failedCount: 0, rolledBack: true }), 'ok')
  assert.equal(scriptRunOutcome({ results: [{ ok: false }], rolledBack: true, irreversible: false }), 'rolled-back')
})

test('confirm-text.ts：scriptBannerText 的总数回退到 results 条数', () => {
  assert.equal(scriptBannerText(t, { results: [{ ok: true }, { ok: true }] }), '脚本执行成功：2 条语句全部提交。')
  assert.equal(scriptBannerText(t, { failedCount: 0 }), '脚本执行成功：0 条语句全部提交。')
  assert.match(scriptBannerText(t, { results: [{ ok: false }] }), /1 条语句失败/)
})

test('confirm-text.ts：scriptConfirmSummaryLines 关闭事务时追加警告', () => {
  assert.deepEqual(
    scriptConfirmSummaryLines(t, { useTransaction: false, stopOnError: false }),
    ['事务包裹：关', '遇错停止：关', '未使用事务：任一语句失败时，前面已执行的语句会保留，无法整体回滚。'],
  )
  assert.deepEqual(
    scriptConfirmSummaryLines(t, { useTransaction: true, stopOnError: true }),
    ['事务包裹：开', '遇错停止：开'],
  )
})

test('confirm-text.ts：删除 / Mongo 提示在数量不符与 0 匹配时的语义', () => {
  assert.deepEqual(deleteRowsToast(t, 2, 0), {
    tone: 'info',
    text: '请求删除 2 行，实际影响 0 行（部分行可能已被其他会话删除）。',
  })
  assert.deepEqual(deleteRowsToast(t, 2, 5), {
    tone: 'info',
    text: '请求删除 2 行，实际影响 5 行（部分行可能已被其他会话删除）。',
  })
  assert.deepEqual(mongoReplaceToast(t, 3), { tone: 'ok', text: '影响 3 行' })
  assert.equal(mongoReplaceToast(t, 0).tone, 'info')
})

test('confirm-text.ts：redisWriteNeedsTicket 大小写敏感；isHistoryTruncated 形状兼容', () => {
  assert.equal(redisWriteNeedsTicket('DEL'), false)
  assert.equal(redisWriteNeedsTicket('Delete'), false)
  assert.equal(redisWriteNeedsTicket('rename'), true)
  assert.equal(isHistoryTruncated({ text: 'abc', textLength: 3 }), false)
  assert.equal(isHistoryTruncated({ text: 123, textLength: 10 }), false)
  assert.equal(isHistoryTruncated({ textTruncated: false, truncated: false }), false)
  assert.equal(isHistoryTruncated([]), false)
  assert.equal(isHistoryTruncated(new Date()), false)
})

// ---------------------------------------------------------------------------
// locale.ts：词条完整性（对照真实使用点）
// ---------------------------------------------------------------------------

test('locale.ts：中英词条非空、占位符集合逐键一致', () => {
  const placeholderPattern = /\{(\w+)\}/g
  const placeholders = text => [...String(text).matchAll(placeholderPattern)].map(match => match[1]).sort()
  for (const [key, zhText] of Object.entries(ZH)) {
    assert.equal(typeof zhText, 'string', `${key} 中文词条不是字符串`)
    assert.notEqual(zhText, '', `${key} 中文词条为空`)
    assert.equal(typeof EN[key], 'string', `${key} 缺少英文词条`)
    assert.notEqual(EN[key], '', `${key} 英文词条为空`)
    assert.deepEqual(placeholders(EN[key]), placeholders(zhText), `${key} 占位符不一致`)
  }
})

test('locale.ts：客户端模块用到的词条都存在，且占位符与调用方参数一致', () => {
  const required = {
    nullValue: [],
    duration: ['ms'],
    noExpiry: [],
    fileReadFailed: [],
    switchOn: [],
    switchOff: [],
    scriptTransactionState: ['value'],
    scriptStopOnErrorState: ['value'],
    scriptNoTransactionHint: [],
    scriptBannerOk: ['count'],
    scriptBannerRolledBack: ['failed'],
    scriptBannerIrreversible: ['failed'],
    confirmDeleteRows: ['table', 'count'],
    confirmDeleteRowsScope: [],
    confirmDeleteRowsKeys: ['sample'],
    irreversibleHint: [],
    rowsAffected: ['count'],
    rowsAffectedMismatch: ['requested', 'affected'],
    mongoNoMatch: [],
  }
  for (const [key, names] of Object.entries(required)) {
    for (const dictionary of [ZH, EN]) {
      assert.ok(Object.hasOwn(dictionary, key), `${key} 缺失`)
      for (const name of names) assert.match(dictionary[key], new RegExp(`\\{${name}\\}`), `${key} 缺少 {${name}}`)
      assert.deepEqual(
        [...dictionary[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(),
        [...names].sort(),
        `${key} 占位符与调用方参数不一致`,
      )
    }
  }
})
