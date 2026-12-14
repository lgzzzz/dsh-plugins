/**
 * 修复回归：行注释的 `\r` 行尾（P0-1）、审批卡文案（P1-2 / A-14）、
 * SQLite `[标识符]`（A-6）、LOAD / 副作用函数 / EXPLAIN 表名 / 无 WHERE 写 / PRAGMA 参数
 * （A-4 / A-5 / A-7 / A-8 / A-10），以及 Mongo 写审批带 filter（D-1）。
 *
 * 只经过公开 API 断言，不连接数据库。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyScript, classifyStatement, isSingleReadStatement } from '../src/host/sql/safety.ts'
import {
  firstKeyword,
  hasUnterminatedQuotedRegion,
  keywordsOutsideQuotes,
  skipWhitespaceAndComments,
  splitStatements,
} from '../src/host/sql/tokenize.ts'
import { decidePreExecute } from '../src/host/approval.ts'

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

const PG = { id: 'c_pgpgpgpgpg', name: 'pg', type: 'postgres', allowWrites: true }
const MYSQL = { id: 'c_mymymymymy', name: 'my', type: 'mysql', allowWrites: true }
const SQLITE = { id: 'c_sqsqsqsqsq', name: 'sq', type: 'sqlite', allowWrites: true }
const MONGO = { id: 'c_momomomomo', name: 'mo', type: 'mongodb', allowWrites: true }
const connections = connectionsWith([PG, MYSQL, SQLITE, MONGO])

/** 对 db_execute 走一次审批判定。 */
function executeDecision(record, sql) {
  return decidePreExecute({ name: 'db_execute', arguments: { id: record.id, sql } }, connections)
}

// ---------------------------------------------------------------------------
// 1. P0-1：`--` 行注释在 `\r` 处结束（PostgreSQL 词法）
// ---------------------------------------------------------------------------

test('P0-1 行注释：CR / CRLF / LF 都要切断，DDL 必须单独成条并触发审批', () => {
  const forms = [
    ['CR', 'INSERT INTO t VALUES (1) -- x\r; DROP TABLE victim; -- ', '\r'],
    ['CRLF', 'INSERT INTO t VALUES (1) -- x\r\n; DROP TABLE victim;', '\r\n'],
    ['LF', 'INSERT INTO t VALUES (1) -- x\n; DROP TABLE victim;', '\n'],
  ]
  for (const [label, sql] of forms) {
    const slices = splitStatements(sql, 'postgres')
    assert.equal(slices.length, 2, `${label}: 应切成两条语句`)
    assert.equal(slices[0].text.startsWith('INSERT INTO t VALUES (1)'), true, label)
    assert.equal(slices[1].keyword, 'DROP', label)
    assert.deepEqual(classes(sql, 'postgres'), ['write', 'dangerous'], label)
    assert.equal(isSingleReadStatement(sql, 'postgres'), false, label)

    const decision = executeDecision(PG, sql)
    assert.equal(decision?.kind, 'ask', `${label}: 含 DROP 必须弹审批`)
    assert.match(decision.reason, /DROP/)
  }

  // 修复前的形态：只有 `\r` 时整段被当成一条 write，`db_execute` 不弹审批。
  const onlyCr = 'INSERT INTO t VALUES (1) -- x\r; DROP TABLE victim;'
  assert.equal(classifyScript(onlyCr, 'postgres').length > 1, true)
  assert.equal(executeDecision(PG, onlyCr)?.kind, 'ask')
})

