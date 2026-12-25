/**
 * 纯函数单测：连接模型、SQL 安全、Redis 命令、序列化、CSV、分页与审批判定。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeCreateInput,
  normalizeStored,
  normalizePatchInput,
  mergePatch,
  toView,
  resolveSqlitePath,
  createConnectionId,
  uniqueCopyName,
} from '../src/host/model.ts'
import { resolveNetworkEndpoint } from '../src/host/drivers/endpoint.ts'
import { DbError } from '../src/host/errors.ts'
import { classifyScript, classifyStatement, isSingleReadStatement } from '../src/host/sql/safety.ts'
import { splitStatements } from '../src/host/sql/tokenize.ts'
import { parseCommandLine, classifyRedisCommand, buildRedisWriteCommand } from '../src/host/redis/commands.ts'
import { buildResult } from '../src/host/serialize.ts'
import { parseCsv, stringifyCsv } from '../src/host/csv.ts'
import { buildCountQuery, buildDelete, buildInsert, buildMultiInsert, buildPageQuery, buildUpdate } from '../src/host/sql/pagination.ts'
import { decidePreExecute } from '../src/host/approval.ts'

/** 断言抛出的错误码。 */
function throwsCode(fn, code) {
  assert.throws(fn, error => error instanceof DbError && error.code === code)
}

test('模型：五种类型的默认值与校验', () => {
  const mysql = normalizeCreateInput({ name: 'a', type: 'mysql', host: '127.0.0.1' })
  assert.equal(mysql.port, 3306)
  assert.equal(mysql.sslMode, 'prefer')
  assert.equal(mysql.allowWrites, false)
  assert.equal(mysql.color, 'default')

  const pg = normalizeCreateInput({ name: 'b', type: 'postgres', host: 'db', schema: 'app' })
  assert.equal(pg.port, 5432)
  assert.equal(pg.schema, 'app')

  const redis = normalizeCreateInput({ name: 'c', type: 'redis', host: 'r', database: '5' })
  assert.equal(redis.database, '5')
  throwsCode(() => normalizeCreateInput({ name: 'c2', type: 'redis', host: 'r', database: '20' }), 'INVALID_INPUT')

  const mongo = normalizeCreateInput({ name: 'd', type: 'mongodb', url: 'mongodb://localhost:27017/admin' })
  assert.equal(mongo.url, 'mongodb://localhost:27017/admin')
  assert.equal(resolveNetworkEndpoint(mongo).database, 'admin')

  const sqlite = normalizeCreateInput({ name: 'e', type: 'sqlite', host: '~/demo.db' })
  assert.ok(sqlite.host.endsWith('demo.db'))
  assert.equal(sqlite.port, undefined)
  throwsCode(() => normalizeCreateInput({ name: 'e2', type: 'sqlite', host: 'x.db', port: 1 }), 'INVALID_INPUT')
  throwsCode(() => normalizeCreateInput({ name: 'e3', type: 'mysql', host: 'h', schema: 's' }), 'INVALID_INPUT')
  throwsCode(() => normalizeCreateInput({ name: 'e4', type: 'nope', host: 'h' }), 'UNKNOWN_TYPE')
})

test('模型：密码与 URL 规则', () => {
  const record = normalizeCreateInput({ name: 'a', type: 'mysql', host: 'h', password: '' })
  assert.equal(record.password, undefined)
  const withUrl = normalizeCreateInput({ name: 'a', type: 'mysql', url: 'mysql://u:p@h:3307/db' })
  assert.equal(resolveNetworkEndpoint(withUrl).database, 'db')
  assert.equal(resolveNetworkEndpoint(withUrl).port, 3307)
  throwsCode(() => normalizeCreateInput({ name: 'a', type: 'mysql', url: 'postgres://h/db' }), 'INVALID_INPUT')
})

