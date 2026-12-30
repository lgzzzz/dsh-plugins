// dsh-config-export / dsh-config-import 回归测试（仅 Linux 与 macOS）。
// 只在 /tmp 下的临时目录里读写；HOME 通过环境变量覆盖 os.homedir()；
// PATH 指向临时空目录，不触碰真实 ~/.dsh 或宿主 dsh。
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
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, platform as osPlatform } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  findForeignPaths,
  isSupportedPlatform as isExportSupportedPlatform,
  platformSupported,
  tokenizeText,
} from '../.agents/skills/dsh-config-export/scripts/export.mjs'
import {
  collectInstalls,
  expandText,
  isSupportedPlatform,
  modeForFile,
  platformDiffForManifest,
  reconcileProfileJson,
  sourcePlatformError,
  validateManifestEntries,
  validateManifestPath,
} from '../.agents/skills/dsh-config-import/scripts/import.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const EXPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-export', 'scripts', 'export.mjs')
const IMPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-import', 'scripts', 'import.mjs')
// POSIX 路径本身就是正斜杠；保留 fwd 让断言与 manifest 的正斜杠约定直接对应。
const fwd = value => value

// 临时空目录作为 PATH：既不依赖 /usr/bin:/bin，也避免探测到宿主真实 dsh。
const EMPTY_PATH_DIR = mkdtempSync(join(tmpdir(), 'dsh-config-sync-empty-path-'))
const ISOLATED_PATH = [EMPTY_PATH_DIR, join(EMPTY_PATH_DIR, 'bin')].join(delimiter)
process.once('exit', () => {
  try {
    rmSync(EMPTY_PATH_DIR, { recursive: true, force: true })
  } catch {
    // 临时目录清理失败不影响测试结果
  }
})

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

// 用 --import 预载模块覆盖 process.platform，在 Linux 上端到端验证脚本的
// 不支持平台与 macOS(darwin) 行为分支。
function platformPreload(root, platformName) {
  const preload = join(root, `platform-${platformName}.mjs`)
  writeTextFile(preload, `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platformName)} })\n`)
  return pathToFileURL(preload).href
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

test('tokenizeText：POSIX 占位符、边界、大小写（darwin option）与最长路径优先', () => {
  const tokens = [
    { token: 'DSH_HOME', path: '/Users/alice/.dsh' },
    { token: 'HOME', path: '/Users/alice' },
  ]
  const sensitive = { caseInsensitive: false }
  const insensitive = { caseInsensitive: true }

  assert.equal(tokenizeText('/Users/alice/project', tokens, sensitive), '{{HOME}}/project')
  assert.equal(tokenizeText('/Users/alice/.dsh/config.yml', tokens, sensitive), '{{DSH_HOME}}/config.yml')
  assert.equal(tokenizeText('/Users/alice/.dsh2', tokens, sensitive), '{{HOME}}/.dsh2')
  assert.equal(tokenizeText('link:/Users/alice/plugin', tokens, sensitive), 'link:{{HOME}}/plugin')
  assert.equal(tokenizeText('"path": "/Users/alice/project"', tokens, sensitive), '"path": "{{HOME}}/project"')

  // 边界：前接路径字符或后接名称字符时不得替换。
  for (const unchanged of [
    '/backup/Users/alice',
    '/Users/alice2',
    '/path/Users/alice',
    '/Users/alice-x',
    '/Users/alice_x',
  ]) {
    assert.equal(tokenizeText(unchanged, tokens, sensitive), unchanged, unchanged)
  }

  // Linux 默认大小写敏感，macOS(darwin) 默认不敏感；用 caseInsensitive 显式覆盖。
  assert.equal(tokenizeText('/Users/ALICE/project', tokens, sensitive), '/Users/ALICE/project')
  assert.equal(tokenizeText('/Users/ALICE/project', tokens, insensitive), '{{HOME}}/project')
  assert.equal(
    tokenizeText('/USERS/ALICE/.DSH/state.yml', tokens, insensitive),
    '{{DSH_HOME}}/state.yml',
  )
  const defaultCase = tokenizeText('/Users/ALICE', [{ token: 'HOME', path: '/Users/alice' }])
  assert.equal(defaultCase, osPlatform() === 'darwin' ? '{{HOME}}' : '/Users/ALICE')

  // 含空格的 POSIX 路径也能整段替换并保留子路径。
  const spaced = [{ token: 'HOME', path: '/Users/Jane Doe' }]
  assert.equal(tokenizeText('see /Users/Jane Doe/notes.txt', spaced, sensitive), 'see {{HOME}}/notes.txt')
  assert.equal(tokenizeText('/Users/Jane Doex', spaced, sensitive), '/Users/Jane Doex')

  // 更长路径先替换：DSH_HOME 不能被 HOME 抢先吃掉。
  const longTokens = [
    { token: 'DSH_HOME', path: '/home/user/.dsh' },
    { token: 'HOME', path: '/home/user' },
  ]
  assert.equal(tokenizeText('/home/user/.dsh/config.yml', longTokens, sensitive), '{{DSH_HOME}}/config.yml')
  assert.equal(tokenizeText('/home/user/work', longTokens, sensitive), '{{HOME}}/work')
})

test('findForeignPaths：忽略 POSIX 系统路径/URL/占位符/API/变量前缀，报告带空格的私有路径', () => {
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
    '/System/Library/CoreServices',
    '/Library/Application Support',
    '/Applications/Xcode.app/Contents',
    '/opt/homebrew/bin/node',
    '/var/log/system.log',
  ]
  for (const systemPath of systemPaths) {
    assert.deepEqual(findForeignPaths(`see ${systemPath} here`), [], `应忽略系统路径: ${systemPath}`)
  }

  assert.deepEqual(findForeignPaths('see /opt/app/config.yml here'), ['/opt/app/config.yml'])
  assert.deepEqual(findForeignPaths('see /home/alice/project here'), ['/home/alice/project'])
  assert.deepEqual(findForeignPaths('see /backup/home/user here'), ['/backup/home/user'])
  assert.deepEqual(findForeignPaths('see /Users/alice/project here'), ['/Users/alice/project'])
  assert.deepEqual(findForeignPaths('链接：/Users/alice/project'), ['/Users/alice/project'])
  assert.deepEqual(findForeignPaths("'/Users/Jane Doe/My Documents'"), ['/Users/Jane Doe/My Documents'])
  assert.deepEqual(findForeignPaths("'/Users/Jane Doe/My File.md'"), ['/Users/Jane Doe/My File.md'])
  assert.deepEqual(findForeignPaths('see /Users/Jane Doe/My Documents here'), ['/Users/Jane Doe/My Documents'])
  assert.deepEqual(findForeignPaths('see /opt/My App/config.yml here'), ['/opt/My App/config.yml'])
  assert.deepEqual(findForeignPaths('link:/Users/Jane Doe/My File.md'), ['/Users/Jane Doe/My File.md'])
  assert.deepEqual(
    findForeignPaths('see /opt/app/config.yml and /home/alice/project here'),
    ['/opt/app/config.yml', '/home/alice/project'],
  )

  for (const ignored of [
    'https://example.com/a/b',
    'file:///home/user/x',
    '{{HOME}}/projects/file',
    '{{DSH_HOME}}/state/file',
    '$HOME/projects/file',
    '${HOME}/projects/file',
    '$WORKSPACE/plugins/foo',
    '${WORKSPACE}/plugins/foo',
    'GET /api/v1/config',
    'POST /v1/chat/completions',
    'GET /oauth/token',
    'see /graphql here',
    '//server/share/x',
    '/single',
  ]) {
    assert.deepEqual(findForeignPaths(`see ${ignored} here`), [], `应忽略: ${ignored}`)
  }
})

