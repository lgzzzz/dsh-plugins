import { classifyScript } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/sql/safety.ts'
const cases = [
  ['postgres', 'DELETE FROM t -- x\r; DROP TABLE victim; -- '],
  ['postgres', 'DELETE FROM t -- x\n; DROP TABLE victim; -- '],
  ['postgres', 'DELETE FROM t -- x\r\n; DROP TABLE victim; -- '],
  ['mysql', 'DELETE FROM t -- x\r; DROP TABLE victim; -- '],
  ['sqlite', 'DELETE FROM t -- x\r; DROP TABLE victim; -- '],
  ['postgres', 'SELECT 1 --c\r; DROP TABLE victim'],
  ['postgres', 'SELECT 1 --c\r\n; DROP TABLE victim'],
]
for (const [d, s] of cases) {
  const c = classifyScript(s as any, d as any)
  console.log(d, JSON.stringify(s).padEnd(60), '=>', JSON.stringify(c.map(x => ({ cls: x.class, kw: x.keyword, text: x.text }))))
}
