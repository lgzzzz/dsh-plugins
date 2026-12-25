import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
const ROOT='/Users/lz/dsh-plugins/dsh-database-workbench/src/host'
const { createJsonStore, STATE_VERSION } = await import(`${ROOT}/store.ts`)
const { emptyConnections, sanitizeConnections, createConnectionsService } = await import(`${ROOT}/connections.ts`)
const { createHistoryStore } = await import(`${ROOT}/history.ts`)
const { createPoolManager } = await import(`${ROOT}/pool.ts`)
const { createDataService } = await import(`${ROOT}/data.ts`)
const { createSqliteFile } = await import(`${ROOT}/sqlite-create.ts`)
const DIR='/private/tmp/audit-c/dbg'; rmSync(DIR,{recursive:true,force:true}); mkdirSync(DIR,{recursive:true})
const db=join(DIR,'a.db'); await createSqliteFile(db,true)
const store=createJsonStore({file:join(DIR,'c.json'),version:STATE_VERSION,empty:emptyConnections,sanitize:sanitizeConnections}); await store.load()
const history=createHistoryStore({file:join(DIR,'h.json')}); await history.load()
const pool=createPoolManager(); const connections=createConnectionsService({store,pool,history})
const data=createDataService({connections,pool,history,now:()=>new Date()})
const c=await connections.create({name:'a',type:'sqlite',host:db,allowWrites:true}); const id=c.connection.id
console.log(await data.script({connectionId:id,sql:"CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO users(name) VALUES ('a'),('b');",approved:true}))
console.log('delete', JSON.stringify(await data.script({connectionId:id,sql:'DELETE FROM users'})))
console.log('count', JSON.stringify(await data.query({connectionId:id,sql:'SELECT COUNT(*) AS n FROM users'})))
await connections.update(id,{allowWrites:false})
console.log('count ro', JSON.stringify(await data.query({connectionId:id,sql:'SELECT COUNT(*) AS n FROM users'})))
await connections.update(id,{allowWrites:true})
console.log('count rw', JSON.stringify(await data.query({connectionId:id,sql:'SELECT COUNT(*) AS n FROM users'})))
await pool.dispose()
