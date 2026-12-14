import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(':memory:', { readBigInts: true })
db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
db.exec('INSERT INTO t VALUES (9007199254740993)')
console.log('readBigInts=true:', db.prepare('SELECT id FROM t').all())
const db2 = new DatabaseSync(':memory:')
db2.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
db2.exec('INSERT INTO t VALUES (9007199254740993)')
try { db2.prepare('SELECT id FROM t').all() } catch (e) { console.log('default:', e.message) }
const st = db2.prepare('SELECT id FROM t')
st.setReadBigInts(true)
console.log('setReadBigInts:', st.all())
