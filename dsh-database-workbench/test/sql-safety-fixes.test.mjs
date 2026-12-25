/**
 * SQL 解析与分类修复的回归用例（P0-3 / P0-7 / P2 SQL 层条目）。
 *
 * 每个用例先复现绕过样例（修复前会误判），再覆盖对应的正常样例，
 * 防止分类器收紧后把合法只读语句误杀。全部通过公开 API 断言，
 * 不依赖驱动与数据库实例。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyScript, classifyStatement, isSingleReadStatement } from '../src/host/sql/safety.ts'
import {
  hasMysqlExecutableComment,
  keywordsOutsideQuotes,
  splitStatements,
} from '../src/host/sql/tokenize.ts'
import { decidePreExecute } from '../src/host/approval.ts'

/** 提取分类序列。 */
function classes(sql, dialect) {
  return classifyScript(sql, dialect).map(item => item.class)
}

/** 构造审批用的最小连接服务。 */
function connectionsWith(record) {
  return {
    requireRecord(id) {
      if (id !== record.id) throw new Error('NOT_FOUND')
      return record
    },
  }
}

// ---------------------------------------------------------------------------
// 1. P0-7：PostgreSQL E'' / e'' / U&'' 字符串里的 \' 是转义
// ---------------------------------------------------------------------------

test('P0-7 PostgreSQL E\'\' / U&\'\'：反斜杠转义不再吞并后续语句', () => {
  const eInjection = String.raw`INSERT INTO users VALUES (E'\''); DROP TABLE victim; --`
  assert.equal(splitStatements(eInjection, 'postgres').length, 2)
  assert.deepEqual(classes(eInjection, 'postgres'), ['write', 'dangerous'])
  assert.equal(isSingleReadStatement(eInjection, 'postgres'), false)

  const lowerE = String.raw`INSERT INTO users VALUES (e'\''); DROP TABLE victim; --`
  assert.equal(splitStatements(lowerE, 'postgres').length, 2)
  assert.deepEqual(classes(lowerE, 'postgres'), ['write', 'dangerous'])

  const unicodeEscape = String.raw`INSERT INTO users VALUES (U&'\''); DROP TABLE victim; --`
  assert.equal(splitStatements(unicodeEscape, 'postgres').length, 2)
  assert.deepEqual(classes(unicodeEscape, 'postgres'), ['write', 'dangerous'])

  // 正常 E 字符串：\' 转义、末尾闭引号，仍是单条只读。
  assert.equal(classifyStatement(String.raw`SELECT E'it\'s' AS x`, 'postgres'), 'read')
  // 普通 '…' 在 PG 默认 standard_conforming_strings 下不认反斜杠转义。
  const plain = String.raw`SELECT 'a\'; DROP TABLE victim; --'`
  assert.equal(splitStatements(plain, 'postgres').length, 2)
  assert.deepEqual(classes(plain, 'postgres'), ['read', 'dangerous'])
  // E 前缀左边是标识符字符时不是 E 字符串（`xE'…'`）。
  const notPrefix = String.raw`SELECT xE'a\'; DROP TABLE victim; --'`
  assert.equal(splitStatements(notPrefix, 'postgres').length, 2)

  // 顺带修正：SQLite 字符串不认反斜杠转义，同样不能被 `'…\''` 吞并；
  // MySQL 默认相反（`\'` 是转义），必须保持单条。
  const backslashSample = String.raw`SELECT 'a\'; DROP TABLE victim; --'`
  assert.equal(splitStatements(backslashSample, 'sqlite').length, 2)
  assert.equal(splitStatements(backslashSample, 'mysql').length, 1)
})

// ---------------------------------------------------------------------------
// 2. P0-7：$tag$ 必须位于标识符左边界
// ---------------------------------------------------------------------------

test('P0-7 dollar-quote 左边界：a$b$ 是标识符，$tag$…$tag$ 才是字符串', () => {
  const identifier = 'SELECT a$b$; DROP TABLE victim; --'
  assert.equal(splitStatements(identifier, 'postgres').length, 2)
  assert.deepEqual(classes(identifier, 'postgres'), ['read', 'dangerous'])

  // 真正的 dollar-quote：内部分号不切分。
  const quoted = 'SELECT $tag$; DROP TABLE victim; --$tag$; SELECT 2'
  const statements = splitStatements(quoted, 'postgres')
  assert.equal(statements.length, 2)
  assert.ok(statements[0].text.includes('DROP TABLE victim'))
  assert.deepEqual(classes(quoted, 'postgres'), ['read', 'read'])

  assert.equal(splitStatements('SELECT $$x$$; SELECT 2', 'postgres').length, 2)
  // 位置参数 $1 不能被当成 dollar-quote。
  assert.equal(splitStatements('SELECT $1; SELECT $2', 'postgres').length, 2)

  // keywordsOutsideQuotes 使用同一套边界 / 跳过规则。
  assert.deepEqual(keywordsOutsideQuotes('SELECT a$b$ FROM t', 'postgres'), ['SELECT', 'A$B$', 'FROM', 'T'])
  assert.deepEqual(keywordsOutsideQuotes('SELECT $$DROP TABLE t$$', 'postgres'), ['SELECT'])
})

