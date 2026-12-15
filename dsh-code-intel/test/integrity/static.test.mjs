/**
 * 完整性检查的 node:test 入口（`pnpm --filter dsh-code-intel test:integrity`）。
 *
 * 每条检查对应一个 test；skip/pending/blocked 用 t.skip 标明原因与缺口，
 * 真正破坏契约时以 assertion 失败。当前脚手架阶段：
 *   - 依赖实现的 bundle/风格/路由检查在实现完成后自动启用（现在是 skipped/pending）；
 *   - 环境缺少 rust-analyzer 组件时 env.lsp-binaries 明确 skip 为 BLOCKED。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createChecks, createContext } from './checks.mjs'
import { runCheck } from './lib/report.mjs'

const context = createContext()
const checks = createChecks(context)

for (const check of checks) {
  test(`${check.group}/${check.id} — ${check.title}`, async (t) => {
    const result = await runCheck(check, context)
    if (result.status === 'skip') {
      t.skip(`SKIP: ${result.reason}`)
      return
    }
    if (result.status === 'pending') {
      t.skip(`PENDING: ${result.reason}`)
      return
    }
    if (result.status === 'blocked') {
      t.skip(`BLOCKED: ${result.reason}`)
      return
    }
    if (result.status === 'fail') {
      assert.fail(`${result.detail ?? 'check failed'}${result.stack ? `\n${result.stack}` : ''}`)
    }
    assert.equal(result.status, 'pass')
  })
}
