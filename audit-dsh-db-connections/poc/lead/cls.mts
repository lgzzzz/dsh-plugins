import { classifyScript } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/sql/safety.ts'
const cases: [string, string][] = [
  ['mysql', 'SELECT 1; DROP TABLE t'],
  ['mysql', '/*!50000 DROP TABLE t */'],
  ['mysql', 'select 1 /*! , (drop table t) */'],
  ['mysql', 'UPDATE t SET a=1'],
  ['mysql', 'SELECT * FROM t INTO OUTFILE "/tmp/x"'],
  ['mysql', 'SELECT 1 -- \n; DROP TABLE t'],
  ['postgres', 'WITH x AS (DELETE FROM t RETURNING *) SELECT 1'],
  ['postgres', 'EXPLAIN ANALYZE DELETE FROM t'],
  ['postgres', "SELECT pg_terminate_backend(123)"],
  ['postgres', 'SELECT * FROM t FOR UPDATE'],
  ['sqlite', 'PRAGMA journal_mode'],
  ['sqlite', 'PRAGMA writable_schema'],
  ['mysql', 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN DELETE FROM t; END$$'],
  ['mysql', "SELECT 'a;DROP TABLE t'"],
  ['mysql', 'TRUNCATE TABLE t'],
  ['sqlite', 'ATTACH DATABASE "/tmp/x.db" AS x'],
  ['mysql', 'HANDLER t OPEN'],
  ['postgres', 'COPY (SELECT 1) TO PROGRAM \'rm -rf /tmp/x\'']
]
for (const [d, s] of cases) {
  try { console.log(JSON.stringify(s), '=>', JSON.stringify(classifyScript(s, d as any).map(x => [x.keyword, x.class, x.text.slice(0,60)]))) }
  catch (e: any) { console.log(JSON.stringify(s), '=> THROW', e.message) }
}
