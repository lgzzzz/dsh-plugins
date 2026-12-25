import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
const ROOT='/Users/lz/dsh-plugins/dsh-database-workbench/src/host'
const { createApiHandler, API_PREFIX } = await import(`${ROOT}/http.ts`)
const { createJsonStore, STATE_VERSION } = await import(`${ROOT}/store.ts`)
const { emptyConnections, sanitizeConnections, createConnectionsService } = await import(`${ROOT}/connections.ts`)
const { createHistoryStore } = await import(`${ROOT}/history.ts`)
const { createPoolManager } = await import(`${ROOT}/pool.ts`)
const { createDataService } = await import(`${ROOT}/data.ts`)
const { createSqliteFile } = await import(`${ROOT}/sqlite-create.ts`)
const DIR='/private/tmp/audit-c/bulk'; rmSync(DIR,{recursive:true,force:true}); mkdirSync(DIR,{recursive:true})
const db=join(DIR,'a.db'); await createSqliteFile(db,true)
const store=createJsonStore({file:join(DIR,'c.json'),version:STATE_VERSION,empty:emptyConnections,sanitize:sanitizeConnections}); await store.load()
const history=createHistoryStore({file:join(DIR,'h.json')}); await history.load()
const pool=createPoolManager(); const connections=createConnectionsService({store,pool,history})
const data=createDataService({connections,pool,history,now:()=>new Date()})
const c=await connections.create({name:'a',type:'sqlite',host:db,allowWrites:true}); const id=c.connection.id
await data.script({connectionId:id,sql:"CREATE TABLE t(id INTEGER PRIMARY KEY, grp TEXT, val INT); INSERT INTO t(grp,val) VALUES ('same',1),('same',2),('same',3),('other',4);",approved:true})
const handler=createApiHandler({connections,data,history}); const server=createServer((q,s)=>{void handler(q,s)})
await new Promise(r=>server.listen(0,'127.0.0.1',r)); const port=server.address().port
const BASE=`http://127.0.0.1:${port}${API_PREFIX}`
async function post(p,b){const r=await fetch(BASE+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});return {s:r.status,j:await r.json()}}
let r=await post('/rows/update',{connectionId:id,table:'t',key:{grp:'same'},changes:{val:99}})
console.log('rows/update by non-unique key:',r.s,JSON.stringify(r.j))
r=await post('/rows/delete',{connectionId:id,table:'t',keys:[{grp:'same'}]})
console.log('rows/delete by non-unique key:',r.s,JSON.stringify(r.j))
const q=await data.query({connectionId:id,sql:'SELECT * FROM t'}); console.log('left:',JSON.stringify(q.result.rows))
server.close(); await pool.dispose()