test('P2-15 行注释：MySQL `#` / `-- ` 只在 \\n 结束（与 SQLite / PG 的 \\r 处理不同）', () => {
  // MySQL 服务端实测 `\r` 不结束注释：`INSERT … -- x␍; DROP …` 在服务端只是一条 INSERT。
  // 插件必须与之一致，否则会把服务端视作注释的 DROP 拆出来执行。
  const hash = 'INSERT INTO t VALUES (1) # x\r; DROP TABLE victim;'
  assert.deepEqual(classes(hash, 'mysql'), ['write'])
  assert.equal(splitStatements(hash, 'mysql').length, 1)
  const dash = 'INSERT INTO t VALUES (1) -- x\r; DROP TABLE victim;'
  assert.deepEqual(classes(dash, 'mysql'), ['write'])
  assert.equal(splitStatements(dash, 'mysql').length, 1)
  assert.equal(executeDecision(MYSQL, dash), undefined)
  // `\r\n` 里 `\n` 是行尾：注释结束，DROP 回到语句里（服务端也会执行它）。
  assert.deepEqual(classes('INSERT INTO t VALUES (1) -- x\r\n; DROP TABLE victim;', 'mysql'), ['write', 'dangerous'])
  // `\n` 结束注释，DROP 是独立语句 → 需要审批。
  assert.deepEqual(classes('INSERT INTO t VALUES (1) -- x\n; DROP TABLE victim;', 'mysql'), ['write', 'dangerous'])
  assert.equal(executeDecision(MYSQL, 'INSERT INTO t VALUES (1) -- x\n; DROP TABLE victim;')?.kind, 'ask')
  // 其它方言保持 `\r` 行尾（PG 的 P0-1 修复不能被改回去）。
  assert.deepEqual(classes('INSERT INTO t VALUES (1) -- x\r; DROP TABLE victim;', 'postgres'), ['write', 'dangerous'])
  assert.deepEqual(classes('INSERT INTO t VALUES (1) -- x\r; DROP TABLE victim;', 'sqlite'), ['write', 'dangerous'])
})

test('P0-1 行注释：所有依赖行尾的遍历函数同步（首个关键字 / 关键字序列 / 跳过注释）', () => {
  assert.equal(firstKeyword('-- c\rSELECT 1', 'postgres'), 'SELECT')
  assert.equal(firstKeyword('-- c\r\nSELECT 1', 'postgres'), 'SELECT')
  // `\r` 之后的词必须回到「引号与注释之外」的序列里，否则 DROP 仍会被吞。
  assert.deepEqual(
    keywordsOutsideQuotes('SELECT 1 -- x\rDROP TABLE t', 'postgres'),
    ['SELECT', '1', 'DROP', 'TABLE', 'T'],
  )
  assert.equal(skipWhitespaceAndComments('-- c\rDROP', 0, 'postgres'), 5)
  assert.equal(skipWhitespaceAndComments('-- c\r\nDROP', 0, 'postgres'), 6)
  // 字符串里的 `\r` 不是行尾，未闭合判定不受影响。
  assert.equal(hasUnterminatedQuotedRegion("SELECT 'a\r\nb'", 'postgres'), false)
  assert.equal(hasUnterminatedQuotedRegion("SELECT 'a\r\nb", 'postgres'), true)
})

// ---------------------------------------------------------------------------
// 2. A-6：SQLite `[标识符]` 里的分号不切分
// ---------------------------------------------------------------------------

test('A-6 SQLite 方括号标识符：含 `;` 时仍是单条只读语句', () => {
  const sql = 'SELECT [a;b] FROM t'
  assert.deepEqual(splitStatements(sql, 'sqlite').map(item => item.text), [sql])
  assert.deepEqual(classes(sql, 'sqlite'), ['read'])
  assert.equal(classifyStatement(sql, 'sqlite'), 'read')
  assert.equal(isSingleReadStatement(sql, 'sqlite'), true)
  // 修复前会把 `[a` / `b] FROM t` 切成两条，第二条判 dangerous 并弹审批。
  assert.equal(executeDecision(SQLITE, sql), undefined)

  // 方括号里的内容不进入关键字序列。
  assert.deepEqual(keywordsOutsideQuotes('SELECT [DROP] FROM t', 'sqlite'), ['SELECT', 'FROM', 'T'])
  // 未闭合的方括号 fail-closed。
  assert.deepEqual(classes('SELECT [a;b FROM t', 'sqlite'), ['dangerous'])
  // 其它方言的 `[` 不是标识符，不能把分号吞掉。
  assert.equal(splitStatements('SELECT [a;b]', 'mysql').length, 2)
})