test('export：foreignPaths 超过 50 条时只保留前 50 条并给出 warning', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const dshHome = join(fakeHome, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const lines = ['# many foreign paths', '']
  for (let index = 0; index < 55; index += 1) {
    lines.push(`Path ${index}: /srv/dsh-data/item-${String(index).padStart(2, '0')}/file.txt`)
  }
  lines.push('')
  writeTextFile(join(dshHome, 'AGENTS.md'), lines.join('\n'))

  const res = runCli(
    EXPORT_SCRIPT,
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
    { home: fakeHome },
  )
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  const manifest = JSON.parse(readText(join(sync, 'manifest.json')))
  assert.equal(manifest.foreignPaths.length, 50)
  assert.equal(summary.foreignPaths.length, 50)
  assert.equal(manifest.foreignPaths[0], '/srv/dsh-data/item-00/file.txt')
  assert.equal(manifest.foreignPaths[49], '/srv/dsh-data/item-49/file.txt')
  assert.deepEqual(summary.warnings, manifest.warnings)
  assert.ok(
    manifest.warnings.includes('foreignPaths 超过 50 条（共 55 条），只保留前 50 条'),
    JSON.stringify(manifest.warnings),
  )

  const textRes = runCli(
    EXPORT_SCRIPT,
    ['--home', dshHome, '--sync', join(root, 'sync-text'), '--workspace', workspace],
    { home: fakeHome },
  )
  assert.equal(textRes.status, 0, textRes.stderr)
  assert.ok(textRes.stdout.includes('提示: foreignPaths 超过 50 条'), textRes.stdout)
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

test('不支持的平台启动即报错退出 1；--help 仍可用', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  mkdirSync(fakeHome, { recursive: true })
  for (const script of [EXPORT_SCRIPT, IMPORT_SCRIPT]) {
    for (const platformName of ['win32', 'freebsd']) {
      const preload = platformPreload(root, platformName)
      const caseRoot = join(root, `${basename(script)}-${platformName}`)
      const dshHome = join(caseRoot, '.dsh')
      const sync = join(caseRoot, 'sync')
      const workspace = join(caseRoot, 'workspace')
      mkdirSync(workspace, { recursive: true })
      const res = runCli(
        script,
        ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
        { home: fakeHome, nodeArgs: ['--import', preload] },
      )
      assert.equal(res.status, 1, `${basename(script)} ${platformName}: ${res.stdout}${res.stderr}`)
      assert.ok(
        res.stderr.includes(`错误: 本技能只支持 Linux 与 macOS，不支持 ${platformName}。`),
        `${basename(script)} ${platformName}: ${res.stderr}`,
      )
      assert.ok(!existsSync(dshHome), `${basename(script)} ${platformName} 不应创建 DSH 主目录`)
      assert.ok(!existsSync(sync), `${basename(script)} ${platformName} 不应创建同步目录`)

      const helpRes = runCli(script, ['--help'], { home: fakeHome, nodeArgs: ['--import', preload] })
      assert.equal(helpRes.status, 0, `${basename(script)} ${platformName} --help: ${helpRes.stderr}`)
      assert.ok(helpRes.stdout.includes('用法:'), helpRes.stdout)
    }
  }
  for (const platformName of ['linux', 'darwin']) {
    assert.equal(isExportSupportedPlatform(platformName), true, platformName)
    assert.equal(platformSupported(platformName), true, platformName)
  }
  for (const platformName of ['win32', 'freebsd']) {
    assert.equal(isExportSupportedPlatform(platformName), false, platformName)
    assert.equal(platformSupported(platformName), false, platformName)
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
    `Home: ${fwd(target.home)}`,
    `DSH home: ${fwd(target.dshHome)}`,
    `Workspace: ${fwd(target.workspace)}`,
    `Install: ${fwd(join(target.install, 'node_modules', '@deepseek-ai', 'dsh'))}`,
    `/backup${src.home}`,
    `${src.home}2`,
    `/path${src.home}`,
    `/backup${src.dshHome}`,
    `${fwd(target.home)}/.dsh2`,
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
  assert.ok(targetSkill.includes(`Skill data: ${fwd(target.home)}/skill-data`))
  assert.ok(targetSkill.includes('{{USER_CHOICE}}'))
  const targetRef = readText(join(target.dshHome, 'skills', 'my-skill', 'references', 'nested', 'ref.md'))
  for (const snippet of [
    `${fwd(target.workspace)}/plugins/local-plugin-dir/README.md`,
    `${fwd(target.home)}/notes.md`,
    `${fwd(join(target.install, 'node_modules', '@deepseek-ai', 'dsh-tools'))}`,
    '{{KEEP_ME}}',
  ]) {
    assert.ok(targetRef.includes(snippet), `目标 nested ref 缺少: ${snippet}`)
  }
  assert.equal(
    readText(join(target.dshHome, 'skills', 'my-skill', 'scripts', 'run.sh')),
    `#!/bin/sh\necho ${fwd(target.workspace)}/run\n`,
  )
  assert.equal(statSync(join(target.dshHome, 'skills', 'my-skill', 'scripts', 'run.sh')).mode & 0o777, 0o755)
  assert.deepEqual(readFileSync(join(target.dshHome, 'skills', 'my-skill', 'logo.bin')), src.binary)
  assert.ok(!existsSync(join(target.dshHome, 'skills', '.system')))
  assert.ok(!existsSync(join(target.dshHome, 'skills', 'my-skill', 'node_modules')))

  const targetHomePatch = readText(join(target.dshHome, 'cordis.patch.yml'))
  for (const snippet of [
    `# home patch for ${fwd(target.home)}`,
    `workspace: ${fwd(target.workspace)}`,
    `dshHome: ${fwd(target.dshHome)}`,
    `install: ${fwd(join(target.install, 'node_modules', '@deepseek-ai', 'dsh'))}`,
  ]) {
    assert.ok(targetHomePatch.includes(snippet), `目标 home cordis.patch.yml 缺少: ${snippet}`)
  }

  const targetPkg = JSON.parse(readText(join(target.dshHome, 'profiles', 'web', 'package.json')))
  assert.equal(
    targetPkg.dependencies['@deepseek-ai/dsh-tools'],
    `link:${fwd(join(target.install, 'node_modules', '@deepseek-ai', 'dsh-tools'))}`,
  )
  assert.equal(
    targetPkg.dependencies['local-plugin'],
    `link:${fwd(join(target.workspace, 'plugins', 'local-plugin-dir'))}`,
  )
  assert.equal(targetPkg.dependencies['registry-plugin'], '^1.4.0')
  assert.deepEqual(targetPkg.dsh.profile.bundles, ['local-plugin', 'registry-plugin'])

  const targetProfilePatch = readText(join(target.dshHome, 'profiles', 'web', 'cordis.patch.yml'))
  assert.ok(targetProfilePatch.includes(`${fwd(join(target.install, 'node_modules', '@deepseek-ai', 'dsh', 'lib'))}`))
  assert.ok(targetProfilePatch.includes(`workspace: ${fwd(target.workspace)}`))
  assert.ok(targetProfilePatch.includes(`sources: ${fwd(target.home)}/sources`))
  assert.ok(readText(join(target.dshHome, 'profiles', 'web', 'cordis.yml')).includes(`# source home ${fwd(target.dshHome)}`))
  assert.ok(
    readText(join(target.dshHome, 'profiles', 'web', 'pnpm-workspace.yaml')).includes(
      `# workspace ${fwd(target.workspace)}`,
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
  assert.ok(targetAgents.includes(`home file: ${fwd(tHome)}/project/a.txt`))
  assert.ok(targetAgents.includes(`dsh state: ${fwd(tDshHome)}/state.json`))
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
    `declared: ${fwd(targetWorkspace)}\nundeclared: {{HOME}}\nunknown: {{CUSTOM}}\n`,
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
  assert.equal(pkg.dependencies['local-plugin'], `link:${fwd(join(targetWorkspace, 'plugins', 'local-plugin'))}`)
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
  assert.equal(pkg2.dependencies['local-plugin'], `link:${fwd(join(targetWorkspace2, 'plugins', 'local-plugin'))}`)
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
    `# web patch ${fwd(targetWorkspace)}\n`,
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
  assert.equal(readText(join(targetDefault.dshHome, 'AGENTS.md')), `home ${fwd(targetDefault.home)}\n`)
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
    `HOME_PATH=${fwd(targetEnv.home)}\nOPENCODE_GO_API_KEY=secret-${fwd(targetEnv.home)}\nDSH_TEST_KEY=value\n`,
  )
  assert.ok(!existsSync(join(targetEnv.dshHome, '.credentials.yaml')))
})

test('嵌套敏感文件默认不导出（excluded + warning）；--include-env / --include-credentials 分别带出', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const dshHome = join(fakeHome, '.dsh')
  const workspace = join(root, 'workspace')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeJsonFile(join(dshHome, 'profiles', 'web', 'package.json'), { name: 'profile-web' })
  const skillDir = join(dshHome, 'skills', 'my-skill')
  writeTextFile(join(skillDir, 'SKILL.md'), '# My skill\n')
  writeTextFile(join(skillDir, '.env'), `NESTED_PATH=${dshHome}/nested\n`, 0o644)
  writeTextFile(join(skillDir, '.ENV'), `UPPER_PATH=${dshHome}/upper\n`, 0o644)
  writeTextFile(join(skillDir, '.credentials.yaml'), 'credentials:\n  nested: super-secret\n', 0o666)
  const sensitivePaths = [
    'skills/my-skill/.env',
    'skills/my-skill/.ENV',
    'skills/my-skill/.credentials.yaml',
  ]
  const exportBase = ['--home', dshHome, '--workspace', workspace]

  // 1) 默认导出：三个嵌套敏感文件都跳过并记 warning/excluded。
  const syncDefault = join(root, 'sync-default')
  const defaultRes = runCli(
    EXPORT_SCRIPT,
    [...exportBase, '--sync', syncDefault, '--json'],
    { home: fakeHome },
  )
  assert.equal(defaultRes.status, 0, defaultRes.stderr)
  const defaultManifest = JSON.parse(readText(join(syncDefault, 'manifest.json')))
  const defaultFrom = defaultManifest.files.map(file => file.from)
  for (const rel of sensitivePaths) {
    assert.ok(!defaultFrom.includes(rel), `默认不应导出 ${rel}`)
    assert.ok(defaultManifest.excluded.some(item => item.path === rel), `excluded 应记录 ${rel}`)
    assert.ok(
      defaultManifest.warnings.includes(
        `跳过敏感文件: ${rel}（默认不导出；需要时用 --include-env / --include-credentials）`,
      ),
      JSON.stringify(defaultManifest.warnings),
    )
    assert.ok(!existsSync(join(syncDefault, 'home', ...rel.split('/'))), `不应写出 ${rel}`)
  }
  assert.ok(!JSON.stringify(defaultManifest).includes('super-secret'))

  // 2) --include-env：带出 .env 与大小写变体 .ENV（tokenized=true，mode 0600），凭据仍跳过。
  const syncEnv = join(root, 'sync-env')
  const envRes = runCli(
    EXPORT_SCRIPT,
    [...exportBase, '--sync', syncEnv, '--include-env', '--json'],
    { home: fakeHome },
  )
  assert.equal(envRes.status, 0, envRes.stderr)
  const envManifest = JSON.parse(readText(join(syncEnv, 'manifest.json')))
  const envByName = Object.fromEntries(envManifest.files.map(file => [file.from, file]))
  for (const rel of ['skills/my-skill/.env', 'skills/my-skill/.ENV']) {
    assert.ok(envByName[rel], `--include-env 应导出 ${rel}`)
    assert.equal(envByName[rel].tokenized, true)
    assert.equal(envByName[rel].mode & 0o777, 0o600)
    assert.equal(statSync(join(syncEnv, 'home', ...rel.split('/'))).mode & 0o777, 0o600)
    assert.ok(!envManifest.excluded.some(item => item.path === rel))
  }
  assert.equal(
    readText(join(syncEnv, 'home', 'skills', 'my-skill', '.env')),
    'NESTED_PATH={{DSH_HOME}}/nested\n',
  )
  assert.equal(
    readText(join(syncEnv, 'home', 'skills', 'my-skill', '.ENV')),
    'UPPER_PATH={{DSH_HOME}}/upper\n',
  )
  assert.ok(!envByName['skills/my-skill/.credentials.yaml'])
  assert.ok(envManifest.excluded.some(item => item.path === 'skills/my-skill/.credentials.yaml'))
  assert.ok(
    envManifest.warnings.includes(
      '跳过敏感文件: skills/my-skill/.credentials.yaml（默认不导出；需要时用 --include-env / --include-credentials）',
    ),
  )
  assert.ok(!existsSync(join(syncEnv, 'home', 'skills', 'my-skill', '.credentials.yaml')))

  // 3) --include-credentials：凭据原字节带出（tokenized=false、0600），.env 系列仍跳过。
  const syncCred = join(root, 'sync-cred')
  const credRes = runCli(
    EXPORT_SCRIPT,
    [...exportBase, '--sync', syncCred, '--include-credentials', '--json'],
    { home: fakeHome },
  )
  assert.equal(credRes.status, 0, credRes.stderr)
  const credManifest = JSON.parse(readText(join(syncCred, 'manifest.json')))
  const credRecord = credManifest.files.find(file => file.from === 'skills/my-skill/.credentials.yaml')
  assert.ok(credRecord)
  assert.equal(credRecord.tokenized, false)
  assert.equal(credRecord.mode & 0o777, 0o600)
  assert.equal(
    statSync(join(syncCred, 'home', 'skills', 'my-skill', '.credentials.yaml')).mode & 0o777,
    0o600,
  )
  assert.equal(
    readText(join(syncCred, 'home', 'skills', 'my-skill', '.credentials.yaml')),
    'credentials:\n  nested: super-secret\n',
  )
  for (const rel of ['skills/my-skill/.env', 'skills/my-skill/.ENV']) {
    assert.ok(!credManifest.files.some(file => file.from === rel))
    assert.ok(credManifest.excluded.some(item => item.path === rel))
    assert.ok(!existsSync(join(syncCred, 'home', ...rel.split('/'))))
  }

  // 4) 导入 --include-env 的同步目录：嵌套 .env/.ENV 展开并强制 0600。
  const targetHome = join(root, 'target-home')
  const targetDsh = join(targetHome, '.dsh')
  const targetWorkspace = join(root, 'target-workspace')
  mkdirSync(targetDsh, { recursive: true })
  mkdirSync(targetWorkspace, { recursive: true })
  const importRes = runCli(
    IMPORT_SCRIPT,
    ['--home', targetDsh, '--sync', syncEnv, '--workspace', targetWorkspace, '--json'],
    { home: targetHome },
  )
  assert.equal(importRes.status, 0, importRes.stderr)
  assert.equal(
    readText(join(targetDsh, 'skills', 'my-skill', '.env')),
    `NESTED_PATH=${fwd(targetDsh)}/nested\n`,
  )
  assert.equal(statSync(join(targetDsh, 'skills', 'my-skill', '.env')).mode & 0o777, 0o600)
  assert.equal(statSync(join(targetDsh, 'skills', 'my-skill', '.ENV')).mode & 0o777, 0o600)
  assert.ok(!existsSync(join(targetDsh, 'skills', 'my-skill', '.credentials.yaml')))
})

test('POSIX 权限：敏感文件强制 0600、普通文件清除组/其他写位并保留可执行位、零权限回退 0644', t => {
  const root = tempRoot(t)
  const target = createTarget(root, 'target')
  const sync = join(root, 'sync')
  const files = [
    ['AGENTS.md', 'home/AGENTS.md', 'agents\n', 0o666, 0o644],
    ['skills/my-skill/scripts/run.sh', 'home/skills/my-skill/scripts/run.sh', '#!/bin/sh\necho ok\n', 0o777, 0o755],
    ['skills/my-skill/scripts/private.sh', 'home/skills/my-skill/scripts/private.sh', '#!/bin/sh\n', 0o700, 0o700],
    ['skills/my-skill/zero.txt', 'home/skills/my-skill/zero.txt', 'zero\n', 0o000, 0o644],
    ['.env', 'home/.env', 'SECRET=1\n', 0o644, 0o600],
    ['.credentials.yaml', 'home/.credentials.yaml', 'secret: 1\n', 0o666, 0o600],
    ['skills/my-skill/.env', 'home/skills/my-skill/.env', 'NESTED=1\n', 0o644, 0o600],
    ['skills/my-skill/.ENV', 'home/skills/my-skill/.ENV', 'UPPER=1\n', 0o666, 0o600],
    ['skills/my-skill/.credentials.yaml', 'home/skills/my-skill/.credentials.yaml', 'nested: 1\n', 0o644, 0o600],
  ]
  for (const [, path, content] of files) {
    writeTextFile(join(sync, ...path.split('/')), content)
  }
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: files.map(([from, path, , mode]) => ({ path, from, tokenized: false, mode })),
  })
  const res = runCli(
    IMPORT_SCRIPT,
    ['--home', target.dshHome, '--sync', sync, '--workspace', target.workspace, '--json'],
    { home: target.home },
  )
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.files.create, files.length)
  for (const [, path, content, , expectedMode] of files) {
    const dest = join(target.dshHome, ...path.split('/').slice(1))
    assert.equal(readText(dest), content, path)
    assert.equal(statSync(dest).mode & 0o777, expectedMode, path)
  }

  // 纯函数 modeForFile 的边界：敏感 basename 大小写不敏感、清组/其他写位、0 回退 0644、缺省 0600。
  for (const sensitive of [
    '.env',
    '.ENV',
    '.credentials.yaml',
    'skills/s/.env',
    'skills/s/.credentials.yaml',
    'skills/s/.Credentials.YAML',
  ]) {
    assert.equal(modeForFile(sensitive, 0o644), 0o600, sensitive)
    assert.equal(modeForFile(sensitive, 0o666), 0o600, sensitive)
  }
  assert.equal(modeForFile('AGENTS.md', 0o666), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0o777), 0o755)
  assert.equal(modeForFile('AGENTS.md', 0o644), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0o600), 0o600)
  assert.equal(modeForFile('AGENTS.md', 0o022), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0), 0o644)
  assert.equal(modeForFile('skills/s/run.sh', 0o755), 0o755)
  assert.equal(modeForFile('AGENTS.md', undefined), 0o600)
})

