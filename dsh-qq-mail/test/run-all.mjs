/**
 * 跑完 test/ 下的全部 `*.test.mjs`（含子目录，例如 test/qa/），逐个文件独立进程执行并汇总。
 *
 *   node test/run-all.mjs             # 全部
 *   node test/run-all.mjs qa          # 只跑路径里含 "qa" 的
 *   node test/run-all.mjs host http   # 多个子串取并集
 *
 * 文件定位基于本脚本的 import.meta.url，因此在 dsh-qq-mail 目录或仓库根目录调用都一样。
 */

import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** 递归收集 test/ 下的 `*.test.mjs`，返回相对 test/ 的 posix 路径。 */
function discover(directory) {
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      // 不进入依赖 / 构建产物目录（正常测试目录里不会出现，防御性排除）。
      if (entry.name === 'node_modules' || entry.name === 'fixtures') continue
      found.push(...discover(full))
    } else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      found.push(relative(here, full).split(sep).join('/'))
    }
  }
  return found
}

const filters = process.argv.slice(2)
const all = discover(here).sort((a, b) => a.localeCompare(b, 'en'))
const files = filters.length === 0 ? all : all.filter((name) => filters.some((filter) => name.includes(filter)))

if (files.length === 0) {
  console.error(filters.length === 0 ? 'test/: 没有找到 *.test.mjs' : `test/: 没有匹配 ${filters.join(', ')} 的测试文件`)
  process.exitCode = 1
} else {
  let failed = 0
  const failedFiles = []
  for (const file of files) {
    console.log(`\n▶ ${file}`)
    const result = spawnSync(process.execPath, [join(here, file)], { stdio: 'inherit' })
    if (result.error !== undefined) {
      console.error(`  spawn 失败：${result.error.message}`)
      failed += 1
      failedFiles.push(file)
    } else if (result.status !== 0) {
      failed += 1
      const reason = result.signal !== null ? `signal ${result.signal}` : `exit ${result.status}`
      failedFiles.push(`${file} (${reason})`)
    }
  }
  console.log('')
  if (failed === 0) {
    console.log(`全部 ${files.length} 个测试文件通过`)
  } else {
    console.error(`${failed} / ${files.length} 个测试文件失败：`)
    for (const name of failedFiles) console.error(`  - ${name}`)
    process.exitCode = 1
  }
}
