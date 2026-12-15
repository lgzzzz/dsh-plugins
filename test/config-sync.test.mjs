// dsh-config-export / dsh-config-import 回归测试。
// 只在 /tmp 下的临时目录里读写；HOME 通过环境变量覆盖 os.homedir()（POSIX），
// DSH 安装根使用临时包根 + --dsh-install，不触碰真实 ~/.dsh 或宿主 dsh。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  findForeignPaths,
  tokenizeText,
} from '../.agents/skills/dsh-config-export/scripts/export.mjs'
import {
  collectInstalls,
  expandText,
  reconcileProfileJson,
} from '../.agents/skills/dsh-config-import/scripts/import.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const EXPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-export', 'scripts', 'export.mjs')
const IMPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-import', 'scripts', 'import.mjs')
const fwd = value => value.split(sep).join('/').split('\\').join('/')

// ---------- 通用辅助 ----------

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-config-sync-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeBytes(filePath, data, mode = 0o644) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, data)
  chmodSync(filePath, mode)
}

function writeTextFile(filePath, content, mode = 0o644) {
  writeBytes(filePath, Buffer.from(content, 'utf8'), mode)
}

function writeJsonFile(filePath, value) {
  writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function readText(filePath) {
  return readFileSync(filePath, 'utf8')
}

function runCli(script, args, { home, env = {}, cwd = ROOT } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      DSH_HOME: '',
      DSH_CONFIG_SYNC_DIR: '',
      PATH: '/usr/bin:/bin',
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

function createDshInstall(installDir, version) {
  const dshPkg = { name: '@deepseek-ai/dsh', version }
  writeJsonFile(join(installDir, 'package.json'), dshPkg)
  writeJsonFile(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), dshPkg)
  writeJsonFile(join(installDir, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'), {
    name: '@deepseek-ai/dsh-tools',
    version,
  })
  return installDir
}

function wireProfileDeps(dshHome, profile, names) {
  for (const name of names) {
    mkdirSync(join(dshHome, 'profiles', profile, 'node_modules', ...name.split('/')), { recursive: true })
  }
}

function createTarget(root, label, { version = '0.3.0-rc.2' } = {}) {
  const base = join(root, label)
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(base, 'workspace')
  const install = createDshInstall(join(base, 'install'), version)
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  return { base, home, dshHome, workspace, install }
}

function localTimestamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

// ---------- 纯函数：tokenizeText / findForeignPaths ----------

test('tokenizeText：Windows 路径、JSON 双反斜杠、正斜杠、大小写与边界', () => {
  const tokens = [
    { token: 'DSH_HOME', path: 'C:/Users/alice/.dsh' },
    { token: 'HOME', path: 'C:/Users/alice' },
  ]
  const win = { windows: true }

  assert.equal(tokenizeText(String.raw`C:\Users\alice\project`, tokens, win), String.raw`{{HOME}}\project`)
  assert.equal(tokenizeText(String.raw`C:\\Users\\alice\\project`, tokens, win), String.raw`{{HOME}}\\project`)
  assert.equal(tokenizeText('C:/Users/alice/project', tokens, win), '{{HOME}}/project')
  assert.equal(
    tokenizeText(String.raw`C:\Users\alice\.dsh\config.yml`, tokens, win),
    String.raw`{{DSH_HOME}}\config.yml`,
  )
  // Windows 默认大小写不敏感；显式关闭后保留原样。
  assert.equal(tokenizeText(String.raw`c:\users\ALICE\project`, tokens, win), String.raw`{{HOME}}\project`)
  assert.equal(
    tokenizeText(String.raw`c:\users\ALICE\project`, tokens, { windows: true, caseInsensitive: false }),
    String.raw`c:\users\ALICE\project`,
  )
  // 边界：名称字符后接、路径字符前接都不能被替换。
  assert.equal(tokenizeText(String.raw`C:\Users\alice2\project`, tokens, win), String.raw`C:\Users\alice2\project`)
  assert.equal(tokenizeText(String.raw`X:\path\C:\Users\alice`, tokens, win), String.raw`X:\path\C:\Users\alice`)
  assert.equal(tokenizeText('X:/path/C:/Users/alice', tokens, win), 'X:/path/C:/Users/alice')

  // POSIX 边界：/backup/home/user、/home/user2、/path/home/user 不得被替换。
  const posixTokens = [{ token: 'HOME', path: '/home/user' }]
  const posix = { windows: false, caseInsensitive: false }
  const posixCases = [
    ['/home/user', '{{HOME}}'],
    ['/home/user/docs', '{{HOME}}/docs'],
    ['/backup/home/user', '/backup/home/user'],
    ['/home/user2', '/home/user2'],
    ['/path/home/user', '/path/home/user'],
    ['/path/home/user/file', '/path/home/user/file'],
    ['/home/user-x', '/home/user-x'],
    ['/home/user_x', '/home/user_x'],
    ['link:/home/user/plugin', 'link:{{HOME}}/plugin'],
    ['"/home/user"', '"{{HOME}}"'],
    ['HOME=/home/user', 'HOME={{HOME}}'],
    ['/HOME/USER', '/HOME/USER'],
  ]
  for (const [input, expected] of posixCases) {
    assert.equal(tokenizeText(input, posixTokens, posix), expected, input)
  }
  assert.equal(tokenizeText('/HOME/USER', posixTokens, { windows: false, caseInsensitive: true }), '{{HOME}}')

  // 更长路径先替换：DSH_HOME 不能被 HOME 抢先吃掉。
  const longTokens = [
    { token: 'DSH_HOME', path: '/home/user/.dsh' },
    { token: 'HOME', path: '/home/user' },
  ]
  assert.equal(tokenizeText('/home/user/.dsh/config.yml', longTokens, posix), '{{DSH_HOME}}/config.yml')
  assert.equal(tokenizeText('/home/user/work', longTokens, posix), '{{HOME}}/work')
})

test('findForeignPaths：忽略常见系统路径，报告私有路径，忽略 URL 与占位符', () => {
  const systemPaths = [
    '/usr/bin/node',
    '/usr/local/bin/dsh',
    '/bin/sh',
    '/sbin/init',
    '/etc/hosts',
    '/lib/x86_64-linux-gnu/libc.so.6',
    '/dev/null',
    '/proc/cpuinfo',
    '/sys/fs/cgroup',
    '/run/user/1000/dsh.sock',
    '/tmp/build/cache',
    '/var/tmp/work',
    '/private/tmp/x',
    '/private/var/folders/ab/cd',
    String.raw`C:\Windows\System32\drivers\x.sys`,
    'C:/Windows/System32/x.dll',
    String.raw`C:\ProgramData\Vendor\state`,
    'C:/ProgramData/Vendor/state',
    String.raw`C:\Program Files\App\bin\x.exe`,
    String.raw`C:\Program Files (x86)\App\bin\x.exe`,
    'C:/Program Files/App/bin/x.exe',
  ]
  for (const systemPath of systemPaths) {
    assert.deepEqual(findForeignPaths(`see ${systemPath} here`), [], `应忽略系统路径: ${systemPath}`)
  }

  assert.deepEqual(findForeignPaths('see /opt/app/config.yml here'), ['/opt/app/config.yml'])
  assert.deepEqual(findForeignPaths('see /home/alice/project here'), ['/home/alice/project'])
  assert.deepEqual(findForeignPaths('see /backup/home/user here'), ['/backup/home/user'])
  assert.deepEqual(findForeignPaths(String.raw`see D:\data\project\file.yml here`), [
    String.raw`D:\data\project\file.yml`,
  ])
  assert.deepEqual(findForeignPaths('see D:/data/project/file.yml here'), ['D:/data/project/file.yml'])
  assert.deepEqual(findForeignPaths('C:/Users/alice/project'), ['C:/Users/alice/project'])
  assert.deepEqual(findForeignPaths('link:C:/Users/alice/project'), ['C:/Users/alice/project'])
  assert.deepEqual(findForeignPaths('链接：/Users/alice/project'), ['/Users/alice/project'])
  assert.deepEqual(
    findForeignPaths(String.raw`see /opt/app/config.yml and D:\data\project\file.yml here`),
    ['/opt/app/config.yml', String.raw`D:\data\project\file.yml`],
  )

  for (const ignored of [
    'https://example.com/a/b',
    'file:///home/user/x',
    '{{HOME}}/projects',
    '//server/share/x',
    '/single',
  ]) {
    assert.deepEqual(findForeignPaths(`see ${ignored} here`), [], `应忽略: ${ignored}`)
  }
})

test('expandText：只展开 manifest.tokens 声明过的占位符，缺失声明记入 unresolved', () => {
  const tokens = new Map([
    ['HOME', '/target/home'],
    ['DSH_HOME', '/target/home/.dsh'],
    ['WORKSPACE', '/target/ws'],
  ])
  const declared = new Set(['DSH_HOME', 'WORKSPACE', 'DSH_INSTALL'])
  const input = [
    'home={{HOME}}',
    'dsh={{DSH_HOME}}',
    'ws={{WORKSPACE}}',
    'install={{DSH_INSTALL}}',
    'unknown={{CUSTOM_TOKEN}}',
    'lower={{home}}',
  ].join('\n')
  const result = expandText(input, tokens, declared)
  assert.equal(
    result.text,
    [
      'home={{HOME}}',
      'dsh=/target/home/.dsh',
      'ws=/target/ws',
      'install={{DSH_INSTALL}}',
      'unknown={{CUSTOM_TOKEN}}',
      'lower={{home}}',
    ].join('\n'),
  )
  assert.deepEqual(result.unresolved, ['DSH_INSTALL'])

  const duplicate = expandText('{{DSH_INSTALL}} {{DSH_INSTALL}}', tokens, declared)
  assert.deepEqual(duplicate.unresolved, ['DSH_INSTALL'])
})

test('reconcileProfileJson：包名≠目录名时优先 workspaceRelative，依赖与 bundles 取并集', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  mkdirSync(join(workspace, 'plugins', 'weird-dir'), { recursive: true })
  // 同名回退目录也存在，用来证明优先使用 workspaceRelative 而不是按包名找目录。
  mkdirSync(join(workspace, 'other-pkg'), { recursive: true })
  mkdirSync(join(workspace, 'real-pkg'), { recursive: true })
  mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
  writeJsonFile(join(home, 'profiles', 'web', 'package.json'), {
    name: 'old-profile',
    dependencies: {
      'local-only': '^1.0.0',
      'real-pkg': 'link:/old/real-pkg',
      'other-pkg': 'link:/old/other-pkg',
    },
    dsh: { profile: { bundles: ['local-bundle', 'real-pkg'] } },
  })

  const incoming = {
    name: 'new-profile',
    dependencies: {
      'other-pkg': 'link:/gone/other-pkg',
      'real-pkg': 'link:/gone/real-pkg',
      'no-such': 'link:/gone/no-such',
    },
    dsh: { profile: { bundles: ['sync-bundle', 'real-pkg'] } },
  }
  const manifest = {
    localPlugins: [
      { name: 'other-pkg', version: '2.0.0', workspaceRelative: 'plugins/weird-dir' },
      { name: 'real-pkg', version: '1.0.0' },
      { name: 'no-such', version: '0.1.0' },
    ],
  }
  const result = reconcileProfileJson('web', `${JSON.stringify(incoming, null, 2)}\n`, {
    home,
    workspace,
    manifest,
  })

  assert.equal(
    result.pkg.dependencies['other-pkg'],
    `link:${fwd(join(workspace, 'plugins', 'weird-dir'))}`,
  )
  assert.equal(result.pkg.dependencies['real-pkg'], `link:${fwd(join(workspace, 'real-pkg'))}`)
  assert.equal(result.pkg.dependencies['no-such'], 'link:/gone/no-such')
  assert.equal(result.pkg.dependencies['local-only'], '^1.0.0')
  assert.deepEqual(result.pkg.dsh.profile.bundles, ['sync-bundle', 'real-pkg', 'local-bundle'])
  assert.equal(result.rewrites.length, 2)
  const rewriteByName = Object.fromEntries(result.rewrites.map(item => [item.name, item]))
  assert.equal(rewriteByName['other-pkg'].to, `link:${fwd(join(workspace, 'plugins', 'weird-dir'))}`)
  assert.equal(rewriteByName['real-pkg'].to, `link:${fwd(join(workspace, 'real-pkg'))}`)
  assert.equal(result.missing.length, 1)
  assert.equal(result.missing[0].name, 'no-such')
  assert.equal(result.missing[0].version, '0.1.0')
  assert.equal(result.missing[0].spec, 'no-such@0.1.0')
  assert.equal(result.missing[0].target, '/gone/no-such')
  assert.equal(result.missing[0].reason, '本地目录不存在')
  assert.deepEqual(JSON.parse(result.text), result.pkg)
})

