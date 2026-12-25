/** PoC 5：历史落盘的截断（无标记）与去抖窗口；以及「从历史恢复后执行」的输入是什么。 */
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHistoryStore } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/history.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-e-hist-'))
const file = join(dir, 'history.json')
const store = createHistoryStore({ file })
await store.load()

// 一条超长 INSERT，故意让它被截断在一个字符串字面量中间
const longSql = `INSERT INTO users (name) VALUES ('${'a'.repeat(9000)}');`
await store.add({
  id: 'q_aaaaaaaaaa', connectionId: 'c_aaaaaaaaaa', connectionName: 'prod', database: 'app',
  kind: 'sql', text: longSql, startedAt: new Date().toISOString(), durationMs: 1, rowCount: 1, ok: true,
})
console.log('add 之后立刻读文件（去抖窗口内，模拟进程崩溃）:', (() => {
  try { return readFileSync(file, 'utf8').length + 'B' } catch { return '文件还不存在' }
})())
await new Promise(r => setTimeout(r, 300)) // 等去抖写盘
const onDisk = JSON.parse(readFileSync(file, 'utf8'))
const stored = onDisk.entries[0].text
console.log('落盘长度:', stored.length, '原始长度:', longSql.length)
console.log('落盘尾部:', JSON.stringify(stored.slice(-24)))
console.log('→ 从历史恢复并执行，执行的是被截断的文本，且没有「已截断」标记')
await store.flush()
rmSync(dir, { recursive: true, force: true })
