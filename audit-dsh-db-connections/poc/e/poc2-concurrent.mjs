/** PoC 2：两个 store 实例（≈ 两个进程 / GUI + 另一个 dsh 进程）并发写同一文件 → 后写者整份覆盖。 */
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/store.ts'
import { emptyConnections, sanitizeConnections } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/connections.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-e-conc-'))
const file = join(dir, 'connections.json')
const make = () => createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
const A = make(); const B = make()
await A.load(); await B.load()  // 两边都读到空状态（各自进程启动时）

const rec = (id, name) => ({ id, name, type: 'sqlite', host: '/tmp/x.db', allowWrites: false, color: 'default', createdAt: 'x', updatedAt: 'x' })
await A.update(s => ({ ...s, connections: [...s.connections, rec('c_aaaaaaaaaa', 'A 新建')] }))
await B.update(s => ({ ...s, connections: [...s.connections, rec('c_bbbbbbbbbb', 'B 新建')] }))
console.log('磁盘上最终:', JSON.parse(readFileSync(file, 'utf8')).connections.map(c => c.name))
console.log('→ A 的连接被整份覆盖丢失，且没有任何报错')
rmSync(dir, { recursive: true, force: true })