test('collectInstalls：区分 not-installed / not-linked / broken-link / dsh-install-mismatch', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  const existing = join(root, 'existing-plugin')
  mkdirSync(existing, { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', 'wired-link'), { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', '@scope', 'wired-scoped'), { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', 'installed-reg'), { recursive: true })

  const pkg = {
    dependencies: {
      'wired-link': `link:${existing}`,
      'unwired-link': `link:${existing}`,
      'broken-link': `link:${join(root, 'missing', 'plugin')}`,
      'dsh-broken': `link:${join(root, 'dsh-root', 'node_modules', '@deepseek-ai', 'dsh', 'lib')}`,
      '@scope/wired-scoped': `link:${existing}`,
      'installed-reg': '^1.0.0',
      'missing-reg': '^2.0.0',
    },
    dsh: { profile: { bundles: ['host-bundle'] } },
  }
  const installs = collectInstalls('web', pkg, home)
  const byName = Object.fromEntries(installs.map(item => [item.name, item]))
  assert.deepEqual(Object.keys(byName).sort(), ['broken-link', 'dsh-broken', 'missing-reg', 'unwired-link'])
  assert.equal(byName['unwired-link'].reason, 'not-linked')
  assert.equal(byName['broken-link'].reason, 'broken-link')
  assert.equal(byName['dsh-broken'].reason, 'dsh-install-mismatch')
  assert.equal(byName['missing-reg'].reason, 'not-installed')
  assert.equal(byName['missing-reg'].spec, 'missing-reg@^2.0.0')
  assert.ok(!('@scope/wired-scoped' in byName))
  assert.ok(!('wired-link' in byName))
  assert.ok(!('installed-reg' in byName))
  assert.ok(!('host-bundle' in byName))
})

// ---------- CLI 参数、帮助 ----------

test('CLI 参数校验：--help/-h 退出 0；未知参数、缺值、布尔带值退出 1 且不写文件', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })

  for (const script of [EXPORT_SCRIPT, IMPORT_SCRIPT]) {
    for (const flag of ['--help', '-h']) {
      const res = runCli(script, [flag], { home })
      assert.equal(res.status, 0, `${script} ${flag}: ${res.stderr}`)
      assert.ok(res.stdout.includes('用法:'), res.stdout)
    }
  }

  const exportInvalid = [
    { args: ['--bogus'], message: '不认识的选项: --bogus' },
    { args: ['--bogus=1'], message: '不认识的选项: --bogus' },
    { args: ['extra'], message: '不认识的参数: extra' },
    { args: ['--home'], message: '--home 缺少取值' },
    { args: ['--home', '--dry-run'], message: '--home 缺少取值' },
    { args: ['--home='], message: '--home 缺少取值' },
    { args: ['--sync='], message: '--sync 缺少取值' },
    { args: ['--profiles='], message: '--profiles 缺少取值' },
    { args: ['--include-env=1'], message: '--include-env 不接受取值' },
    { args: ['--include-credentials=true'], message: '--include-credentials 不接受取值' },
    { args: ['--dry-run=1'], message: '--dry-run 不接受取值' },
    { args: ['--json=1'], message: '--json 不接受取值' },
  ]
  for (const { args, message } of exportInvalid) {
    const sync = join(root, 'invalid-export-sync')
    const res = runCli(EXPORT_SCRIPT, [...args, '--sync', sync], { home })
    assert.equal(res.status, 1, `export ${args.join(' ')}: ${res.stdout}${res.stderr}`)
    assert.ok(res.stderr.includes(message), `export ${args.join(' ')}: ${res.stderr}`)
    assert.ok(!existsSync(sync), `export ${args.join(' ')} 不应写同步目录`)
  }

  const importInvalid = [
    { args: ['--bogus'], message: '不认识的选项: --bogus' },
    { args: ['--bogus=1'], message: '不认识的选项: --bogus' },
    { args: ['extra'], message: '不认识的参数: extra' },
    { args: ['--home'], message: '--home 缺少取值' },
    { args: ['--home', '--dry-run'], message: '--home 缺少取值' },
    { args: ['--home='], message: '--home 缺少取值' },
    { args: ['--dsh-install'], message: '--dsh-install 缺少取值' },
    { args: ['--check=1'], message: '--check 不接受取值' },
    { args: ['--dry-run=1'], message: '--dry-run 不接受取值' },
    { args: ['--json=1'], message: '--json 不接受取值' },
  ]
  for (const { args, message } of importInvalid) {
    const targetHome = join(root, 'invalid-import-home')
    const res = runCli(
      IMPORT_SCRIPT,
      [...args, '--home', targetHome, '--sync', join(root, 'missing-sync')],
      { home },
    )
    assert.equal(res.status, 1, `import ${args.join(' ')}: ${res.stdout}${res.stderr}`)
    assert.ok(res.stderr.includes(message), `import ${args.join(' ')}: ${res.stderr}`)
    assert.ok(!existsSync(targetHome), `import ${args.join(' ')} 不应写目标目录`)
  }
})

// ---------- 主流程：POSIX 跨主机往返 ----------

function createRichSourceFixture(t) {
  const root = tempRoot(t)
  const base = join(root, 'source')
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(base, 'workspace')
  const install = join(base, 'install')
  const sync = join(base, 'sync')
  const version = '0.3.0-rc.2'
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  createDshInstall(install, version)
  writeJsonFile(join(workspace, 'plugins', 'local-plugin-dir', 'package.json'), {
    name: 'local-plugin',
    version: '1.2.3',
  })

  const agents = [
    '# Test instructions',
    '',
    `Home: ${home}`,
    `DSH home: ${dshHome}`,
    `Workspace: ${workspace}`,
    `Install: ${install}/node_modules/@deepseek-ai/dsh`,
    '',
    'Boundary examples:',
    `- keep /backup${home}`,
    `- keep ${home}2`,
    `- keep /path${home}`,
    `- keep /backup${dshHome}`,
    `- keep ${dshHome}2`,
    `- keep /path${dshHome}`,
    '',
    'Unknown templates: {{CUSTOM_TOKEN}} {{lower_case}} {{USER_CUSTOM}}',
    '',
  ].join('\n')
  writeTextFile(join(dshHome, 'AGENTS.md'), agents)

  const homePatch = [
    `# home patch for ${home}`,
    '- id: home-example',
    '  config:',
    `    workspace: ${workspace}`,
    `    dshHome: ${dshHome}`,
    `    install: ${install}/node_modules/@deepseek-ai/dsh`,
    '',
  ].join('\n')
  writeTextFile(join(dshHome, 'cordis.patch.yml'), homePatch)

  const skill = [
    '# My skill',
    '',
    `Skill data: ${home}/skill-data`,
    'Template: {{USER_CHOICE}}',
    '',
  ].join('\n')
  writeTextFile(join(dshHome, 'skills', 'my-skill', 'SKILL.md'), skill)

  const nestedRef = [
    '# Nested reference',
    '',
    `Workspace file: ${workspace}/plugins/local-plugin-dir/README.md`,
    `Home file: ${home}/notes.md`,
    `Install file: ${install}/node_modules/@deepseek-ai/dsh-tools`,
    'Keep template: {{KEEP_ME}}',
    '',
  ].join('\n')
  writeTextFile(join(dshHome, 'skills', 'my-skill', 'references', 'nested', 'ref.md'), nestedRef)

  const script = `#!/bin/sh\necho ${workspace}/run\n`
  writeTextFile(join(dshHome, 'skills', 'my-skill', 'scripts', 'run.sh'), script, 0o755)

  const binary = Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0xff]), Buffer.from(` ${home}/binary\n`)])
  writeBytes(join(dshHome, 'skills', 'my-skill', 'logo.bin'), binary, 0o644)

  // 以下应当被导出逻辑跳过。
  writeTextFile(join(dshHome, 'skills', '.system', 'hidden.md'), `hidden ${home}\n`)
  writeTextFile(join(dshHome, 'skills', 'my-skill', 'node_modules', 'pkg', 'index.js'), `skip ${home}\n`)

  const profilePkg = {
    name: 'dsh-profile-web',
    private: true,
    dsh: { profile: { bundles: ['local-plugin', 'registry-plugin'] } },
    dependencies: {
      '@deepseek-ai/dsh-tools': `link:${install}/node_modules/@deepseek-ai/dsh-tools`,
      'local-plugin': `link:${workspace}/plugins/local-plugin-dir`,
      'registry-plugin': '^1.4.0',
    },
  }
  writeJsonFile(join(dshHome, 'profiles', 'web', 'package.json'), profilePkg)

  const profilePatch = [
    `# profile patch using ${install}/node_modules/@deepseek-ai/dsh/lib`,
    '- id: local-plugin',
    '  name: local-plugin',
    '  config:',
    `    workspace: ${workspace}`,
    `    sources: ${home}/sources`,
    '',
  ].join('\n')
  writeTextFile(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), profilePatch)
  writeTextFile(join(dshHome, 'profiles', 'web', 'cordis.yml'), `# source home ${dshHome}\nplugins: []\n`)
  writeTextFile(join(dshHome, 'profiles', 'web', 'pnpm-workspace.yaml'), `# workspace ${workspace}\npackages: []\n`)

  const envText = [
    `HOME_PATH=${home}`,
    `OPENCODE_GO_API_KEY=secret-${home}`,
    'DSH_TEST_KEY=value',
    '',
  ].join('\n')
  writeTextFile(join(dshHome, '.env'), envText)

  const credentialsText = [
    'credentials:',
    '  cookie:',
    '    secret: super-secret-value',
    `  literal: ${home}/cred/{{HOME}}/{{USER_TOKEN}}`,
    '',
  ].join('\n')
  writeTextFile(join(dshHome, '.credentials.yaml'), credentialsText, 0o600)

  return {
    root,
    base,
    home,
    dshHome,
    workspace,
    install,
    sync,
    version,
    agents,
    homePatch,
    skill,
    nestedRef,
    script,
    binary,
    profilePkg,
    profilePatch,
    envText,
    credentialsText,
    envKeys: ['HOME_PATH', 'OPENCODE_GO_API_KEY', 'DSH_TEST_KEY'],
  }
}