// ---------------------------------------------------------------------------
// 3. A-4：LOAD DATA / LOAD XML 判 dangerous
// ---------------------------------------------------------------------------

test('A-4 LOAD：LOAD DATA / LOAD XML / LOAD 库文件都要求审批', () => {
  const samples = [
    ["LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t", 'mysql'],
    ["LOAD DATA INFILE '/srv/x' INTO TABLE t", 'mysql'],
    ["LOAD XML INFILE '/srv/x.xml' INTO TABLE t", 'mysql'],
    ["LOAD 'libpq.so'", 'postgres'],
  ]
  for (const [sql, dialect] of samples) {
    assert.equal(classifyStatement(sql, dialect), 'dangerous', sql)
    assert.equal(isSingleReadStatement(sql, dialect), false, sql)
  }
  assert.equal(classifyStatement(samples[0][0], 'mysql'), 'dangerous')
  assert.equal(executeDecision(MYSQL, samples[0][0])?.kind, 'ask')
})

// ---------------------------------------------------------------------------
// 4. A-5：只读语句里的副作用函数
// ---------------------------------------------------------------------------

test('A-5 副作用函数：SELECT 里出现即判 dangerous（PG / MySQL / SQLite）', () => {
  const samples = [
    ['postgres', "SELECT dblink_exec('dbname=x', 'DROP TABLE t')"],
    ['postgres', "SELECT * FROM dblink('dbname=x', 'select 1') AS t(a int)"],
    ['postgres', "SELECT pg_read_file('/etc/passwd')"],
    ['postgres', "SELECT pg_read_binary_file('/etc/passwd')"],
    ['postgres', "SELECT pg_ls_dir('.')"],
    ['postgres', "SELECT lo_import('/etc/passwd')"],
    ['postgres', "SELECT lo_export(1, '/tmp/x')"],
    ['postgres', 'SELECT pg_terminate_backend(1)'],
    ['postgres', 'SELECT pg_cancel_backend(1)'],
    ['postgres', 'SELECT pg_reload_conf()'],
    ['postgres', "SELECT set_config('x', 'y', false)"],
    ['postgres', 'SELECT pg_advisory_lock(1)'],
    ['postgres', 'SELECT pg_try_advisory_xact_lock_shared(1)'],
    ['mysql', "SELECT LOAD_FILE('/etc/passwd')"],
    ['sqlite', "SELECT load_extension('/tmp/x.so')"],
    ['sqlite', "SELECT fts3_tokenizer('simple')"],
  ]
  for (const [dialect, sql] of samples) {
    assert.equal(classifyStatement(sql, dialect), 'dangerous', sql)
    assert.equal(isSingleReadStatement(sql, dialect), false, sql)
  }
  // 字符串里的函数名不算（词法上在引号内）。
  assert.equal(classifyStatement("SELECT 'pg_read_file' AS note", 'postgres'), 'read')
  // 审批通道确实会拦下来。
  assert.equal(executeDecision(PG, samples[0][1])?.kind, 'ask')
  assert.equal(executeDecision(PG, samples[2][1])?.kind, 'ask')
})

// ---------------------------------------------------------------------------
// 5. A-7：EXPLAIN 后直接跟表名
// ---------------------------------------------------------------------------

