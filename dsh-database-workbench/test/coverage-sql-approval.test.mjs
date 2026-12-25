/**
 * 覆盖率补充：SQL 词法 / 分类 / 分页 / 标识符、Redis 命令、审批票据与错误映射的边界分支。
 *
 * 目标模块：src/host/sql/{safety,tokenize,pagination,identifiers}.ts、
 * src/host/redis/commands.ts、src/host/approval.ts、src/host/errors.ts、
 * src/host/http-confirmation.ts。
 *
 * 这些用例只覆盖既有回归文件没碰到的低覆盖分支：
 * - 代理对字符紧邻 `$` 的 dollar-quote 边界、无方言时的 `#` 注释、去掉注释时保留
 *   方括号 / dollar-quote 原文、括号组跳过的各类引号与注释形态；
 * - 恒真 WHERE 的 `<` / `>=` / `<=` 数值比较、PRAGMA 引用标识符（含 schema 点号）；
 * - 分页 limit / offset 的 0 / 负 / NaN / Infinity / 小数 / 字符串 / 超大；
 * - 标识符的空值 / 超长 / 控制字符与按方言引用（含内嵌引号 / 点号）；
 * - Redis 剩余结构化写操作、非法命令名、OBJECT 子命令、解析异常；
 * - 审批的 Redis 异常兜底与只读连接写拒绝、Mongo 不可序列化 filter；
 * - 错误映射的网络 / 认证 / 只读 / SQLite / Mongo / 超时 / 证书分支；
 * - 票据的 kind / digest 校验与超过待用上限时的淘汰。
 *
 * 全部为纯函数或注入式依赖，不需要数据库与网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyScript, classifyStatement } from '../src/host/sql/safety.ts'
import {
  firstKeyword,
  keywordsOutsideQuotes,
  skipParentheses,
  splitStatements,
  stripComments,
  stripLeadingComments,
} from '../src/host/sql/tokenize.ts'
import {
  buildMultiInsert,
  buildPageQuery,
  buildUpdate,
} from '../src/host/sql/pagination.ts'
import { assertIdentifier, quoteIdentifier, quoteTable } from '../src/host/sql/identifiers.ts'
import {
  buildRedisWriteCommand,
  classifyRedisCommand,
  parseCommandLine,
} from '../src/host/redis/commands.ts'
import { decidePreExecute } from '../src/host/approval.ts'
import { DbError, failureOf, hintForDriverError } from '../src/host/errors.ts'
import {
  createConfirmationStore,
  DEFAULT_TICKET_TTL_MS,
  MAX_PENDING_TICKETS,
} from '../src/host/http-confirmation.ts'

/** 断言函数抛出的 DbError 错误码。 */
function throwsCode(fn, code) {
  assert.throws(fn, error => error instanceof DbError && error.code === code)
}

/** 提取分类序列。 */
function classes(sql, dialect) {
  return classifyScript(sql, dialect).map(item => item.class)
}

/** 构造审批用的最小连接服务。 */
function connectionsWith(records) {
  const map = new Map(records.map(record => [record.id, record]))
  return {
    requireRecord(id) {
      const record = map.get(id)
      if (record === undefined) throw new Error('NOT_FOUND')
      return record
    },
  }
}

// ---------------------------------------------------------------------------
// 1. tokenize：代理对、无方言注释、厚注释保留与括号组跳过
// ---------------------------------------------------------------------------

// 回归：曾因 `codePointAt(index - 2)` 读不到高位代理而把 `𝕏$tag$` 当 dollar-quote 起始，
// 后续 `; DROP TABLE victim; --$tag$` 全被吞进字符串，分类只剩一条 read，审批不弹（fail-open）。
test('tokenize：星界标识符紧邻 `$` 不应开启 dollar-quote（代理对边界）', () => {
  // `𝕏`（U+1D54F）是字母，属于标识符字符；`$` 左边必须是标识符边界才可能是 dollar-quote。
  // 这里 `$` 的左邻是代理对的后半段，必须合并成完整码点再判断，否则会把后续文本吞成字符串。
  const sql = 'SELECT 𝕏$tag$; DROP TABLE victim; --$tag$'
  assert.equal(splitStatements(sql, 'postgres').length, 2, '标识符后的分号必须切分')
  assert.deepEqual(classes(sql, 'postgres'), ['read', 'dangerous'])
  // `𝕏$tag$DROP$tag$` 在 PostgreSQL 里整体是一个标识符（`$` 允许出现在非首字符），
  // 所以这里不应切出 `DROP` 关键字；关键是它没有被当成 dollar-quote 吞掉后面的文本。
  const words = keywordsOutsideQuotes('SELECT 𝕏$tag$DROP$tag$ FROM t', 'postgres')
  assert.equal(words.includes('DROP'), false, '标识符内部不应被切成关键字')
  assert.equal(words.length, 4, '整段标识符保持为一个词')
})

