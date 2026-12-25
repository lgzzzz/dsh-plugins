/**
 * 受保护目标判定矩阵：哪些 plugin_manager 参数命中 dsh-git-approval-guard。
 *
 * 判定刻意偏保守——target / approvedBuilds 的子串命中即算受保护，宁可多弹一张卡。
 */
import assert from 'node:assert/strict'
import { protectedTargetOf } from '../index.ts'

const hit = (label, args, expected) => {
  const result = protectedTargetOf(args)
  assert.equal(result, expected, `${label}: 期望命中 ${expected}，实际 ${String(result)}`)
}
const miss = (label, args) => {
  assert.equal(protectedTargetOf(args), undefined, `${label}: 不应命中`)
}

// 命中：各种 target 形态
hit('set_plugin 行 id', { action: 'set_plugin', target: 'dsh-git-approval-guard', enabled: false }, 'dsh-git-approval-guard')
hit('set_bundle 包名', { action: 'set_bundle', target: 'dsh-git-approval-guard', enabled: true }, 'dsh-git-approval-guard')
hit('remove_bundle 包名', { action: 'remove_bundle', target: 'dsh-git-approval-guard' }, 'dsh-git-approval-guard')
hit('install_bundle 本地目录', { action: 'install_bundle', target: '/home/lgzzz/dsh-plugins/dsh-git-approval-guard' }, '/home/lgzzz/dsh-plugins/dsh-git-approval-guard')
hit('install_bundle 版本 spec', { action: 'install_bundle', target: 'dsh-git-approval-guard@2.5.0' }, 'dsh-git-approval-guard@2.5.0')
hit('install_bundle git url', { action: 'install_bundle', target: 'https://example.com/x/dsh-git-approval-guard.git' }, 'https://example.com/x/dsh-git-approval-guard.git')
hit('set_version_exemption', { action: 'set_version_exemption', target: 'dsh-git-approval-guard@0.2.3-alpha.4', runtimeVersion: '0.2.3-alpha.4', enabled: false }, 'dsh-git-approval-guard@0.2.3-alpha.4')
hit('approvedBuilds 命中', { action: 'install_bundle', target: 'some-bundle', approvedBuilds: ['left-pad', 'dsh-git-approval-guard'] }, 'dsh-git-approval-guard')
hit('大小写不敏感', { action: 'set_plugin', target: 'DSH-GIT-APPROVAL-GUARD' }, 'DSH-GIT-APPROVAL-GUARD')

// 不命中：普通插件、list 动作、无参数
miss('普通插件', { action: 'set_plugin', target: 'dsh-proxy-routing', enabled: false })
miss('list_plugins', { action: 'list_plugins' })
miss('list_bundles', { action: 'list_bundles', limit: 10 })
miss('install_bundle 其它包', { action: 'install_bundle', target: 'dsh-auto-something@1.0.0' })
miss('approvedBuilds 不含保护对象', { action: 'install_bundle', target: 'bundle-a', approvedBuilds: ['esbuild'] })
miss('undefined 参数', undefined)
miss('null 参数', null)
miss('字符串参数', 'dsh-git-approval-guard')
miss('target 不是字符串', { action: 'set_plugin', target: 42 })

console.log('protected-target checks passed')