test('import 源平台：未知/空串为平台未知，linux↔darwin 不同提示跨端确认，win32 源拒绝且不写目标', t => {
  const root = tempRoot(t)
  const local = osPlatform()
  const other = local === 'linux' ? 'darwin' : 'linux'
  const buildCase = (label, source) => {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const workspace = join(base, 'workspace')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeTextFile(join(sync, 'home', 'AGENTS.md'), 'agents\n')
    const manifest = {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
      ...(source === undefined ? {} : { source }),
    }
    writeJsonFile(join(sync, 'manifest.json'), manifest)
    return { base, fakeHome, workspace, dshHome, sync }
  }

  for (const [label, source] of [
    ['missing-source', undefined],
    ['missing-platform', { hostname: 'unknown', arch: 'x64' }],
    ['empty-platform', { platform: '', arch: 'x64' }],
  ]) {
    const c = buildCase(label, source)
    const args = ['--home', c.dshHome, '--sync', c.sync, '--workspace', c.workspace]
    const jsonRes = runCli(IMPORT_SCRIPT, [...args, '--json'], { home: c.fakeHome })
    assert.equal(jsonRes.status, 0, `${label}: ${jsonRes.stdout}${jsonRes.stderr}`)
    const summary = JSON.parse(jsonRes.stdout)
    assert.deepEqual(summary.platform, { source: null, local, differs: false }, label)
    if (source === undefined) assert.equal(summary.source, null, label)
    const textRes = runCli(IMPORT_SCRIPT, [...args, '--dry-run'], { home: c.fakeHome })
    assert.equal(textRes.status, 0, `${label}: ${textRes.stdout}${textRes.stderr}`)
    assert.ok(textRes.stdout.includes(`源主机平台未知，本机 ${local}`), textRes.stdout)
    assert.ok(!textRes.stdout.includes('平台不同'), textRes.stdout)
  }

  const otherCase = buildCase('other-platform', { platform: other, arch: 'arm64' })
  const otherArgs = [
    '--home', otherCase.dshHome,
    '--sync', otherCase.sync,
    '--workspace', otherCase.workspace,
  ]
  const otherJson = runCli(IMPORT_SCRIPT, [...otherArgs, '--json'], { home: otherCase.fakeHome })
  assert.equal(otherJson.status, 0, `${otherJson.stdout}${otherJson.stderr}`)
  assert.deepEqual(JSON.parse(otherJson.stdout).platform, {
    source: other,
    local,
    differs: true,
  })
  const otherText = runCli(IMPORT_SCRIPT, [...otherArgs, '--dry-run'], { home: otherCase.fakeHome })
  assert.equal(otherText.status, 0, `${otherText.stdout}${otherText.stderr}`)
  assert.ok(otherText.stdout.includes(`平台不同: 源主机 ${other}`), otherText.stdout)
  assert.ok(otherText.stdout.includes(`本机 ${local}`), otherText.stdout)
  assert.ok(otherText.stdout.includes('占位符展开与写入路径统一使用正斜杠'), otherText.stdout)
  assert.ok(otherText.stdout.includes('需要向用户确认跨端事项'), otherText.stdout)
  assert.ok(!otherText.stdout.includes('源主机平台未知'), otherText.stdout)

  const sameCase = buildCase('same-platform', { platform: local, arch: 'x64' })
  const sameArgs = [
    '--home', sameCase.dshHome,
    '--sync', sameCase.sync,
    '--workspace', sameCase.workspace,
  ]
  const sameJson = runCli(IMPORT_SCRIPT, [...sameArgs, '--json'], { home: sameCase.fakeHome })
  assert.equal(sameJson.status, 0, `${sameJson.stdout}${sameJson.stderr}`)
  assert.deepEqual(JSON.parse(sameJson.stdout).platform, {
    source: local,
    local,
    differs: false,
  })
  const sameText = runCli(IMPORT_SCRIPT, [...sameArgs, '--dry-run'], { home: sameCase.fakeHome })
  assert.equal(sameText.status, 0, `${sameText.stdout}${sameText.stderr}`)
  assert.ok(!sameText.stdout.includes('平台不同'), sameText.stdout)
  assert.ok(!sameText.stdout.includes('源主机平台未知'), sameText.stdout)

  // 不支持的源平台（win32）在写入前退出 1，不创建任何目标目录。
  const winBase = join(root, 'win32-source')
  const winHome = join(winBase, 'home')
  const winWorkspace = join(winBase, 'workspace')
  const winDshHome = join(winBase, 'target', '.dsh')
  const winSync = join(winBase, 'sync')
  mkdirSync(winHome, { recursive: true })
  mkdirSync(winWorkspace, { recursive: true })
  writeTextFile(join(winSync, 'home', 'AGENTS.md'), 'agents\n')
  writeJsonFile(join(winSync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    source: { platform: 'win32', arch: 'x64' },
    tokens: [],
    profiles: [],
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
  })
  const winRes = runCli(
    IMPORT_SCRIPT,
    ['--home', winDshHome, '--sync', winSync, '--workspace', winWorkspace],
    { home: winHome },
  )
  assert.equal(winRes.status, 1, `${winRes.stdout}${winRes.stderr}`)
  assert.ok(
    winRes.stderr.includes('错误: 同步目录的源平台不受支持: win32（只支持 linux、darwin）'),
    winRes.stderr,
  )
  assert.ok(!existsSync(join(winBase, 'target')), 'win32 源不应写出任何目标文件')
  assert.ok(!existsSync(winDshHome), 'win32 源不应创建目标 DSH 主目录')

  // 纯函数：平台支持判断、source 平台归一化与拒绝文案。
  assert.equal(isSupportedPlatform('linux'), true)
  assert.equal(isSupportedPlatform('darwin'), true)
  assert.equal(isSupportedPlatform('win32'), false)
  assert.equal(isSupportedPlatform('freebsd'), false)
  assert.deepEqual(
    platformDiffForManifest({ source: { platform: '' } }, { platform: 'linux' }),
    { source: null, local: 'linux', differs: false },
  )
  assert.deepEqual(platformDiffForManifest({}, { platform: 'darwin' }), {
    source: null,
    local: 'darwin',
    differs: false,
  })
  assert.deepEqual(
    platformDiffForManifest({ source: { platform: 'darwin' } }, { platform: 'linux' }),
    { source: 'darwin', local: 'linux', differs: true },
  )
  assert.equal(sourcePlatformError({ source: { platform: 'linux' } }), null)
  assert.equal(sourcePlatformError({ source: { platform: 'darwin' } }), null)
  assert.equal(sourcePlatformError({}), null)
  assert.equal(sourcePlatformError({ source: { platform: '' } }), null)
  assert.equal(
    sourcePlatformError({ source: { platform: 'win32' } }),
    '错误: 同步目录的源平台不受支持: win32（只支持 linux、darwin）',
  )
})

