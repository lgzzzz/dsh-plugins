// dsh-config-export / dsh-config-import 跨端端到端测试（macOS darwin ↔ Linux）。
// 只在 /tmp 下的临时目录里读写；HOME 指向假用户目录，PATH 指向临时空目录，
// 不触碰真实 ~/.dsh 或宿主 dsh。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, platform as osPlatform } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { validateManifestEntries } from '../.agents/skills/dsh-config-import/scripts/import.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const IMPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-import', 'scripts', 'import.mjs')
const EXPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-export', 'scripts', 'export.mjs')
// POSIX 路径本身就是正斜杠。
const fwd = value => value

// 临时空目录作为 PATH：不硬编码 /usr/bin:/bin，也避免探测到宿主真实 dsh。
const EMPTY_PATH_DIR = mkdtempSync(join(tmpdir(), 'dsh-config-sync-crossplatform-path-'))
const ISOLATED_PATH = [EMPTY_PATH_DIR, join(EMPTY_PATH_DIR, 'bin')].join(delimiter)
process.once('exit', () => {
  try {
    rmSync(EMPTY_PATH_DIR, { recursive: true, force: true })
  } catch {
    // 临时目录清理失败不影响测试结果
  }
})

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-config-sync-crossplatform-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeTextFile(filePath, content, mode = 0o644) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  chmodSync(filePath, mode)
}

