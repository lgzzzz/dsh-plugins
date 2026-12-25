/**
 * 浏览器半部纯模块回归测试：HTTP 错误映射 / 展示格式 / 导出转义。
 *
 * 只测不依赖 React 与 DOM 的模块：`api.ts`（注入 fetch 与文案）、`format.ts`、
 * `export-formats.ts`。React 组件行为由 typecheck 与人工验收覆盖。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  API_MESSAGES,
  ApiError,
  createDataApi,
  isConfirmationRequired,
  isScriptFailureEnvelope,
  runConfirmed,
} from '../src/client/api.ts'
import {
  cellText,
  formatDuration,
  formatTtl,
  formatValue,
  isPrimaryKeyColumn,
  primaryKeyColumnNames,
  timestampSuffix,
} from '../src/client/format.ts'
import {
  buildDeleteRowsMessage,
  dangerousStatements,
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
import { base64ToHex, rowsToObjects, toCsv, toJson, toSqlInsert } from '../src/client/export-formats.ts'
import { EN, ZH } from '../src/client/locale.ts'

/** 读入全局样式表，用于回归「主题令牌配对」这类无法用类型检查覆盖的缺陷。 */
const THEME_CSS = readFileSync(new URL('../src/client/styles/theme.css', import.meta.url), 'utf8')

/** 取一个选择器的样式块正文；选择器按字面量转义。 */
function cssRule(selector) {
  const pattern = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)
  return pattern.exec(THEME_CSS)?.[1] ?? ''
}

/** 读入 CSS 契约清单。 */
function contractTokens() {
  const text = readFileSync(new URL('../css-contract.json', import.meta.url), 'utf8')
  return JSON.parse(text).checks.map(check => check.token).filter(Boolean)
}

/** 词条函数：只实现测试用到的 key。 */
function translator(dictionary = {}) {
  return (key, params = {}) => {
    const template = dictionary[key] ?? key
    return template.replaceAll(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
  }
}

/** 构造一个最小的 fetch 响应。 */
function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

/** 记录请求并返回固定响应。 */
function recordingFetch(body, status = 200) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return response(body, status)
  }
  return { calls, impl }
}

