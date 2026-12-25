/**
 * 修复回归：真实 MySQL 验证发现的审批与 SQL 词法缺陷。
 *
 * - P1-1：`WHERE` 只在子查询里时，顶层无 WHERE 的 UPDATE/DELETE 必须判 dangerous 并弹审批；
 * - P2-9：恒真 WHERE（`1=1` / `TRUE` / `a=a` / `<>0`）视为无范围改写，带有效条件或恒假条件不误报；
 * - P2-6：MySQL 存储程序的 `BEGIN … END` 复合块不按 `;` 盲切（普通 `BEGIN; …; COMMIT;` 仍照切）；
 * - P2-15：MySQL 的 `--` / `#` 行注释只在 `\n` 结束（PG / SQLite 保持 `\r` 结束）；
 * - P3-5：`WITH … UPDATE` 与 `WITH … DELETE` 按主动词一致判定（`SET` 不再误报 dangerous）；
 * - P2-8：DDL / COMMIT 的审批文案明确提示「隐式提交 / 不可回滚」。
 *
 * 只经过公开 API 断言，不连接数据库。这些断言在修复前都会失败。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyScript, classifyStatement, isSingleReadStatement } from '../src/host/sql/safety.ts'
import { scanTokens, splitStatements } from '../src/host/sql/tokenize.ts'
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

const MYSQL = { id: 'c_aplmysqla', name: 'my', type: 'mysql', allowWrites: true }
const PG = { id: 'c_aplpgpgpg', name: 'pg', type: 'postgres', allowWrites: true }

/** 走 db_execute 的审批判定。 */
function executeDecision(record, sql) {
  return decidePreExecute({ name: 'db_execute', arguments: { id: record.id, sql } }, connectionsWith(record))
}

// ---------------------------------------------------------------------------
// 1. P1-1：子查询里的 WHERE 不能给顶层全表改写作约束
// ---------------------------------------------------------------------------

test('P1-1 子查询 WHERE：顶层无 WHERE 的 UPDATE 判 dangerous 并弹审批', () => {
  const sql = 'UPDATE t SET n = (SELECT COUNT(*) FROM other o WHERE o.id = t.id)'
  // 修复前：只数 WHERE 词数量（1 个）≥ 修改点数（1 个）→ write → 不审批，真实全表改写。
  assert.equal(classifyStatement(sql, 'mysql'), 'dangerous')
  assert.deepEqual(classes(sql, 'mysql'), ['dangerous'])
  const decision = executeDecision(MYSQL, sql)
  assert.equal(decision?.kind, 'ask')
  assert.match(decision.reason, /UPDATE/)
})

test('P1-1 子查询 WHERE：多层嵌套 / EXISTS / 标量子查询都不能「背书」顶层全表写', () => {
  for (const sql of [
    'UPDATE t SET n = (SELECT (SELECT COUNT(*) FROM b WHERE b.a = t.a) FROM o WHERE o.id = t.id)',
    'DELETE FROM t WHERE EXISTS (SELECT 1 FROM o WHERE o.tid = t.id)',
    'UPDATE t SET n = (SELECT MAX(n) FROM o WHERE o.id IN (1, 2) AND o.qty > 0)',
    'UPDATE t SET n = (SELECT 1 FROM DUAL WHERE 1 = 1)',
  ]) {
    // 前两条顶层有 WHERE（EXISTS 那条），后两条顶层没有。
    const expected = sql.startsWith('DELETE FROM t WHERE') || sql.includes(') WHERE t.') ? 'write' : 'dangerous'
    assert.equal(classifyStatement(sql, 'mysql'), expected, sql)
  }
  // 顶层 WHERE 出现在子查询之后仍然有效。
  const scoped = 'UPDATE t SET n = (SELECT COUNT(*) FROM o WHERE o.id = t.id) WHERE t.id > 0'
  assert.equal(classifyStatement(scoped, 'mysql'), 'write')
  assert.equal(executeDecision(MYSQL, scoped), undefined)
})

test('P1-1 合法形态：`WHERE id IN (SELECT …)` 有顶层 WHERE，不能被误判为无范围', () => {
  for (const sql of [
    'DELETE FROM t WHERE id IN (SELECT o.tid FROM o WHERE o.qty > 0)',
    'UPDATE t SET n = 1 WHERE id IN (SELECT id FROM o WHERE id > 10)',
  ]) {
    assert.equal(classifyStatement(sql, 'mysql'), 'write', sql)
    assert.equal(executeDecision(MYSQL, sql), undefined, sql)
  }
})