function writeJsonFile(filePath, value) {
  writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function readText(filePath) {
  return readFileSync(filePath, 'utf8')
}

function runCli(script, args, { home, env = {}, cwd = ROOT, nodeArgs = [] } = {}) {
  const result = spawnSync(process.execPath, [...nodeArgs, script, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      DSH_HOME: '',
      DSH_CONFIG_SYNC_DIR: '',
      PATH: ISOLATED_PATH,
      ...env,
    },
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

// 用 --import 预载模块覆盖 process.platform，在 Linux 上验证 macOS(darwin) 分支。
function platformPreload(root, platformName) {
  const preload = join(root, `platform-${platformName}.mjs`)
  writeTextFile(preload, `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platformName)} })\n`)
  return pathToFileURL(preload).href
}

function wireProfileDeps(dshHome, profile, names) {
  for (const name of names) {
    mkdirSync(join(dshHome, 'profiles', profile, 'node_modules', ...name.split('/')), { recursive: true })
  }
}

test('darwin 源主机同步目录导入到 Linux 目标：占位符、platform 字段、link 重写、权限收敛与退出码', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dshHome = join(root, 'target', '.dsh')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(join(workspace, 'plugins', 'mac-plugin-dir'), { recursive: true })
  mkdirSync(join(workspace, 'plugins', 'mac-token-dir'), { recursive: true })
  writeJsonFile(join(workspace, 'plugins', 'mac-plugin-dir', 'package.json'), {
    name: 'mac-plugin',
    version: '1.2.3',
  })
  writeJsonFile(join(workspace, 'plugins', 'mac-token-dir', 'package.json'), {
    name: 'mac-token-plugin',
    version: '1.4.0',
  })

  // 目标已有 profile 配置：验证并集保留本机独有依赖与 bundles。
  const oldPkg = {
    name: 'old-profile',
    dependencies: {
      'local-only': '^1.0.0',
      'mac-plugin': 'link:/old/target/mac-plugin',
    },
    dsh: { profile: { bundles: ['local-bundle', 'mac-plugin'] } },
  }
  writeJsonFile(join(dshHome, 'profiles', 'web', 'package.json'), oldPkg)
  wireProfileDeps(dshHome, 'web', [
    'mac-plugin',
    'mac-token-plugin',
    'registry-plugin',
    'local-only',
  ])

  writeTextFile(
    join(sync, 'home', 'AGENTS.md'),
    [
      '# macOS export',
      'Home: {{HOME}}',
      'DshHome: {{DSH_HOME}}',
      'Workspace: {{WORKSPACE}}',
      'Note: /Users/jane doe/notes.txt',
      '',
    ].join('\n'),
    0o666,
  )
  writeTextFile(
    join(sync, 'home', '.env'),
    'HOME={{HOME}}\nMAC_KEY=secret-mac\n',
    0o644,
  )
  writeTextFile(
    join(sync, 'home', '.credentials.yaml'),
    'credentials:\n  literal: {{HOME}}/secret\n',
    0o666,
  )
  writeTextFile(
    join(sync, 'home', 'skills', 'mac-skill', 'SKILL.md'),
    '# macOS skill\nSkill data: {{HOME}}/skills/data\n',
    0o644,
  )
  const packagePkg = {
    name: 'profile-web',
    private: true,
    dependencies: {
      'mac-token-plugin': 'link:{{WORKSPACE}}/plugins/mac-token-dir',
      'mac-plugin': 'link:/Users/jane doe/proj/plugins/mac-plugin-dir',
      'registry-plugin': '^1.4.0',
    },
    dsh: { profile: { bundles: ['mac-token-plugin', 'mac-plugin', 'registry-plugin'] } },
  }
  writeTextFile(
    join(sync, 'home', 'profiles', 'web', 'package.json'),
    `${JSON.stringify(packagePkg, null, 2)}\n`,
    0o644,
  )

  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    createdAt: '2026-01-01T00:00:00.000Z',
    source: {
      hostname: 'MacBook-Pro',
      platform: 'darwin',
      arch: 'arm64',
      release: '24.0.0',
      node: 'v24.0.0',
      home: '/Users/jane doe',
      dshHome: '/Users/jane doe/.dsh',
      workspace: '/Users/jane doe/proj',
      dshVersion: '0.3.0-rc.2',
    },
    tokens: ['HOME', 'DSH_HOME', 'WORKSPACE'],
    profiles: ['web'],
    envKeys: ['HOME', 'MAC_KEY'],
    files: [
      { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: true, mode: 0o666 },
      { path: 'home/.env', from: '.env', tokenized: true, mode: 0o644 },
      { path: 'home/.credentials.yaml', from: '.credentials.yaml', tokenized: false, mode: 0o666 },
      { path: 'home/skills/mac-skill/SKILL.md', from: 'skills/mac-skill/SKILL.md', tokenized: true, mode: 0o644 },
      { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true, mode: 0o644 },
    ],
    localPlugins: [
      { name: 'mac-plugin', version: '1.2.3', workspaceRelative: 'plugins/mac-plugin-dir' },
    ],
    excluded: [],
    foreignPaths: [],
    warnings: [],
  })

  const importArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
  const res = runCli(IMPORT_SCRIPT, [...importArgs, '--json'], { home: fakeHome })
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`)
  const summary = JSON.parse(res.stdout)
  const localPlatform = osPlatform()
  const differs = localPlatform !== 'darwin'
  assert.equal(summary.mode, 'apply')
  assert.deepEqual(summary.platform, {
    source: 'darwin',
    local: localPlatform,
    differs,
  })
  assert.equal(summary.files.total, 5)
  assert.equal(summary.files.create, 4)
  assert.equal(summary.files.overwrite, 1)
  assert.equal(summary.files.same, 0)
  assert.deepEqual(summary.missingLocalPlugins, [])
  assert.deepEqual(summary.installs, [])
  assert.equal(summary.credentialsSynced, true)
  assert.equal(summary.credentialsPresent, true)
  assert.deepEqual(summary.envKeysMissing, [])

  // link 重写：只有源主机绝对路径被改写到本机工作区；占位符展开后的链接不重写。
  assert.equal(summary.rewrites.length, 1)
  assert.deepEqual(summary.rewrites[0], {
    profile: 'web',
    name: 'mac-plugin',
    from: '/Users/jane doe/proj/plugins/mac-plugin-dir',
    to: `link:${fwd(join(workspace, 'plugins', 'mac-plugin-dir'))}`,
  })

  const expectedAgents = [
    '# macOS export',
    `Home: ${fwd(fakeHome)}`,
    `DshHome: ${fwd(dshHome)}`,
    `Workspace: ${fwd(workspace)}`,
    'Note: /Users/jane doe/notes.txt',
    '',
  ].join('\n')
  assert.equal(readText(join(dshHome, 'AGENTS.md')), expectedAgents)
  assert.equal(readText(join(dshHome, '.env')), `HOME=${fwd(fakeHome)}\nMAC_KEY=secret-mac\n`)
  // 凭据按原字节复制，不做占位符展开。
  assert.equal(readText(join(dshHome, '.credentials.yaml')), 'credentials:\n  literal: {{HOME}}/secret\n')
  assert.equal(
    readText(join(dshHome, 'skills', 'mac-skill', 'SKILL.md')),
    `# macOS skill\nSkill data: ${fwd(fakeHome)}/skills/data\n`,
  )

  const targetPkg = JSON.parse(readText(join(dshHome, 'profiles', 'web', 'package.json')))
  assert.equal(
    targetPkg.dependencies['mac-token-plugin'],
    `link:${fwd(join(workspace, 'plugins', 'mac-token-dir'))}`,
  )
  assert.equal(
    targetPkg.dependencies['mac-plugin'],
    `link:${fwd(join(workspace, 'plugins', 'mac-plugin-dir'))}`,
  )
  assert.equal(targetPkg.dependencies['registry-plugin'], '^1.4.0')
  assert.equal(targetPkg.dependencies['local-only'], '^1.0.0')
  assert.deepEqual(targetPkg.dsh.profile.bundles, [
    'mac-token-plugin',
    'mac-plugin',
    'registry-plugin',
    'local-bundle',
  ])

  // POSIX 权限：敏感文件强制 0600；普通文件收敛掉组/其他写位。
  assert.equal(statSync(join(dshHome, '.env')).mode & 0o777, 0o600)
  assert.equal(statSync(join(dshHome, '.credentials.yaml')).mode & 0o777, 0o600)
  assert.equal(statSync(join(dshHome, 'AGENTS.md')).mode & 0o777, 0o644)
  assert.equal(statSync(join(dshHome, 'skills', 'mac-skill', 'SKILL.md')).mode & 0o777, 0o644)
  assert.equal(statSync(join(dshHome, 'profiles', 'web', 'package.json')).mode & 0o777, 0o644)

  // `--check` 文本输出：平台不同/未知时要提示用户确认跨端事项。
  const textRes = runCli(IMPORT_SCRIPT, [...importArgs, '--check'], { home: fakeHome })
  assert.equal(textRes.status, 0, `${textRes.stdout}${textRes.stderr}`)
  assert.ok(textRes.stdout.includes('核对结果'), textRes.stdout)
  if (differs) {
    assert.ok(textRes.stdout.includes('平台不同: 源主机 darwin'), textRes.stdout)
    assert.ok(textRes.stdout.includes(`本机 ${localPlatform}`), textRes.stdout)
    assert.ok(textRes.stdout.includes('占位符展开与写入路径统一使用正斜杠'), textRes.stdout)
    assert.ok(textRes.stdout.includes('需要向用户确认跨端事项'), textRes.stdout)
  } else {
    assert.ok(!textRes.stdout.includes('平台不同'), textRes.stdout)
  }
  assert.ok(!textRes.stdout.includes('源主机平台未知'), textRes.stdout)

  const jsonCheck = runCli(IMPORT_SCRIPT, [...importArgs, '--check', '--json'], { home: fakeHome })
  assert.equal(jsonCheck.status, 0, jsonCheck.stderr)
  const checkSummary = JSON.parse(jsonCheck.stdout)
  assert.equal(checkSummary.mode, 'check')
  assert.deepEqual(checkSummary.platform, summary.platform)
  assert.equal(checkSummary.files.same, 5)
})