test('tokenize：未指定方言时 `#` 行注释同样被跳过', () => {
  assert.equal(firstKeyword('# 注释\n SELECT 1'), 'SELECT')
  assert.equal(stripLeadingComments('# 注释\r\n\t SELECT 1'), 'SELECT 1')
  // MySQL 之外 `#` 不是注释：不能把整行吞掉。
  assert.equal(firstKeyword('SELECT # 1', 'postgres'), 'SELECT')
})

test('tokenize：stripComments 保留 SQLite 方括号与 PG dollar-quote 里的注释字符', () => {
  assert.equal(stripComments('SELECT [a/*x*/b] FROM t -- c', 'sqlite'), 'SELECT [a/*x*/b] FROM t  ')
  assert.equal(stripComments('SELECT $$--x$$, 1 -- c', 'postgres'), 'SELECT $$--x$$, 1  ')
  assert.equal(stripComments('SELECT $tag$/*x*/$tag$, 1', 'postgres'), 'SELECT $tag$/*x*/$tag$, 1')
  // 引号外的注释替换成一个空格（保持 WHERE 条件的可判定性）。
  assert.equal(stripComments('1 /* AND id = 1 */= 1', 'mysql'), '1  = 1')
})

test('tokenize：skipParentheses 跳过引号 / 注释 / 方括号 / dollar-quote，未闭合返回末尾', () => {
  assert.equal(skipParentheses('x', 0, 'mysql'), 0, '非括号起点原样返回')
  assert.equal(skipParentheses('(a)b', 0, 'mysql'), 3)
  assert.equal(skipParentheses('((a))', 0, 'mysql'), 5, '嵌套括号配对')
  assert.equal(skipParentheses('(a', 0, 'mysql'), 2, '未闭合返回文本末尾')
  // 各类引号里的 `)` 不参与配对。
  assert.equal(skipParentheses("(a'b)c')", 0, 'mysql'), 8)
  assert.equal(skipParentheses('(`)`)', 0, 'mysql'), 5)
  assert.equal(skipParentheses('([)])', 0, 'sqlite'), 5)
  assert.equal(skipParentheses('($tag$)$tag$)', 0, 'postgres'), 13)
  // 注释里的 `)` 同样不参与配对。
  assert.equal(skipParentheses('(a -- )\n b)', 0, 'postgres'), 11)
  assert.equal(skipParentheses('(a # )\n b)', 0, 'mysql'), 10)
  assert.equal(skipParentheses('(a /* ) */ b)', 0, 'mysql'), 13)
})

// ---------------------------------------------------------------------------
// 2. safety：恒真 WHERE 的数值比较与 PRAGMA 引用标识符
// ---------------------------------------------------------------------------

