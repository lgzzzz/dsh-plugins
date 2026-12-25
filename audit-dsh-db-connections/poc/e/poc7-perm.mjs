/** PoC 7：连接文件的实际权限与明文密码；以及留档文件同样带明文。 */
import { mkdtempSync, rmSync, statSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/store.ts'
import { emptyConnections, sanitizeConnections } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/connections.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-e-perm-'))
const file = join(dir, 'connections.json')
const store = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
await store.load()
await store.update(s => ({ ...s, connections: [{ id: 'c_aaaaaaaaaa', name: 'prod', type: 'mysql', host: 'db.example.com', username: 'root', password: 'plaintext-S3CRET', allowWrites: true, color: 'default', createdAt: 'x', updatedAt: 'x' }] }))
const mode = (p) => (statSync(p).mode & 0o777).toString(8)
console.log('目录 mode:', mode(dir), '文件 mode:', mode(file))
const raw = readFileSync(file, 'utf8')
console.log('文件里出现明文密码:', raw.includes('plaintext-S3CRET'))
// 强制损坏触发留档，检查留档文件权限与内容
const { writeFileSync } = await import('node:fs')
/* 不覆盖：用版本不匹配触发留档，保留原内容 */
const broken = createJsonStore({ file, version: STATE_VERSION + 1, empty: emptyConnections, sanitize: sanitizeConnections })
await broken.load()
for (const name of readdirSync(dir).filter(n => n.includes('.corrupt-'))) {
  const p = join(dir, name)
  console.log('留档:', name, 'mode:', mode(p), '含明文密码:', readFileSync(p, 'utf8').includes('plaintext-S3CRET'))
}
rmSync(dir, { recursive: true, force: true })