test('P1-1 真实全表改写（无 WHERE / 只删子查询）仍要求审批', () => {
  for (const sql of [
    'DELETE FROM t',
    'UPDATE t SET amount = 0',
    'DELETE t1 FROM t1 JOIN t2 ON t1.id = t2.id',
  ]) {
    assert.equal(classifyStatement(sql, 'mysql'), 'dangerous', sql)
  }
  assert.equal(executeDecision(MYSQL, 'DELETE FROM t')?.kind, 'ask')
})

// ---------------------------------------------------------------------------
// 2. P2-9：恒真 WHERE 视为无范围改写
// ---------------------------------------------------------------------------

test('P2-9 恒真 WHERE：1=1 / TRUE / a=a / <>0 / 括号与 AND 组合都判 dangerous 并弹审批', () => {
  const cases = [
    'DELETE FROM t WHERE 1=1',
    'DELETE FROM t WHERE TRUE',
    'DELETE FROM t WHERE true',
    'UPDATE t SET a = 1 WHERE a=a',
    'UPDATE t SET a = 1 WHERE t.a = T.A',
    'DELETE FROM t WHERE (1=1)',
    'DELETE FROM t WHERE 1=1 AND 1=1',
    'DELETE FROM t WHERE 1<>0',
    "UPDATE t SET a = 1 WHERE 2 > 1 AND 'x' = 'x'",
    'DELETE FROM t WHERE 1 = 1 LIMIT 5',
    'DELETE FROM t WHERE id IN (1, 2) OR 1=1',
    'DELETE FROM t WHERE 1 = 1 OR id = 2',
  ]
  for (const sql of cases) {
    assert.equal(classifyStatement(sql, 'mysql'), 'dangerous', sql)
    assert.equal(executeDecision(MYSQL, sql)?.kind, 'ask', sql)
  }
})

test('P2-9 带有效条件或恒假条件不能误报：只在没有其它有效条件时 ask', () => {
  const cases = [
    'DELETE FROM t WHERE 1=0',
    "DELETE FROM t WHERE 1=1 AND status = 'paid'",
    'UPDATE t SET a = 1 WHERE id = 1 AND 1 = 1',
    'DELETE FROM t WHERE id BETWEEN 1 AND 2',
    'DELETE FROM t WHERE id = 1',
    'DELETE FROM t WHERE a = b',
    'DELETE FROM t WHERE id IS NOT NULL',
  ]
  for (const sql of cases) {
    assert.equal(classifyStatement(sql, 'mysql'), 'write', sql)
    assert.equal(executeDecision(MYSQL, sql), undefined, sql)
  }
  // 恒假条件在 PG 里同样不算无范围（不误报）。
  assert.equal(classifyStatement('DELETE FROM t WHERE 1=0', 'postgres'), 'write')
})

test('P2-9 条件里的注释：夹在操作数之间或吞掉后半段都不能误判成「有约束」', () => {
  for (const sql of [
    'DELETE FROM t WHERE 1 = 1 /* AND id = 1 */',
    'DELETE FROM t WHERE 1 /* c */ = 1',
    'DELETE FROM t WHERE 1=1 -- AND id = 1',
    'UPDATE t SET a = 1 WHERE TRUE # AND id = 1',
    "DELETE FROM t WHERE 'a/*b*/' = 'a/*b*/'",
    'DELETE FROM t WHERE `w/*x*/` = `w/*x*/`',
  ]) {
    assert.equal(classifyStatement(sql, 'mysql'), 'dangerous', sql)
  }
  // 注释在 `\n` 结束，注释之后的真实条件必须被看到。
  assert.equal(classifyStatement('DELETE FROM t WHERE 1=1 -- x\n AND id = 1', 'mysql'), 'write')
})

test('P2-9 WHERE 后的 ORDER BY / LIMIT 属于子句而不是条件的一部分', () => {
  assert.equal(classifyStatement('DELETE FROM t WHERE id = 1 ORDER BY id LIMIT 3', 'mysql'), 'write')
  assert.equal(classifyStatement('UPDATE t SET a = 1 WHERE 1=1 ORDER BY id LIMIT 3', 'mysql'), 'dangerous')
})

// ---------------------------------------------------------------------------
// 3. P2-6：存储程序的 BEGIN … END 复合块不盲切
// ---------------------------------------------------------------------------