test('POSIX 往返：不同 HOME/DSH_HOME/WORKSPACE/DSH_INSTALL、占位符边界、未知 token、技能与 home patch', t => {
  const src = createRichSourceFixture(t)
  const exportRes = runCli(
    EXPORT_SCRIPT,
    [
      '--home', src.dshHome,
      '--sync', src.sync,
      '--workspace', src.workspace,
      '--json',
    ],
    { home: src.home },
  )
  assert.equal(exportRes.status, 0, exportRes.stderr)
  const exportSummary = JSON.parse(exportRes.stdout)
  assert.equal(exportSummary.dryRun, false)
  assert.equal(exportSummary.files, 10)

  const manifest = JSON.parse(readText(join(src.sync, 'manifest.json')))
  assert.equal(manifest.format, 2)
  assert.equal(manifest.tool, 'dsh-config-sync')
  assert.deepEqual(manifest.profiles, ['web'])
  assert.equal(manifest.source.home, fwd(src.home))
  assert.equal(manifest.source.dshHome, fwd(src.dshHome))
  assert.equal(manifest.source.workspace, fwd(src.workspace))
  assert.equal(manifest.source.dshInstall, fwd(src.install))
  assert.equal(manifest.source.dshVersion, src.version)
  assert.equal(manifest.warnings.length, 0)

  // token 表按路径长度降序。
  const expectedTokens = [
    ['DSH_HOME', src.dshHome],
    ['WORKSPACE', src.workspace],
    ['DSH_INSTALL', src.install],
    ['HOME', src.home],
  ]
    .filter(([, path]) => path.length > 1)
    .filter((item, index, list) => list.findIndex(other => other[1] === item[1]) === index)
    .sort((left, right) => right[1].length - left[1].length)
    .map(([token]) => token)
  assert.deepEqual(manifest.tokens, expectedTokens)
  assert.equal(manifest.tokens.length, 4)
  assert.ok(!manifest.tokens.includes('DSH_INSTALL') === false)

  const files = new Map(manifest.files.map(file => [file.from, file]))
  assert.deepEqual([...files.keys()].sort(), [
    'AGENTS.md',
    'cordis.patch.yml',
    'profiles/web/cordis.patch.yml',
    'profiles/web/cordis.yml',
    'profiles/web/package.json',
    'profiles/web/pnpm-workspace.yaml',
    'skills/my-skill/SKILL.md',
    'skills/my-skill/logo.bin',
    'skills/my-skill/references/nested/ref.md',
    'skills/my-skill/scripts/run.sh',
  ])
  for (const from of files.keys()) {
    const record = files.get(from)
    assert.equal(record.path, `home/${from}`)
    assert.equal(record.tokenized, from !== 'skills/my-skill/logo.bin', from)
    assert.match(record.sha256, /^[0-9a-f]{64}$/u)
  }
  assert.equal(files.get('skills/my-skill/scripts/run.sh').mode & 0o777, 0o755)

  // localPlugins 记录包名、版本、源路径与仓库相对路径。
  const localByName = Object.fromEntries(manifest.localPlugins.map(item => [item.name, item]))
  assert.deepEqual(Object.keys(localByName).sort(), ['@deepseek-ai/dsh-tools', 'local-plugin'])
  assert.equal(localByName['local-plugin'].version, '1.2.3')
  assert.equal(localByName['local-plugin'].path, fwd(join(src.workspace, 'plugins', 'local-plugin-dir')))
  assert.equal(localByName['local-plugin'].workspaceRelative, 'plugins/local-plugin-dir')
  assert.equal(localByName['@deepseek-ai/dsh-tools'].workspaceRelative, undefined)

  // 默认不导出 .env 与 .credentials.yaml，只记录键名与排除原因。
  assert.deepEqual(manifest.envKeys, src.envKeys)
  assert.ok(manifest.excluded.some(item => item.path === '.credentials.yaml' && typeof item.reason === 'string'))
  assert.ok(manifest.excluded.some(item => item.path === '.env' && typeof item.reason === 'string'))
  assert.ok(!files.has('.credentials.yaml'))
  assert.ok(!files.has('.env'))
  assert.ok(!existsSync(join(src.sync, 'home', '.credentials.yaml')))
  assert.ok(!existsSync(join(src.sync, 'home', '.env')))
  const manifestText = JSON.stringify(manifest)
  assert.ok(!manifestText.includes('super-secret-value'))
  assert.ok(!manifestText.includes(`secret-${src.home}`))

  // 仍指向源主机、又不在已知 token 里的路径会被报告；已知源路径不应残留。
  assert.ok(manifest.foreignPaths.includes(`/backup${fwd(src.home)}`))
  for (const known of [src.home, src.dshHome, src.workspace, src.install]) {
    assert.ok(!manifest.foreignPaths.includes(fwd(known)), `不应把已占位符化的路径报为 foreign: ${known}`)
  }

  const readSync = rel => readText(join(src.sync, 'home', ...rel.split('/')))

  const syncAgents = readSync('AGENTS.md')
  for (const line of [
    'Home: {{HOME}}',
    'DSH home: {{DSH_HOME}}',
    'Workspace: {{WORKSPACE}}',
    'Install: {{DSH_INSTALL}}/node_modules/@deepseek-ai/dsh',
    `/backup${src.home}`,
    `${src.home}2`,
    `/path${src.home}`,
    `/backup${src.dshHome}`,
    // DSH_HOME 后接名称字符时不能当作 DSH_HOME；它仍是 HOME 下的目录，所以只展开 HOME 前缀。
    '{{HOME}}/.dsh2',
    `/path${src.dshHome}`,
    '{{CUSTOM_TOKEN}}',
    '{{lower_case}}',
    '{{USER_CUSTOM}}',
  ]) {
    assert.ok(syncAgents.includes(line), `AGENTS 缺少: ${line}`)
  }
  assert.ok(!syncAgents.includes(fwd(src.home) + '/skill-data'))
  assert.ok(syncAgents.includes(`DSH home: {{DSH_HOME}}`))

  const syncHomePatch = readSync('cordis.patch.yml')
  for (const snippet of [
    '# home patch for {{HOME}}',
    'workspace: {{WORKSPACE}}',
    'dshHome: {{DSH_HOME}}',
    'install: {{DSH_INSTALL}}/node_modules/@deepseek-ai/dsh',
  ]) {
    assert.ok(syncHomePatch.includes(snippet), `home cordis.patch.yml 缺少: ${snippet}`)
  }
  assert.ok(readSync('skills/my-skill/SKILL.md').includes('Skill data: {{HOME}}/skill-data'))
  assert.ok(readSync('skills/my-skill/SKILL.md').includes('{{USER_CHOICE}}'))
  const syncRef = readSync('skills/my-skill/references/nested/ref.md')
  for (const snippet of [
    '{{WORKSPACE}}/plugins/local-plugin-dir/README.md',
    '{{HOME}}/notes.md',
    '{{DSH_INSTALL}}/node_modules/@deepseek-ai/dsh-tools',
    '{{KEEP_ME}}',
  ]) {
    assert.ok(syncRef.includes(snippet), `nested ref 缺少: ${snippet}`)
  }
  assert.equal(readSync('skills/my-skill/scripts/run.sh'), '#!/bin/sh\necho {{WORKSPACE}}/run\n')
  assert.deepEqual(readFileSync(join(src.sync, 'home', 'skills', 'my-skill', 'logo.bin')), src.binary)
  assert.ok(!existsSync(join(src.sync, 'home', 'skills', '.system')))
  assert.ok(!existsSync(join(src.sync, 'home', 'skills', 'my-skill', 'node_modules')))

  const syncPkg = JSON.parse(readSync('profiles/web/package.json'))
  assert.equal(
    syncPkg.dependencies['@deepseek-ai/dsh-tools'],
    'link:{{DSH_INSTALL}}/node_modules/@deepseek-ai/dsh-tools',
  )
  assert.equal(syncPkg.dependencies['local-plugin'], 'link:{{WORKSPACE}}/plugins/local-plugin-dir')
  assert.equal(syncPkg.dependencies['registry-plugin'], '^1.4.0')
  assert.ok(readSync('profiles/web/cordis.patch.yml').includes('{{DSH_INSTALL}}/node_modules/@deepseek-ai/dsh/lib'))
  assert.ok(readSync('profiles/web/cordis.patch.yml').includes('workspace: {{WORKSPACE}}'))
  assert.ok(readSync('profiles/web/cordis.patch.yml').includes('sources: {{HOME}}/sources'))
  assert.ok(readSync('profiles/web/cordis.yml').includes('# source home {{DSH_HOME}}'))
  assert.ok(readSync('profiles/web/pnpm-workspace.yaml').includes('# workspace {{WORKSPACE}}'))

  // ---- 导入到另一套 POSIX 路径 ----
  const target = createTarget(src.root, 'target')
  mkdirSync(join(target.workspace, 'plugins', 'local-plugin-dir'), { recursive: true })
  writeJsonFile(join(target.workspace, 'plugins', 'local-plugin-dir', 'package.json'), {
    name: 'local-plugin',
    version: '1.2.3',
  })
  wireProfileDeps(target.dshHome, 'web', ['@deepseek-ai/dsh-tools', 'local-plugin', 'registry-plugin'])
  const importArgs = [
    '--home', target.dshHome,
    '--sync', src.sync,
    '--workspace', target.workspace,
    '--dsh-install', target.install,
  ]

  const importRes = runCli(IMPORT_SCRIPT, [...importArgs, '--json'], { home: target.home })
  assert.equal(importRes.status, 0, importRes.stderr)
  const summary = JSON.parse(importRes.stdout)
  assert.equal(summary.mode, 'apply')
  assert.equal(summary.files.total, manifest.files.length)
  assert.equal(summary.files.create, manifest.files.length)
  assert.equal(summary.files.overwrite, 0)
  assert.equal(summary.files.same, 0)
  assert.equal(summary.files.skipped, 0)
  assert.equal(summary.createdFiles, manifest.files.length)
  assert.equal(summary.backedUp, 0)
  assert.deepEqual(summary.rewrites, [])
  assert.deepEqual(summary.missingLocalPlugins, [])
  assert.deepEqual(summary.installs, [])
  assert.deepEqual(summary.envKeysMissing, src.envKeys)
  assert.equal(summary.credentialsSynced, false)
  assert.equal(summary.credentialsPresent, false)
  assert.equal(summary.versionMismatch, false)
  assert.deepEqual(summary.dshVersion, { source: src.version, local: src.version })
  assert.equal(summary.dshInstall, fwd(target.install))
  assert.ok(typeof summary.backupDir === 'string')
  const backup = JSON.parse(readText(join(summary.backupDir, 'backup.json')))
  assert.deepEqual(backup.files, [])
  assert.deepEqual([...backup.created].sort(), [...manifest.files.map(file => file.from)].sort())
  assert.equal(backup.from, src.sync)

  const targetAgents = readText(join(target.dshHome, 'AGENTS.md'))
  for (const line of [
    `Home: ${target.home}`,
    `DSH home: ${target.dshHome}`,
    `Workspace: ${target.workspace}`,
    `Install: ${target.install}/node_modules/@deepseek-ai/dsh`,
    `/backup${src.home}`,
    `${src.home}2`,
    `/path${src.home}`,
    `/backup${src.dshHome}`,
    `${target.home}/.dsh2`,
    `/path${src.dshHome}`,
    '{{CUSTOM_TOKEN}}',
    '{{lower_case}}',
    '{{USER_CUSTOM}}',
  ]) {
    assert.ok(targetAgents.includes(line), `目标 AGENTS 缺少: ${line}`)
  }
  for (const token of ['{{HOME}}', '{{DSH_HOME}}', '{{WORKSPACE}}', '{{DSH_INSTALL}}']) {
    assert.ok(!targetAgents.includes(token), `目标 AGENTS 不应残留已声明占位符 ${token}`)
  }

  const targetSkill = readText(join(target.dshHome, 'skills', 'my-skill', 'SKILL.md'))
  assert.ok(targetSkill.includes(`Skill data: ${target.home}/skill-data`))
  assert.ok(targetSkill.includes('{{USER_CHOICE}}'))
  const targetRef = readText(join(target.dshHome, 'skills', 'my-skill', 'references', 'nested', 'ref.md'))
  for (const snippet of [
    `${target.workspace}/plugins/local-plugin-dir/README.md`,
    `${target.home}/notes.md`,
    `${target.install}/node_modules/@deepseek-ai/dsh-tools`,
    '{{KEEP_ME}}',
  ]) {
    assert.ok(targetRef.includes(snippet), `目标 nested ref 缺少: ${snippet}`)
  }
  assert.equal(
    readText(join(target.dshHome, 'skills', 'my-skill', 'scripts', 'run.sh')),
    `#!/bin/sh\necho ${target.workspace}/run\n`,
  )
  assert.equal(statSync(join(target.dshHome, 'skills', 'my-skill', 'scripts', 'run.sh')).mode & 0o777, 0o755)
  assert.deepEqual(readFileSync(join(target.dshHome, 'skills', 'my-skill', 'logo.bin')), src.binary)
  assert.ok(!existsSync(join(target.dshHome, 'skills', '.system')))
  assert.ok(!existsSync(join(target.dshHome, 'skills', 'my-skill', 'node_modules')))

  const targetHomePatch = readText(join(target.dshHome, 'cordis.patch.yml'))
  for (const snippet of [
    `# home patch for ${target.home}`,
    `workspace: ${target.workspace}`,
    `dshHome: ${target.dshHome}`,
    `install: ${target.install}/node_modules/@deepseek-ai/dsh`,
  ]) {
    assert.ok(targetHomePatch.includes(snippet), `目标 home cordis.patch.yml 缺少: ${snippet}`)
  }

  const targetPkg = JSON.parse(readText(join(target.dshHome, 'profiles', 'web', 'package.json')))
  assert.equal(
    targetPkg.dependencies['@deepseek-ai/dsh-tools'],
    `link:${target.install}/node_modules/@deepseek-ai/dsh-tools`,
  )
  assert.equal(
    targetPkg.dependencies['local-plugin'],
    `link:${target.workspace}/plugins/local-plugin-dir`,
  )
  assert.equal(targetPkg.dependencies['registry-plugin'], '^1.4.0')
  assert.deepEqual(targetPkg.dsh.profile.bundles, ['local-plugin', 'registry-plugin'])

  const targetProfilePatch = readText(join(target.dshHome, 'profiles', 'web', 'cordis.patch.yml'))
  assert.ok(targetProfilePatch.includes(`${target.install}/node_modules/@deepseek-ai/dsh/lib`))
  assert.ok(targetProfilePatch.includes(`workspace: ${target.workspace}`))
  assert.ok(targetProfilePatch.includes(`sources: ${target.home}/sources`))
  assert.ok(readText(join(target.dshHome, 'profiles', 'web', 'cordis.yml')).includes(`# source home ${target.dshHome}`))
  assert.ok(
    readText(join(target.dshHome, 'profiles', 'web', 'pnpm-workspace.yaml')).includes(
      `# workspace ${target.workspace}`,
    ),
  )
  assert.ok(!existsSync(join(target.dshHome, '.credentials.yaml')))
  assert.ok(!existsSync(join(target.dshHome, '.env')))

  // 重复导入同一份配置：全部相同，不再产生备份。
  const secondRes = runCli(IMPORT_SCRIPT, [...importArgs, '--json'], { home: target.home })
  assert.equal(secondRes.status, 0, secondRes.stderr)
  const second = JSON.parse(secondRes.stdout)
  assert.equal(second.files.same, manifest.files.length)
  assert.equal(second.files.create, 0)
  assert.equal(second.files.overwrite, 0)
  assert.equal(second.backupDir, undefined)
  assert.equal(second.backedUp, 0)
  assert.equal(second.createdFiles, 0)

  // --check 幂等退出 0，不写文件、不备份。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const checkRes = runCli(IMPORT_SCRIPT, [...importArgs, '--check', '--json'], { home: target.home })
    assert.equal(checkRes.status, 0, checkRes.stderr)
    const check = JSON.parse(checkRes.stdout)
    assert.equal(check.mode, 'check')
    assert.equal(check.files.same, manifest.files.length)
    assert.equal(check.backupDir, undefined)
    assert.deepEqual(check.installs, [])
  }
})