describe('api.ts 请求与错误映射', () => {
  it('成功信封原样返回，并带上同源凭据与 JSON headers', async () => {
    const { calls, impl } = recordingFetch({ ok: true, connections: [], types: [], stats: { count: 0, byType: {} }, history: [] })
    const api = createDataApi(impl, API_MESSAGES.en)
    const state = await api.state()
    assert.deepEqual(state.connections, [])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/db-connections-api/state')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.body, undefined)
    assert.equal(calls[0].init.method, 'GET')
  })

  it('错误信封映射为 ApiError（code / status / field / hint 全保留）', async () => {
    const { impl } = recordingFetch({
      ok: false,
      error: { code: 'APPROVAL_REQUIRED', message: '需要确认', field: 'command', hint: '确认后重试' },
    }, 403)
    const api = createDataApi(impl, API_MESSAGES.zh)
    await assert.rejects(api.redisCommand({ connectionId: 'c1', command: 'FLUSHDB' }), error => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.name, 'ApiError')
      assert.equal(error.code, 'APPROVAL_REQUIRED')
      assert.equal(error.status, 403)
      assert.equal(error.message, '需要确认')
      assert.equal(error.field, 'command')
      assert.equal(error.hint, '确认后重试')
      return true
    })
  })

  it('非 JSON 响应映射为 BAD_RESPONSE，文案按注入语言', async () => {
    const impl = async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json') } })
    const api = createDataApi(impl, API_MESSAGES.en)
    await assert.rejects(api.state(), error => {
      assert.equal(error.code, 'BAD_RESPONSE')
      assert.equal(error.message, 'The server response is not JSON')
      return true
    })
  })

  it('HTTP 失败且没有错误信封时用状态码兜底文案', async () => {
    const { impl } = recordingFetch({}, 502)
    const api = createDataApi(impl, API_MESSAGES.zh)
    await assert.rejects(api.state(), error => {
      assert.equal(error.code, 'HTTP_ERROR')
      assert.equal(error.status, 502)
      assert.equal(error.message, '请求失败（502）')
      return true
    })
  })

  it('AbortError 原样抛出，不包装成 ApiError', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const impl = async () => { throw abort }
    const api = createDataApi(impl, API_MESSAGES.en)
    await assert.rejects(api.query({ connectionId: 'c1', sql: 'SELECT 1' }), error => {
      assert.equal(error.name, 'AbortError')
      assert.equal(error instanceof ApiError, false)
      return true
    })
  })

  it('POST 与 GET 的参数位置正确（查询串编码、body JSON、signal 透传）', async () => {
    const { calls, impl } = recordingFetch({ ok: true, tables: [] })
    const api = createDataApi(impl, API_MESSAGES.en)
    const controller = new AbortController()
    await api.tables('c 1', 'db/1', 'public', 'user%', { signal: controller.signal })
    assert.equal(calls[0].url, '/db-connections-api/tables?connectionId=c+1&database=db%2F1&schema=public&like=user%25')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.signal, controller.signal)

    const { calls: postCalls, impl: postImpl } = recordingFetch({ ok: true, columns: [], rows: [], page: 1, pageSize: 100, hasMore: false, durationMs: 1, truncated: false })
    const postApi = createDataApi(postImpl, API_MESSAGES.en)
    await postApi.rows({ connectionId: 'c1', table: 't', page: 2 })
    assert.equal(postCalls[0].url, '/db-connections-api/rows')
    assert.equal(postCalls[0].init.method, 'POST')
    assert.equal(postCalls[0].init.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(postCalls[0].init.body), { connectionId: 'c1', table: 't', page: 2 })
  })

  it('Redis 命令默认不带 confirm，只有显式确认才写 confirm: true', async () => {
    const { calls, impl } = recordingFetch({ ok: true, result: { reply: 1, class: 'read', durationMs: 1 }, command: 'PING' })
    const api = createDataApi(impl, API_MESSAGES.en)
    await api.redisCommand({ connectionId: 'c1', command: 'PING' })
    assert.equal(Object.hasOwn(JSON.parse(calls[0].init.body), 'confirm'), false)
    await api.redisCommand({ connectionId: 'c1', command: 'FLUSHDB', confirm: true })
    assert.equal(JSON.parse(calls[1].init.body).confirm, true)
  })
})