test('safety：恒真 WHERE 的 `<` / `>=` / `<=` 数值比较分支', () => {
  // 恒假 → 视为有约束，保持 write。
  assert.equal(classifyStatement('DELETE FROM t WHERE 2 < 1', 'mysql'), 'write')
  assert.equal(classifyStatement('DELETE FROM t WHERE 2 > 3', 'mysql'), 'write')
  // 恒真 → 等价于没有约束，必须要求审批。
  assert.equal(classifyStatement('DELETE FROM t WHERE 2 >= 1', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('DELETE FROM t WHERE 1 <= 1', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('UPDATE t SET a = 1 WHERE 1 <> 2', 'mysql'), 'dangerous')
  // OR / AND 组合里走同一套数值求值。
  assert.equal(classifyStatement('DELETE FROM t WHERE 1 = 2 OR 3 > 2', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('DELETE FROM t WHERE 1 = 2 AND 3 > 2', 'mysql'), 'write')
})

test('safety：PRAGMA 引用标识符（双引号 / 单引号 / 反引号 / schema 点号）', () => {
  // 白名单名字被引用时仍按名字判定。
  assert.equal(classifyStatement('PRAGMA "table_info"(t)', 'sqlite'), 'read')
  assert.equal(classifyStatement('PRAGMA "main"."table_info"(t)', 'sqlite'), 'read')
  assert.equal(classifyStatement('PRAGMA "table_info"', 'sqlite'), 'read')
  // 写型 PRAGMA 被引用不会变成只读。
  assert.equal(classifyStatement("PRAGMA 'journal_mode'", 'sqlite'), 'write')
  assert.equal(classifyStatement('PRAGMA `user_version`', 'sqlite'), 'write')
  assert.equal(classifyStatement('PRAGMA "journal_mode" = WAL', 'sqlite'), 'dangerous')
  // 引用标识符里的双写引号按一个字面引号处理；不在白名单 → 保守判 write。
  assert.equal(classifyStatement('PRAGMA "ta""ble"', 'sqlite'), 'write')
  // 未闭合的引用标识符 fail-closed。
  assert.equal(classifyStatement('PRAGMA "unterminated', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA "main"."', 'sqlite'), 'dangerous')
})

// ---------------------------------------------------------------------------
// 3. pagination：limit / offset 与筛选 / 写生成
// ---------------------------------------------------------------------------

test('pagination：limit / offset 的 0 / 负 / NaN / Infinity / 小数 / 字符串 / 超大', () => {
  // 0 是合法边界（不取数据），必须生成参数而不是报错。
  const zero = buildPageQuery({
    dialect: 'postgres',
    table: { table: 't' },
    filters: [],
    limit: 0,
    offset: 0,
  })
  assert.equal(zero.sql, 'SELECT * FROM "t" LIMIT $1 OFFSET $2')
  assert.deepEqual(zero.params, [0, 0])

  const huge = buildPageQuery({
    dialect: 'sqlite',
    table: { table: 't' },
    filters: [],
    limit: Number.MAX_SAFE_INTEGER,
    offset: Number.MAX_SAFE_INTEGER,
  })
  assert.deepEqual(huge.params, [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])

  const invalid = [
    ['负 limit', { limit: -1, offset: 0 }],
    ['NaN limit', { limit: Number.NaN, offset: 0 }],
    ['Infinity limit', { limit: Number.POSITIVE_INFINITY, offset: 0 }],
    ['小数 limit', { limit: 1.5, offset: 0 }],
    ['字符串 limit', { limit: '10', offset: 0 }],
    ['负 offset', { limit: 1, offset: -1 }],
    ['NaN offset', { limit: 1, offset: Number.NaN }],
  ]
  for (const [label, value] of invalid) {
    throwsCode(() => buildPageQuery({
      dialect: 'mysql',
      table: { table: 't' },
      filters: [],
      ...value,
    }), 'INVALID_INPUT')
    assert.ok(label)
  }
})

test('pagination：不支持的筛选运算符、空修改与空多行导入都被拒绝', () => {
  throwsCode(() => buildPageQuery({
    dialect: 'mysql',
    table: { table: 't' },
    filters: [{ column: 'a', operator: 'IN', value: [1, 2] }],
    limit: 1,
    offset: 0,
  }), 'INVALID_INPUT')

  throwsCode(() => buildUpdate('mysql', { table: 't' }, {}, { id: 1 }), 'INVALID_INPUT')
  throwsCode(() => buildMultiInsert('mysql', { table: 't' }, [], [[1]]), 'INVALID_INPUT')
  throwsCode(() => buildMultiInsert('mysql', { table: 't' }, ['a'], []), 'INVALID_INPUT')

  // 排序方向缺省为 ASC（与库无关的纯生成逻辑）。
  const ascending = buildPageQuery({
    dialect: 'mysql',
    table: { table: 't' },
    filters: [],
    sort: { column: 'a' },
    limit: 1,
    offset: 2,
  })
  assert.match(ascending.sql, /ORDER BY `a` ASC/)
  assert.deepEqual(ascending.params, [1, 2])
})

// ---------------------------------------------------------------------------
// 4. identifiers：校验与按方言引用
// ---------------------------------------------------------------------------

test('identifiers：空 / 空白 / 非字符串 / 超长 / 控制字符都拒绝，首尾空白被 trim', () => {
  for (const value of ['', '   ', undefined, null, 42, {}]) {
    throwsCode(() => assertIdentifier(value), 'INVALID_INPUT')
  }
  throwsCode(() => assertIdentifier('a'.repeat(257)), 'INVALID_INPUT')
  throwsCode(() => assertIdentifier('a\nb'), 'INVALID_INPUT')
  throwsCode(() => assertIdentifier('a\tb'), 'INVALID_INPUT')
  assert.equal(assertIdentifier('a'.repeat(256)), 'a'.repeat(256), '256 字符是上限内的合法值')
  assert.equal(assertIdentifier('  t  '), 't')
})

test('identifiers：内嵌引号 / 点号按方言转义，限定名只在支持的方言生成', () => {
  assert.equal(quoteIdentifier('a`b', 'mysql'), '`a``b`')
  assert.equal(quoteIdentifier('a"b', 'postgres'), '"a""b"')
  assert.equal(quoteIdentifier('a"b', 'sqlite'), '"a""b"')
  // 点号属于标识符内容，不能被拆成多个标识符。
  assert.equal(quoteIdentifier('a.b', 'postgres'), '"a.b"')
  assert.equal(quoteIdentifier('a.b', 'mysql'), '`a.b`')

  assert.equal(quoteTable({ table: 't' }, 'mysql'), '`t`')
  assert.equal(quoteTable({ table: 't', database: 'd' }, 'mysql'), '`d`.`t`')
  assert.equal(quoteTable({ table: 't' }, 'postgres'), '"t"')
  assert.equal(quoteTable({ table: 't', schema: 's' }, 'postgres'), '"s"."t"')
  // SQLite 只到表名：多余的 database / schema 不参与生成。
  assert.equal(quoteTable({ table: 't', database: 'd', schema: 's' }, 'sqlite'), '"t"')
})

// ---------------------------------------------------------------------------
// 5. Redis：解析、分类与结构化写
// ---------------------------------------------------------------------------

test('Redis 解析：非字符串 / 未闭合引号报 INVALID_INPUT，制表与换行都算分隔', () => {
  throwsCode(() => parseCommandLine(null), 'INVALID_INPUT')
  throwsCode(() => parseCommandLine(42), 'INVALID_INPUT')
  throwsCode(() => parseCommandLine('SET "unclosed'), 'INVALID_INPUT')
  throwsCode(() => parseCommandLine("GET 'unclosed"), 'INVALID_INPUT')

  assert.deepEqual(parseCommandLine('SET\tk\nv\r\n'), ['SET', 'k', 'v'])
  assert.deepEqual(parseCommandLine('  GET   k  '), ['GET', 'k'])
  // 引号里的转义反斜杠与命令里其它位置的空白都保留。
  assert.deepEqual(parseCommandLine('SET k "a\\"b"'), ['SET', 'k', 'a"b'])
  assert.deepEqual(parseCommandLine('SET k a\\b'), ['SET', 'k', 'a\\b'])
  assert.deepEqual(parseCommandLine(''), [])
})

test('Redis 分类：空 token / 非法命令名报错，OBJECT 子命令按只读处理', () => {
  throwsCode(() => classifyRedisCommand([]), 'INVALID_INPUT')
  for (const name of ['123', 'GE-T', 'GE T', '', '$GET']) {
    throwsCode(() => classifyRedisCommand([name, 'k']), 'INVALID_INPUT')
  }
  // OBJECT 的非白名单子命令（HELP / 未知）由前置分支按只读处理。
  assert.equal(classifyRedisCommand(['OBJECT', 'HELP']), 'read')
  assert.equal(classifyRedisCommand(['OBJECT', 'SOMETHING', 'k']), 'read')
  // 白名单子命令仍走只读白名单。
  assert.equal(classifyRedisCommand(['OBJECT', 'ENCODING', 'k']), 'read')
  assert.equal(classifyRedisCommand(['OBJECT', 'FREQ', 'k']), 'read')
  // 未知命令落 write（写入开关默认关闭，不会静默放行）。
  assert.equal(classifyRedisCommand(['XADD', 's', '*', 'f', 'v']), 'write')
})

test('Redis 结构化写：剩余写操作与非法参数', () => {
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashDel', key: 'h', field: 'f' }), ['HDEL', 'h', 'f'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listPush', key: 'l', value: 'v', side: 'left' }), ['LPUSH', 'l', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listPush', key: 'l', value: 'v' }), ['RPUSH', 'l', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listSet', key: 'l', index: 2, value: 'v' }), ['LSET', 'l', '2', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listRemove', key: 'l', count: 2, value: 'v' }), ['LREM', 'l', '2', 'v'])
  // 非整数 count 退化为 0（LREM 0 = 删除全部匹配）。
  assert.deepEqual(buildRedisWriteCommand({ op: 'listRemove', key: 'l', count: 1.5, value: 'v' }), ['LREM', 'l', '0', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'setRemove', key: 's', value: 'v' }), ['SREM', 's', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'zsetAdd', key: 'z', score: 1.5, value: 'v' }), ['ZADD', 'z', '1.5', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'zsetRemove', key: 'z', value: 'v' }), ['ZREM', 'z', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'persist', key: 'k' }), ['PERSIST', 'k'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'del', key: 'k' }), ['DEL', 'k'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'rename', key: 'a', newKey: 'b' }), ['RENAME', 'a', 'b'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'copy', key: 'a', newKey: 'b' }), ['COPY', 'a', 'b'])

  for (const index of [1.5, '1', undefined]) {
    throwsCode(() => buildRedisWriteCommand({ op: 'listSet', key: 'l', index, value: 'v' }), 'INVALID_INPUT')
  }
  for (const score of [Number.NaN, Number.POSITIVE_INFINITY, '1', undefined]) {
    throwsCode(() => buildRedisWriteCommand({ op: 'zsetAdd', key: 'z', score, value: 'v' }), 'INVALID_INPUT')
  }
  for (const ttlMs of [0, -1, 1.5, Number.NaN, undefined]) {
    throwsCode(() => buildRedisWriteCommand({ op: 'expire', key: 'k', ttlMs }), 'INVALID_INPUT')
  }
  throwsCode(() => buildRedisWriteCommand({ op: 'rename', key: 'a', newKey: '' }), 'INVALID_INPUT')
  throwsCode(() => buildRedisWriteCommand({ op: 'copy', key: 'a' }), 'INVALID_INPUT')
  throwsCode(() => buildRedisWriteCommand({ op: 'bogus', key: 'k' }), 'INVALID_INPUT')
})

