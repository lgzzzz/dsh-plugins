/**
 * PoC 6：客户端主键识别与驱动返回不一致。
 * 复制 DataView.tsx:187-190 的表达式，喂入 MySQL/PG 形状的 describe 结果（见 test/data-fixes.test.mjs:86 与 postgres.ts:179）。
 */
const columnsFromMySQL = [
  { name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 1 },
  { name: 'name', dataType: 'varchar(64)', nullable: true, defaultValue: null, key: null, position: 2 },
]
const columnsFromPostgres = [
  { name: 'tenant', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 1 },
  { name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 2 },
]
const columnsFromSQLite = [
  { name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, key: 'PK', position: 1 },
]
const uiPrimaryKey = structure => (structure.columns ?? []).filter(column => column.key === 'PK').map(column => column.name)
// 服务端 data-sql.ts:421-427 的口径
const serverPrimaryKey = structure => structure.columns
  .filter(column => typeof column.key === 'string' && /^(pri|pk|p)$/i.test(column.key.trim()))
  .map(column => column.name)

for (const [label, structure] of [['MySQL', { columns: columnsFromMySQL }], ['PostgreSQL', { columns: columnsFromPostgres }], ['SQLite', { columns: columnsFromSQLite }]]) {
  console.log(`${label}: UI 认定的主键 = ${JSON.stringify(uiPrimaryKey(structure))} → editable=${uiPrimaryKey(structure).length > 0}；服务端主键 = ${JSON.stringify(serverPrimaryKey(structure))}`)
}
