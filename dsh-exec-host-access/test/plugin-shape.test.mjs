/**
 * 插件形状、显示资源与纯 Host 交付物。
 *
 * 运行：`node test/plugin-shape.test.mjs`（或 pnpm test 跑全部）。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as plugin from '../index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const en = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'))
const zh = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'))

assert.equal(plugin.name, 'dsh-exec-host-access', '导出 name 与包名一致')
assert.equal(manifest.name, plugin.name)
assert.deepEqual(plugin.inject, ['execHostPolicy'], '只硬依赖官方 exec-host-policy 服务')
assert.equal(typeof plugin.apply, 'function', '导出 apply')
assert.equal(typeof plugin.Config, 'function', '导出 schemastery Config schema')

assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'bundle 指向 patch')
assert.match(patch, /id:\s*dsh-exec-host-access\b/, 'patch 行带本插件 id')
assert.match(patch, /name:\s*dsh-exec-host-access\b/, 'patch 行 name 与包名一致')
assert.equal(manifest.engines?.dsh, '>=0.4.1-alpha.1 <0.4.2-0', '声明适用的 dsh 版本（不含下一补丁的预发布）')
assert.ok([...manifest.description].length > 0 && [...manifest.description].length <= 80, '描述不超过 80 字符')
assert.equal(manifest.private, true)

assert.equal(manifest.dsh?.client, undefined, '纯 Host：不声明客户端半部')
assert.equal(manifest.exports?.['./client'], undefined, '纯 Host：没有客户端产物导出')
assert.equal(manifest.exports?.['.']?.default, './index.ts', '入口为 TS 源码')
assert.equal(manifest.exports?.['./icon'], './icon.svg', '导出 icon')
assert.equal(manifest.exports?.['./locale/*.json'], './locale/*.json', '导出 locale')
assert.equal(manifest.exports?.['./package.json'], './package.json', '导出 package.json 供展示元数据兜底')
for (const entry of ['index.ts', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'contract.json']) {
  assert.ok(manifest.files?.includes(entry), `files 应包含 ${entry}`)
}

for (const [locale, name] of [[en, 'en'], [zh, 'zh']]) {
  assert.equal(typeof locale.meta?.title, 'string', `${name}.json 有 meta.title`)
  assert.ok(locale.meta.title.trim().length > 0, `${name}.json 的 meta.title 非空`)
  assert.equal(typeof locale.meta?.description, 'string', `${name}.json 有 meta.description`)
  assert.ok(locale.meta.description.trim().length > 0, `${name}.json 的 meta.description 非空`)
  assert.equal(locale.meta.detail, undefined, `${name}.json 不声明 meta.detail（详情页回退 README）`)
  assert.equal(/[<>]/.test(locale.meta.title + locale.meta.description), false, `${name}.json 的展示文案是纯文本`)
}

const readme = readFileSync(join(root, 'README.md'), 'utf8')
assert.ok(readme.length > 200, 'README 说明使用方式与边界')
for (const needle of [
  'list_host', 'change_host', 'ssh-lgz', '/home/lgz', 'plugin:exec-host-policy/allowed-hosts',
  'danger-full-access', 'tools/pre-execute', 'tools/execute', 'approval/request', 'prepend',
  'sandbox_permissions', 'justification', 'sandboxPolicy', 'remote-command.ts',
  '工作目录', '后台执行', 'fail-closed', 'prefix', 'tools/result',
]) {
  assert.ok(readme.includes(needle), `README 应说明 ${needle}`)
}

const contract = JSON.parse(readFileSync(join(root, 'contract.json'), 'utf8'))
for (const id of [
  'pre-execute-event', 'execute-event', 'ask-decision-shape', 'display-reason-field',
  'sandbox-policy-service', 'register-execution-mode', 'escalation-reason-prefix',
  'full-access-mode-literal', 'bash-escalation-sandbox-permissions', 'bash-escalation-justification',
  'approval-request-event', 'allowed-once-outcome', 'resolve-host-wiring',
  'approval-policy-event', 'approval-override-of', 'approval-request-method',
]) {
  assert.ok(Array.isArray(contract.checks) && contract.checks.some(check => check.id === id), `contract.json 应包含 ${id}`)
}
assert.equal(contract.checks.length, 24, 'contract.json 共 24 条检查')
for (const locale of [en, zh]) {
  assert.match(locale.meta.description, /danger-full-access/, 'locale 描述说明自动提权')
  assert.match(locale.meta.description, /bash/, 'locale 描述说明远程 bash 审批')
}

const iconPath = join(root, 'icon.svg')
assert.ok(existsSync(iconPath), '有 icon.svg')
assert.ok(statSync(iconPath).size <= 256 * 1024, 'icon.svg 不超过 256 KiB')
const icon = readFileSync(iconPath, 'utf8')
assert.match(icon, /<svg[^>]*\bwidth="36"[^>]*\bheight="36"[^>]*\bviewBox="0 0 36 36"/, 'icon 使用 36x36 viewBox')
for (const forbidden of ['<script', '<style', '<image', '<foreignObject', '<text', 'onload=', 'href=']) {
  assert.equal(icon.includes(forbidden), false, `icon 不包含 ${forbidden}`)
}
const gradientIds = [...icon.matchAll(/\bid="([^"]+)"/g)].map(match => match[1])
assert.deepEqual([...new Set(gradientIds)], gradientIds, 'icon 内部 id 不重复')
assert.ok(gradientIds.every(id => id.startsWith('dsh-exec-host-access-')), 'icon 内部 id 带本插件前缀')

console.log('plugin-shape checks passed')