describe('api.ts 二次确认票据与脚本失败信封（契约 B / A）', () => {
  it('issueConfirmation POST /confirm/issue，请求体与将要执行的体一致并带 kind', async () => {
    const { calls, impl } = recordingFetch({ ok: true, ticket: 't-1', expiresAt: 123 })
    const api = createDataApi(impl, API_MESSAGES.zh)
    const body = { connectionId: 'c1', command: 'FLUSHDB' }
    const result = await api.issueConfirmation(body, { kind: 'redis-command' })
    assert.equal(result.ticket, 't-1')
    assert.equal(result.expiresAt, 123)
    assert.equal(calls[0].url, '/db-connections-api/confirm/issue')
    assert.equal(calls[0].init.method, 'POST')
    assert.deepEqual(JSON.parse(calls[0].init.body), { ...body, kind: 'redis-command' })
  })

  it('runConfirmed 先签票据，再把 ticket 传给执行体', async () => {
    const issued = []
    const tickets = []
    await runConfirmed(
      async () => {
        issued.push(1)
        return { ticket: 't-1', expiresAt: 1 }
      },
      async ticket => {
        tickets.push(ticket)
        return 'done'
      },
    )
    assert.equal(issued.length, 1)
    assert.deepEqual(tickets, ['t-1'])
  })

  it('runConfirmed 只在票据缺失 / 过期时自动补签并重试一次', async () => {
    let issueCount = 0
    let runCount = 0
    const tickets = []
    await runConfirmed(
      async () => ({ ticket: `t-${++issueCount}`, expiresAt: 1 }),
      async ticket => {
        tickets.push(ticket)
        runCount += 1
        if (runCount === 1) throw new ApiError('CONFIRM_REQUIRED', 403, '需要确认')
        return 'retried'
      },
    )
    assert.equal(issueCount, 2)
    assert.deepEqual(tickets, ['t-1', 't-2'])

    let expiredIssueCount = 0
    let expiredRunCount = 0
    await runConfirmed(
      async () => ({ ticket: `t-e${++expiredIssueCount}`, expiresAt: 1 }),
      async () => {
        expiredRunCount += 1
        if (expiredRunCount === 1) throw new ApiError('CONFIRM_EXPIRED', 403, '票据已过期')
        return 'retried'
      },
    )
    assert.equal(expiredIssueCount, 2)

    let invalidIssueCount = 0
    await assert.rejects(
      runConfirmed(
        async () => {
          invalidIssueCount += 1
          return { ticket: 't-x', expiresAt: 1 }
        },
        async () => { throw new ApiError('CONFIRM_INVALID', 403, '票据无效') },
      ),
      error => error instanceof ApiError && error.code === 'CONFIRM_INVALID',
    )
    assert.equal(invalidIssueCount, 1)
  })

  it('isConfirmationRequired 覆盖新旧确认错误码', () => {
    for (const code of ['APPROVAL_REQUIRED', 'CONFIRM_REQUIRED', 'CONFIRM_EXPIRED', 'CONFIRM_INVALID']) {
      assert.equal(isConfirmationRequired(new ApiError(code, 403, 'x')), true, code)
    }
    assert.equal(isConfirmationRequired(new ApiError('HTTP_ERROR', 500, 'x')), false)
    assert.equal(isConfirmationRequired(new Error('x')), false)
  })

  it('脚本 ok:false + SCRIPT_PARTIAL_FAILURE 仍返回逐条结果，不抛异常', async () => {
    const payload = {
      ok: false,
      error: { code: 'SCRIPT_PARTIAL_FAILURE', message: '脚本执行失败，共 1 条语句失败' },
      statements: [
        { index: 0, statementClass: 'write', sql: 'INSERT INTO t VALUES (1)' },
        { index: 1, statementClass: 'write', sql: 'INSERT INTO t VALUES (2)' },
      ],
      results: [
        { index: 0, ok: true, affectedRows: 1, durationMs: 1 },
        { index: 1, ok: false, error: { message: 'boom' }, durationMs: 1 },
      ],
      useTransaction: true,
      failedCount: 1,
      rolledBack: true,
    }
    const { impl } = recordingFetch(payload)
    const api = createDataApi(impl, API_MESSAGES.en)
    const response = await api.script({ connectionId: 'c1', sql: 'INSERT …' })
    assert.equal(response.ok, false)
    assert.equal(response.failedCount, 1)
    assert.equal(response.rolledBack, true)
    assert.equal(response.results?.length, 2)
    assert.equal(isScriptFailureEnvelope(payload), true)
  })

  it('其他脚本错误仍抛 ApiError（部分失败信封只认 SCRIPT_PARTIAL_FAILURE）', async () => {
    const payload = { ok: false, error: { code: 'SCRIPT_FAILED', message: '连接断开' }, statements: [] }
    const { impl } = recordingFetch(payload)
    const api = createDataApi(impl, API_MESSAGES.zh)
    await assert.rejects(api.script({ connectionId: 'c1', sql: 'SELECT 1' }), error => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'SCRIPT_FAILED')
      return true
    })
    assert.equal(isScriptFailureEnvelope(payload), false)
  })
})