test('same 文件权限修正：--check 权限不一致退出 2，apply chmod 后 --check 退出 0', t => {
  const root = tempRoot(t)
  const target = createTarget(root, 'target')
  const sync = join(root, 'sync')
  const entries = [
    { path: 'home/AGENTS.md', from: 'AGENTS.md', content: 'agents\n', mode: 0o644, wrongMode: 0o666 },
    { path: 'home/.env', from: '.env', content: 'SECRET=1\n', mode: 0o600, wrongMode: 0o644 },
    { path: 'home/skills/s/run.sh', from: 'skills/s/run.sh', content: '#!/bin/sh\n', mode: 0o755, wrongMode: 0o700 },
  ]
  for (const item of entries) {
    writeTextFile(join(sync, ...item.path.split('/')), item.content)
    writeTextFile(join(target.dshHome, ...item.path.split('/').slice(1)), item.content, item.wrongMode)
  }
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: entries.map(({ path, from, mode }) => ({ path, from, tokenized: false, mode })),
  })
  const args = ['--home', target.dshHome, '--sync', sync, '--workspace', target.workspace]
  const expectedMismatches = entries.map(item => ({
    path: item.from,
    expected: item.mode,
    actual: item.wrongMode,
  }))

  const checkBefore = runCli(IMPORT_SCRIPT, [...args, '--check', '--json'], { home: target.home })
  assert.equal(checkBefore.status, 2, `${checkBefore.stdout}${checkBefore.stderr}`)
  const checkBeforeSummary = JSON.parse(checkBefore.stdout)
  assert.equal(checkBeforeSummary.mode, 'check')
  assert.equal(checkBeforeSummary.files.same, entries.length)
  assert.equal(checkBeforeSummary.modeFixed, 0)
  assert.deepEqual(checkBeforeSummary.modeMismatches, expectedMismatches)
  assert.equal(checkBeforeSummary.backupDir, undefined)
  assert.ok(!existsSync(join(target.dshHome, 'config-sync-backups')))
  for (const item of entries) {
    assert.equal(
      statSync(join(target.dshHome, ...item.path.split('/').slice(1))).mode & 0o777,
      item.wrongMode,
    )
  }

  const checkText = runCli(IMPORT_SCRIPT, [...args, '--check'], { home: target.home })
  assert.equal(checkText.status, 2, `${checkText.stdout}${checkText.stderr}`)
  assert.ok(checkText.stdout.includes('文件权限不一致 3 个'), checkText.stdout)
  assert.ok(checkText.stdout.includes('AGENTS.md（期望 0644，当前 0666）'), checkText.stdout)
  assert.ok(checkText.stdout.includes('.env（期望 0600，当前 0644）'), checkText.stdout)
  assert.ok(checkText.stdout.includes('结论: 目标与同步目录的文件权限不一致'), checkText.stdout)

  const dryRes = runCli(IMPORT_SCRIPT, [...args, '--dry-run', '--json'], { home: target.home })
  assert.equal(dryRes.status, 2, `${dryRes.stdout}${dryRes.stderr}`)
  const drySummary = JSON.parse(dryRes.stdout)
  assert.equal(drySummary.mode, 'dry-run')
  assert.equal(drySummary.modeFixed, 0)
  assert.deepEqual(drySummary.modeMismatches, expectedMismatches)
  assert.equal(drySummary.backupDir, undefined)
  for (const item of entries) {
    assert.equal(
      statSync(join(target.dshHome, ...item.path.split('/').slice(1))).mode & 0o777,
      item.wrongMode,
    )
  }

  const applyRes = runCli(IMPORT_SCRIPT, [...args, '--json'], { home: target.home })
  assert.equal(applyRes.status, 0, `${applyRes.stdout}${applyRes.stderr}`)
  const applySummary = JSON.parse(applyRes.stdout)
  assert.equal(applySummary.mode, 'apply')
  assert.equal(applySummary.files.same, entries.length)
  assert.equal(applySummary.files.create, 0)
  assert.equal(applySummary.files.overwrite, 0)
  assert.equal(applySummary.modeFixed, entries.length)
  assert.deepEqual(applySummary.modeMismatches, expectedMismatches)
  assert.equal(applySummary.backupDir, undefined)
  assert.equal(applySummary.backedUp, 0)
  assert.equal(applySummary.createdFiles, 0)
  for (const item of entries) {
    assert.equal(statSync(join(target.dshHome, ...item.path.split('/').slice(1))).mode & 0o777, item.mode)
  }

  const checkAfter = runCli(IMPORT_SCRIPT, [...args, '--check', '--json'], { home: target.home })
  assert.equal(checkAfter.status, 0, `${checkAfter.stdout}${checkAfter.stderr}`)
  const checkAfterSummary = JSON.parse(checkAfter.stdout)
  assert.equal(checkAfterSummary.files.same, entries.length)
  assert.equal(checkAfterSummary.modeFixed, 0)
  assert.deepEqual(checkAfterSummary.modeMismatches, [])
})