test('P2-6 CREATE TRIGGER … BEGIN …; DROP …; END 不切成多条语句', () => {
  const sql = 'CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW BEGIN SET @a = 1; DROP TABLE victim; END'
  const slices = splitStatements(sql, 'mysql')
  // 修复前：切成 CREATE / DROP / END 三条，`/script` 在 stopOnError:false 下会真的执行 DROP。
  assert.equal(slices.length, 1)
  assert.equal(slices[0].keyword, 'CREATE')
  assert.match(slices[0].text, /DROP TABLE victim/)
  assert.equal(slices[0].text.endsWith('END'), true)
  // 整条语句以 CREATE 开头：分类 dangerous → 必须审批，DROP 不会成为独立语句。
  assert.deepEqual(classes(sql, 'mysql'), ['dangerous'])
  assert.equal(executeDecision(MYSQL, sql)?.kind, 'ask')
})

test('P2-6 复合块内的 CASE / IF … END IF / LOOP / REPEAT / WHILE 与 IF() 函数', () => {
  const cases = [
    'CREATE PROCEDURE p() BEGIN DECLARE x INT; CASE x WHEN 1 THEN SET x = 2; ELSE SET x = 3; END CASE; END',
    'CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW BEGIN IF (1 = 1) THEN SET @a = 1; END IF; END',
    'CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW BEGIN SET @a = IF(1, 2, 3); IF @a > 0 THEN SET @b = 1; END IF; END',
    'CREATE PROCEDURE p() BEGIN lbl: LOOP SET @a = 1; END LOOP lbl; END',
    "CREATE PROCEDURE p() BEGIN REPEAT SET @a = REPEAT('x', 2); UNTIL @a > 0 END REPEAT; END",
    'CREATE FUNCTION f() RETURNS INT BEGIN WHILE (1) DO SET @a = 1; END WHILE; RETURN 1; END',
    'CREATE PROCEDURE p() BEGIN BEGIN SET @a = 1; END; END',
  ]
  for (const sql of cases) {
    const slices = splitStatements(sql, 'mysql')
    assert.equal(slices.length, 1, sql)
    assert.equal(slices[0].keyword, 'CREATE', sql)
  }
})

test('P2-6 字符串里的分号、普通脚本的 BEGIN; …; COMMIT; 都不受影响', () => {
  const quoted = "CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW BEGIN SET @s = 'a;b'; END"
  assert.equal(splitStatements(quoted, 'mysql').length, 1)

  // 事务脚本必须继续按 `;` 切分（不能因为 BEGIN 就被当成程序体）。
  const tx = 'BEGIN; INSERT INTO t VALUES (1); COMMIT;'
  assert.deepEqual(splitStatements(tx, 'mysql').map(item => item.keyword), ['BEGIN', 'INSERT', 'COMMIT'])
  assert.deepEqual(classes(tx, 'mysql'), ['dangerous', 'write', 'dangerous'])
})

test('P2-6 没有 BEGIN 体的触发器照常按 `;` 切分（DROP 仍单独审批）', () => {
  const sql = 'CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1; DROP TABLE victim;'
  assert.deepEqual(splitStatements(sql, 'mysql').map(item => item.keyword), ['CREATE', 'DROP'])
  assert.deepEqual(classes(sql, 'mysql'), ['dangerous', 'dangerous'])
  assert.equal(executeDecision(MYSQL, sql)?.kind, 'ask')

  // 复合块未闭合：整段不切分，仍以 CREATE 开头 → dangerous，DROP 不会独立执行。
  const unclosed = 'CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW BEGIN SET @a = 1; DROP TABLE victim;'
  assert.equal(splitStatements(unclosed, 'mysql').length, 1)
  assert.deepEqual(classes(unclosed, 'mysql'), ['dangerous'])
})

// ---------------------------------------------------------------------------
// 4. P2-15：MySQL 行注释只在 \n 结束
// ---------------------------------------------------------------------------