describe('主键归一化（P1-9）', () => {
  it('PK / PRI / P 大小写不敏感，其他标记不算主键', () => {
    for (const key of ['PK', 'PRI', 'P', 'pk', 'pri', 'p', 'Pk', ' PRI ']) {
      assert.equal(isPrimaryKeyColumn({ key }), true, key)
    }
    for (const key of [null, undefined, '', 'UNI', 'MUL']) {
      assert.equal(isPrimaryKeyColumn({ key }), false, String(key))
    }
  })

  it('MySQL PRI / PostgreSQL P 与 SQLite PK 都得到同一组主键列（回归夹具）', () => {
    assert.deepEqual(primaryKeyColumnNames([
      { name: 'id', key: 'PRI' },
      { name: 'email', key: 'UNI' },
    ]), ['id'])
    assert.deepEqual(primaryKeyColumnNames([
      { name: 'tenant', key: 'PRI' },
      { name: 'id', key: 'P' },
    ]), ['tenant', 'id'])
    assert.deepEqual(primaryKeyColumnNames([{ name: 'id', key: 'PK' }]), ['id'])
    assert.deepEqual(primaryKeyColumnNames(null), [])
  })
})

describe('confirm-text.ts 脚本结果与确认文案', () => {
  const t = translator(ZH)

  it('脚本结果判定：全成功 / 已整体回滚 / 不可回滚', () => {
    assert.equal(scriptRunOutcome({ failedCount: 0 }), 'ok')
    assert.equal(scriptRunOutcome({ results: [{ ok: true }, { ok: true }] }), 'ok')
    assert.equal(scriptRunOutcome({ failedCount: 2, rolledBack: true }), 'rolled-back')
    assert.equal(scriptRunOutcome({ results: [{ ok: true }, { ok: false }], rolledBack: true }), 'rolled-back')
    assert.equal(scriptRunOutcome({ failedCount: 1, rolledBack: true, irreversible: true }), 'irreversible')
    // rolledBack 缺失或为 false 时不能宣称「没有提交」。
    assert.equal(scriptRunOutcome({ failedCount: 1 }), 'irreversible')
    assert.equal(scriptRunOutcome({ failedCount: 1, rolledBack: false }), 'irreversible')
    assert.equal(scriptFailedCount({ results: [{ ok: false }, { ok: false }] }), 2)
    assert.equal(scriptFailedCount({ failedCount: 3, results: [] }), 3)
  })

  it('结果横幅文案三种状态可区分', () => {
    assert.match(scriptBannerText(t, { failedCount: 0, statements: [{ sql: 'a' }, { sql: 'b' }] }), /全部提交/)
    assert.match(scriptBannerText(t, { failedCount: 2, rolledBack: true }), /整体回滚/)
    assert.match(scriptBannerText(t, { failedCount: 2, irreversible: true }), /无法整体回滚/)
  })

  it('确认框展示事务 / 遇错停止的实际取值与关闭事务的警告', () => {
    const lines = scriptConfirmSummaryLines(t, { useTransaction: false, stopOnError: true })
    assert.equal(lines.length, 3)
    assert.equal(lines[0], '事务包裹：关')
    assert.equal(lines[1], '遇错停止：开')
    assert.match(lines[2], /未使用事务/)
    assert.equal(scriptConfirmSummaryLines(t, { useTransaction: true, stopOnError: false }).length, 2)
  })

  it('危险语句只列 dangerous 且保留完整原文', () => {
    const sql = 'DROP TABLE t;\n-- 第二行也是原文'
    const picked = dangerousStatements([
      { sql: 'SELECT 1', statementClass: 'read' },
      { sql, statementClass: 'dangerous' },
      { sql: 'INSERT INTO t VALUES (1)', statementClass: 'write' },
    ])
    assert.deepEqual(picked, [{ sql, statementClass: 'dangerous' }])
  })
})

