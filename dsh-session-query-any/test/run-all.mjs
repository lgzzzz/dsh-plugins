/**
 * 跑完 test/ 下所有 `*.test.mjs`，按主题顺序执行并汇总结果。
 *
 *   node test/run-all.mjs                 # 全部
 *   node test/run-all.mjs <关键词>        # 只跑文件名匹配的测试
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const ORDER = [['patch.test.mjs', 'install.test.mjs', 'upstream.test.mjs']]

const filters = process.argv.slice(2)
const all = readdirSync(here).filter((name) => name.endsWith('.test.mjs'))
const ordered = [
  ...ORDER.flat().filter((name) => all.includes(name)),
  ...all.filter((name) => !ORDER.flat().includes(name)).sort(),
]
const selected = filters.length === 0
  ? ordered
  : ordered.filter((name) => filters.some((needle) => name.includes(needle)))

let failed = 0
for (const name of selected) {
  process.stdout.write(`\n=== ${name} ===\n`)
  const result = spawnSync(process.execPath, [join(here, name)], { stdio: 'inherit' })
  if (result.status !== 0) failed += 1
}

process.stdout.write(`\n${selected.length - failed}/${selected.length} 个测试文件通过\n`)
process.exit(failed === 0 ? 0 : 1)
