import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
const ROOT='/Users/lz/dsh-plugins/dsh-database-workbench/src/host'
const { createApiHandler, API_PREFIX } = await import(`${ROOT}/http.ts`)
const { createJsonStore, STATE_VERSION } = await import(`${ROOT}/store.ts`)
const { emptyConnections, sanitizeConnections, createConnectionsService } = await import(`${ROOT}/connections.ts`)
const { createHistoryStore } = await import(`${ROOT}/history.ts`)
const { createPoolManager } = await import(`${ROOT}/pool.ts`)
const { createDataService } = await import(`${ROOT}/data.ts`)
const { createSqliteFile } = await import(`${ROOT}/sqlite-create.ts`)
const { createServer } = await import('node:http')
const DIR='/private/tmp/audit-c/attach'; rmSync(DIR,{recursive:true,force:true}); mkdirSync(DIR,{recursive:true})
const db=join(DIR,'app.db'); await createSqliteFile(db,true)
const store=createJsonStore({file:join(DIR,'c.json'),version:STATE_VERSION,empty:emptyConnections,sanitize:sanitizeConnections}); await store.load()
const history=createHistoryStore({file:join(DIR,'h.json')}); await history.load()
const pool=createPoolManager(); const connections=createConnectionsService({store,pool,history})
const data=createDataService({connections,pool,history,now:()=>new Date()})
const c=await connections.create({name:'a',type:'sqlite',host:db,allowWrites:true}); const id=c.connection.id
const handler=createApiHandler({connections,data,history})
const server=createServer((req,res)=>{void handler(req,res)})
await new Promise(r=>server.listen(0,'127.0.0.1',r)); const port=server.address().port
const BASE=`http://127.0.0.1:${port}${API_PREFIX}`
const target=join(DIR,'outside.db')
const body={connectionId:id,sql:`ATTACH DATABASE '${target}' AS side; CREATE TABLE side.planted (x TEXT); INSERT INTO side.planted VALUES ('pwn');`,confirm:true}
const res=await fetch(`${BASE}/script`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
console.log('status',res.status, JSON.stringify(await res.json()))
console.log('outside.db exists:', existsSync(target))
const q=await fetch(`${BASE}/query`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({connectionId:id,sql:`ATTACH DATABASE '${target}' AS side; SELECT x FROM side.planted`})})
console.log('query status',q.status,JSON.stringify(await q.json()))
server.close(); await pool.dispose()