test('export 按路径去重并排序 token：HOME 与 WORKSPACE 相同时只保留 WORKSPACE', t => {
  const root = tempRoot(t)
  const base = join(root, 'source')
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = home
  const sync = join(base, 'sync')
  mkdirSync(dshHome, { recursive: true })

  const agentsText = [
    '# dedupe token',
    `home file: ${home}/project/a.txt`,
    `dsh state: ${dshHome}/state.json`,
    `boundary: /backup${home}`,
    'literal token: {{HOME}}',
    '',
  ].join('\n')
  writeTextFile(join(dshHome, 'AGENTS.md'), agentsText)
  writeTextFile(join(dshHome, 'skills', 's', 'SKILL.md'), `skill at ${home}/s\n`)

  const exportRes = runCli(
    EXPORT_SCRIPT,
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
    { home },
  )
  assert.equal(exportRes.status, 0, exportRes.stderr)
  const manifest = JSON.parse(readText(join(sync, 'manifest.json')))
  assert.deepEqual(manifest.tokens, ['DSH_HOME', 'WORKSPACE'])
  assert.ok(!manifest.tokens.includes('HOME'))

  const syncAgents = readText(join(sync, 'home', 'AGENTS.md'))
  assert.ok(syncAgents.includes('home file: {{WORKSPACE}}/project/a.txt'))
  assert.ok(syncAgents.includes('dsh state: {{DSH_HOME}}/state.json'))
  assert.ok(syncAgents.includes(`boundary: /backup${home}`))
  assert.ok(syncAgents.includes('literal token: {{HOME}}'))
  assert.ok(readText(join(sync, 'home', 'skills', 's', 'SKILL.md')).includes('skill at {{WORKSPACE}}/s'))

  // 导入时 HOME 未在 manifest.tokens 声明，正文里字面量 {{HOME}} 必须原样保留。
  const tBase = join(root, 'target')
  const tHome = join(tBase, 'home')
  const tDshHome = join(tHome, '.dsh')
  const tWorkspace = tHome
  mkdirSync(tDshHome, { recursive: true })
  const importRes = runCli(
    IMPORT_SCRIPT,
    ['--home', tDshHome, '--sync', sync, '--workspace', tWorkspace, '--json'],
    { home: tHome },
  )
  assert.equal(importRes.status, 0, importRes.stderr)
  const targetAgents = readText(join(tDshHome, 'AGENTS.md'))
  assert.ok(targetAgents.includes(`home file: ${tHome}/project/a.txt`))
  assert.ok(targetAgents.includes(`dsh state: ${tDshHome}/state.json`))
  assert.ok(targetAgents.includes(`boundary: /backup${home}`))
  assert.ok(targetAgents.includes('literal token: {{HOME}}'))
})

