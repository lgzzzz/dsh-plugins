/** PoC 4：sqlite-create —— 已存在文件不覆盖（预期安全）、权限、任意目录建目录能力。 */
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteFile } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/sqlite-create.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-e-sqlite-'))
// 1. 已存在的文件：不应被覆盖
const existing = join(dir, 'app.db')
writeFileSync(existing, 'IMPORTANT DATA')
console.log('已有文件:', await createSqliteFile(existing, true))
console.log('内容仍是:', readFileSync(existing, 'utf8'))
// 2. 新库权限
const created = join(dir, 'new.db')
console.log('新建:', await createSqliteFile(created, true), 'mode:', (statSync(created).mode & 0o777).toString(8))
// 3. 深层不存在的目录会被一次性创建（目录权限走 umask）
const deep = join(dir, 'a/b/c/d/deep.db')
console.log('深层建库:', await createSqliteFile(deep, true))
console.log('a 目录 mode:', (statSync(join(dir, 'a')).mode & 0o777).toString(8))
// 4. 未进入 forbidden 列表的“敏感”目录：仍然允许（示例：~/Library）
console.log('~/Library 路径判定:', await createSqliteFile(join(process.env.HOME, 'Library/audit-e-should-not-exist/x.db'), true))
rmSync(join(process.env.HOME, 'Library/audit-e-should-not-exist'), { recursive: true, force: true })
// 5. 已存在但被当作目录的路径
mkdirSync(join(dir, 'adir'))
console.log('目标是目录:', await createSqliteFile(join(dir, 'adir'), true))
console.log('confirm=false:', await createSqliteFile(join(dir, 'c2.db'), false))
rmSync(dir, { recursive: true, force: true })
