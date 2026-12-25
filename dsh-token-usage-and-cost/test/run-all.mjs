/**
 * 跑完 test/ 下所有 `*.test.mjs`，按主题顺序执行并汇总结果。
 *
 *   node test/run-all.mjs            # 全部
 *   node test/run-all.mjs store      # 只跑文件名匹配 "store" 的测试
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

// 先纯逻辑，再宿主装配，最后产物与真 React 渲染。
const ORDER = [
  'journal.test.mjs',
  'month.test.mjs',
  'pricing.test.mjs',
  'peak.test.mjs',
  'tap.test.mjs',
  'store.test.mjs',
  'route.test.mjs',
  'usage-client.test.mjs',
  'view.test.mjs',
  'aggregate.test.mjs',
  'minute-ticker.test.mjs',
  'plugin-apply.test.mjs',
  'artifact-client.test.mjs',
  'render.test.mjs',
]

const filters = process.argv.slice(2)
const all = readdirSync(here).filter((name) => name.endsWith('.test.mjs'))
const ordered = [
  ...ORDER.filter((name) => all.includes(name)),
  ...all.filter((name) => !ORDER.includes(name)).sort(),
]
const files = filters.length === 0 ? ordered : ordered.filter((name) => filters.some((filter) => name.includes(filter)))

if (files.length === 0) {
  console.error(filters.length === 0 ? 'test/: 没有找到 *.test.mjs' : `test/: 没有匹配 ${filters.join(', ')} 的测试文件`)
  process.exitCode = 1
} else {
  const failed = []
  for (const file of files) {
    console.log(`\n=== ${file} ===`)
    const result = spawnSync(process.execPath, [join(here, file)], { cwd: here, encoding: 'utf8' })
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    if (result.error) console.error(result.error.message)
    if (result.status !== 0) failed.push(file)
  }

  console.log('')
  if (failed.length === 0) {
    console.log(`全部通过（${files.length} 个测试文件）`)
  } else {
    console.log(`${failed.length}/${files.length} 个测试文件失败：${failed.join(', ')}`)
  }
  process.exitCode = failed.length === 0 ? 0 : 1
}