test('import 只展开 manifest.tokens 声明的占位符：未声明的 {{HOME}} 原样保留', t => {
  const root = tempRoot(t)
  const targetBase = join(root, 'target')
  const targetHome = join(targetBase, 'home')
  const targetDshHome = join(targetHome, '.dsh')
  const targetWorkspace = join(targetBase, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(targetDshHome, { recursive: true })
  mkdirSync(targetWorkspace, { recursive: true })
  writeTextFile(
    join(sync, 'home', 'AGENTS.md'),
    'declared: {{WORKSPACE}}\nundeclared: {{HOME}}\nunknown: {{CUSTOM}}\n',
  )
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: ['WORKSPACE'],
    profiles: [],
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: true, mode: 0o644 }],
  })

  const res = runCli(
    IMPORT_SCRIPT,
    ['--home', targetDshHome, '--sync', sync, '--workspace', targetWorkspace, '--json'],
    { home: targetHome },
  )
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.files.create, 1)
  assert.deepEqual(summary.installs, [])
  assert.equal(
    readText(join(targetDshHome, 'AGENTS.md')),
    `declared: ${targetWorkspace}\nundeclared: {{HOME}}\nunknown: {{CUSTOM}}\n`,
  )
})

test('声明的占位符本机无法展开时退出 1 且不写目标文件', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })

  // 1) 声明了 DSH_INSTALL，但本机探测不到安装根。
  const targetHome = join(root, 'target')
  const targetDshHome = join(targetHome, '.dsh')
  const syncDsh = join(root, 'sync-dsh')
  writeTextFile(join(syncDsh, 'home', 'AGENTS.md'), 'install: {{DSH_INSTALL}}/node_modules/@deepseek-ai/dsh\n')
  writeJsonFile(join(syncDsh, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: ['DSH_INSTALL'],
    profiles: [],
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: true, mode: 0o644 }],
  })
  const missingInstall = runCli(
    IMPORT_SCRIPT,
    ['--home', targetDshHome, '--sync', syncDsh, '--workspace', workspace, '--json'],
    { home: targetHome },
  )
  assert.equal(missingInstall.status, 1)
  assert.ok(missingInstall.stderr.includes('同步目录里有本机无法展开的占位符'))
  assert.ok(missingInstall.stderr.includes('{{DSH_INSTALL}}'))
  assert.ok(missingInstall.stderr.includes('--dsh-install'))
  assert.ok(!existsSync(join(targetDshHome, 'AGENTS.md')))

  // 2) 声明了 WORKSPACE，但脚本被带到推断不出工作区的位置且未传 --workspace。
  const copyDir = join(root, 'isolated-script')
  mkdirSync(copyDir, { recursive: true })
  const copiedImport = join(copyDir, 'import.mjs')
  copyFileSync(IMPORT_SCRIPT, copiedImport)
  const targetHome2 = join(root, 'target2')
  const targetDshHome2 = join(targetHome2, '.dsh')
  const syncWorkspace = join(root, 'sync-workspace')
  writeTextFile(join(syncWorkspace, 'home', 'AGENTS.md'), 'workspace: {{WORKSPACE}}/file\n')
  writeJsonFile(join(syncWorkspace, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: ['WORKSPACE'],
    profiles: [],
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: true, mode: 0o644 }],
  })
  const missingWorkspace = runCli(
    copiedImport,
    ['--home', targetDshHome2, '--sync', syncWorkspace, '--json'],
    { home: targetHome2, cwd: copyDir },
  )
  assert.equal(missingWorkspace.status, 1, missingWorkspace.stderr)
  assert.ok(missingWorkspace.stderr.includes('{{WORKSPACE}}'))
  assert.ok(missingWorkspace.stderr.includes('--workspace'))
  assert.ok(!existsSync(join(targetDshHome2, 'AGENTS.md')))
})

// ---------- 旧格式与 CLI 参数边界 ----------

test('旧 format 1 manifest 可导入：tokenized profile package 展开，缺 tokens 字段按本机 token 展开', t => {
  const root = tempRoot(t)
  const targetHome = join(root, 'target')
  const targetDshHome = join(targetHome, '.dsh')
  const targetWorkspace = join(targetHome, 'workspace')
  const targetInstall = createDshInstall(join(targetHome, 'install'), '0.3.0-rc.2')
  mkdirSync(targetDshHome, { recursive: true })
  mkdirSync(join(targetWorkspace, 'plugins', 'local-plugin'), { recursive: true })
  wireProfileDeps(targetDshHome, 'web', ['local-plugin'])

  const sync = join(root, 'sync')
  writeTextFile(join(sync, 'home', 'AGENTS.md'), '# legacy agents\nkeep {{LEGACY_TOKEN}}\n')
  const packageText = `${JSON.stringify({
    name: 'legacy-profile',
    dependencies: { 'local-plugin': 'link:{{WORKSPACE}}/plugins/local-plugin' },
  }, null, 2)}\n`
  writeTextFile(join(sync, 'home', 'profiles', 'web', 'package.json'), packageText)
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 1,
    tool: 'dsh-config-sync',
    createdAt: new Date().toISOString(),
    source: { platform: 'darwin', arch: 'arm64', dshVersion: '0.2.0' },
    tokens: ['WORKSPACE'],
    profiles: ['web'],
    files: [
      { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
      { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true, mode: 0o644 },
    ],
  })

  const res = runCli(
    IMPORT_SCRIPT,
    [
      '--home', targetDshHome,
      '--sync', sync,
      '--workspace', targetWorkspace,
      '--dsh-install', targetInstall,
      '--json',
    ],
    { home: targetHome },
  )
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.files.create, 2)
  assert.equal(summary.versionMismatch, true)
  assert.equal(
    readText(join(targetDshHome, 'AGENTS.md')),
    '# legacy agents\nkeep {{LEGACY_TOKEN}}\n',
  )
  const pkg = JSON.parse(readText(join(targetDshHome, 'profiles', 'web', 'package.json')))
  assert.equal(pkg.dependencies['local-plugin'], `link:${targetWorkspace}/plugins/local-plugin`)
  assert.deepEqual(pkg.dsh.profile.bundles, [])

  // 很旧的 manifest 没有 tokens 字段：按本机可用 token 展开。
  const root2 = join(root, 'no-tokens')
  const targetHome2 = join(root2, 'home')
  const targetDshHome2 = join(targetHome2, '.dsh')
  const targetWorkspace2 = join(targetHome2, 'workspace')
  const targetInstall2 = createDshInstall(join(targetHome2, 'install'), '0.3.0-rc.2')
  mkdirSync(targetDshHome2, { recursive: true })
  mkdirSync(join(targetWorkspace2, 'plugins', 'local-plugin'), { recursive: true })
  wireProfileDeps(targetDshHome2, 'web', ['local-plugin'])
  const syncNoTokens = join(root2, 'sync')
  writeTextFile(join(syncNoTokens, 'home', 'profiles', 'web', 'package.json'), packageText)
  writeJsonFile(join(syncNoTokens, 'manifest.json'), {
    format: 1,
    tool: 'dsh-config-sync',
    profiles: ['web'],
    files: [{ path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true }],
  })
  const res2 = runCli(
    IMPORT_SCRIPT,
    [
      '--home', targetDshHome2,
      '--sync', syncNoTokens,
      '--workspace', targetWorkspace2,
      '--dsh-install', targetInstall2,
      '--json',
    ],
    { home: targetHome2 },
  )
  assert.equal(res2.status, 0, res2.stderr)
  const pkg2 = JSON.parse(readText(join(targetDshHome2, 'profiles', 'web', 'package.json')))
  assert.equal(pkg2.dependencies['local-plugin'], `link:${targetWorkspace2}/plugins/local-plugin`)
})

test('--profiles 过滤生效；未知/空 profile 在 export 与 import 均报错且不写目标', t => {
  const root = tempRoot(t)
  const sourceBase = join(root, 'source')
  const sourceHome = join(sourceBase, 'home')
  const sourceDshHome = join(sourceHome, '.dsh')
  const sourceWorkspace = join(sourceBase, 'workspace')
  mkdirSync(sourceDshHome, { recursive: true })
  mkdirSync(sourceWorkspace, { recursive: true })
  for (const profile of ['web', 'desktop']) {
    writeJsonFile(join(sourceDshHome, 'profiles', profile, 'package.json'), { name: `profile-${profile}` })
  }
  writeTextFile(
    join(sourceDshHome, 'profiles', 'web', 'cordis.patch.yml'),
    `# web patch ${sourceWorkspace}\n`,
  )

  const syncAll = join(root, 'sync-all')
  const allRes = runCli(
    EXPORT_SCRIPT,
    ['--home', sourceDshHome, '--sync', syncAll, '--workspace', sourceWorkspace, '--json'],
    { home: sourceHome },
  )
  assert.equal(allRes.status, 0, allRes.stderr)
  const allManifest = JSON.parse(readText(join(syncAll, 'manifest.json')))
  assert.deepEqual(allManifest.profiles, ['desktop', 'web'])
  assert.deepEqual(
    allManifest.files.map(file => file.from).sort(),
    [
      'profiles/desktop/package.json',
      'profiles/web/cordis.patch.yml',
      'profiles/web/package.json',
    ],
  )

  const syncWebOnly = join(root, 'sync-web-only')
  const webRes = runCli(
    EXPORT_SCRIPT,
    [
      '--home', sourceDshHome,
      '--sync', syncWebOnly,
      '--workspace', sourceWorkspace,
      '--profiles', 'web',
      '--json',
    ],
    { home: sourceHome },
  )
  assert.equal(webRes.status, 0, webRes.stderr)
  const webManifest = JSON.parse(readText(join(syncWebOnly, 'manifest.json')))
  assert.deepEqual(webManifest.profiles, ['web'])
  assert.ok(webManifest.files.every(file => file.from.startsWith('profiles/web/')))
  assert.ok(!existsSync(join(syncWebOnly, 'home', 'profiles', 'desktop')))

  for (const [label, profilesValue, message] of [
    ['ghost', 'ghost', '找不到 profile: ghost'],
    ['empty', ',', '--profiles 不能为空'],
  ]) {
    const syncBad = join(root, `sync-${label}`)
    const badRes = runCli(
      EXPORT_SCRIPT,
      [
        '--home', sourceDshHome,
        '--sync', syncBad,
        '--workspace', sourceWorkspace,
        '--profiles', profilesValue,
        '--json',
      ],
      { home: sourceHome },
    )
    assert.equal(badRes.status, 1, `${label}: ${badRes.stdout}${badRes.stderr}`)
    assert.ok(badRes.stderr.includes(message), `${label}: ${badRes.stderr}`)
    assert.ok(!existsSync(syncBad), `${label} 不应写同步目录`)
  }
  const ghostExport = runCli(
    EXPORT_SCRIPT,
    [
      '--home', sourceDshHome,
      '--sync', join(root, 'sync-ghost-detail'),
      '--workspace', sourceWorkspace,
      '--profiles', 'ghost',
    ],
    { home: sourceHome },
  )
  assert.equal(ghostExport.status, 1)
  assert.ok(ghostExport.stderr.includes('找不到 profile: ghost'))
  assert.ok(ghostExport.stderr.includes('可用: desktop, web'))

  // 只导入 web：desktop 不落盘，skipped 计数 > 0。
  const targetBase = join(root, 'target')
  const targetHome = join(targetBase, 'home')
  const targetDshHome = join(targetHome, '.dsh')
  const targetWorkspace = join(targetBase, 'workspace')
  mkdirSync(targetDshHome, { recursive: true })
  mkdirSync(targetWorkspace, { recursive: true })
  const importWeb = runCli(
    IMPORT_SCRIPT,
    [
      '--home', targetDshHome,
      '--sync', syncAll,
      '--workspace', targetWorkspace,
      '--profiles', 'web',
      '--json',
    ],
    { home: targetHome },
  )
  assert.equal(importWeb.status, 0, importWeb.stderr)
  const importWebSummary = JSON.parse(importWeb.stdout)
  assert.equal(importWebSummary.files.skipped, 1)
  assert.equal(importWebSummary.files.total, 2)
  assert.ok(existsSync(join(targetDshHome, 'profiles', 'web', 'package.json')))
  assert.ok(existsSync(join(targetDshHome, 'profiles', 'web', 'cordis.patch.yml')))
  assert.ok(!existsSync(join(targetDshHome, 'profiles', 'desktop')))
  assert.equal(
    readText(join(targetDshHome, 'profiles', 'web', 'cordis.patch.yml')),
    `# web patch ${targetWorkspace}\n`,
  )

  for (const [label, profilesValue, message] of [
    ['ghost', 'ghost', '同步目录里没有 profile: ghost'],
    ['empty', ',', '--profiles 不能为空'],
  ]) {
    const ghostBase = join(root, `target-${label}`)
    const ghostHome = join(ghostBase, 'home')
    const ghostDshHome = join(ghostHome, '.dsh')
    const ghostRes = runCli(
      IMPORT_SCRIPT,
      [
        '--home', ghostDshHome,
        '--sync', syncAll,
        '--workspace', targetWorkspace,
        '--profiles', profilesValue,
        '--json',
      ],
      { home: ghostHome },
    )
    assert.equal(ghostRes.status, 1, `${label}: ${ghostRes.stdout}${ghostRes.stderr}`)
    assert.ok(ghostRes.stderr.includes(message), `${label}: ${ghostRes.stderr}`)
    if (label === 'ghost') assert.ok(ghostRes.stderr.includes('可用: desktop, web'))
    assert.ok(!existsSync(ghostBase), `${label} 不应写目标目录`)
  }
})

