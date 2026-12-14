/**
 * 跑完 test/ 下所有 `*.test.mjs`,按主题顺序执行并汇总结果。
 *
 *   node test/run-all.mjs                 # 全部
 *   node test/run-all.mjs file-rank       # 只跑文件名匹配 "file-rank" 的测试
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

// 主题顺序;其余文件按名字补在后面。
const ORDER = [
  'plugin-shape.test.mjs',
  'search.test.mjs',
  'file-rank.test.mjs',
  'session-rank.test.mjs',
  'client-merge.test.mjs',
  'client-apply.test.mjs',
  'patch-install.test.mjs',
]

const filters = process.argv.slice(2)
const all = readdirSync(here).filter(name => name.endsWith('.test.mjs'))
const ordered = [
  ...ORDER.filter(name => all.includes(name)),
  ...all.filter(name => !ORDER.includes(name)).sort(),
]
const files = filters.length === 0
  ? ordered
  : ordered.filter(name => filters.some(filter => name.includes(filter)))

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
    if (result.status !== 0) failed.push(file)
  }
  if (failed.length > 0) {
    console.error(`\n失败 ${failed.length} 个: ${failed.join(', ')}`)
    process.exitCode = 1
  } else {
    console.log(`\n全部通过（${files.length} 个测试文件）`)
  }
}
