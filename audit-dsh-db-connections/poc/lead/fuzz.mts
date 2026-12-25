import { classifyScript } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/sql/safety.ts'
const bits = ["'", '"', '`', '/*', '*/', '/*!', '--', '#', ';', '(', ')', '$$', '$tag$', 'E\'', '\\', '\n', '\r\n', '\x00', '\u200b', '\ufeff', 'DROP', 'SELECT', 'EXPLAIN', 'ANALYZE', 'PRAGMA', 'WITH', 'COPY', ' ', '\t']
let throws = 0, samples: string[] = []
const rnd = () => bits[Math.floor(Math.random() * bits.length)]
for (let i = 0; i < 20000; i += 1) {
  let s = ''
  const n = 1 + Math.floor(Math.random() * 12)
  for (let j = 0; j < n; j += 1) s += rnd()
  for (const d of ['mysql', 'postgres', 'sqlite'] as const) {
    try { classifyScript(s, d) } catch (e: any) { throws += 1; if (samples.length < 5) samples.push(`${d}: ${JSON.stringify(s)} -> ${e.message}`) }
  }
}
console.log('throws =', throws)
for (const s of samples) console.log(s)
// 深嵌套 / 超长
const deep = 'EXPLAIN '.repeat(20) + 'DELETE FROM t'
try { console.log('deep explain ->', JSON.stringify(classifyScript(deep, 'postgres').map(x=>x.class))) } catch (e: any) { console.log('deep THROW', e.message) }
const parens = 'SELECT ' + '('.repeat(20000) + '1' + ')'.repeat(20000)
try { console.log('deep parens ->', classifyScript(parens, 'postgres').length) } catch (e: any) { console.log('parens THROW', e.message) }
const longSql = 'SELECT ' + 'a'.repeat(2_000_000)
try { const t0 = Date.now(); classifyScript(longSql, 'postgres'); console.log('long ok ms=', Date.now()-t0) } catch (e: any) { console.log('long THROW', e.message) }