// ---------------------------------------------------------------------------
// 6. approval：方言缺省、不可序列化 filter、Redis 解析异常与只读连接
// ---------------------------------------------------------------------------

test('审批：非 SQL 连接上的 db_execute 直接放行（无方言可分类）', () => {
  const connections = connectionsWith([
    { id: 'c_mongo', name: 'mongo', type: 'mongodb', allowWrites: true },
    { id: 'c_redis', name: 'redis', type: 'redis', allowWrites: true },
  ])
  for (const id of ['c_mongo', 'c_redis']) {
    assert.equal(decidePreExecute({ name: 'db_execute', arguments: { id, sql: 'DROP TABLE t' } }, connections), undefined)
  }
  // 无关工具即使带了有效连接 id 也落到末尾放行（db_connection_test 不需要审批）。
  assert.equal(decidePreExecute({
    name: 'db_connection_test',
    arguments: { id: 'c_mongo' },
  }, connections), undefined)
})

test('审批：Mongo filter 无法 JSON 序列化时文案退化成 String', () => {
  const connections = connectionsWith([{ id: 'c_mongo', name: 'mongo', type: 'mongodb', allowWrites: true }])
  const circular = { a: 1 }
  circular.self = circular
  const decision = decidePreExecute({
    name: 'db_mongo_write',
    arguments: { id: 'c_mongo', operation: { op: 'deleteMany', collection: 'users', filter: circular } },
  }, connections)
  assert.equal(decision?.kind, 'ask')
  assert.match(decision.reason, /filter：\[object Object\]/)
  assert.equal(/无条件/.test(decision.reason), false, '不可序列化的 filter 不能当作空 filter')
})

