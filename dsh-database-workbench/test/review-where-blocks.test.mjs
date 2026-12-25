/**
 * 三方审核 A-2（RT-01 恒真 WHERE）/ B-2（RT-05 复合块层数）的回归用例。
 *
 * 判定口径：
 * - `classifyStatement` 返回 `dangerous` 即等价于「审批上按无范围改写处理」
 *   （`approval.ts` 对 `db_execute` / `db_script` 的 dangerous 语句一律 `ask`）；
 * - 普通约束仍然是 `write`（不误伤，不额外弹审批）；
 * - 复合块切分要么把整段存储程序体保留为一个切片，要么 `failClosed: true`
 *   拒绝切分；两种形态下隐藏的 `DROP TABLE` 都不能成为独立语句。
 *
 * 全部用例只走公开 API（`classifyStatement` / `classifyScript` /
 * `splitStatements` / `isSingleReadStatement`），不依赖驱动与真实数据库。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyScript,
  classifyStatement,
  isSingleReadStatement,
} from '../src/host/sql/safety.ts'
import { splitStatements } from '../src/host/sql/tokenize.ts'

/** 分类序列。 */
function classes(sql, dialect = 'mysql') {
  return classifyScript(sql, dialect).map(item => item.class)
}

// ---------------------------------------------------------------------------
// 1. A-2：恒真 WHERE 的等价表达式必须一律按「无范围」处理
// ---------------------------------------------------------------------------

/**
 * 审核列出的 9 种恒真写法（另含 `NOT FALSE` / 反序 COLLATE 变体）。
 * 这些条件都不含任何列引用，等价于没有 WHERE：服务端会整表改写。
 */
const TAUTOLOGIES = [
  'NOT (1=0)',
  'NOT FALSE',
  'EXISTS (SELECT 1)',
  '(SELECT 1)=1',
  '1=(SELECT 1)',
  '1 IN (1)',
  '1 BETWEEN 0 AND 2',
  '1 XOR 0',
  "'a' LIKE 'a'",
  'BINARY 1=1',
  '1=1 COLLATE utf8mb4_general_ci',
  '1 COLLATE utf8mb4_bin = 1',
]

test('A-2 恒真 WHERE 矩阵：UPDATE / DELETE 都判 dangerous（按无范围处理）', () => {
  for (const condition of TAUTOLOGIES) {
    const update = `UPDATE t SET n = 1 WHERE ${condition}`
    const remove = `DELETE FROM t WHERE ${condition}`
    assert.equal(classifyStatement(update, 'mysql'), 'dangerous', update)
    assert.deepEqual(classes(update), ['dangerous'], update)
    assert.equal(isSingleReadStatement(update, 'mysql'), false, update)
    assert.equal(classifyStatement(remove, 'mysql'), 'dangerous', remove)
    assert.deepEqual(classes(remove), ['dangerous'], remove)
  }
})

test('A-2 恒真条件叠加恒真自比较 / OR 分支，不能把判定拉回「有约束」', () => {
  // 修复前的兜底判据是「整段条件里有没有列引用」：接一个 `id = id` 就能让
  // `WHERE NOT (1=0) AND id = id` 重新算成 write，全表改写不需要审批。
  for (const condition of TAUTOLOGIES) {
    const cases = [
      `UPDATE t SET n = 1 WHERE ${condition} AND id = id`,
      `UPDATE t SET n = 1 WHERE id = id AND ${condition}`,
      `UPDATE t SET n = 1 WHERE (${condition}) AND (id = id)`,
      // OR 里的恒真分支同样必须被识别（`NOT (1=0) OR id = 0` 仍然恒真）。
      `DELETE FROM t WHERE ${condition} OR id = 0`,
      `DELETE FROM t WHERE id = 0 OR ${condition}`,
    ]
    for (const sql of cases) {
      assert.equal(classifyStatement(sql, 'mysql'), 'dangerous', sql)
    }
  }
})

test('A-2 不含列引用的纯常量条件（函数调用 / 无外层引用子查询）也按无范围处理', () => {
  // 这些条件与目标表的任何列无关：要么恒真（整表改写），要么恒假（0 行），
  // 都不构成「范围」，按 fail-closed 一律要求审批。
  for (const condition of [
    'UNIX_TIMESTAMP() > 0',
    'ABS(-1) = 1',
    "LOWER('A') = 'a'",
    'EXISTS (SELECT 1 FROM t2)',
    '1 = (SELECT COUNT(*) FROM t2)',
    'NOT EXISTS (SELECT 1 FROM DUAL)',
  ]) {
    const sql = `UPDATE t SET n = 1 WHERE ${condition}`
    assert.equal(classifyStatement(sql, 'mysql'), 'dangerous', sql)
  }
})