describe('confirm-text.ts 删除确认与结果提示（P2-9 / P2-30）', () => {
  const t = translator(ZH)

  it('表名限定名与主键样本（最多 3 个，超出加省略）', () => {
    assert.equal(qualifiedTableName({ database: 'app', schema: 'public', table: 'users' }), 'app.public.users')
    assert.equal(qualifiedTableName({ table: 'users' }), 'users')
    assert.equal(primaryKeySamples([{ id: 1 }, { id: 2 }]), '{"id":1}, {"id":2}')
    assert.equal(
      primaryKeySamples([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]),
      '{"id":1}, {"id":2}, {"id":3}, …',
    )
    assert.equal(primaryKeySamples([]), '—')
  })

  it('批量删除确认含表名、主键样本、当前页范围与不可恢复', () => {
    const message = buildDeleteRowsMessage(t, {
      database: 'app',
      schema: 'public',
      table: 'users',
      count: 4,
      keys: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
    })
    assert.match(message, /表 app\.public\.users：将按主键删除 4 行/)
    assert.match(message, /只覆盖当前页选中的行/)
    assert.match(message, /主键样本：\{"id":1\}, \{"id":2\}, \{"id":3\}, …/)
    assert.match(message, /不可恢复/)
  })

  it('删除结果以服务端 affectedRows 为准，数量不符时说明差额', () => {
    assert.deepEqual(deleteRowsToast(t, 3, 3), { tone: 'ok', text: '影响 3 行' })
    assert.deepEqual(deleteRowsToast(t, 3, undefined), { tone: 'ok', text: '影响 3 行' })
    const mismatch = deleteRowsToast(t, 3, 1)
    assert.equal(mismatch.tone, 'info')
    assert.match(mismatch.text, /请求删除 3 行，实际影响 1 行/)
    assert.equal(mongoReplaceToast(t, 1).tone, 'ok')
    assert.equal(mongoReplaceToast(t, 0).tone, 'info')
    assert.match(mongoReplaceToast(t, 0).text, /没有匹配的文档/)
  })

  it('Redis 结构化写只有删除键 / 重命名键需要票据', () => {
    assert.equal(redisWriteNeedsTicket('del'), true)
    assert.equal(redisWriteNeedsTicket('rename'), true)
    for (const op of ['set', 'hset', 'lpush', 'sadd', 'zadd', 'expire', 'persist', undefined]) {
      assert.equal(redisWriteNeedsTicket(op), false, String(op))
    }
  })
})

describe('历史截断标记（P2-33）', () => {
  it('兼容 truncated / textTruncated / textLength 三种字段形状', () => {
    assert.equal(isHistoryTruncated({ truncated: true }), true)
    assert.equal(isHistoryTruncated({ textTruncated: true }), true)
    assert.equal(isHistoryTruncated({ text: '完整', textLength: 10 }), true)
    assert.equal(isHistoryTruncated({ text: '完整', textLength: 2 }), false)
  })

  it('字段缺失或非法输入时不显示标记', () => {
    assert.equal(isHistoryTruncated({}), false)
    assert.equal(isHistoryTruncated(null), false)
    assert.equal(isHistoryTruncated('x'), false)
  })
})

describe('format.ts 展示格式', () => {
  const t = translator(ZH)

  it('NULL / 字符串截断 / 数字 / 对象 / 二进制', () => {
    assert.equal(formatValue(null, t), 'NULL')
    assert.equal(formatValue(undefined, t), 'NULL')
    assert.equal(formatValue('short', t), 'short')
    assert.equal(formatValue('x'.repeat(10), t, 4), 'xxxx…')
    assert.equal(formatValue(42, t), '42')
    assert.equal(formatValue(true, t), 'true')
    assert.deepEqual(formatValue({ a: 1 }, t), '{"a":1}')
    const binary = formatValue({ type: 'binary', bytes: 3, base64: 'AP8Q' }, t)
    assert.match(binary, /^0xAP8Q/)
    assert.match(binary, /3 B/)
  })

  it('cellText 用于复制：对象是缩进 JSON，二进制给 base64', () => {
    assert.equal(cellText({ a: 1 }), '{\n  "a": 1\n}')
    assert.equal(cellText({ type: 'binary', bytes: 3, base64: 'AP8Q' }), 'AP8Q')
    assert.equal(cellText(null), '')
  })

  it('耗时 / TTL / 文件名时间戳', () => {
    assert.equal(formatDuration(12.4, t), '12 ms')
    assert.equal(formatTtl(-1, t), '不过期')
    assert.equal(formatTtl(120, t), '120 ms')
    assert.equal(formatTtl(2000, t), '2 s')
    assert.equal(formatTtl(120000, t), '2 min')
    assert.equal(formatTtl(7200000, t), '2 h')
    assert.equal(timestampSuffix(new Date(2026, 0, 2, 3, 4, 5)), '20260102-030405')
  })
})