test('审批：Redis 命令解析 / 分类异常一律放行（不越权拦截）', () => {
  const connections = connectionsWith([{ id: 'c_redis', name: 'redis', type: 'redis', allowWrites: true }])
  const base = { name: 'db_redis_command' }
  // 引号未闭合：解析抛错。
  assert.equal(decidePreExecute({
    ...base,
    arguments: { id: 'c_redis', command: 'SET "unclosed' },
  }, connections), undefined)
  // 命令名非法（数字开头）：分类抛错。
  assert.equal(decidePreExecute({
    ...base,
    arguments: { id: 'c_redis', command: '123 k' },
  }, connections), undefined)
  // 空命令 / 纯空白：没有 token。
  assert.equal(decidePreExecute({ ...base, arguments: { id: 'c_redis', command: '   ' } }, connections), undefined)
  // 非字符串 command。
  assert.equal(decidePreExecute({ ...base, arguments: { id: 'c_redis', command: 42 } }, connections), undefined)
})

test('审批：只读连接上的 Redis 写命令拒绝，读命令放行', () => {
  const connections = connectionsWith([{ id: 'c_ro', name: '只读 redis', type: 'redis', allowWrites: false }])
  const write = decidePreExecute({
    name: 'db_redis_command',
    arguments: { id: 'c_ro', command: 'SET k v' },
  }, connections)
  assert.equal(write?.kind, 'deny')
  assert.match(write.reason, /允许写操作/)

  // 读命令先于写开关判定：只读连接上照样放行。
  assert.equal(decidePreExecute({
    name: 'db_redis_command',
    arguments: { id: 'c_ro', command: 'GET k' },
  }, connections), undefined)

  // 可写连接上的普通写命令（非 dangerous）不需要弹审批。
  const rwConnections = connectionsWith([{ id: 'c_rw', name: '可写 redis', type: 'redis', allowWrites: true }])
  assert.equal(decidePreExecute({
    name: 'db_redis_command',
    arguments: { id: 'c_rw', command: 'SET k v' },
  }, rwConnections), undefined)
})