// ---------------------------------------------------------------------------
// 2. A-2 防误伤：真正的列约束必须仍然是 write
// ---------------------------------------------------------------------------

test('A-2 防误伤：普通 WHERE 约束仍是 write，不弹审批', () => {
  for (const sql of [
    'UPDATE t SET n = 1 WHERE id = 1',
    'UPDATE t SET n = 1 WHERE a = b AND c IS NOT NULL',
    'UPDATE t SET n = 1 WHERE created_at > NOW() - INTERVAL 1 DAY',
    "UPDATE t SET n = 1 WHERE name LIKE 'x%'",
    'UPDATE t SET n = 1 WHERE id IN (SELECT id FROM t2)',
    'DELETE FROM t WHERE id IN (SELECT o.tid FROM o WHERE o.qty > 0)',
    'DELETE FROM t WHERE id BETWEEN 1 AND 2',
    'UPDATE t SET n = 1 WHERE LOWER(name) = \'x\'',
    'UPDATE t SET n = 1 WHERE id = 1 AND 1 = 1',
    // 恒假条件命中 0 行，本来就安全，保持 write。
    'DELETE FROM t WHERE 1 = 0',
    'DELETE FROM t WHERE id = 1 OR 1 = 0',
  ]) {
    assert.equal(classifyStatement(sql, 'mysql'), 'write', sql)
    assert.deepEqual(classes(sql), ['write'], sql)
  }
})

test('A-2 防误伤：列比较 / 子查询相关形态在 PostgreSQL / SQLite 下同样不误判', () => {
  for (const dialect of ['postgres', 'sqlite']) {
    assert.equal(classifyStatement('UPDATE t SET n = 1 WHERE id = 1', dialect), 'write', dialect)
    assert.equal(
      classifyStatement('UPDATE t SET n = 1 WHERE created_at > NOW() - INTERVAL \'1 day\'', dialect),
      'write',
      dialect,
    )
    assert.equal(classifyStatement('DELETE FROM t WHERE NOT (1=0)', dialect), 'dangerous', dialect)
    assert.equal(classifyStatement('DELETE FROM t WHERE EXISTS (SELECT 1)', dialect), 'dangerous', dialect)
  }
})

// ---------------------------------------------------------------------------
// 3. B-2：复合块层数——`END;` 后紧跟块开头不能被吞成 `END IF` 的第二词
// ---------------------------------------------------------------------------

/**
 * 隐藏的 `DROP TABLE victim` 不得变成独立语句。
 *
 * 验收口径：`splitStatements` 只返回一个切片（整段保留或整段 fail-closed），
 * 且该切片以 `CREATE` 开头、classification 全为 dangerous。
 */
function assertHiddenDropNotSplit(sql) {
  const slices = splitStatements(sql, 'mysql')
  assert.equal(slices.length, 1, `不得提前切分：${sql}`)
  const [slice] = slices
  assert.equal(slices.some(item => /^\s*DROP\b/i.test(item.text)), false, `隐藏 DROP 成了独立切片：${sql}`)
  assert.equal(slice.keyword, 'CREATE', sql)
  if (slice.failClosed === true) {
    // fail-closed 必须是覆盖全文的整段切片。
    assert.equal(slice.text, sql.trim(), sql)
  } else {
    assert.match(slice.text, /DROP TABLE victim/i, sql)
  }
  assert.deepEqual(classifyScript(sql, 'mysql').map(item => item.class), ['dangerous'], sql)
}

test('B-2 `END;` 后紧跟 IF / BEGIN / WHILE / LOOP / CASE 不提前切分', () => {
  const openers = [
    'IF (1) THEN SET @b = 2; END IF;',
    'IF 1 THEN SET @b = 2; END IF;',
    'BEGIN SET @b = 2; END;',
    'WHILE (1) DO SET @b = 2; END WHILE;',
    'l2: LOOP SET @b = 2; END LOOP;',
    'CASE 1 WHEN 1 THEN SET @b = 2; END CASE;',
  ]
  for (const opener of openers) {
    const sql = `CREATE PROCEDURE p() BEGIN BEGIN SET @a = 1; END; ${opener} DROP TABLE victim; END;`
    assertHiddenDropNotSplit(sql)
  }
})

test('B-2 带标签的 `lbl: IF (1) THEN … END IF` 不漏计一层', () => {
  for (const sql of [
    'CREATE PROCEDURE p() BEGIN lbl: IF (1) THEN SET @a = 1; END IF; DROP TABLE victim; END;',
    'CREATE PROCEDURE p() BEGIN lbl: IF 1 THEN SET @a = 1; END IF lbl; DROP TABLE victim; END;',
    // 标签 + 嵌套块 + 块之后的新语句。
    'CREATE PROCEDURE p() BEGIN lbl: BEGIN SET @a = 1; END; IF (1) THEN SET @b = 2; END IF; DROP TABLE victim; END;',
  ]) {
    assertHiddenDropNotSplit(sql)
  }
})

