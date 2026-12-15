#!/usr/bin/env node
/**
 * 完整性检查 CLI（与 test/integrity/static.test.mjs 共用 checks.mjs）。
 *
 * 用法：
 *   node test/integrity/check.mjs                 # 人类可读报告
 *   node test/integrity/check.mjs --json          # JSON 报告
 *   node test/integrity/check.mjs --group build   # 只跑某组
 *   node test/integrity/check.mjs --id externals  # 只跑 id 含子串的检查
 *   node test/integrity/check.mjs --verbose       # 失败时打印堆栈
 *
 * 退出码：0 = 无 fail（skip/pending/blocked 不算 fail）；1 = 存在 fail。
 */
import { createChecks, createContext } from './checks.mjs'
import { formatLine, runCheck } from './lib/report.mjs'

function parseArgs(argv) {
  const out = { json: false, verbose: false, group: undefined, id: undefined, pluginRoot: undefined, dshRoot: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') out.json = true
    else if (arg === '--verbose') out.verbose = true
    else if (arg.startsWith('--group=')) out.group = arg.slice('--group='.length)
    else if (arg === '--group') out.group = argv[++index]
    else if (arg.startsWith('--id=')) out.id = arg.slice('--id='.length)
    else if (arg === '--id') out.id = argv[++index]
    else if (arg.startsWith('--plugin-root=')) out.pluginRoot = arg.slice('--plugin-root='.length)
    else if (arg === '--plugin-root') out.pluginRoot = argv[++index]
    else if (arg.startsWith('--dsh-root=')) out.dshRoot = arg.slice('--dsh-root='.length)
    else if (arg === '--dsh-root') out.dshRoot = argv[++index]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const context = createContext({ pluginRoot: args.pluginRoot, dshRoot: args.dshRoot })
const checks = createChecks(context).filter(check => {
  if (args.group !== undefined && !check.group.startsWith(args.group)) return false
  if (args.id !== undefined && !check.id.includes(args.id)) return false
  return true
})

const results = []
for (const check of checks) {
  const result = await runCheck(check, context)
  results.push(result)
  if (!args.json) {
    console.log(formatLine(result))
    if (args.verbose && result.status === 'fail' && result.stack !== undefined) {
      console.log(result.stack.split('\n').slice(1, 5).join('\n'))
    }
  }
}

const summary = {
  total: results.length,
  pass: results.filter(result => result.status === 'pass').length,
  fail: results.filter(result => result.status === 'fail').length,
  skip: results.filter(result => result.status === 'skip').length,
  pending: results.filter(result => result.status === 'pending').length,
  blocked: results.filter(result => result.status === 'blocked').length,
}

if (args.json) {
  console.log(JSON.stringify({
    summary,
    pluginRoot: context.pluginRoot,
    dshRoot: context.dshRoot ?? null,
    results: results.map(result => ({
      id: result.id,
      group: result.group,
      title: result.title,
      status: result.status,
      detail: result.detail ?? null,
      reason: result.reason ?? null,
    })),
  }, null, 2))
} else {
  console.log(`\n[integrity] ${summary.pass}/${summary.total} pass，${summary.fail} fail，`
    + `${summary.skip} skip，${summary.pending} pending，${summary.blocked} blocked`)
  if (summary.fail > 0) {
    console.log(`[integrity] 失败项：${results.filter(result => result.status === 'fail').map(result => result.id).join(', ')}`)
  }
  if (summary.blocked > 0) {
    console.log(`[integrity] 阻塞项：${results.filter(result => result.status === 'blocked').map(result => `${result.id}（${result.reason}）`).join('; ')}`)
  }
}
process.exitCode = summary.fail > 0 ? 1 : 0