test('manifest 路径校验纯函数：结构性非法（不提 Windows）、前缀冲突、重复与 darwin 大小写冲突', () => {
  assert.equal(validateManifestPath('home/AGENTS.md'), null)
  assert.equal(validateManifestPath('home/skills/s/run.sh'), null)
  const invalidPaths = [
    ['', '路径为空'],
    ['home', '必须以 home/ 开头并包含文件路径'],
    ['/etc/passwd', '必须以 home/ 开头并包含文件路径'],
    ['other/evil.txt', '必须以 home/ 开头并包含文件路径'],
    ['home/', '包含空段或 . / .. 段'],
    ['home//evil.txt', '包含空段或 . / .. 段'],
    ['home/./evil.txt', '包含空段或 . / .. 段'],
    ['home/../evil.txt', '包含空段或 . / .. 段'],
    ['home/a/../../evil.txt', '包含空段或 . / .. 段'],
    ['home/..', '包含空段或 . / .. 段'],
  ]
  for (const [badPath, expectedReason] of invalidPaths) {
    assert.equal(validateManifestPath(badPath), expectedReason, JSON.stringify(badPath))
  }
  assert.ok(validateManifestPath('home/foo\\bar').includes('反斜杠'))
  assert.ok(validateManifestPath('home/C:/evil').includes('盘符段'))
  assert.ok(validateManifestPath('home/evil\u0000x').includes('NUL'))
  for (const badPath of ['home/foo\\bar', 'home/C:/evil', 'home/evil\u0000x', '/etc/passwd']) {
    assert.ok(!/windows/i.test(validateManifestPath(badPath)), badPath)
  }

  const valid = [{ path: 'home/AGENTS.md' }, { path: 'home/skills/s/SKILL.md' }]
  assert.equal(validateManifestEntries(valid, { platform: 'linux' }), null)
  assert.equal(validateManifestEntries(valid, { platform: 'darwin' }), null)

  const duplicate = validateManifestEntries(
    [{ path: 'home/AGENTS.md' }, { path: 'home/AGENTS.md' }],
    { platform: 'linux' },
  )
  assert.equal(duplicate.kind, 'duplicate')
  assert.equal(duplicate.message, 'manifest 里有重复的目标路径: home/AGENTS.md')

  const prefix = validateManifestEntries(
    [{ path: 'home/a' }, { path: 'home/a/b' }],
    { platform: 'linux' },
  )
  assert.equal(prefix.kind, 'prefix-conflict')
  assert.equal(prefix.message, 'manifest 里的路径互相冲突（一个是另一个的前缀）: home/a 与 home/a/b')
  const reversePrefix = validateManifestEntries(
    [{ path: 'home/a/b' }, { path: 'home/a' }],
    { platform: 'linux' },
  )
  assert.equal(reversePrefix.kind, 'prefix-conflict')
  assert.equal(reversePrefix.message, 'manifest 里的路径互相冲突（一个是另一个的前缀）: home/a/b 与 home/a')

  // darwin 折叠大小写后也是前缀冲突；linux 原样比较不冲突。
  assert.equal(
    validateManifestEntries([{ path: 'home/A' }, { path: 'home/a/b' }], { platform: 'linux' }),
    null,
  )
  const darwinPrefix = validateManifestEntries(
    [{ path: 'home/A' }, { path: 'home/a/b' }],
    { platform: 'darwin' },
  )
  assert.equal(darwinPrefix.kind, 'prefix-conflict')

  const caseEntries = [{ path: 'home/Skills/A.md' }, { path: 'home/skills/a.md' }]
  assert.equal(validateManifestEntries(caseEntries, { platform: 'linux' }), null)
  const caseConflict = validateManifestEntries(caseEntries, { platform: 'darwin' })
  assert.equal(caseConflict.kind, 'case-conflict')
  assert.equal(caseConflict.path, 'home/skills/a.md')
  assert.equal(caseConflict.other, 'home/Skills/A.md')
  assert.ok(caseConflict.message.includes('darwin'))
  assert.ok(caseConflict.message.includes('仅大小写不同'))
  const forcedCaseInsensitive = validateManifestEntries(caseEntries, {
    platform: 'linux',
    caseInsensitive: true,
  })
  assert.equal(forcedCaseInsensitive.kind, 'case-conflict')

  const invalid = validateManifestEntries([{ path: 'home/foo\\bar' }], { platform: 'linux' })
  assert.equal(invalid.kind, 'invalid')
  assert.ok(invalid.message.includes('home/foo\\bar'))
  assert.ok(!/windows/i.test(invalid.message))
})