test('A-7 EXPLAIN 表名：判 read；EXPLAIN 写语句判 write；ANALYZE 仍 dangerous', () => {
  const tableForms = [
    ['mysql', 'EXPLAIN users'],
    ['mysql', 'EXPLAIN user'],
    ['mysql', 'EXPLAIN t'],
    ['mysql', 'EXPLAIN FORMAT=JSON users'],
    ['postgres', 'EXPLAIN users'],
  ]
  for (const [dialect, sql] of tableForms) {
    assert.equal(classifyStatement(sql, dialect), 'read', sql)
  }
  assert.equal(executeDecision(MYSQL, 'EXPLAIN users'), undefined)

  assert.equal(classifyStatement('EXPLAIN DELETE FROM t WHERE id = 1', 'mysql'), 'write')
  assert.equal(classifyStatement('EXPLAIN SELECT 1', 'postgres'), 'read')
  assert.equal(classifyStatement('EXPLAIN ANALYZE SELECT 1', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN ANALYZE users', 'mysql'), 'dangerous')
  assert.equal(classifyStatement('EXPLAIN', 'postgres'), 'dangerous')
})

// ---------------------------------------------------------------------------
// 6. A-8：无 WHERE 的 UPDATE / DELETE
// ---------------------------------------------------------------------------

test('A-8 无 WHERE 写：整表 UPDATE / DELETE 判 dangerous，带 WHERE 仍是 write', () => {
  for (const sql of ['DELETE FROM t', 'UPDATE t SET a = 1', 'DELETE t1 FROM t1 JOIN t2 ON t1.id = t2.id']) {
    assert.equal(classifyStatement(sql, 'mysql'), 'dangerous', sql)
  }
  for (const sql of ['DELETE FROM t WHERE id = 1', 'UPDATE t SET a = 1 WHERE id = 1', 'UPDATE t SET a = 1 WHERE id = 1 LIMIT 1']) {
    assert.equal(classifyStatement(sql, 'mysql'), 'write', sql)
  }
  assert.equal(executeDecision(MYSQL, 'DELETE FROM t')?.kind, 'ask')
  assert.equal(executeDecision(MYSQL, 'DELETE FROM t WHERE id = 1'), undefined)

  // WITH 里的整表删除同样要审批。
  assert.equal(classifyStatement('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'postgres'), 'dangerous')
  // 带 WHERE 的 CTE 删除保持 write（正常判定）。
  assert.equal(
    classifyStatement('WITH x AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM x', 'postgres'),
    'write',
  )
  // 外层 WHERE 不能给 CTE 里不带 WHERE 的删除「背书」。
  assert.equal(
    classifyStatement('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x WHERE true', 'postgres'),
    'dangerous',
  )
  // CTE 混合形态：只要其中一个修改没有 WHERE 就判 dangerous。
  assert.equal(
    classifyStatement(
      'WITH a AS (DELETE FROM t RETURNING *), b AS (DELETE FROM u WHERE id = 1 RETURNING *) SELECT 1',
      'postgres',
    ),
    'dangerous',
  )
  assert.equal(
    classifyStatement('WITH x AS (SELECT 1 WHERE false) DELETE FROM t', 'postgres'),
    'dangerous',
  )
  // 锁读短语里的 UPDATE 不是数据修改。
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE', 'postgres'), 'write')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x FOR NO KEY UPDATE', 'postgres'), 'write')
  // upsert 的 DO UPDATE / ON DUPLICATE KEY UPDATE 不是「无 WHERE 的 UPDATE」。
  assert.equal(classifyStatement('INSERT INTO t SELECT * FROM s ON CONFLICT (id) DO UPDATE SET a = 1', 'postgres'), 'write')
  assert.equal(classifyStatement('INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 1', 'mysql'), 'write')
})

// ---------------------------------------------------------------------------
// 7. A-10：PRAGMA 带括号参数不只校验名字
// ---------------------------------------------------------------------------

test('A-10 PRAGMA：写型参数形态判 dangerous，只读查询形态仍 read', () => {
  // `PRAGMA name(value)` 与 `PRAGMA name = value` 在 SQLite 里等价。
  assert.equal(classifyStatement('PRAGMA page_size(8192)', 'sqlite'), 'dangerous')
  assert.equal(classifyStatement("PRAGMA encoding('UTF-16le')", 'sqlite'), 'dangerous')
  assert.equal(classifyStatement('PRAGMA user_version(42)', 'sqlite'), 'dangerous')
  assert.equal(executeDecision(SQLITE, 'PRAGMA page_size(8192)')?.kind, 'ask')

  const readOnly = [
    'PRAGMA table_info(t)',
    'PRAGMA table_xinfo(t)',
    'PRAGMA index_list(t)',
    'PRAGMA index_info(idx)',
    'PRAGMA index_xinfo(idx)',
    'PRAGMA foreign_key_list(t)',
    'PRAGMA compile_options',
    'PRAGMA main.table_info(t)',
    'PRAGMA integrity_check(10)',
    'PRAGMA quick_check(5)',
    'PRAGMA page_size',
  ]
  for (const sql of readOnly) {
    assert.equal(classifyStatement(sql, 'sqlite'), 'read', sql)
  }
})

// ---------------------------------------------------------------------------
// 8. P1-2 / A-14：审批文案保留原始行、转义不可见字符、列全危险语句
// ---------------------------------------------------------------------------

test('P1-2 审批文案：`\\r` 转义成 ␍，不出现裸 CR / 换行，且能看到 DROP', () => {
  const sql = 'ALTER TABLE a ADD COLUMN c INT -- 迁移说明\r; DROP TABLE victim; -- '
  const decision = executeDecision(PG, sql)
  assert.equal(decision?.kind, 'ask')
  for (const text of [decision.reason, decision.displayReason.zh, decision.displayReason.en]) {
    assert.equal(text.includes('\r'), false, '不能出现裸 \\r')
    assert.equal(text.includes('\n'), false, '不能出现裸换行')
    assert.equal(text.includes('␍'), true, '\\r 必须转成可见的 ␍')
    assert.equal(text.includes('DROP'), true, '危险语句必须出现在文案里')
    assert.match(text, /危险语句 2 条/)
  }
})

test('P1-2 审批文案：制表符 / 零宽字符 / BOM 都转成可见形式', () => {
  const sql = 'ALTER TABLE a\tADD COLUMN c INT\ufeff -- 说\u200b明'
  const decision = executeDecision(SQLITE, sql)
  assert.equal(decision?.kind, 'ask')
  const text = decision.displayReason.zh
  assert.equal(text.includes('\t'), false)
  assert.equal(text.includes('⇥'), true)
  assert.equal(text.includes('U+FEFF'), true)
  assert.equal(text.includes('U+200B'), true)

  // 普通换行的多行 SQL 用 ⏎ 展示，而不是折叠成空格（否则 `--` 后面看起来像注释）。
  const multiline = executeDecision(PG, 'ALTER TABLE a\nADD COLUMN c INT\nALTER TABLE b\nADD COLUMN d INT')
  assert.equal(multiline?.kind, 'ask')
  assert.equal(multiline.displayReason.zh.includes('\n'), false)
  assert.equal(multiline.displayReason.zh.includes('⏎'), true)
})

test('A-14 危险语句全部列出（上限 20 条，其余给数量），不再只截前 200 字符', () => {
  const many = Array.from({ length: 25 }, (_value, index) => `DROP TABLE t${index}`).join('; ')
  const decision = executeDecision(MYSQL, `${many}; ${'SELECT 1; '.repeat(200)}SELECT 2`)
  assert.equal(decision?.kind, 'ask')
  const text = decision.displayReason.zh
  assert.match(text, /危险语句 25 条/)
  assert.equal(text.includes('其余 5 条危险语句未列出'), true)
  // 前 20 条逐条列出。
  assert.equal(text.includes('[20] DROP：DROP TABLE t19'), true)

  // 危险语句在很长的 SQL 尾部时也不能被截掉：逐条列表在文案前部。
  const tailDangerous = `${'SELECT 1; '.repeat(400)}DROP TABLE victim`
  const tailDecision = executeDecision(MYSQL, tailDangerous)
  assert.equal(tailDecision?.kind, 'ask')
  assert.equal(tailDecision.displayReason.zh.includes('DROP TABLE victim'), true)

  // 超长文案有上限（保留头尾），不会把整段超大 SQL 塞进 reason。
  const huge = `${'SELECT 1; '.repeat(2000)}DROP TABLE victim`
  const hugeDecision = executeDecision(MYSQL, huge)
  assert.equal(hugeDecision?.kind, 'ask')
  assert.equal([...hugeDecision.displayReason.zh].length <= 4200, true)
  assert.equal(hugeDecision.displayReason.zh.includes('已省略'), true)
})

// ---------------------------------------------------------------------------
// 9. D-1：Mongo 写审批必须带 filter 全文，空 filter 与定向 filter 文案不同
// ---------------------------------------------------------------------------

test('D-1 Mongo 批量写：空 / 缺省 filter 明确写「无条件」', () => {
  const missing = decidePreExecute({
    name: 'db_mongo_write',
    arguments: { id: MONGO.id, operation: { op: 'deleteMany', collection: 'users' } },
  }, connections)
  assert.equal(missing?.kind, 'ask')
  assert.match(missing.reason, /无条件/)
  assert.match(missing.reason, /全部文档/)
  assert.match(missing.reason, /未提供/)

  const empty = decidePreExecute({
    name: 'db_mongo_write',
    arguments: { id: MONGO.id, operation: { op: 'deleteMany', collection: 'users', filter: {} } },
  }, connections)
  assert.equal(empty?.kind, 'ask')
  assert.match(empty.reason, /filter 为空（\{\}）/)
  assert.match(empty.reason, /无条件/)

  const directed = decidePreExecute({
    name: 'db_mongo_write',
    arguments: { id: MONGO.id, operation: { op: 'deleteMany', collection: 'users', filter: { status: 'x' } } },
  }, connections)
  assert.equal(directed?.kind, 'ask')
  assert.match(directed.reason, /"status":"x"/)
  assert.equal(directed.reason.includes('无条件'), false)
  assert.notEqual(empty.reason, directed.reason, '空 filter 与定向 filter 的确认文案必须不同')
})

test('D-1 Mongo 单文档写：deleteOne / updateOne / replaceOne 也要审批', () => {
  const cases = [
    ['deleteOne', { op: 'deleteOne', collection: 'users', filter: { id: 1 } }],
    ['updateOne', { op: 'updateOne', collection: 'users', filter: { id: 1 }, update: { $set: { a: 1 } } }],
    ['replaceOne', { op: 'replaceOne', collection: 'users', filter: { id: 1 }, document: { a: 1 } }],
  ]
  for (const [label, operation] of cases) {
    const decision = decidePreExecute({ name: 'db_mongo_write', arguments: { id: MONGO.id, operation } }, connections)
    assert.equal(decision?.kind, 'ask', label)
    assert.match(decision.reason, new RegExp(`操作 ${label}`))
    assert.match(decision.reason, /users/)
    assert.match(decision.reason, /"id":1/)
  }

  // 插入不是删除 / 修改操作，仍不需要审批。
  assert.equal(decidePreExecute({
    name: 'db_mongo_write',
    arguments: { id: MONGO.id, operation: { op: 'insertOne', collection: 'users', document: { a: 1 } } },
  }, connections), undefined)
})

// ---------------------------------------------------------------------------
// 10. 汇总：修复后的正常语句不被误伤
// ---------------------------------------------------------------------------

test('收紧后仍放行：普通只读与带 WHERE 的写语句不弹审批', () => {
  const readOnly = [
    ['postgres', 'SELECT * FROM t'],
    ['mysql', 'SHOW TABLES'],
    ['postgres', 'EXPLAIN SELECT * FROM t'],
    ['sqlite', 'PRAGMA table_info(t)'],
    ['sqlite', 'SELECT [a;b] FROM t'],
    ['mysql', "SELECT * FROM t WHERE note = 'LOAD DATA'"],
  ]
  for (const [dialect, sql] of readOnly) {
    assert.equal(classifyStatement(sql, dialect), 'read', sql)
    assert.equal(isSingleReadStatement(sql, dialect), true, sql)
  }
  assert.equal(executeDecision(PG, 'INSERT INTO t VALUES (1)'), undefined)
  assert.equal(executeDecision(MYSQL, 'UPDATE t SET a = 1 WHERE id = 1'), undefined)
  assert.equal(executeDecision(PG, 'DELETE FROM t WHERE id = 1'), undefined)
})
