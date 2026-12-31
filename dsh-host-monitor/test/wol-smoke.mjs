import { writeFile } from 'node:fs/promises'
import { createWakeSender } from '../src/host/wol.js'
const sender = createWakeSender({ broadcastAddress: '192.168.2.255', wolPort: 9, timeoutMs: 3000 })
const startedAt = new Date().toISOString()
try {
  const result = await sender.wake('0C:47:A9:61:03:04')
  const record = { startedAt, finishedAt: new Date().toISOString(), target: 'node1', mac: '0C:47:A9:61:03:04', broadcastAddress: '192.168.2.255', wolPort: 9, ok: true, result, note: 'all 5 hosts were online; single harmless WoL magic packet smoke sent on 192.168.2.0/24' }
  await writeFile(new URL('./wol-smoke-result.json', import.meta.url), JSON.stringify(record, null, 2) + '\n')
  console.log('WOL_SMOKE_OK', JSON.stringify(record))
} catch (error) {
  const record = { startedAt, finishedAt: new Date().toISOString(), target: 'node1', mac: '0C:47:A9:61:03:04', broadcastAddress: '192.168.2.255', wolPort: 9, ok: false, error: error instanceof Error ? error.message : String(error) }
  await writeFile(new URL('./wol-smoke-result.json', import.meta.url), JSON.stringify(record, null, 2) + '\n')
  console.log('WOL_SMOKE_FAILED', JSON.stringify(record))
  process.exitCode = 1
}