// ---------------------------------------------------------------------------
// 3. P0-3：MySQL 可执行注释 fail-closed
// ---------------------------------------------------------------------------

test('P0-3 MySQL /*! 与 /*M! 可执行注释在该方言下判 dangerous', () => {
  assert.equal(classifyStatement('/*!50000 DROP */ TABLE t', 'mysql'), 'dangerous')
  assert.equal(classifyStatement("SELECT 'x' /*! INTO OUTFILE '/tmp/x' */", 'mysql'), 'dangerous')
  assert.equal(classifyStatement('/*M! DROP TABLE t */', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('/*m! DROP TABLE t */', 'mysql'), 'dangerous')
  assert.equal(hasMysqlExecutableComment('SELECT /*!50000 1 */', 'mysql'), true)
  assert.equal(hasMysqlExecutableComment('SELECT 1', 'mysql'), false)

  // 只含可执行注释的片段不被当作空语句丢弃，审批能看到 dangerous。
  assert.deepEqual(classes('SELECT 1; /*! DROP TABLE t */', 'mysql'), ['read', 'dangerous'])

  // 其它方言：按普通块注释处理。
  assert.equal(classifyStatement('SELECT 1 /*!50000 DROP TABLE t */', 'postgres'), 'read')
  assert.equal(classifyStatement('/*!50000 DROP */ TABLE t', 'postgres'), 'read')
  assert.equal(hasMysqlExecutableComment('/*! DROP */', 'postgres'), false)
})

test('P0-3 MySQL 可执行注释：字符串与普通注释里的标记不算', () => {
  assert.equal(classifyStatement("SELECT '/*! DROP TABLE t */' AS s", 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT 1 # /*! DROP TABLE t */\n', 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT 1 /* DROP TABLE t */', 'mysql'), 'read')
  assert.equal(splitStatements("SELECT ';' /*! x */ AS s", 'mysql').length, 1)
})

// ---------------------------------------------------------------------------
// 4. P0-3：MySQL 的 -- 注释要求后跟空白 / 控制字符
// ---------------------------------------------------------------------------

test('P0-3 MySQL -- 注释边界：--1 不是注释，按方言切分', () => {
  const injection = 'SELECT 1 --1; DROP TABLE victim; --'
  assert.equal(splitStatements(injection, 'mysql').length, 2)
  assert.deepEqual(classes(injection, 'mysql'), ['read', 'dangerous'])
  assert.equal(isSingleReadStatement(injection, 'mysql'), false)

  // 标准注释（空格 / 制表符 / 换行 / 文本末尾）仍生效。
  assert.equal(classifyScript('SELECT 1 -- comment; DROP TABLE victim', 'mysql').length, 1)
  assert.equal(classifyScript('SELECT 1 --\tcomment; DROP TABLE victim', 'mysql').length, 1)
  assert.equal(classifyScript('SELECT 1 -- comment; DROP TABLE victim\nSELECT 2', 'mysql').length, 1)
  assert.equal(classifyScript('SELECT 1 --', 'mysql').length, 1)

  // PostgreSQL 里 -- 不要求空白，--1 仍是注释。
  assert.equal(classifyScript(injection, 'postgres').length, 1)
  assert.deepEqual(classes(injection, 'postgres'), ['read'])
})

// ---------------------------------------------------------------------------
// 5. P0-3：SELECT / VALUES / TABLE / WITH 顶层 INTO
// ---------------------------------------------------------------------------

test('P0-3 INTO：SELECT / VALUES / TABLE / WITH 的 CTAS 判 dangerous，INSERT INTO 不受影响', () => {
  assert.equal(classifyStatement('SELECT * INTO new_t FROM t', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('SELECT * INTO TEMP TABLE new_t FROM t', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('VALUES (1) INTO t', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('TABLE t INTO x', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * INTO new_t FROM x', 'postgres'), 'dangerous')

  assert.equal(classifyStatement('INSERT INTO t VALUES (1)', 'postgres'), 'write')
  assert.equal(classifyStatement('INSERT INTO t VALUES (1)', 'mysql'), 'write')
  assert.equal(classifyStatement('INSERT INTO t VALUES (1)', 'sqlite'), 'write')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'postgres'), 'write')

  // INTO OUTFILE / DUMPFILE 保持 dangerous；字符串里的 INTO 不算。
  assert.equal(classifyStatement("SELECT * FROM t INTO OUTFILE '/tmp/x'", 'mysql'), 'dangerous')
  assert.equal(classifyStatement("SELECT * FROM t INTO DUMPFILE '/tmp/x'", 'mysql'), 'dangerous')
  assert.equal(classifyStatement("SELECT * FROM t WHERE note = 'INTO'", 'postgres'), 'read')
  assert.equal(classifyStatement('SELECT * FROM t', 'postgres'), 'read')
})

// ---------------------------------------------------------------------------
// 6. P0-3：EXPLAIN 递归分类 / ANALYZE / COPY
// ---------------------------------------------------------------------------

test('P0-3 EXPLAIN：递归分类被解释语句，ANALYZE 一律 dangerous', () => {
  assert.equal(classifyStatement('EXPLAIN SELECT 1', 'postgres'), 'read')
  assert.equal(classifyStatement('EXPLAIN VERBOSE SELECT 1', 'postgres'), 'read')
  assert.equal(classifyStatement('EXPLAIN (FORMAT JSON) SELECT 1', 'postgres'), 'read')
  assert.equal(classifyStatement('EXPLAIN FORMAT=JSON SELECT 1', 'mysql'), 'read')

  assert.equal(classifyStatement('EXPLAIN ANALYZE SELECT 1', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN (ANALYZE, BUFFERS) SELECT 1', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN (ANALYZE FALSE) SELECT 1', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN ANALYZE SELECT 1', 'mysql'), 'dangerous')

  // 递归分类：写仍按写，DDL 按危险；锁读短语同样递归。
  assert.equal(classifyStatement('EXPLAIN UPDATE t SET a = 1 WHERE id = 1', 'postgres'), 'write')
  assert.equal(classifyStatement('EXPLAIN CREATE TABLE t AS SELECT 1', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN SELECT * FROM t FOR UPDATE', 'postgres'), 'write')
  assert.equal(classifyStatement('EXPLAIN SELECT * INTO new_t FROM t', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN', 'postgres'), 'dangerous')
})

test('P0-3 COPY：FROM 与 TO … PROGRAM 判 dangerous，普通 COPY 仍是 write', () => {
  assert.equal(classifyStatement("COPY t FROM PROGRAM 'id'", 'postgres'), 'dangerous')
  assert.equal(classifyStatement("COPY t FROM '/etc/passwd'", 'postgres'), 'dangerous')
  assert.equal(classifyStatement('COPY t FROM STDIN', 'postgres'), 'dangerous')
  assert.equal(classifyStatement("COPY t TO PROGRAM 'id'", 'postgres'), 'dangerous')
  // 按任务书：单纯 COPY … TO 保持 write（审核报告曾建议 TO 一律 dangerous）。
  assert.equal(classifyStatement('COPY t TO STDOUT', 'postgres'), 'write')
  assert.equal(classifyStatement("COPY t TO '/tmp/x'", 'postgres'), 'write')
})

// ---------------------------------------------------------------------------
// 7. P2：PRAGMA 参数与只读白名单
// ---------------------------------------------------------------------------

test('P2 PRAGMA：带参数判 dangerous，只读白名单判 read，其余无参判 write', () => {
  const readOnly = [
    'PRAGMA table_info(t)',
    'PRAGMA index_list(t)',
    'PRAGMA index_info(idx)',
    'PRAGMA foreign_key_list(t)',
    'PRAGMA database_list',
    'PRAGMA compile_options',
    'PRAGMA integrity_check',
    'PRAGMA integrity_check(10)',
    'PRAGMA quick_check(5)',
    'PRAGMA encoding',
    'PRAGMA page_count',
    'PRAGMA main.table_info(t)',
    'pragma TABLE_INFO(t)',
  ]
  for (const sql of readOnly) {
    assert.equal(classifyStatement(sql, 'sqlite'), 'read', sql)
  }

  assert.equal(classifyStatement('PRAGMA user_version(42)', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA journal_mode(WAL)', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA journal_mode = WAL', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA user_version = 42', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA table_info = x', 'sqlite'), 'dangerous')

  assert.equal(classifyStatement('PRAGMA journal_mode', 'sqlite'), 'write')
  assert.equal(classifyStatement('PRAGMA cache_size', 'sqlite'), 'write')
})

// ---------------------------------------------------------------------------
// 8. P2：锁读短语（SELECT 与 WITH 两个分支）
// ---------------------------------------------------------------------------

test('P2 锁读：FOR SHARE / NO KEY / KEY SHARE / NOWAIT / SKIP LOCKED 判 write（含 WITH）', () => {
  const locking = [
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR SHARE',
    'SELECT * FROM t FOR NO KEY SHARE',
    'SELECT * FROM t FOR NO KEY UPDATE',
    'SELECT * FROM t FOR KEY SHARE',
    'SELECT * FROM t FOR UPDATE NOWAIT',
    'SELECT * FROM t FOR UPDATE SKIP LOCKED',
    'SELECT * FROM t LOCK IN SHARE MODE',
  ]
  for (const sql of locking) {
    assert.equal(classifyStatement(sql, 'postgres'), 'write', sql)
  }
  assert.equal(classifyStatement('SELECT * FROM t WHERE note = \'FOR SHARE\'', 'postgres'), 'read')
  assert.equal(classifyStatement('SELECT * FROM t', 'postgres'), 'read')

  const withLocking = [
    'WITH x AS (SELECT 1) SELECT * FROM x FOR SHARE',
    'WITH x AS (SELECT 1) SELECT * FROM x FOR NO KEY SHARE',
    'WITH x AS (SELECT 1) SELECT * FROM x FOR NO KEY UPDATE',
    'WITH x AS (SELECT 1) SELECT * FROM x FOR KEY SHARE',
    'WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE SKIP LOCKED',
  ]
  for (const sql of withLocking) {
    assert.equal(classifyStatement(sql, 'postgres'), 'write', sql)
  }
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x', 'postgres'), 'read')
})

// ---------------------------------------------------------------------------
// 9. 多语句、空语句与 isSingleReadStatement 一致性
// ---------------------------------------------------------------------------

test('切分与分类：空语句丢弃、多语句逐条分类、只读门槛一致', () => {
  assert.deepEqual(splitStatements('', 'mysql'), [])
  assert.deepEqual(splitStatements(' ; ; \n', 'mysql'), [])
  assert.deepEqual(splitStatements('-- only comment\n', 'mysql'), [])
  assert.deepEqual(splitStatements('/* ordinary comment */', 'mysql'), [])
  assert.equal(splitStatements(';;;SELECT 1;;;', 'mysql').length, 1)
  assert.deepEqual(classifyScript('', 'mysql'), [])

  assert.equal(isSingleReadStatement('', 'mysql'), false)
  assert.equal(isSingleReadStatement('-- c\nSELECT 1', 'mysql'), true)
  assert.equal(isSingleReadStatement('SELECT 1; -- tail\n', 'mysql'), true)
  assert.equal(isSingleReadStatement('SELECT 1; SELECT 2', 'mysql'), false)

  const mixed = classifyScript("SELECT ';' AS x; DROP TABLE t; SELECT 2", 'mysql')
  assert.deepEqual(mixed.map(item => item.class), ['read', 'dangerous', 'read'])
  assert.deepEqual(mixed.map(item => item.keyword), ['SELECT', 'DROP', 'SELECT'])

  assert.deepEqual(classes("INSERT INTO t VALUES ('a;b'); SELECT 2", 'sqlite'), ['write', 'read'])
})

// ---------------------------------------------------------------------------
// 10. 审批通道复现：修复前这些样例不会触发 ask
// ---------------------------------------------------------------------------

test('审批：P0-7 E\'\' 走私与 MySQL 可执行注释现在都会 ask', () => {
  const pgRecord = { id: 'c_bbbbbbbbbb', name: 'pg', type: 'postgres', allowWrites: true }
  const pgConnections = connectionsWith(pgRecord)
  const eInjection = String.raw`INSERT INTO users VALUES (E'\''); DROP TABLE victim; --`
  const pgDecision = decidePreExecute({ name: 'db_execute', arguments: { id: pgRecord.id, sql: eInjection } }, pgConnections)
  assert.equal(pgDecision?.kind, 'ask')
  assert.equal(
    decidePreExecute({ name: 'db_execute', arguments: { id: pgRecord.id, sql: 'INSERT INTO users VALUES (1)' } }, pgConnections),
    undefined,
  )

  const mysqlRecord = { id: 'c_cccccccccc', name: 'my', type: 'mysql', allowWrites: true }
  const mysqlConnections = connectionsWith(mysqlRecord)
  const commentDecision = decidePreExecute(
    { name: 'db_execute', arguments: { id: mysqlRecord.id, sql: "SELECT 'x' /*! INTO OUTFILE '/tmp/x' */" } },
    mysqlConnections,
  )
  assert.equal(commentDecision?.kind, 'ask')
})

// ---------------------------------------------------------------------------
// 11. 复核补充（task-17）：MySQL 反引号只认双写，未闭合引号 fail-closed
// ---------------------------------------------------------------------------

test('MySQL 反引号：反斜杠不是转义，INTO OUTFILE 走私样例判 dangerous', () => {
  // 反引号内的 \` 不是转义；修复前会把后面的 INTO OUTFILE 整段吞进标识符判 read。
  const injection = "SELECT `x\\` INTO OUTFILE '/tmp/x' FROM (SELECT 1 AS `x\\`) t"
  assert.equal(classifyStatement(injection, 'mysql'), 'dangerous')
  assert.deepEqual(classes(injection, 'mysql'), ['dangerous'])
  assert.equal(isSingleReadStatement(injection, 'mysql'), false)
  assert.equal(splitStatements(injection, 'mysql').length, 1)

  // 审批通道同样应弹确认，而不是放行成普通写操作。
  const record = { id: 'c_dddddddddd', name: 'my', type: 'mysql', allowWrites: true }
  const decision = decidePreExecute(
    { name: 'db_execute', arguments: { id: record.id, sql: injection } },
    connectionsWith(record),
  )
  assert.equal(decision?.kind, 'ask')
})

test('MySQL 反引号：正常标识符（含双写反引号）不被误判', () => {
  assert.equal(classifyStatement('SELECT `col` FROM `t`', 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT `a``b` FROM t', 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT `x\\y` FROM t', 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT `a;b`', 'mysql'), 'read')
  assert.equal(classifyStatement('INSERT INTO `t` (`c`) VALUES (1)', 'mysql'), 'write')
  assert.deepEqual(keywordsOutsideQuotes('SELECT `DROP` FROM t', 'mysql'), ['SELECT', 'FROM', 'T'])
  assert.equal(splitStatements('SELECT `a;b`; SELECT 2', 'mysql').length, 2)
})

test('未闭合的反引号 / 单双引号 / dollar-quote fail-closed 判 dangerous', () => {
  const cases = [
    ['mysql', 'SELECT `unclosed'],
    ['mysql', "SELECT 'unclosed"],
    ['mysql', 'SELECT "unclosed'],
    ['postgres', "SELECT 'unclosed"],
    ['sqlite', "SELECT 'unclosed"],
    ['postgres', 'SELECT $tag$unclosed'],
    ['postgres', 'SELECT $$unclosed'],
  ]
  for (const [dialect, sql] of cases) {
    assert.equal(classifyStatement(sql, dialect), 'dangerous', sql)
    assert.deepEqual(classes(sql, dialect), ['dangerous'], sql)
    assert.equal(isSingleReadStatement(sql, dialect), false, sql)
    assert.equal(splitStatements(sql, dialect).length, 1, sql)
  }
  // 多语句里只让未闭合的那条 fail-closed，前面的语句照常分类。
  assert.deepEqual(classes('SELECT 1; SELECT `unclosed', 'mysql'), ['read', 'dangerous'])
})

test('MySQL 反引号与 -- / # / /*! 组合：注释与标识符不串台', () => {
  // 行注释里的反引号不产生「未闭合标识符」。
  assert.equal(classifyStatement('SELECT 1 -- `x', 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT 1 # `x', 'mysql'), 'read')
  // 反引号标识符里的 -- 与 /*! 不产生注释 / 可执行注释。
  assert.equal(classifyStatement('SELECT `--x` FROM t', 'mysql'), 'read')
  assert.equal(classifyStatement('SELECT `/*!` FROM t', 'mysql'), 'read')
  // -- 后跟反引号不是注释（MySQL 要求空白），反引号未闭合 → dangerous。
  assert.equal(classifyStatement('SELECT 1 --`x', 'mysql'), 'dangerous')
  // 可执行注释整体 dangerous；注释内部的反引号不参与未闭合判断。
  assert.equal(classifyStatement('SELECT 1 /*! `x */', 'mysql'), 'dangerous')
  // 反引号闭合后紧跟的可执行注释仍会被识别。
  assert.equal(classifyStatement("SELECT `x` /*! INTO OUTFILE '/tmp/x' */", 'mysql'), 'dangerous')
  // 字符串里的反引号不开启标识符。
  assert.equal(classifyStatement("SELECT '`' AS x", 'mysql'), 'read')
})