test('模型：旧记录迁移与脱敏视图', () => {
  const stored = normalizeStored({
    id: 'c_abcdefghij',
    name: 'old',
    type: 'redis',
    host: 'h',
    readOnly: true,
    url: 'redis://user:secret@h:6379/0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(stored.allowWrites, false)
  assert.equal(stored.readOnly, undefined)
  assert.equal(stored.sslMode, 'prefer')
  const view = toView(stored)
  // URL 里的 userinfo 密码同样算「有密码」，否则界面会误报未设置凭据。
  assert.equal(view.hasPassword, true)
  assert.ok(view.url.includes('***:***'))
  assert.ok(!JSON.stringify(view).includes('secret'))
  assert.equal(view.supported, true)
  assert.equal(view.kind, 'key-value')
})

test('模型：补丁合并、名称与 id', () => {
  const patch = normalizePatchInput({ name: 'x', allowWrites: true, readOnly: true })
  assert.equal(patch.allowWrites, true)
  const merged = mergePatch({ name: 'old', host: 'h' }, normalizePatchInput({ host: undefined }))
  assert.equal(merged.host, undefined)
  assert.ok(!Object.hasOwn(merged, 'host') === false || merged.host === undefined)
  assert.equal(resolveSqlitePath('~').length > 1, true)
  const id = createConnectionId([])
  assert.match(id, /^c_[a-z0-9]{10}$/)
  assert.equal(uniqueCopyName('a', []), 'a')
  assert.equal(uniqueCopyName('a', [{ id: 'c_abcdefghij', name: 'a' }]), 'a 2')
})

test('SQL 安全：单语句分类', () => {
  assert.equal(classifyStatement('SELECT 1', 'mysql'), 'read')
  assert.equal(classifyStatement('  /* c */ select * from t -- x', 'postgres'), 'read')
  assert.equal(classifyStatement('UPDATE t SET a = 1 WHERE id = 1', 'mysql'), 'write')
  // 无 WHERE 的 UPDATE / DELETE 影响整张表：判 dangerous 以强制审批。
  assert.equal(classifyStatement('UPDATE t SET a = 1', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('DELETE FROM t', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('INSERT INTO t VALUES (1)', 'sqlite'), 'write')
  assert.equal(classifyStatement('DROP TABLE t', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('CREATE TABLE t (id int)', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('BEGIN', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x', 'postgres'), 'read')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'postgres'), 'write')
  assert.equal(classifyStatement('EXPLAIN SELECT 1', 'postgres'), 'read')
  // EXPLAIN ANALYZE 会真正执行被解释语句，按 dangerous 处理。
  assert.equal(classifyStatement('EXPLAIN ANALYZE SELECT 1', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('SELECT * FROM t FOR UPDATE', 'mysql'), 'write')
  assert.equal(classifyStatement("SELECT * FROM t INTO OUTFILE '/tmp/x'", 'mysql'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA table_info(t)', 'sqlite'), 'read')
  assert.equal(classifyStatement('PRAGMA journal_mode = WAL', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('WHATEVER 1', 'mysql'), 'dangerous')
})

test('SQL 安全：切分与脚本', () => {
  assert.equal(splitStatements("SELECT ';' AS x; SELECT 2", 'mysql').length, 2)
  assert.equal(splitStatements('SELECT 1; -- trailing\n', 'mysql').length, 1)
  const script = classifyScript('CREATE TABLE t (id int); INSERT INTO t VALUES (1); SELECT * FROM t', 'postgres')
  assert.deepEqual(script.map(item => item.class), ['dangerous', 'write', 'read'])
  assert.equal(isSingleReadStatement('SELECT 1', 'mysql'), true)
  assert.equal(isSingleReadStatement('SELECT 1; SELECT 2', 'mysql'), false)
})

test('Redis：命令解析与分类', () => {
  assert.deepEqual(parseCommandLine('HGETALL "user:1"'), ['HGETALL', 'user:1'])
  assert.deepEqual(parseCommandLine("SET k 'a b'"), ['SET', 'k', 'a b'])
  assert.equal(classifyRedisCommand(['GET', 'a']), 'read')
  assert.equal(classifyRedisCommand(['SET', 'a', '1']), 'write')
  assert.equal(classifyRedisCommand(['FLUSHALL']), 'dangerous')
  assert.equal(classifyRedisCommand(['EVAL', 'return 1', '0']), 'dangerous')
  assert.equal(classifyRedisCommand(['SORT', 'k']), 'read')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'STORE', 'd']), 'dangerous')
  assert.equal(classifyRedisCommand(['FOOBAR']), 'write')
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: 'v' }), ['SET', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashSet', key: 'k', field: 'f', value: 'v' }), ['HSET', 'k', 'f', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'expire', key: 'k', ttlMs: 1000 }), ['PEXPIRE', 'k', '1000'])
  assert.throws(() => buildRedisWriteCommand({ op: 'set', key: 'k' }), DbError)
})

test('序列化：上限与特殊值', () => {
  const result = buildResult(
    [[1n, new Date('2026-01-01T00:00:00.000Z'), Buffer.from([1, 2]), 'x'.repeat(20)]],
    [{ name: 'a', dataType: 'int' }, { name: 'b', dataType: 'date' }, { name: 'c', dataType: 'blob' }, { name: 'd', dataType: 'text' }],
    { maxRows: 10, durationMs: 3, maxCellChars: 10 },
  )
  assert.equal(result.rows[0][0], '1')
  assert.equal(result.rows[0][1], '2026-01-01T00:00:00.000Z')
  assert.equal(result.rows[0][2].type, 'binary')
  assert.ok(String(result.rows[0][3]).endsWith('…[truncated]'))
  assert.equal(result.truncated, true)
  const capped = buildResult([[1], [2], [3]], [{ name: 'a', dataType: 'int' }], { maxRows: 2, durationMs: 1 })
  assert.equal(capped.rowCount, 2)
  assert.equal(capped.hasMore, true)
})

test('CSV：解析与序列化', () => {
  const rows = parseCsv('\ufeffa,b\r\n"x,1","y""z"\r\n"multi\nline",2\n')
  assert.deepEqual(rows, [['a', 'b'], ['x,1', 'y"z'], ['multi\nline', '2']])
  assert.equal(stringifyCsv([['a', 'b'], ['x,1', 'y"z']]), 'a,b\r\n"x,1","y""z"')
})

test('分页与写 SQL', () => {
  const mysql = buildPageQuery({
    dialect: 'mysql',
    table: { table: 't', database: 'db' },
    filters: [{ column: 'a', operator: '=', value: 1 }, { column: 'b', operator: 'IS NULL' }],
    sort: { column: 'a', direction: 'desc' },
    limit: 10,
    offset: 20,
  })
  assert.equal(mysql.sql, 'SELECT * FROM `db`.`t` WHERE `a` = ? AND `b` IS NULL ORDER BY `a` DESC LIMIT ? OFFSET ?')
  assert.deepEqual(mysql.params, [1, 10, 20])
  const pg = buildCountQuery({ dialect: 'postgres', table: { table: 't', schema: 'public' }, filters: [] })
  assert.equal(pg.sql, 'SELECT COUNT(*) AS count FROM "public"."t"')
  const update = buildUpdate('postgres', { table: 't' }, { a: 1 }, { id: 2 })
  assert.equal(update.sql, 'UPDATE "t" SET "a" = $1 WHERE "id" = $2')
  assert.throws(() => buildUpdate('mysql', { table: 't' }, { a: 1 }, {}), DbError)
  assert.throws(() => buildDelete('mysql', { table: 't' }, {}), DbError)
  const insert = buildInsert('sqlite', { table: 't' }, {})
  assert.equal(insert.sql, 'INSERT INTO "t" DEFAULT VALUES')
  const multi = buildMultiInsert('mysql', { table: 't' }, ['a', 'b'], [[1, 2], [3, 4]])
  assert.equal(multi.sql, 'INSERT INTO `t` (`a`, `b`) VALUES (?, ?), (?, ?)')
  assert.deepEqual(multi.params, [1, 2, 3, 4])
})

test('审批：写开关与危险语句', () => {
  const records = new Map([
    ['c_aaaaaaaaaa', { id: 'c_aaaaaaaaaa', name: 'a', type: 'mysql', allowWrites: false }],
    ['c_bbbbbbbbbb', { id: 'c_bbbbbbbbbb', name: 'b', type: 'mysql', allowWrites: true }],
    ['c_cccccccccc', { id: 'c_cccccccccc', name: 'r', type: 'redis', allowWrites: true }],
  ])
  const connections = { requireRecord: id => { const record = records.get(id); if (record === undefined) throw new DbError('NOT_FOUND', 'x'); return record } }
  assert.equal(decidePreExecute({ name: 'db_execute', arguments: { id: 'c_aaaaaaaaaa', sql: 'INSERT INTO t VALUES (1)' } }, connections).kind, 'deny')
  assert.equal(decidePreExecute({ name: 'db_execute', arguments: { id: 'c_bbbbbbbbbb', sql: 'INSERT INTO t VALUES (1)' } }, connections), undefined)
  assert.equal(decidePreExecute({ name: 'db_execute', arguments: { id: 'c_bbbbbbbbbb', sql: 'DROP TABLE t' } }, connections).kind, 'ask')
  assert.equal(decidePreExecute({ name: 'db_redis_command', arguments: { id: 'c_cccccccccc', command: 'FLUSHALL' } }, connections).kind, 'ask')
  assert.equal(decidePreExecute({ name: 'db_redis_command', arguments: { id: 'c_cccccccccc', command: 'GET a' } }, connections), undefined)
  assert.equal(decidePreExecute({ name: 'db_connection_list', arguments: {} }, connections), undefined)
})