test('manifest 路径前缀冲突与重复路径：写入前退出 1 且不写目标', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  for (const [label, paths, expectedMessage] of [
    [
      'prefix',
      ['home/a', 'home/a/b'],
      '错误: manifest 里的路径互相冲突（一个是另一个的前缀）: home/a 与 home/a/b',
    ],
    [
      'reverse-prefix',
      ['home/a/b', 'home/a'],
      '错误: manifest 里的路径互相冲突（一个是另一个的前缀）: home/a/b 与 home/a',
    ],
    [
      'duplicate',
      ['home/AGENTS.md', 'home/AGENTS.md'],
      '错误: manifest 里有重复的目标路径: home/AGENTS.md',
    ],
  ]) {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    // home/a 与 home/a/b 不可能同时作为文件存在于同步目录；校验必须在读取前完成。
    if (paths.includes('home/a')) writeTextFile(join(sync, 'home', 'a'), 'a\n')
    if (paths.includes('home/AGENTS.md')) writeTextFile(join(sync, 'home', 'AGENTS.md'), 'ok\n')
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: paths.map(path => ({
        path,
        from: path.slice('home/'.length),
        tokenized: false,
        mode: 0o644,
      })),
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`)
    assert.ok(res.stderr.includes(expectedMessage), `${label}: ${res.stderr}`)
    assert.ok(!/windows/i.test(res.stderr), `${label}: ${res.stderr}`)
    assert.ok(!existsSync(join(base, 'target')), `${label} 不应写出目标`)
    assert.ok(!existsSync(dshHome), `${label} 不应创建目标 DSH 主目录`)
  }
})

test('manifest.files 中 path 非字符串：写入前退出 1 且不写目标', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const badEntries = [
    ['missing', { from: 'missing', tokenized: false, mode: 0o644 }, 'undefined'],
    ['number', { path: 123, from: 'number', tokenized: false, mode: 0o644 }, '123'],
    ['null', { path: null, from: 'null', tokenized: false, mode: 0o644 }, 'null'],
    ['object', { path: { a: 1 }, from: 'object', tokenized: false, mode: 0o644 }, '{"a":1}'],
    ['array', { path: ['home/AGENTS.md'], from: 'array', tokenized: false, mode: 0o644 }, '["home/AGENTS.md"]'],
  ]
  for (const [label, badEntry, rendered] of badEntries) {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    // 同清单里放一个合法条目：校验必须在读取/写入任何条目之前完成。
    writeTextFile(join(sync, 'home', 'AGENTS.md'), 'ok\n')
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        badEntry,
      ],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: manifest 里的路径不合法: ${rendered}`),
      `${label}: ${res.stderr}`,
    )
    assert.ok(!/windows/i.test(res.stderr), `${label} 报错不应提 Windows: ${res.stderr}`)
    assert.ok(!existsSync(join(base, 'target')), `${label} 不应写出目标文件`)
    assert.ok(!existsSync(dshHome), `${label} 不应创建目标 DSH 主目录`)
  }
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
      fwd(join(target.install, 'node_modules', '@deepseek-ai', 'dsh', 'lib')),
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
  assert.equal(readText(join(target.dshHome, 'AGENTS.md')), `agents ${fwd(target.home)}\n`)
  assert.equal(readText(join(target.dshHome, 'skills', 's2', 'new.md')), `nested ${fwd(target.workspace)}\n`)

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