test('P2-15 MySQL `-- ` / `#` 注释在 \\r 不结束：DROP 留在注释里，不拆出来执行', () => {
  for (const sql of [
    'SELECT 1 -- x\r; DROP TABLE victim;',
    'SELECT 1 # x\r; DROP TABLE victim;',
    'SELECT 1 -- x\r\n; DROP TABLE victim;',
    'SELECT 1 -- x\r\r; DROP TABLE victim;',
  ]) {
    const slices = splitStatements(sql, 'mysql')
    // 以 `\r\n` 为行尾的形态里 `\n` 确实结束注释，服务端也会执行 DROP，必须切出来并审批。
    if (sql.includes('\r\n')) {
      assert.equal(slices.length, 2, sql)
      assert.deepEqual(classes(sql, 'mysql'), ['read', 'dangerous'], sql)
    } else {
      assert.equal(slices.length, 1, sql)
      assert.deepEqual(classes(sql, 'mysql'), ['read'], sql)
    }
  }
  // `\n` 结束注释 → DROP 是独立语句（与 MySQL 服务端一致）。
  const lf = 'SELECT 1 -- x\n; DROP TABLE victim;'
  assert.deepEqual(classes(lf, 'mysql'), ['read', 'dangerous'])
  assert.equal(executeDecision(MYSQL, lf)?.kind, 'ask')
})

test('P2-15 PostgreSQL / SQLite 保持 \\r 结束注释（P0-1 不能被改回去）', () => {
  const sql = 'INSERT INTO t VALUES (1) -- x\r; DROP TABLE victim;'
  for (const dialect of ['postgres', 'sqlite']) {
    assert.equal(splitStatements(sql, dialect).length, 2, dialect)
    assert.deepEqual(classes(sql, dialect), ['write', 'dangerous'], dialect)
  }
  const pgDecision = executeDecision(PG, sql)
  assert.equal(pgDecision?.kind, 'ask')
})

// ---------------------------------------------------------------------------
// 5. P3-5：WITH 主动词统一判定
// ---------------------------------------------------------------------------

test('P3-5 WITH … UPDATE 与 WITH … DELETE 判定一致（SET 不再误报）', () => {
  // 带 WHERE：两者都是 write，不需要审批。
  const withUpdate = 'WITH c AS (SELECT 1) UPDATE t SET a = 1 WHERE id = 1'
  const withDelete = 'WITH c AS (SELECT 1) DELETE FROM t WHERE id = 1'
  assert.equal(classifyStatement(withUpdate, 'postgres'), 'write')
  assert.equal(classifyStatement(withDelete, 'postgres'), 'write')
  assert.equal(executeDecision(PG, withUpdate), undefined)
  assert.equal(executeDecision(PG, withDelete), undefined)

  // 不带 WHERE：两者都是 dangerous，需要审批。
  for (const sql of ['WITH c AS (SELECT 1) UPDATE t SET a = 1', 'WITH c AS (SELECT 1) DELETE FROM t']) {
    assert.equal(classifyStatement(sql, 'postgres'), 'dangerous', sql)
    assert.equal(executeDecision(PG, sql)?.kind, 'ask', sql)
  }
})

test('P3-5 CTE 体与主动词分别分类：体里的整表 DML 仍要审批', () => {
  assert.equal(classifyStatement('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'postgres'), 'dangerous')
  assert.equal(
    classifyStatement('WITH a AS (DELETE FROM t RETURNING *), b AS (DELETE FROM u WHERE id = 1 RETURNING *) SELECT 1', 'postgres'),
    'dangerous',
  )
  assert.equal(classifyStatement('WITH x AS (SELECT 1 WHERE false) DELETE FROM t', 'postgres'), 'dangerous')
  assert.equal(
    classifyStatement('WITH x AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM x', 'postgres'),
    'write',
  )
})

test('P3-5 WITH 主动词其它形态：RECURSIVE / 锁读 / CTAS / INSERT 不变', () => {
  assert.equal(classifyStatement('WITH RECURSIVE c AS (SELECT 1) SELECT * FROM c', 'postgres'), 'read')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE', 'postgres'), 'write')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x FOR NO KEY UPDATE', 'postgres'), 'write')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * INTO new_t FROM x', 'postgres'), 'dangerous')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'postgres'), 'write')
  assert.equal(isSingleReadStatement('WITH RECURSIVE c AS (SELECT 1) SELECT * FROM c', 'postgres'), true)
  // PG 允许括号包住的 SELECT 组，不能把合法的只读 CTE 判成 dangerous。
  assert.equal(classifyStatement('WITH x AS (SELECT 1) (SELECT 2)', 'postgres'), 'read')
  assert.equal(classifyStatement('WITH x AS (SELECT 1) (SELECT 2) UNION (SELECT 3)', 'postgres'), 'read')
  assert.equal(classifyStatement('WITH x AS (DELETE FROM t RETURNING *) (SELECT * FROM x)', 'postgres'), 'dangerous')
  // EXPLAIN 里的 WITH 走同一套判定。
  assert.equal(classifyStatement('EXPLAIN WITH x AS (SELECT 1) SELECT * FROM x', 'postgres'), 'read')
  assert.equal(classifyStatement('EXPLAIN ANALYZE WITH x AS (SELECT 1) SELECT * FROM x', 'postgres'), 'dangerous')
  // 无法解析的 WITH fail-closed。
  assert.equal(classifyStatement('WITH SELECT 1', 'postgres'), 'dangerous')
})

