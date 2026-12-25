/** PoC 1：连接配置整份丢失的触发面（版本不匹配 / 单条脏数据静默丢弃 / 无 fsync 的崩溃窗口）。 */
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/store.ts'
import { emptyConnections, sanitizeConnections } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/connections.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-e-store-'))
const file = join(dir, 'connections.json')
const good = {
  version: STATE_VERSION,
  updatedAt: '2026-01-01T00:00:00.000Z',
  connections: [
    { id: 'c_aaaaaaaaaa', name: 'prod', type: 'mysql', host: 'db.example.com', username: 'root', password: 'S3CRET', allowWrites: true, color: 'red', createdAt: 'x', updatedAt: 'x' },
    { id: 'c_bbbbbbbbbb', name: 'local', type: 'postgres', host: 'localhost', database: 'app', allowWrites: false, color: 'default', createdAt: 'x', updatedAt: 'x' },
  ],
}

// A. 版本号不匹配（未来升级/降级、手工改文件）→ 整份留档，内存清空
writeFileSync(file, JSON.stringify(good))
const bumped = createJsonStore({ file, version: STATE_VERSION + 1, empty: emptyConnections, sanitize: sanitizeConnections, onError: m => console.log('[A report]', m) })
const a = await bumped.load()
console.log('A version mismatch -> in-memory connections:', a.connections.length, 'dir:', readdirSync(dir))

// 清空后的一次普通写（比如用户新建一个连接）会生成全新的 connections.json；旧数据只在 .corrupt 文件里
await bumped.update(s => ({ ...s, connections: [] }))

// B. 单条脏数据静默丢弃：不报错、不留档，下一次写盘即永久丢失
const badOne = {
  version: STATE_VERSION,
  updatedAt: '2026-01-01T00:00:00.000Z',
  connections: [good.connections[0], { name: '没有 id 的老记录', type: 'mysql', host: 'x' }, '不是对象', good.connections[1]],
}
let reports = []
writeFileSync(file, JSON.stringify(badOne))
const keep = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections, onError: m => reports.push(m) })
const b = await keep.load()
console.log('B dropped silently -> kept:', b.connections.map(c => c.name), 'reports:', reports)
await keep.update(s => ({ ...s, connections: [...s.connections] }))
const onDisk = JSON.parse(readFileSync(file, 'utf8'))
console.log('B after one write, on-disk names:', onDisk.connections.map(c => c.name), '(脏记录已永久消失)')

// C. 文件被截断/空（无 fsync 的崩溃、编辑器保存一半）
writeFileSync(file, '')
const empty = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections, onError: m => console.log('[C report]', m) })
const c = await empty.load()
console.log('C truncated file -> connections:', c.connections.length, '(留档文件名里才有旧数据)')
console.log('C quarantine file size:', (() => { const f = readdirSync(dir).filter(n => n.includes('.corrupt-')); return f.map(n => `${n}:${readFileSync(join(dir, n), 'utf8').length}B`) })())
rmSync(dir, { recursive: true, force: true })