test('备份：仅新建文件（无覆盖）也创建备份目录，backup.json files 为空、created 列出新建文件', t => {
  const root = tempRoot(t)
  const target = createTarget(root, 'target')
  const sync = join(root, 'sync')
  writeTextFile(join(sync, 'home', 'AGENTS.md'), 'agents\n')
  writeTextFile(join(sync, 'home', 'skills', 's1', 'SKILL.md'), '# skill\n')
  writeTextFile(join(sync, 'home', 'profiles', 'web', 'package.json'), '{"name":"profile-web"}\n')
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    source: { platform: osPlatform() },
    tokens: [],
    profiles: [],
    files: [
      { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
      { path: 'home/skills/s1/SKILL.md', from: 'skills/s1/SKILL.md', tokenized: false, mode: 0o644 },
      { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: false, mode: 0o644 },
    ],
  })
  const args = ['--home', target.dshHome, '--sync', sync, '--workspace', target.workspace]
  const res = runCli(IMPORT_SCRIPT, [...args, '--json'], { home: target.home })
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.files.create, 3)
  assert.equal(summary.files.overwrite, 0)
  assert.equal(summary.files.same, 0)
  assert.equal(summary.createdFiles, 3)
  assert.equal(summary.backedUp, 0)
  assert.ok(typeof summary.backupDir === 'string')
  assert.ok(summary.backupDir.startsWith(join(target.dshHome, 'config-sync-backups')))
  const backup = JSON.parse(readText(join(summary.backupDir, 'backup.json')))
  assert.deepEqual(backup.files, [])
  assert.deepEqual([...backup.created].sort(), [
    'AGENTS.md',
    'profiles/web/package.json',
    'skills/s1/SKILL.md',
  ])
  assert.equal(backup.from, sync)
  assert.deepEqual(readdirSync(summary.backupDir), ['backup.json'])
  assert.equal(readText(join(target.dshHome, 'AGENTS.md')), 'agents\n')
  assert.equal(readText(join(target.dshHome, 'skills', 's1', 'SKILL.md')), '# skill\n')

  // 再导入一次全部 same：不再创建新备份目录。
  const backupsBefore = readdirSync(join(target.dshHome, 'config-sync-backups')).sort()
  const secondRes = runCli(IMPORT_SCRIPT, [...args, '--json'], { home: target.home })
  assert.equal(secondRes.status, 0, secondRes.stderr)
  const second = JSON.parse(secondRes.stdout)
  assert.equal(second.files.same, 3)
  assert.equal(second.backupDir, undefined)
  assert.deepEqual(readdirSync(join(target.dshHome, 'config-sync-backups')).sort(), backupsBefore)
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
    to: `link:${fwd(join(target.workspace, 'rewrite-plugin'))}`,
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
  assert.equal(targetPkg.dependencies['rewrite-plugin'], `link:${fwd(join(target.workspace, 'rewrite-plugin'))}`)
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