describe('export-formats.ts 导出转义', () => {
  it('CSV：公式注入前缀 + RFC 4180 引号', () => {
    assert.equal(toCsv([{ name: 'v' }], [['=1+1']]), "v\r\n'=1+1")
    assert.equal(toCsv([{ name: 'v' }], [['+cmd']]), "v\r\n'+cmd")
    // `-` 开头的纯数值是数字，不应被加上文本前缀（P1-4）；非数值的 `-` 文本仍转义。
    assert.equal(toCsv([{ name: 'v' }], [['-1']]), 'v\r\n-1')
    assert.equal(toCsv([{ name: 'v' }], [['-1+1']]), "v\r\n'-1+1")
    assert.equal(toCsv([{ name: 'v' }], [['@x']]), "v\r\n'@x")
    assert.equal(toCsv([{ name: 'v' }], [['\t=1']]), "v\r\n'\t=1")
    assert.equal(toCsv([{ name: 'v' }], [['\r=1']]), 'v\r\n"\'\r=1"')
    assert.equal(toCsv([{ name: 'v' }], [['=SUM(A1,B1)']]), 'v\r\n"\'=SUM(A1,B1)"')
    assert.equal(toCsv([{ name: 'v' }], [['a,b']]), 'v\r\n"a,b"')
    assert.equal(toCsv([{ name: 'v' }], [['a"b']]), 'v\r\n"a""b"')
    assert.equal(toCsv([{ name: 'v' }], [['a\r\nb']]), 'v\r\n"a\r\nb"')
    // NULL 导出为空单元格；二进制导出 `0x<hex>`（导入端可解码，P2-12），不再套公式前缀。
    assert.equal(toCsv([{ name: 'v' }], [[null], [{ type: 'binary', bytes: 3, base64: 'AP8Q' }]]), 'v\r\n\r\n0x00ff10')
    // 表头同样防注入。
    assert.equal(toCsv([{ name: '=h' }], [['ok']]), "'=h\r\nok")
  })

  it('SQL：标识符与字符串按方言转义', () => {
    const columns = [{ name: 'na"me' }]
    assert.equal(
      toSqlInsert('t', columns, [["O'Reilly"]], 'postgres'),
      'INSERT INTO "t" ("na""me") VALUES (\'O\'\'Reilly\');',
    )
    assert.equal(
      toSqlInsert('t', [{ name: 'na`me' }], [['x']], 'mysql'),
      'INSERT INTO `t` (`na``me`) VALUES (\'x\');',
    )
    assert.equal(
      toSqlInsert('t', [{ name: 'c' }], [['line\\n']], 'mysql'),
      'INSERT INTO `t` (`c`) VALUES (\'line\\\\n\');',
    )
  })

  it('SQL：二进制按方言输出合法字面量（十六进制）', () => {
    const binary = { type: 'binary', bytes: 3, base64: 'AP8Q' }
    assert.equal(
      toSqlInsert('t', [{ name: 'b' }], [[binary]], 'mysql'),
      "INSERT INTO `t` (`b`) VALUES (X'00ff10');",
    )
    assert.equal(
      toSqlInsert('t', [{ name: 'b' }], [[binary]], 'sqlite'),
      "INSERT INTO \"t\" (\"b\") VALUES (X'00ff10');",
    )
    assert.equal(
      toSqlInsert('t', [{ name: 'b' }], [[binary]], 'postgres'),
      'INSERT INTO "t" ("b") VALUES (decode(\'00ff10\', \'hex\'));',
    )
  })

  it('SQL：NULL / 布尔 / 对象 / 非有限数', () => {
    assert.equal(
      toSqlInsert('t', [{ name: 'a' }], [[null], [true], [false], [{ x: 1 }], [Number.NaN]], 'postgres'),
      'INSERT INTO "t" ("a") VALUES (NULL);\n'
      + 'INSERT INTO "t" ("a") VALUES (TRUE);\n'
      + 'INSERT INTO "t" ("a") VALUES (FALSE);\n'
      + 'INSERT INTO "t" ("a") VALUES (\'{"x":1}\');\n'
      + 'INSERT INTO "t" ("a") VALUES (NULL);',
    )
    assert.equal(
      toSqlInsert('t', [{ name: 'a' }], [[true], [false]], 'sqlite'),
      'INSERT INTO "t" ("a") VALUES (1);\nINSERT INTO "t" ("a") VALUES (0);',
    )
  })

  it('base64 → 十六进制（纯函数，忽略空白与填充）', () => {
    assert.equal(base64ToHex(''), '')
    assert.equal(base64ToHex('AP8Q'), '00ff10')
    assert.equal(base64ToHex('aGVsbG8='), '68656c6c6f')
    assert.equal(base64ToHex('aGVs bG8='), '68656c6c6f')
    assert.equal(base64ToHex('AP 8Q'), '00ff10')
  })

  it('rowsToObjects 与 JSON 导出把 NULL 保留为 null', () => {
    const columns = [{ name: 'a' }, { name: 'b' }]
    assert.deepEqual(rowsToObjects(columns, [[1, null]]), [{ a: 1, b: null }])
    assert.deepEqual(JSON.parse(toJson(columns, [[1, null]])), [{ a: 1, b: null }])
  })
})