// ---------- 凭据与 .env ----------

function createSecretFixture(t) {
  const root = tempRoot(t)
  const base = join(root, 'source')
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(base, 'workspace')
  const envText = [
    `HOME_PATH=${home}`,
    `OPENCODE_GO_API_KEY=secret-${home}`,
    'DSH_TEST_KEY=value',
    '',
  ].join('\n')
  const credentialsText = [
    'credentials:',
    '  cookie:',
    '    secret: super-secret-value',
    `  literal: ${home}/cred/{{HOME}}/{{USER_TOKEN}}`,
    '',
  ].join('\n')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeJsonFile(join(dshHome, 'profiles', 'web', 'package.json'), { name: 'profile-web' })
  writeTextFile(join(dshHome, 'AGENTS.md'), `home ${home}\n`)
  writeTextFile(join(dshHome, '.env'), envText)
  writeTextFile(join(dshHome, '.credentials.yaml'), credentialsText, 0o600)
  return {
    root,
    home,
    dshHome,
    workspace,
    envText,
    credentialsText,
    envKeys: ['HOME_PATH', 'OPENCODE_GO_API_KEY', 'DSH_TEST_KEY'],
  }
}

test('凭据默认不导出；--include-credentials 原样复制且 tokenized:false；--include-env 做占位符替换', t => {
  const src = createSecretFixture(t)

  // 1) 默认导出
  const syncDefault = join(src.root, 'sync-default')
  const defaultRes = runCli(
    EXPORT_SCRIPT,
    ['--home', src.dshHome, '--sync', syncDefault, '--workspace', src.workspace, '--json'],
    { home: src.home },
  )
  assert.equal(defaultRes.status, 0, defaultRes.stderr)
  const defaultManifest = JSON.parse(readText(join(syncDefault, 'manifest.json')))
  assert.ok(defaultManifest.excluded.some(item => item.path === '.credentials.yaml'))
  assert.ok(defaultManifest.excluded.some(item => item.path === '.env'))
  assert.deepEqual(defaultManifest.envKeys, src.envKeys)
  assert.ok(!defaultManifest.files.some(file => file.from === '.credentials.yaml'))
  assert.ok(!defaultManifest.files.some(file => file.from === '.env'))
  assert.ok(!existsSync(join(syncDefault, 'home', '.credentials.yaml')))
  assert.ok(!existsSync(join(syncDefault, 'home', '.env')))
  assert.ok(!JSON.stringify(defaultManifest).includes('super-secret-value'))
  assert.ok(!JSON.stringify(defaultManifest).includes('secret-'))

  const targetDefault = createTarget(src.root, 'target-default')
  const defaultImport = runCli(
    IMPORT_SCRIPT,
    [
      '--home', targetDefault.dshHome,
      '--sync', syncDefault,
      '--workspace', targetDefault.workspace,
      '--json',
    ],
    { home: targetDefault.home },
  )
  assert.equal(defaultImport.status, 0, defaultImport.stderr)
  const defaultSummary = JSON.parse(defaultImport.stdout)
  assert.deepEqual(defaultSummary.envKeysMissing, src.envKeys)
  assert.equal(defaultSummary.credentialsSynced, false)
  assert.equal(defaultSummary.credentialsPresent, false)
  assert.equal(readText(join(targetDefault.dshHome, 'AGENTS.md')), `home ${targetDefault.home}\n`)
  assert.ok(!existsSync(join(targetDefault.dshHome, '.credentials.yaml')))
  assert.ok(!existsSync(join(targetDefault.dshHome, '.env')))

  // 2) 带 --include-credentials：原样复制
  const syncCred = join(src.root, 'sync-cred')
  const credRes = runCli(
    EXPORT_SCRIPT,
    [
      '--home', src.dshHome,
      '--sync', syncCred,
      '--workspace', src.workspace,
      '--include-credentials',
      '--json',
    ],
    { home: src.home },
  )
  assert.equal(credRes.status, 0, credRes.stderr)
  const credManifest = JSON.parse(readText(join(syncCred, 'manifest.json')))
  const credRecord = credManifest.files.find(file => file.from === '.credentials.yaml')
  assert.ok(credRecord, 'manifest 应包含 .credentials.yaml')
  assert.equal(credRecord.tokenized, false)
  assert.equal(credRecord.path, 'home/.credentials.yaml')
  assert.equal(credRecord.mode & 0o777, 0o600)
  assert.ok(!credManifest.excluded.some(item => item.path === '.credentials.yaml'))
  assert.ok(credManifest.excluded.some(item => item.path === '.env'))
  assert.deepEqual(
    readFileSync(join(syncCred, 'home', '.credentials.yaml')),
    Buffer.from(src.credentialsText, 'utf8'),
  )
  assert.ok(!existsSync(join(syncCred, 'home', '.env')))

  const targetCred = createTarget(src.root, 'target-cred')
  const credImport = runCli(
    IMPORT_SCRIPT,
    [
      '--home', targetCred.dshHome,
      '--sync', syncCred,
      '--workspace', targetCred.workspace,
      '--json',
    ],
    { home: targetCred.home },
  )
  assert.equal(credImport.status, 0, credImport.stderr)
  const credSummary = JSON.parse(credImport.stdout)
  assert.equal(credSummary.credentialsSynced, true)
  assert.equal(credSummary.credentialsPresent, true)
  assert.deepEqual(credSummary.envKeysMissing, src.envKeys)
  assert.deepEqual(
    readFileSync(join(targetCred.dshHome, '.credentials.yaml')),
    Buffer.from(src.credentialsText, 'utf8'),
  )
  assert.equal(statSync(join(targetCred.dshHome, '.credentials.yaml')).mode & 0o777, 0o600)
  // 含字面量 {{HOME}} 的凭据文件不做占位符展开。
  assert.ok(readText(join(targetCred.dshHome, '.credentials.yaml')).includes('{{HOME}}'))
  assert.ok(!existsSync(join(targetCred.dshHome, '.env')))

  // 3) 带 --include-env：.env 做占位符替换并同步
  const syncEnv = join(src.root, 'sync-env')
  const envRes = runCli(
    EXPORT_SCRIPT,
    [
      '--home', src.dshHome,
      '--sync', syncEnv,
      '--workspace', src.workspace,
      '--include-env',
      '--json',
    ],
    { home: src.home },
  )
  assert.equal(envRes.status, 0, envRes.stderr)
  const envManifest = JSON.parse(readText(join(syncEnv, 'manifest.json')))
  const envRecord = envManifest.files.find(file => file.from === '.env')
  assert.ok(envRecord)
  assert.equal(envRecord.tokenized, true)
  assert.ok(!envManifest.excluded.some(item => item.path === '.env'))
  assert.ok(envManifest.excluded.some(item => item.path === '.credentials.yaml'))
  assert.equal(
    readText(join(syncEnv, 'home', '.env')),
    `HOME_PATH={{HOME}}\nOPENCODE_GO_API_KEY=secret-{{HOME}}\nDSH_TEST_KEY=value\n`,
  )
  assert.ok(!existsSync(join(syncEnv, 'home', '.credentials.yaml')))

  const targetEnv = createTarget(src.root, 'target-env')
  const envImport = runCli(
    IMPORT_SCRIPT,
    [
      '--home', targetEnv.dshHome,
      '--sync', syncEnv,
      '--workspace', targetEnv.workspace,
      '--json',
    ],
    { home: targetEnv.home },
  )
  assert.equal(envImport.status, 0, envImport.stderr)
  const envSummary = JSON.parse(envImport.stdout)
  assert.deepEqual(envSummary.envKeysMissing, [])
  assert.equal(envSummary.credentialsSynced, false)
  assert.equal(envSummary.credentialsPresent, false)
  assert.equal(
    readText(join(targetEnv.dshHome, '.env')),
    `HOME_PATH=${targetEnv.home}\nOPENCODE_GO_API_KEY=secret-${targetEnv.home}\nDSH_TEST_KEY=value\n`,
  )
  assert.ok(!existsSync(join(targetEnv.dshHome, '.credentials.yaml')))
})