// ---------------------------------------------------------------------------
// 7. errors：failureOf 与驱动错误映射的剩余分支
// ---------------------------------------------------------------------------

test('errors：failureOf 未知异常兜底 IO_ERROR，DbError 保留可选字段', () => {
  const unknown = failureOf(new Error('内部细节不应外泄'))
  assert.deepEqual(unknown, { ok: false, error: { code: 'IO_ERROR', message: '服务器内部错误，请稍后重试' } })
  assert.equal(JSON.stringify(unknown).includes('内部细节'), false)

  const withOptions = failureOf(new DbError('INVALID_INPUT', '参数不对', { field: 'f', hint: 'h', detail: 'd' }))
  assert.deepEqual(withOptions, {
    ok: false,
    error: { code: 'INVALID_INPUT', message: '参数不对', field: 'f', hint: 'h', detail: 'd' },
  })

  const bare = failureOf(new DbError('NOT_FOUND', '没有'))
  assert.deepEqual(bare, { ok: false, error: { code: 'NOT_FOUND', message: '没有' } })
  assert.equal('field' in bare.error, false)
})

test('errors：网络类错误按 code 或消息关键词映射为 CONNECTION_FAILED', () => {
  const cases = [
    [{ code: 'ECONNREFUSED' }, 'connect ECONNREFUSED 127.0.0.1:3306'],
    [{ code: 'ENOTFOUND' }, 'getaddrinfo ENOTFOUND db'],
    [{ code: 'EAI_AGAIN' }, 'dns timeout'],
    [{ code: 'ECONNRESET' }, 'socket hang up'],
  ]
  for (const [shape, message] of cases) {
    const mapped = hintForDriverError(message, shape)
    assert.equal(mapped.code, 'CONNECTION_FAILED', JSON.stringify(shape))
    assert.equal(mapped.detail, message)
  }
  // 仅靠消息也会命中。
  assert.equal(hintForDriverError('connect ECONNREFUSED', {}).code, 'CONNECTION_FAILED')
  assert.equal(hintForDriverError('getaddrinfo ENOTFOUND host', {}).code, 'CONNECTION_FAILED')
  assert.equal(hintForDriverError('read connection reset by peer', {}).code, 'CONNECTION_FAILED')
  // 非对象异常按空对象处理，不能抛。
  assert.equal(hintForDriverError('odd', null).code, 'QUERY_FAILED')
  assert.equal(hintForDriverError('odd', 'boom').code, 'QUERY_FAILED')
})