describe('locale.ts 词条表', () => {
  it('中英词条严格对齐', () => {
    assert.deepEqual(Object.keys(ZH).sort(), Object.keys(EN).sort())
  })
})

describe('主题令牌配对（深浅两套主题都需可读）', () => {
  it('主按钮用主题的填充 / 悬停 / 前景三件套，不再写死白字', () => {
    const primary = cssRule('.dbc-button--primary')
    assert.match(primary, /--dsw-alias-button-primary-fill/)
    assert.match(primary, /--dsw-alias-label-primary-foreground/)
    assert.doesNotMatch(primary, /color:\s*#fff/i)

    const hover = cssRule('.dbc-button--primary:hover:not(:disabled)')
    assert.match(hover, /--dsw-alias-button-primary-hover/)
    assert.doesNotMatch(hover, /filter:\s*brightness/i)
  })

  it('轻提示用主题的 toast 表面对，错误 / 成功只加左侧强调色', () => {
    const toast = cssRule('.dbc-toast')
    assert.match(toast, /--dsw-alias-toast-bg/)
    assert.match(toast, /--dsw-alias-toast-label/)
    assert.doesNotMatch(toast, /color:\s*#fff/i)
    for (const variant of ['.dbc-toast--error', '.dbc-toast--ok']) {
      const rule = cssRule(variant)
      assert.match(rule, /border-left-color/)
      assert.doesNotMatch(rule, /background:/)
    }
  })

  it('加载圈跟随前景色，避免在主按钮上固定品牌色不可见', () => {
    const spinner = cssRule('.dbc-spinner')
    assert.match(spinner, /border-top-color:\s*currentColor/)
    assert.doesNotMatch(spinner, /--dsw-alias-brand-primary/)
  })

  it('侧栏宽度只由外层容器控制，不再写死 300px', () => {
    const sidebar = cssRule('.dbc-sidebar')
    assert.match(sidebar, /width:\s*100%/)
    assert.match(sidebar, /height:\s*100%/)
    assert.doesNotMatch(sidebar, /width:\s*300px/)
    assert.doesNotMatch(sidebar, /min-width:\s*220px/)
  })

  it('新增主题令牌已登记进 css-contract.json', () => {
    const tokens = contractTokens()
    for (const token of [
      '--dsw-alias-button-primary-fill',
      '--dsw-alias-button-primary-hover',
      '--dsw-alias-label-primary-foreground',
      '--dsw-alias-toast-bg',
      '--dsw-alias-toast-label',
    ]) {
      assert.ok(tokens.includes(token), `${token} 未登记`)
    }
  })
})