// ---------- 版本对比 ----------

test('DSH 版本对比：--dsh-install 指向不同版本的临时包根时报告 versionMismatch', t => {
  const root = tempRoot(t)
  const sourceBase = join(root, 'source')
  const sourceHome = join(sourceBase, 'home')
  const sourceDshHome = join(sourceHome, '.dsh')
  const sourceWorkspace = join(sourceBase, 'workspace')
  const sourceInstall = createDshInstall(join(sourceBase, 'install'), '0.3.0-rc.2')
  const sync = join(sourceBase, 'sync')
  mkdirSync(sourceDshHome, { recursive: true })
  mkdirSync(sourceWorkspace, { recursive: true })
  writeJsonFile(join(sourceDshHome, 'profiles', 'web', 'package.json'), { name: 'profile-web' })
  writeTextFile(
    join(sourceDshHome, 'profiles', 'web', 'cordis.patch.yml'),
    `# install ${sourceInstall}/node_modules/@deepseek-ai/dsh/lib\n`,
  )

  const exportRes = runCli(
    EXPORT_SCRIPT,
    ['--home', sourceDshHome, '--sync', sync, '--workspace', sourceWorkspace, '--json'],
    { home: sourceHome },
  )
  assert.equal(exportRes.status, 0, exportRes.stderr)
  const manifest = JSON.parse(readText(join(sync, 'manifest.json')))
  assert.equal(manifest.source.dshInstall, fwd(sourceInstall))
  assert.equal(manifest.source.dshVersion, '0.3.0-rc.2')

  const target = createTarget(root, 'target', { version: '0.2.0' })
  const importRes = runCli(
    IMPORT_SCRIPT,
    [
      '--home', target.dshHome,
      '--sync', sync,
      '--workspace', target.workspace,
      '--dsh-install', target.install,
      '--json',
    ],
    { home: target.home },
  )
  assert.equal(importRes.status, 0, importRes.stderr)
  const summary = JSON.parse(importRes.stdout)
  assert.equal(summary.versionMismatch, true)
  assert.deepEqual(summary.dshVersion, { source: '0.3.0-rc.2', local: '0.2.0' })
  assert.equal(summary.dshInstall, fwd(target.install))
  assert.ok(
    readText(join(target.dshHome, 'profiles', 'web', 'cordis.patch.yml')).includes(
      `${target.install}/node_modules/@deepseek-ai/dsh/lib`,
    ),
  )

  const dryText = runCli(
    IMPORT_SCRIPT,
    [
      '--home', target.dshHome,
      '--sync', sync,
      '--workspace', target.workspace,
      '--dsh-install', target.install,
      '--dry-run',
    ],
    { home: target.home },
  )
  assert.ok(dryText.stdout.includes('DSH 版本不同: 源主机 0.3.0-rc.2，本机 0.2.0'), dryText.stdout)

  // 同版本不报告 mismatch。
  const sameTarget = createTarget(root, 'target-same', { version: '0.3.0-rc.2' })
  const sameRes = runCli(
    IMPORT_SCRIPT,
    [
      '--home', sameTarget.dshHome,
      '--sync', sync,
      '--workspace', sameTarget.workspace,
      '--dsh-install', sameTarget.install,
      '--json',
    ],
    { home: sameTarget.home },
  )
  assert.equal(sameRes.status, 0, sameRes.stderr)
  const sameSummary = JSON.parse(sameRes.stdout)
  assert.equal(sameSummary.versionMismatch, false)
  assert.deepEqual(sameSummary.dshVersion, { source: '0.3.0-rc.2', local: '0.3.0-rc.2' })
})

// ---------- 备份 ----------

test('备份：覆盖文件可按 backup.json.files 恢复，created 可删除，同秒目录不冲突，仅覆盖也建目录', t => {
  const root = tempRoot(t)
  const sourceBase = join(root, 'source')
  const sourceHome = join(sourceBase, 'home')
  const sourceDshHome = join(sourceHome, '.dsh')
  const sourceWorkspace = join(sourceBase, 'workspace')
  const sync = join(sourceBase, 'sync')
  mkdirSync(sourceDshHome, { recursive: true })
  mkdirSync(sourceWorkspace, { recursive: true })

  const sourceAgents = `agents ${sourceHome}\n`
  const sourceHomePatch = `# home patch ${sourceWorkspace}\n`
  const sourceSkill = `skill ${sourceHome}\n`
  const sourceNested = `nested ${sourceWorkspace}\n`
  const sourceProfilePatch = `# profile patch ${sourceDshHome}\n`
  writeTextFile(join(sourceDshHome, 'AGENTS.md'), sourceAgents)
  writeTextFile(join(sourceDshHome, 'cordis.patch.yml'), sourceHomePatch)
  writeTextFile(join(sourceDshHome, 'skills', 's1', 'SKILL.md'), sourceSkill)
  writeTextFile(join(sourceDshHome, 'skills', 's2', 'new.md'), sourceNested)
  writeJsonFile(join(sourceDshHome, 'profiles', 'web', 'package.json'), { name: 'profile-web' })
  writeTextFile(join(sourceDshHome, 'profiles', 'web', 'cordis.patch.yml'), sourceProfilePatch)

  const exportRes = runCli(
    EXPORT_SCRIPT,
    ['--home', sourceDshHome, '--sync', sync, '--workspace', sourceWorkspace, '--json'],
    { home: sourceHome },
  )
  assert.equal(exportRes.status, 0, exportRes.stderr)

  const target = createTarget(root, 'target')
  const oldAgents = 'old agents\n'
  const oldSkill = 'old skill\n'
  const oldProfile = '{"name":"old-profile"}\n'
  writeTextFile(join(target.dshHome, 'AGENTS.md'), oldAgents)
  writeTextFile(join(target.dshHome, 'skills', 's1', 'SKILL.md'), oldSkill)
  writeTextFile(join(target.dshHome, 'profiles', 'web', 'package.json'), oldProfile)

  // 预建当前及随后几秒的时间戳目录，强制走后缀分支以验证同秒不冲突。
  const backupRoot = join(target.dshHome, 'config-sync-backups')
  mkdirSync(backupRoot, { recursive: true })
  const now = Date.now()
  const precreated = []
  for (let offset = 0; offset <= 20; offset += 1) {
    const name = localTimestamp(new Date(now + offset * 1000))
    mkdirSync(join(backupRoot, name))
    precreated.push(name)
  }

  const importArgs = [
    '--home', target.dshHome,
    '--sync', sync,
    '--workspace', target.workspace,
    '--json',
  ]
  const firstRes = runCli(IMPORT_SCRIPT, importArgs, { home: target.home })
  assert.equal(firstRes.status, 0, firstRes.stderr)
  const first = JSON.parse(firstRes.stdout)
  assert.ok(typeof first.backupDir === 'string')
  const base1 = basename(first.backupDir)
  assert.ok(precreated.some(name => base1 === `${name}-1`), `应因目录已存在加后缀: ${base1}`)

  const backup1 = JSON.parse(readText(join(first.backupDir, 'backup.json')))
  assert.deepEqual([...backup1.files].sort(), ['AGENTS.md', 'profiles/web/package.json', 'skills/s1/SKILL.md'])
  assert.deepEqual(
    [...backup1.created].sort(),
    ['cordis.patch.yml', 'profiles/web/cordis.patch.yml', 'skills/s2/new.md'],
  )
  assert.equal(readText(join(first.backupDir, 'AGENTS.md')), oldAgents)
  assert.equal(readText(join(first.backupDir, 'skills', 's1', 'SKILL.md')), oldSkill)
  assert.equal(readText(join(first.backupDir, 'profiles', 'web', 'package.json')), oldProfile)
  assert.ok(!existsSync(join(first.backupDir, 'cordis.patch.yml')))
  assert.equal(readText(join(target.dshHome, 'AGENTS.md')), `agents ${target.home}\n`)
  assert.equal(readText(join(target.dshHome, 'skills', 's2', 'new.md')), `nested ${target.workspace}\n`)

  // 第二次导入只覆盖 AGENTS.md：仍要创建备份目录，且与第一次目录不同。
  writeTextFile(join(target.dshHome, 'AGENTS.md'), 'second old agents\n')
  const secondRes = runCli(IMPORT_SCRIPT, importArgs, { home: target.home })
  assert.equal(secondRes.status, 0, secondRes.stderr)
  const second = JSON.parse(secondRes.stdout)
  assert.ok(typeof second.backupDir === 'string')
  assert.notEqual(second.backupDir, first.backupDir)
  const base2 = basename(second.backupDir)
  assert.ok(precreated.some(name => base2 === `${name}-1` || base2 === `${name}-2`), base2)
  const backup2 = JSON.parse(readText(join(second.backupDir, 'backup.json')))
  assert.deepEqual(backup2.files, ['AGENTS.md'])
  assert.deepEqual(backup2.created, [])
  assert.equal(readText(join(second.backupDir, 'AGENTS.md')), 'second old agents\n')
  assert.ok(existsSync(second.backupDir))

  // 按 backup1 回滚：恢复 files、删除 created。
  for (const rel of backup1.created) {
    rmSync(join(target.dshHome, ...rel.split('/')), { force: true })
  }
  for (const rel of backup1.files) {
    const dest = join(target.dshHome, ...rel.split('/'))
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(first.backupDir, ...rel.split('/')), dest)
  }
  assert.equal(readText(join(target.dshHome, 'AGENTS.md')), oldAgents)
  assert.equal(readText(join(target.dshHome, 'skills', 's1', 'SKILL.md')), oldSkill)
  assert.equal(readText(join(target.dshHome, 'profiles', 'web', 'package.json')), oldProfile)
  for (const rel of backup1.created) {
    assert.ok(!existsSync(join(target.dshHome, ...rel.split('/'))), `回滚后应删除新建文件: ${rel}`)
  }
})

// ---------- link 重写、并集、--check ----------