test('import --json：平台未知为 source:null/differs:false，linux↔darwin 不同则 differs:true；win32 源被拒绝', t => {
  const local = osPlatform()
  const other = local === 'linux' ? 'darwin' : 'linux'
  const cases = [
    ['missing-source', undefined, { source: null, local, differs: false }],
    ['missing-platform', { hostname: 'unknown' }, { source: null, local, differs: false }],
    ['empty-platform', { platform: '' }, { source: null, local, differs: false }],
    ['same-platform', { platform: local }, { source: local, local, differs: false }],
    ['other-platform', { platform: other }, { source: other, local, differs: true }],
  ]
  for (const [label, source, expectedPlatform] of cases) {
    const root = tempRoot(t)
    const dshHome = join(root, label, '.dsh')
    const workspace = join(root, label, 'workspace')
    const sync = join(root, label, 'sync')
    const fakeHome = join(root, label, 'home')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const manifest = {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [],
      ...(source === undefined ? {} : { source }),
    }
    writeJsonFile(join(sync, 'manifest.json'), manifest)
    const args = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
    const res = runCli(IMPORT_SCRIPT, [...args, '--json'], { home: fakeHome })
    assert.equal(res.status, 0, `${label}: ${res.stdout}${res.stderr}`)
    const summary = JSON.parse(res.stdout)
    assert.deepEqual(summary.platform, expectedPlatform, label)
    if (source === undefined) assert.equal(summary.source, null, label)

    const textRes = runCli(IMPORT_SCRIPT, [...args, '--dry-run'], { home: fakeHome })
    assert.equal(textRes.status, 0, `${label}: ${textRes.stdout}${textRes.stderr}`)
    if (expectedPlatform.source === null) {
      assert.ok(textRes.stdout.includes(`源主机平台未知，本机 ${local}`), textRes.stdout)
      assert.ok(!textRes.stdout.includes('平台不同'), textRes.stdout)
    } else if (expectedPlatform.differs) {
      assert.ok(textRes.stdout.includes(`平台不同: 源主机 ${other}`), textRes.stdout)
      assert.ok(textRes.stdout.includes(`本机 ${local}`), textRes.stdout)
      assert.ok(textRes.stdout.includes('需要向用户确认跨端事项'), textRes.stdout)
      assert.ok(!textRes.stdout.includes('源主机平台未知'), textRes.stdout)
    } else {
      assert.ok(!textRes.stdout.includes('平台不同'), textRes.stdout)
      assert.ok(!textRes.stdout.includes('源主机平台未知'), textRes.stdout)
    }
  }

  // 不支持的源平台（win32 等）在任何写入前退出 1，不创建目标目录。
  for (const unsupported of ['win32', 'freebsd']) {
    const root = tempRoot(t)
    const base = join(root, unsupported)
    const fakeHome = join(base, 'home')
    const workspace = join(base, 'workspace')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeTextFile(join(sync, 'home', 'AGENTS.md'), 'ok\n')
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      source: { platform: unsupported, arch: 'x64' },
      tokens: [],
      profiles: [],
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${unsupported}: ${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: 同步目录的源平台不受支持: ${unsupported}（只支持 linux、darwin）`),
      res.stderr,
    )
    assert.ok(!existsSync(join(base, 'target')), `${unsupported} 不应写目标目录`)
    assert.ok(!existsSync(dshHome), `${unsupported} 不应创建目标 DSH 主目录`)
  }
})

test('export：仅大小写不同的路径写入 macOS 冲突 warning，两个文件都导出', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const dshHome = join(fakeHome, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  const skillsDir = join(dshHome, 'skills')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(skillsDir, { recursive: true })
  // 大小写不敏感的文件系统上无法同时存在两个仅大小写不同的目录：跳过导出部分。
  let createdBoth = true
  try {
    mkdirSync(join(skillsDir, 'Alpha'))
  } catch {
    createdBoth = false
  }
  try {
    mkdirSync(join(skillsDir, 'alpha'))
  } catch {
    createdBoth = false
  }
  const skillEntries = readdirSync(skillsDir)
  if (!createdBoth || skillEntries.length < 2) {
    t.skip('当前文件系统不区分大小写，无法构造仅大小写不同的路径')
    return
  }
  writeTextFile(join(skillsDir, 'Alpha', 'SKILL.md'), `# Alpha\nhome ${fakeHome}/alpha\n`)
  writeTextFile(join(skillsDir, 'alpha', 'SKILL.md'), `# alpha\nhome ${fakeHome}/alpha\n`)

  const exportArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
  const res = runCli(EXPORT_SCRIPT, [...exportArgs, '--json'], { home: fakeHome })
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`)
  const summary = JSON.parse(res.stdout)
  const manifest = JSON.parse(readText(join(sync, 'manifest.json')))
  assert.equal(manifest.source.platform, osPlatform())
  assert.deepEqual(summary.warnings, manifest.warnings)
  const caseWarnings = manifest.warnings.filter(warning => warning.includes('大小写冲突:'))
  assert.ok(caseWarnings.length > 0, JSON.stringify(manifest.warnings))
  assert.ok(
    caseWarnings.every(warning => warning.includes('仅大小写不同') && warning.includes('macOS') && !warning.includes('Windows')),
    JSON.stringify(caseWarnings),
  )
  assert.ok(
    caseWarnings.some(warning => warning.includes('Alpha') && warning.includes('alpha')),
    JSON.stringify(caseWarnings),
  )
  assert.equal(summary.files, 2)
  const exportedFrom = manifest.files.map(file => file.from).sort()
  assert.deepEqual(exportedFrom, ['skills/Alpha/SKILL.md', 'skills/alpha/SKILL.md'])
  assert.ok(existsSync(join(sync, 'home', 'skills', 'Alpha', 'SKILL.md')))
  assert.ok(existsSync(join(sync, 'home', 'skills', 'alpha', 'SKILL.md')))
  assert.ok(readText(join(sync, 'home', 'skills', 'Alpha', 'SKILL.md')).includes('home {{HOME}}/alpha'))

  const textSync = join(root, 'sync-text')
  const textRes = runCli(
    EXPORT_SCRIPT,
    ['--home', dshHome, '--sync', textSync, '--workspace', workspace],
    { home: fakeHome },
  )
  assert.equal(textRes.status, 0, `${textRes.stdout}${textRes.stderr}`)
  assert.ok(textRes.stdout.includes('提示: 大小写冲突:'), textRes.stdout)
})

test('macOS 大小写冲突模拟：darwin 折叠大小写报 case-conflict，darwin 预载导入退出 1 不写目标', t => {
  // 纯函数：darwin 默认大小写不敏感，linux 允许仅大小写不同。
  const caseEntries = [
    { path: 'home/skills/Alpha/SKILL.md' },
    { path: 'home/skills/alpha/SKILL.md' },
  ]
  const darwinConflict = validateManifestEntries(caseEntries, { platform: 'darwin' })
  assert.ok(darwinConflict, 'darwin 上仅大小写不同应判为冲突')
  assert.equal(darwinConflict.kind, 'case-conflict')
  assert.ok(darwinConflict.message.includes('darwin'), darwinConflict.message)
  assert.ok(darwinConflict.message.includes('仅大小写不同'), darwinConflict.message)
  assert.equal(validateManifestEntries(caseEntries, { platform: 'linux' }), null)

  // macOS 模拟：覆盖 process.platform='darwin' 后导入仅大小写不同的 manifest，
  // 写入前退出 1，不创建目标目录。
  const macRoot = tempRoot(t)
  const macFakeHome = join(macRoot, 'home')
  const macWorkspace = join(macRoot, 'workspace')
  const macDshHome = join(macRoot, 'target', '.dsh')
  const macSync = join(macRoot, 'sync')
  mkdirSync(macFakeHome, { recursive: true })
  mkdirSync(macWorkspace, { recursive: true })
  writeTextFile(join(macSync, 'home', 'skills', 'Alpha', 'SKILL.md'), '# Alpha\n')
  writeTextFile(join(macSync, 'home', 'skills', 'alpha', 'SKILL.md'), '# alpha\n')
  writeJsonFile(join(macSync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    source: { platform: 'darwin', arch: 'arm64' },
    tokens: [],
    profiles: [],
    files: [
      { path: 'home/skills/Alpha/SKILL.md', from: 'skills/Alpha/SKILL.md', tokenized: false, mode: 0o644 },
      { path: 'home/skills/alpha/SKILL.md', from: 'skills/alpha/SKILL.md', tokenized: false, mode: 0o644 },
    ],
  })
  const macRes = runCli(
    IMPORT_SCRIPT,
    ['--home', macDshHome, '--sync', macSync, '--workspace', macWorkspace],
    {
      home: macFakeHome,
      nodeArgs: ['--import', platformPreload(macRoot, 'darwin')],
    },
  )
  assert.equal(macRes.status, 1, `${macRes.stdout}${macRes.stderr}`)
  for (const snippet of [
    'home/skills/Alpha/SKILL.md',
    'home/skills/alpha/SKILL.md',
    '仅大小写不同',
    'darwin',
  ]) {
    assert.ok(macRes.stderr.includes(snippet), `${snippet}: ${macRes.stderr}`)
  }
  assert.ok(!/windows/i.test(macRes.stderr), macRes.stderr)
  assert.ok(!existsSync(join(macRoot, 'target')), '大小写冲突不应写出任何目标文件')
  assert.ok(!existsSync(macDshHome))
})

test('非法 manifest 路径（穿越/反斜杠/盘符/空段/NUL/绝对路径）写入前退出 1 且不写目标', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const invalidPaths = [
    ['traversal', 'home/../evil.txt'],
    ['nested-traversal', 'home/a/../../evil.txt'],
    ['backslash', 'home/foo\\bar.md'],
    ['drive', 'home/C:/evil.txt'],
    ['empty-segment', 'home//evil.txt'],
    ['dot-segment', 'home/./evil.txt'],
    ['nul', 'home/evil\u0000x.md'],
    ['absolute', '/etc/passwd'],
    ['not-under-home', 'other/evil.txt'],
  ]
  for (const [label, badPath] of invalidPaths) {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    // 先放一个合法条目和对应文件：若校验不是写入前完成，就会留下部分写入。
    writeTextFile(join(sync, 'home', 'AGENTS.md'), 'ok\n')
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        { path: badPath, from: 'bad', tokenized: false, mode: 0o644 },
      ],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: manifest 里的路径不合法: ${badPath}`),
      `${label}: ${res.stderr}`,
    )
    assert.ok(!/windows/i.test(res.stderr), `${label} 报错不应提 Windows: ${res.stderr}`)
    assert.ok(!existsSync(dshHome), `${label} 不应创建目标 DSH 主目录`)
    // 目标目录整体都不应出现：校验必须在任何写入（含备份目录）之前完成。
    assert.ok(!existsSync(join(base, 'target')), `${label} 不应写出任何目标文件`)
  }
})