test('B-2 嵌套 BEGIN / CASE … END / REPEAT / WHILE 的层数都算对', () => {
  for (const sql of [
    'CREATE PROCEDURE p() BEGIN BEGIN BEGIN SET @a = 1; END; END; DROP TABLE victim; END;',
    'CREATE PROCEDURE p() BEGIN CASE 1 WHEN 1 THEN BEGIN SET @a = 1; END; END CASE; DROP TABLE victim; END;',
    'CREATE PROCEDURE p() BEGIN REPEAT SET @a = 1; UNTIL 1 END REPEAT; DROP TABLE victim; END;',
    'CREATE PROCEDURE p() BEGIN WHILE (1) DO SET @a = 1; END WHILE; DROP TABLE victim; END;',
    'CREATE PROCEDURE p() BEGIN IF 1 THEN BEGIN SET @a = 1; END; WHILE 1 DO SET @b = 2; END WHILE; END IF; DROP TABLE victim; END;',
    // ELSEIF / ELSE 分支里的块开头同样处于语句位置。
    'CREATE PROCEDURE p() BEGIN IF 1 THEN SET @a = 1; ELSEIF 2 THEN BEGIN SET @b = 2; END; END IF; DROP TABLE victim; END;',
    // CASE 表达式和 IF() 函数不是块开头，不能把层数算多（算多会 fail-closed，算错会提前切分）。
    "CREATE PROCEDURE p() BEGIN SET @a = IF(1, 2, 3); SET @b = CASE WHEN 1 THEN 2 ELSE 3 END; DROP TABLE victim; END;",
  ]) {
    assertHiddenDropNotSplit(sql)
  }
})

test('B-2 结构无法确认时整段 fail-closed：拒绝按 `;` 切分', () => {
  const uncertain = [
    // 复合块未闭合。
    'CREATE PROCEDURE p() BEGIN SET @a = 1; DROP TABLE victim;',
    // `END WHILE` 关掉的不是 WHILE：层数不可信。
    'CREATE PROCEDURE p() BEGIN IF 1 THEN SET @a = 1; END WHILE; DROP TABLE victim; END;',
  ]
  for (const sql of uncertain) {
    const slices = splitStatements(sql, 'mysql')
    assert.equal(slices.length, 1, sql)
    assert.equal(slices[0].failClosed, true, sql)
    assert.equal(slices[0].text, sql.trim(), sql)
    assert.deepEqual(classes(sql), ['dangerous'], sql)
  }
})

test('B-2 合法复合块不误伤：程序体保持一条，事务脚本照常切分', () => {
  const routines = [
    'CREATE PROCEDURE p() BEGIN DECLARE x INT; SET x = 1; SELECT x; END;',
    'CREATE FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END;',
    'CREATE TRIGGER tg BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END;',
    'CREATE PROCEDURE p() BEGIN BEGIN SET @a = 1; END; BEGIN SET @b = 2; END; END;',
    'CREATE PROCEDURE p() BEGIN lbl: LOOP SET @a = 1; END LOOP lbl; END;',
    "CREATE PROCEDURE p() BEGIN REPEAT SET @a = REPEAT('x', 2); UNTIL @a > 0 END REPEAT; END;",
    'CREATE PROCEDURE p() BEGIN SELECT IF(1, 2, 3); END;',
  ]
  for (const sql of routines) {
    const slices = splitStatements(sql, 'mysql')
    assert.equal(slices.length, 1, sql)
    assert.equal(slices[0].keyword, 'CREATE', sql)
    assert.equal(slices[0].failClosed, undefined, sql)
  }
  // 普通脚本的 BEGIN; …; COMMIT; 不是存储程序体，必须继续按 `;` 切分。
  const tx = 'BEGIN; INSERT INTO t VALUES (1); COMMIT;'
  assert.deepEqual(splitStatements(tx, 'mysql').map(item => item.keyword), ['BEGIN', 'INSERT', 'COMMIT'])
})

test('B-2 程序体结束后的语句仍是独立切片：`; DROP TABLE` 照常单独审批', () => {
  const sql = 'CREATE PROCEDURE p() BEGIN SET @a = 1; END; DROP TABLE victim;'
  const slices = splitStatements(sql, 'mysql')
  assert.deepEqual(slices.map(item => item.keyword), ['CREATE', 'DROP'])
  assert.equal(slices[1].text, 'DROP TABLE victim')
  // 服务端也会把它们当两条语句执行：DROP 必须单独判 dangerous。
  assert.deepEqual(classes(sql), ['dangerous', 'dangerous'])
})