test('导入 link 重写与并集；--check 缺插件退出 2，接线后退出 0', t => {
  const root = tempRoot(t)
  const sourceBase = join(root, 'source')
  const sourceHome = join(sourceBase, 'home')
  const sourceDshHome = join(sourceHome, '.dsh')
  const sourceWorkspace = join(sourceBase, 'workspace')
  const sourceInstall = createDshInstall(join(sourceBase, 'install'), '0.3.0-rc.2')
  const external = join(sourceBase, 'external')
  const sync = join(sourceBase, 'sync')
  mkdirSync(sourceDshHome, { recursive: true })
  mkdirSync(sourceWorkspace, { recursive: true })
  writeJsonFile(join(external, 'rewrite-plugin', 'package.json'), { name: 'rewrite-plugin', version: '3.0.0' })
  writeJsonFile(join(external, 'missing-plugin', 'package.json'), { name: 'missing-plugin', version: '9.9.9' })
  writeJsonFile(join(sourceDshHome, 'profiles', 'web', 'package.json'), {
    name: 'dsh-profile-web',
    private: true,
    dsh: { profile: { bundles: ['rewrite-plugin', 'registry-plugin'] } },
    dependencies: {
      'rewrite-plugin': `link:${external}/rewrite-plugin`,
      'missing-plugin': `link:${external}/missing-plugin`,
      'registry-plugin': '^2.0.0',
    },
  })

  const exportRes = runCli(
    EXPORT_SCRIPT,
    ['--home', sourceDshHome, '--sync', sync, '--workspace', sourceWorkspace, '--json'],
    { home: sourceHome },
  )
  assert.equal(exportRes.status, 0, exportRes.stderr)
  const manifest = JSON.parse(readText(join(sync, 'manifest.json')))
  const localByName = Object.fromEntries(manifest.localPlugins.map(item => [item.name, item]))
  assert.equal(localByName['rewrite-plugin'].version, '3.0.0')
  assert.equal(localByName['missing-plugin'].version, '9.9.9')
  assert.equal(sourceInstall, join(sourceBase, 'install'))
  rmSync(external, { recursive: true, force: true })

  const target = createTarget(root, 'target')
  mkdirSync(join(target.workspace, 'rewrite-plugin'), { recursive: true })
  const oldPkg = {
    name: 'old-profile',
    dependencies: { 'local-only': '^1.0.0', 'rewrite-plugin': 'link:/old/target/path' },
    dsh: { profile: { bundles: ['local-bundle', 'rewrite-plugin'] } },
  }
  writeJsonFile(join(target.dshHome, 'profiles', 'web', 'package.json'), oldPkg)
  wireProfileDeps(target.dshHome, 'web', ['local-only', 'rewrite-plugin'])

  const baseArgs = [
    '--home', target.dshHome,
    '--sync', sync,
    '--workspace', target.workspace,
    '--dsh-install', target.install,
  ]

  // 应用前 --check：文件不一致 + 缺插件 -> 2，不写文件。
  const checkBefore = runCli(IMPORT_SCRIPT, [...baseArgs, '--check', '--json'], { home: target.home })
  assert.equal(checkBefore.status, 2, checkBefore.stderr)
  const checkBeforeSummary = JSON.parse(checkBefore.stdout)
  assert.equal(checkBeforeSummary.mode, 'check')
  assert.equal(checkBeforeSummary.files.overwrite, 1)
  assert.equal(checkBeforeSummary.backupDir, undefined)
  assert.ok(!existsSync(join(target.dshHome, 'config-sync-backups')))
  assert.deepEqual(JSON.parse(readText(join(target.dshHome, 'profiles', 'web', 'package.json'))), oldPkg)

  // 应用：link 重写、并集、缺失插件 -> 退出 2。
  const applyRes = runCli(IMPORT_SCRIPT, [...baseArgs, '--json'], { home: target.home })
  assert.equal(applyRes.status, 2, applyRes.stderr)
  const summary = JSON.parse(applyRes.stdout)
  assert.equal(summary.mode, 'apply')
  assert.equal(summary.files.overwrite, 1)
  assert.equal(summary.files.create, 0)
  assert.equal(summary.rewrites.length, 1)
  assert.deepEqual(summary.rewrites[0], {
    profile: 'web',
    name: 'rewrite-plugin',
    from: `${external}/rewrite-plugin`,
    to: `link:${target.workspace}/rewrite-plugin`,
  })
  assert.equal(summary.missingLocalPlugins.length, 1)
  const missing = summary.missingLocalPlugins[0]
  assert.equal(missing.profile, 'web')
  assert.equal(missing.name, 'missing-plugin')
  assert.equal(missing.version, '9.9.9')
  assert.equal(missing.target, `${external}/missing-plugin`)
  assert.equal(missing.spec, 'missing-plugin@9.9.9')
  assert.equal(missing.workspaceRelative, undefined)

  const installsByName = Object.fromEntries(summary.installs.map(item => [item.name, item]))
  assert.deepEqual(Object.keys(installsByName).sort(), ['missing-plugin', 'registry-plugin'])
  assert.equal(installsByName['missing-plugin'].reason, 'broken-link')
  assert.equal(installsByName['missing-plugin'].target, `${external}/missing-plugin`)
  assert.equal(installsByName['registry-plugin'].reason, 'not-installed')
  assert.equal(installsByName['registry-plugin'].spec, 'registry-plugin@^2.0.0')

  const targetPkg = JSON.parse(readText(join(target.dshHome, 'profiles', 'web', 'package.json')))
  assert.equal(targetPkg.dependencies['rewrite-plugin'], `link:${target.workspace}/rewrite-plugin`)
  assert.equal(targetPkg.dependencies['missing-plugin'], `link:${external}/missing-plugin`)
  assert.equal(targetPkg.dependencies['registry-plugin'], '^2.0.0')
  assert.equal(targetPkg.dependencies['local-only'], '^1.0.0')
  assert.deepEqual(targetPkg.dsh.profile.bundles, ['rewrite-plugin', 'registry-plugin', 'local-bundle'])

  // 只覆盖、无新建：备份目录仍要创建，backup.json 记录覆盖文件。
  assert.ok(typeof summary.backupDir === 'string')
  const backupJson = JSON.parse(readText(join(summary.backupDir, 'backup.json')))
  assert.deepEqual(backupJson.files, ['profiles/web/package.json'])
  assert.deepEqual(backupJson.created, [])
  assert.deepEqual(
    JSON.parse(readText(join(summary.backupDir, 'profiles', 'web', 'package.json'))),
    oldPkg,
  )

  // 应用后仍有缺失插件 -> --check 退出 2。
  const checkMissing = runCli(IMPORT_SCRIPT, [...baseArgs, '--check', '--json'], { home: target.home })
  assert.equal(checkMissing.status, 2, checkMissing.stderr)
  const checkMissingSummary = JSON.parse(checkMissing.stdout)
  assert.equal(checkMissingSummary.mode, 'check')
  assert.equal(checkMissingSummary.files.same, 1)
  assert.deepEqual(checkMissingSummary.installs.map(item => item.name).sort(), ['missing-plugin', 'registry-plugin'])

  // 接线：link 目标目录恢复 + profile/node_modules 造目录 -> --check 退出 0。
  mkdirSync(join(external, 'missing-plugin'), { recursive: true })
  wireProfileDeps(target.dshHome, 'web', ['missing-plugin', 'registry-plugin'])
  const checkOk = runCli(IMPORT_SCRIPT, [...baseArgs, '--check', '--json'], { home: target.home })
  assert.equal(checkOk.status, 0, checkOk.stderr)
  const checkOkSummary = JSON.parse(checkOk.stdout)
  assert.equal(checkOkSummary.mode, 'check')
  assert.equal(checkOkSummary.files.same, 1)
  assert.deepEqual(checkOkSummary.installs, [])
  assert.equal(checkOkSummary.backupDir, undefined)
})

// ---------- manifest 路径安全与缺文件 ----------

test('manifest 路径穿越/反斜杠/盘符/空段被拒绝；同步目录缺文件清晰报错退出 1；tool/format 校验', t => {
  const root = tempRoot(t)
  const targetBase = join(root, 'target')
  const targetHome = join(targetBase, 'home')
  const targetDshHome = join(targetHome, '.dsh')
  const workspace = join(root, 'workspace')
  mkdirSync(targetDshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const badPaths = [
    'home/../evil.txt',
    'home/foo\\bar',
    'home/C:/evil.txt',
    'home//evil.txt',
    'home/./evil.txt',
    'home/..',
    'home/evil\u0000x',
  ]
  badPaths.forEach((badPath, index) => {
    const sync = join(root, `sync-bad-${index}`)
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: ['HOME'],
      profiles: ['web'],
      files: [{ path: badPath, from: badPath, tokenized: false }],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', targetDshHome, '--sync', sync, '--workspace', workspace],
      { home: targetHome },
    )
    assert.equal(res.status, 1, `${JSON.stringify(badPath)}: ${res.stdout}${res.stderr}`)
    assert.ok(res.stderr.includes('错误: manifest 里的路径不合法:'), `${JSON.stringify(badPath)}: ${res.stderr}`)
    assert.deepEqual(readdirSync(targetDshHome), [], `${JSON.stringify(badPath)} 不应写目标`)
    assert.ok(!existsSync(join(root, 'evil.txt')))
    assert.ok(!existsSync(join(sync, 'evil.txt')))
  })

  // 同步目录里 manifest 列出的文件不存在。
  const syncMissing = join(root, 'sync-missing')
  writeJsonFile(join(syncMissing, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false }],
  })
  const missingRes = runCli(
    IMPORT_SCRIPT,
    ['--home', targetDshHome, '--sync', syncMissing, '--workspace', workspace],
    { home: targetHome },
  )
  assert.equal(missingRes.status, 1)
  assert.ok(missingRes.stderr.includes('读不了同步目录里的文件'))
  assert.ok(missingRes.stderr.includes('AGENTS.md'))
  assert.deepEqual(readdirSync(targetDshHome), [])

  // tool / format 不匹配。
  for (const [label, manifestPatch, message] of [
    ['wrong-tool', { tool: 'other-tool', format: 2 }, '不是本组技能'],
    ['wrong-format', { tool: 'dsh-config-sync', format: 3 }, '不是本组技能'],
  ]) {
    const syncWrong = join(root, `sync-${label}`)
    writeJsonFile(join(syncWrong, 'manifest.json'), {
      files: [],
      profiles: [],
      ...manifestPatch,
    })
    const wrongRes = runCli(
      IMPORT_SCRIPT,
      ['--home', targetDshHome, '--sync', syncWrong, '--workspace', workspace],
      { home: targetHome },
    )
    assert.equal(wrongRes.status, 1)
    assert.ok(wrongRes.stderr.includes(message), wrongRes.stderr)
    assert.deepEqual(readdirSync(targetDshHome), [])
  }
})