// ---------------------------------------------------------------------------
// 6. P2-8：DDL / COMMIT 审批文案提示「隐式提交 / 不可回滚」
// ---------------------------------------------------------------------------

test('P2-8 审批文案：DDL 与 COMMIT 明确提示隐式提交 / 不可回滚', () => {
  assert.equal(classifyStatement('COMMIT', 'mysql'), 'dangerous')
  const cases = [
    ['mysql', 'DROP TABLE victim'],
    ['mysql', 'CREATE TABLE x (id INT)'],
    ['mysql', 'ALTER TABLE t ADD COLUMN c INT'],
    ['mysql', 'TRUNCATE TABLE t'],
    ['mysql', 'RENAME TABLE a TO b'],
    ['mysql', 'CREATE INDEX i ON t (a)'],
    ['mysql', 'CREATE VIEW v AS SELECT 1'],
    ['mysql', 'INSERT INTO t VALUES (1); COMMIT;'],
    ['postgres', 'DROP TABLE victim'],
    ['postgres', 'COMMIT'],
  ]
  for (const [dialect, sql] of cases) {
    const record = dialect === 'mysql' ? MYSQL : PG
    const decision = executeDecision(record, sql)
    assert.equal(decision?.kind, 'ask', `${dialect}: ${sql}`)
    for (const text of [decision.reason, decision.displayReason.zh, decision.displayReason.en]) {
      assert.match(text, /隐式提交|不可回滚/, `${dialect}: ${sql} → ${text}`)
    }
  }
})

test('P2-8 文案：非 DDL / 非 COMMIT 的危险语句不追加不可回滚提示', () => {
  const decision = executeDecision(MYSQL, 'SET @x = 1')
  assert.equal(decision?.kind, 'ask')
  assert.equal(/不可回滚/.test(decision.reason), false)
})

test('P2-8 文案：原有的不可见字符转义与逐条列出行为不变', () => {
  const sql = 'ALTER TABLE a -- 说明\r; DROP TABLE victim;'
  const decision = executeDecision(PG, sql)
  assert.equal(decision?.kind, 'ask')
  for (const text of [decision.reason, decision.displayReason.zh, decision.displayReason.en]) {
    assert.equal(text.includes('\r'), false, '不能出现裸 \\r')
    assert.equal(text.includes('\n'), false, '不能出现裸换行')
    assert.equal(text.includes('␍'), true, '\\r 必须转成可见的 ␍')
    assert.match(text, /危险语句 2 条/)
    assert.match(text, /\[1\] ALTER/)
    assert.match(text, /\[2\] DROP/)
    assert.match(text, /不可回滚/)
  }
})

// ---------------------------------------------------------------------------
// 7. scanTokens：带括号深度的词序列（分类器 P1-1 的底层能力）
// ---------------------------------------------------------------------------

test('scanTokens 暴露括号深度与原文位置', () => {
  const tokens = scanTokens('UPDATE t SET n = (SELECT 1 FROM o WHERE o.id = t.id) WHERE t.id > 0', 'mysql')
  assert.deepEqual(tokens.map(token => [token.word, token.depth]), [
    ['UPDATE', 0],
    ['T', 0],
    ['SET', 0],
    ['N', 0],
    ['SELECT', 1],
    ['1', 1],
    ['FROM', 1],
    ['O', 1],
    ['WHERE', 1],
    ['O', 1],
    ['ID', 1],
    ['T', 1],
    ['ID', 1],
    ['WHERE', 0],
    ['T', 0],
    ['ID', 0],
    ['0', 0],
  ])
  for (const token of tokens) {
    assert.equal(
      'UPDATE t SET n = (SELECT 1 FROM o WHERE o.id = t.id) WHERE t.id > 0'.slice(token.start, token.end).toUpperCase(),
      token.word,
    )
  }
})