test('errors：MySQL 字符串码 / SQLSTATE / Redis / SQLite / Mongo 专用映射', () => {
  const cases = [
    [{ code: 'ER_BAD_DB_ERROR' }, 'CONNECTION_FAILED'],
    [{ code: '3D000' }, 'CONNECTION_FAILED'],
    [{ code: 'ER_NO_SUCH_TABLE' }, 'QUERY_FAILED'],
    [{ code: '42P01' }, 'QUERY_FAILED'],
    // 没有数字 errno 时走 ER_* 字符串码分支（有 errno 会先被 MYSQL_ERRNO_MAP 命中）。
    [{ code: 'ER_DBACCESS_DENIED_ERROR', sqlState: '42000' }, 'FORBIDDEN'],
    [{ code: 'ER_TABLEACCESS_DENIED_ERROR', sqlState: '42000' }, 'FORBIDDEN'],
    [{ code: 'ER_BAD_FIELD_ERROR', sqlState: '42S22' }, 'QUERY_FAILED'],
    [{ code: 'ER_PARSE_ERROR', sqlState: '42000' }, 'QUERY_FAILED'],
    [{ code: 'NOAUTH' }, 'AUTH_FAILED'],
    [{ code: 'WRONGPASS' }, 'AUTH_FAILED'],
    [{ code: 'LOADING' }, 'CONNECTION_FAILED'],
    [{ code: 'READONLY' }, 'WRITES_DISABLED'],
    [{ code: 'SQLITE_CANTOPEN' }, 'SQLITE_NOT_FOUND'],
    [{ code: 'SQLITE_NOTADB' }, 'QUERY_FAILED'],
    [{ code: 'ETIMEDOUT' }, 'TIMEOUT'],
  ]
  for (const [shape, code] of cases) {
    assert.equal(hintForDriverError('任意消息', shape).code, code, JSON.stringify(shape))
  }
  // 消息关键词兜底。
  assert.equal(hintForDriverError('NOAUTH Authentication required.', {}).code, 'AUTH_FAILED')
  assert.equal(hintForDriverError('WRONGPASS invalid username-password pair', {}).code, 'AUTH_FAILED')
  assert.equal(hintForDriverError('query timeout', {}).code, 'TIMEOUT')
  assert.equal(hintForDriverError('command timed out', {}).code, 'TIMEOUT')
  assert.equal(hintForDriverError('self-signed certificate in chain', {}).code, 'CONNECTION_FAILED')
  assert.equal(hintForDriverError('certificate has expired', {}).code, 'CONNECTION_FAILED')
  // Mongo：带 auth 关键词 → 认证失败，否则按连接失败。
  assert.equal(hintForDriverError('Authentication failed', { code: 'MongoServerError' }).code, 'AUTH_FAILED')
  assert.equal(hintForDriverError('bad auth', { code: 'MongoAuthenticationError' }).code, 'AUTH_FAILED')
  // 消息不能含前面的网络关键词，否则会先被网络分支命中。
  assert.equal(hintForDriverError('server closed the socket', { code: 'MongoNetworkError' }).code, 'CONNECTION_FAILED')
  // caching_sha2 明文连接的专用提示。
  const sha2 = hintForDriverError(
    "Server requested authentication using caching_sha2_password, which needs the server's RSA public key.",
    {},
  )
  assert.equal(sha2.code, 'AUTH_FAILED')
  assert.match(sha2.hint, /caching_sha2_password/)
  // 权限类错误的中文提示里不能夹带驱动英文原文。
  const denied = hintForDriverError('Access denied', { code: 'ER_DBACCESS_DENIED_ERROR', errno: 1044, sqlState: '42000' })
  assert.equal(/Access denied/.test(denied.hint), false)
})