test('manifest 路径穿越/反斜杠/盘符段/空段/绝对路径被拒绝且不提 Windows；缺文件与 tool/format 校验', t => {
  const root = tempRoot(t)
  const targetBase = join(root, 'target')
  const targetHome = join(targetBase, 'home')
  const targetDshHome = join(targetHome, '.dsh')
  const workspace = join(root, 'workspace')
  mkdirSync(targetDshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const badPaths = [
    'home/../evil.txt',
    'home/a/../../evil.txt',
    'home/foo\\bar',
    'home/C:/evil.txt',
    'home//evil.txt',
    'home/./evil.txt',
    'home/..',
    'home/evil\u0000x',
    '/etc/passwd',
    'other/evil.txt',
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
    assert.ok(!/windows/i.test(res.stderr), `${JSON.stringify(badPath)} 报错不应提 Windows: ${res.stderr}`)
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

// ---------- 符号链接逃逸、损坏 manifest 与导出写入顺序 ----------

test('import 符号链接逃逸：目标或同步目录里的符号链接指向外部时退出 1，不写目标也不备份', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })

  // 1) 目标 home 子目录 symlink 指向外部：规划阶段退出，不写任何文件、不建备份。
  {
    const base = join(root, 'target-escape')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const external = join(base, 'external')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(join(external, 's1'), { recursive: true })
    chmodSync(join(external, 's1'), 0o755)
    symlinkSync(external, join(dshHome, 'skills'))
    writeTextFile(join(sync, 'home', 'AGENTS.md'), 'ok\n')
    writeTextFile(join(sync, 'home', 'skills', 's1', 'SKILL.md'), '# skill\n')
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        { path: 'home/skills/s1/SKILL.md', from: 'skills/s1/SKILL.md', tokenized: false, mode: 0o644 },
      ],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: 目标路径逃出 DSH 主目录: ${join(dshHome, 'skills', 's1', 'SKILL.md')}`),
      res.stderr,
    )
    assert.ok(!existsSync(join(external, 's1', 'SKILL.md')), '不应写到外部目录')
    assert.ok(!existsSync(join(dshHome, 'AGENTS.md')), '不应部分写入合法文件')
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
    assert.equal(statSync(join(external, 's1')).mode & 0o777, 0o755, '不应改写外部目录权限')
  }

  // 2) 同步目录里的源文件 symlink 指向外部：读取前退出，不写目标也不备份。
  {
    const base = join(root, 'source-escape')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const external = join(base, 'external')
    const sync = join(base, 'sync')
    const outsideFile = join(external, 'secret.txt')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeTextFile(outsideFile, 'secret\n', 0o600)
    mkdirSync(join(sync, 'home'), { recursive: true })
    symlinkSync(outsideFile, join(sync, 'home', 'AGENTS.md'))
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes('错误: 同步目录里的路径逃出同步目录: home/AGENTS.md'),
      res.stderr,
    )
    assert.ok(!existsSync(join(dshHome, 'AGENTS.md')), '不应把外部内容写进目标')
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
    assert.equal(statSync(outsideFile).mode & 0o777, 0o600, '不应改写外部文件权限')
  }

  // 3) 目标文件本身是指向 home 外部的符号链接：同样拒绝，且不改外部文件内容与权限。
  {
    const base = join(root, 'target-file-escape')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const external = join(base, 'external')
    const sync = join(base, 'sync')
    const outsideFile = join(external, 'outside.txt')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeTextFile(outsideFile, 'keep\n', 0o600)
    symlinkSync(outsideFile, join(dshHome, 'AGENTS.md'))
    writeTextFile(join(sync, 'home', 'AGENTS.md'), 'new\n')
    writeJsonFile(join(sync, 'manifest.json'), {
      format: 2,
      tool: 'dsh-config-sync',
      tokens: [],
      profiles: [],
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
    })
    const res = runCli(
      IMPORT_SCRIPT,
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: 目标路径逃出 DSH 主目录: ${join(dshHome, 'AGENTS.md')}`),
      res.stderr,
    )
    assert.equal(readText(outsideFile), 'keep\n', '不应覆盖外部文件')
    assert.equal(statSync(outsideFile).mode & 0o777, 0o600, '不应改写外部文件权限')
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
  }
})

test('export 已有 manifest.json 损坏：退出 1 且不写任何文件', t => {
  const root = tempRoot(t)
  const base = join(root, 'source')
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(base, 'workspace')
  const sync = join(base, 'sync')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'first\n')
  const exportArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
  const first = runCli(EXPORT_SCRIPT, [...exportArgs, '--json'], { home })
  assert.equal(first.status, 0, first.stderr)
  const agentsBefore = readText(join(sync, 'home', 'AGENTS.md'))
  const manifestDirBefore = readdirSync(sync).sort()

  // 源文件改了、sync/manifest.json 损坏：必须报错退出，不能当作没有 manifest 继续覆盖。
  writeTextFile(join(dshHome, 'AGENTS.md'), 'second\n')
  const brokenManifest = '{ 这不是合法 JSON\n'
  writeTextFile(join(sync, 'manifest.json'), brokenManifest)
  const res = runCli(EXPORT_SCRIPT, [...exportArgs, '--json'], { home })
  assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
  assert.ok(
    res.stderr.includes(`错误: ${join(sync, 'manifest.json')} 不是合法 JSON`),
    res.stderr,
  )
  assert.equal(readText(join(sync, 'manifest.json')), brokenManifest, '不应覆盖损坏的 manifest.json')
  assert.equal(readText(join(sync, 'home', 'AGENTS.md')), agentsBefore, '不应写入新导出的文件')
  assert.deepEqual(readdirSync(sync).sort(), manifestDirBefore, '不应新增或删除同步目录条目')
})

test('export 先写新 manifest 再清理旧文件：清理失败时 manifest 已是本次的新清单', t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('以 root 运行时只读目录无法阻止删除')
    return
  }
  const root = tempRoot(t)
  const base = join(root, 'source')
  const home = join(base, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(base, 'workspace')
  const sync = join(base, 'sync')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents one\n')
  writeTextFile(join(dshHome, 'skills', 'old', 'SKILL.md'), '# old\n')
  const exportArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
  const first = runCli(EXPORT_SCRIPT, [...exportArgs, '--json'], { home })
  assert.equal(first.status, 0, first.stderr)
  const firstManifest = JSON.parse(readText(join(sync, 'manifest.json')))
  assert.deepEqual(
    firstManifest.files.map(file => file.from).sort(),
    ['AGENTS.md', 'skills/old/SKILL.md'],
  )

  // 源端删除旧技能；把同步目录里的旧文件所在目录设为只读，让清理阶段必然失败。
  rmSync(join(dshHome, 'skills', 'old'), { recursive: true, force: true })
  const oldDir = join(sync, 'home', 'skills', 'old')
  chmodSync(oldDir, 0o555)
  let res
  try {
    res = runCli(EXPORT_SCRIPT, [...exportArgs, '--json'], { home })
  } finally {
    chmodSync(oldDir, 0o755)
  }
  assert.notEqual(res.status, 0, `${res.stdout}${res.stderr}`)
  const manifestAfter = JSON.parse(readText(join(sync, 'manifest.json')))
  assert.deepEqual(
    manifestAfter.files.map(file => file.from),
    ['AGENTS.md'],
    'manifest 必须在清理旧文件之前写入',
  )
  assert.equal(readText(join(sync, 'home', 'AGENTS.md')), 'agents one\n')
  assert.ok(existsSync(join(oldDir, 'SKILL.md')), '清理失败时旧文件应保留，便于重跑')
})
