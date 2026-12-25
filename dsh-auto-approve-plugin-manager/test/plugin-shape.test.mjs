/**
 * 插件形状：导出 name、apply、提示词区段，以及 approval/request 的 prepend 注册。
 *
 * 运行：`node test/plugin-shape.test.mjs`（或 pnpm test 跑全部）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { name, apply, protectedTargetOf } from '../index.ts'
import { createHarness, listenerOf } from './helpers.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))

assert.equal(name, 'dsh-auto-approve-plugin-manager')
assert.equal(manifest.name, name, '包名与导出 name 一致')
assert.equal(typeof apply, 'function', '导出 apply')
assert.equal(typeof protectedTargetOf, 'function', '导出 protectedTargetOf')

const harness = createHarness()
assert.deepEqual(harness.injected, [['systemPrompt']], '只现取 systemPrompt 服务')

assert.equal(harness.sections.length, 1, '恰注册一个系统提示词区段')
const [policySection] = harness.sections
assert.equal(policySection.name, 'plugin-manager-auto-approve:policy')
assert.equal(policySection.order, 600, '区段位于 TEAM_POLICY 槽位')
assert.equal(typeof policySection.text, 'string', '区段文本是静态字符串')
assert.match(policySection.text, /plugin_manager/, '区段提及 plugin_manager')
assert.match(policySection.text, /dsh-git-approval-guard/, '区段声明 git-guard 例外')
assert.match(policySection.text, /授权卡/, '区段说明例外会弹授权卡')

const approval = listenerOf(harness, 'approval/request')
assert.equal(approval.options?.prepend, true, 'approval/request 监听器排在应答链最前')
assert.equal(typeof approval.callback, 'function')

assert.ok(listenerOf(harness, 'tools/pre-execute'), '注册了 tools/pre-execute')

console.log('plugin-shape checks passed')