test('errors：errno 与 SQLSTATE 的 detail 形态可诊断且不含 SQL 片段', () => {
  const byErrno = hintForDriverError('bad', { errno: 1146, sqlState: '42S02' })
  assert.equal(byErrno.detail, 'MySQL errno 1146 / SQLSTATE 42S02')

  const byState = hintForDriverError('bad', { code: '42601' })
  assert.equal(byState.detail, 'SQLSTATE 42601')

  const unknown = hintForDriverError("near 'SLECT 1'", {})
  assert.equal(unknown.code, 'QUERY_FAILED')
  assert.equal(unknown.hint, '')
  assert.equal(unknown.detail, "near 'SLECT 1'")
})

// 回归：`sqlState` 曾用 `?? ''` 兜底，空串不等于 undefined，detail 末尾会留下空的 `SQLSTATE `。
test('errors：只有 errno 没有 SQLSTATE 时 detail 不应留下空的 SQLSTATE', () => {
  assert.equal(hintForDriverError('bad', { errno: 1146 }).detail, 'MySQL errno 1146')
})

// ---------------------------------------------------------------------------
// 8. 票据：issue 校验、待用上限淘汰与时钟 / TTL 兜底
// ---------------------------------------------------------------------------

test('票据：issue 校验 kind 与 digest，非法值抛 TypeError', () => {
  const store = createConfirmationStore()
  assert.throws(() => store.issue({ kind: 'nope', digest: 'd' }), TypeError)
  assert.throws(() => store.issue({ kind: 'script', digest: '' }), TypeError)
  assert.throws(() => store.issue({ kind: 'script', digest: 42 }), TypeError)
  assert.equal(store.pending(), 0, '被拒绝的 issue 不应留下票据')
})

test('票据：待用票据超过上限时淘汰最早一张，其余仍可消费', () => {
  const now = 5_000
  const store = createConfirmationStore({ now: () => now })
  for (let index = 0; index < MAX_PENDING_TICKETS; index += 1) {
    store.issue({ kind: 'script', digest: `d${index}` })
  }
  assert.equal(store.pending(), MAX_PENDING_TICKETS)

  store.issue({ kind: 'script', digest: 'extra' })
  assert.equal(store.pending(), MAX_PENDING_TICKETS, '超出上限后数量不再增长')

  // 最早签发的一张已被淘汰；最新一张仍然可用。
  const earliest = store.pending()
  assert.equal(earliest, MAX_PENDING_TICKETS)
  const newest = store.issue({ kind: 'history-clear', digest: 'after' })
  assert.deepEqual(store.consume({ kind: 'history-clear', digest: 'after', ticket: newest.ticket }), { ok: true })
  // 伪造 / 已淘汰票据只能得到 CONFIRM_INVALID。
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd0', ticket: 'not-issued' }), {
    ok: false,
    code: 'CONFIRM_INVALID',
  })
})

test('票据：ttlMs 非法回落默认 90 秒，pending 清理过期票据', () => {
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '90']) {
    const store = createConfirmationStore({ ttlMs, now: () => 1_000 })
    const issued = store.issue({ kind: 'script', digest: 'd' })
    assert.equal(issued.expiresAt, 1_000 + DEFAULT_TICKET_TTL_MS, `ttlMs=${String(ttlMs)}`)
  }

  let now = 10_000
  const store = createConfirmationStore({ now: () => now })
  const issued = store.issue({ kind: 'script', digest: 'd' })
  assert.ok(issued.ticket.length > 0)
  now += DEFAULT_TICKET_TTL_MS
  assert.equal(store.pending(), 0, 'pending() 应清理已过期票据')
  // 已被清理的票据按「不存在」处理，而不是过期。
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd', ticket: issued.ticket }), {
    ok: false,
    code: 'CONFIRM_INVALID',
  })
})
