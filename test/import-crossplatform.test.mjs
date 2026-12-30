// dsh-config-import POSIX 回归测试（Linux / macOS）。
// 只在 /tmp 下的临时目录里读写；不触碰真实 ~/.dsh，不执行宿主 dsh。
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
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { arch as osArch, platform as osPlatform, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  collectInstalls,
  detectDshInstallFromCli,
  detectDshVersion,
  expandText,
  findDshExecutables,
  fwd,
  isInside,
  isMainModule,
  isSupportedPlatform,
  modeForFile,
  parsePathEntries,
  platformDiffForManifest,
  reconcileProfileJson,
  resolveLinkTarget,
  sourcePlatformError,
  unsupportedPlatformMessage,
  validateManifestEntries,
  validateManifestPath,
  writeFileAtomic,
} from '../.agents/skills/dsh-config-import/scripts/import.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const IMPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-import', 'scripts', 'import.mjs')

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-import-posix-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeTextFile(filePath, content, mode = 0o644) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  chmodSync(filePath, mode)
}

function writeJsonFile(filePath, value) {
  writeTextFile(filePath, JSON.stringify(value, null, 2) + '\n')
}

function modeOf(filePath) {
  return statSync(filePath).mode & 0o777
}

function emptyPathDir(root) {
  const dir = join(root, 'empty-bin')
  mkdirSync(dir, { recursive: true })
  return dir
}

function runImport(args, { home, path, env = {}, cwd = ROOT, nodeArgs = [], script = IMPORT_SCRIPT } = {}) {
  const baseEnv = { ...process.env }
  for (const key of Object.keys(baseEnv)) {
    if (key.toLowerCase() === 'path') delete baseEnv[key]
  }
  const result = spawnSync(process.execPath, [...nodeArgs, script, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...baseEnv,
      HOME: home,
      DSH_HOME: '',
      DSH_CONFIG_SYNC_DIR: '',
      PATH: path,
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

function writeSourceFile(syncDir, relativePath, content, mode = 0o644) {
  writeTextFile(join(syncDir, ...relativePath.split('/')), content, mode)
}

function writeManifest(syncDir, manifest) {
  writeJsonFile(join(syncDir, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: [],
    ...manifest,
  })
}

// ---------- 入口与平台 ----------

test('入口平台检查：仅支持 linux/darwin，不支持平台退出 1 且 --help 仍可用', t => {
  assert.equal(isSupportedPlatform('linux'), true)
  assert.equal(isSupportedPlatform('darwin'), true)
  assert.equal(isSupportedPlatform('win32'), false)
  assert.equal(isSupportedPlatform('freebsd'), false)
  assert.equal(isSupportedPlatform(), osPlatform() === 'linux' || osPlatform() === 'darwin')
  assert.equal(unsupportedPlatformMessage('win32'), '错误: 本技能只支持 Linux 与 macOS，不支持 win32。')
  assert.equal(unsupportedPlatformMessage('freebsd'), '错误: 本技能只支持 Linux 与 macOS，不支持 freebsd。')

  const root = tempRoot(t)
  const patch = join(root, 'patch-platform-win32.mjs')
  writeTextFile(patch, "Object.defineProperty(process, 'platform', { value: 'win32' })\n")
  const fakeHome = join(root, 'home')
  mkdirSync(fakeHome, { recursive: true })
  const path = emptyPathDir(root)

  const blocked = runImport([], { home: fakeHome, path, nodeArgs: ['--import', patch] })
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.equal(blocked.stderr.trim(), '错误: 本技能只支持 Linux 与 macOS，不支持 win32。')
  assert.equal(blocked.stdout, '')

  const help = runImport(['--help'], { home: fakeHome, path, nodeArgs: ['--import', patch] })
  assert.equal(help.status, 0, help.stderr)
  assert.ok(help.stdout.includes('用法: node import.mjs [选项]'), help.stdout)
  assert.ok(help.stdout.includes('只支持 Linux 与 macOS'), help.stdout)
})

test('isInside 与 fwd：POSIX 语义，字面反斜杠保持原样', t => {
  const root = tempRoot(t)
  const parent = join(root, 'parent')
  assert.equal(isInside(parent, parent), true)
  assert.equal(isInside(join(parent, 'child'), parent), true)
  // 旧实现用 rel.startsWith('..') 会把 ..foo 误判成目录外。
  assert.equal(isInside(join(parent, '..foo'), parent), true)
  assert.equal(isInside(join(parent, '..foo', 'bar.md'), parent), true)
  assert.equal(isInside(join(parent, '..'), parent), false)
  assert.equal(isInside(join(parent, '..', 'sibling'), parent), false)
  assert.equal(isInside(join(root, 'parent2', 'x'), parent), false)
  assert.equal(isInside(join(root, 'other'), parent), false)

  const posixLike = '/home/user/weird\\name'
  assert.equal(fwd(posixLike), posixLike)
  assert.equal(fwd(posixLike, { platform: 'linux' }), posixLike)
  assert.equal(fwd(posixLike, { platform: 'darwin' }), posixLike)
  assert.equal(fwd('relative\\path\\name'), 'relative\\path\\name')
})

test('isMainModule：相对 argv[1]、符号链接与按平台决定的大小写比较', t => {
  const root = tempRoot(t)
  const script = join(root, 'script.mjs')
  writeTextFile(script, '// script\n')
  assert.equal(isMainModule({ argv1: script, modulePath: script }), true)
  assert.equal(isMainModule({ argv1: relative(process.cwd(), script), modulePath: script }), true)
  assert.equal(isMainModule({ argv1: undefined, modulePath: script }), false)
  assert.equal(isMainModule({ argv1: '', modulePath: script }), false)
  assert.equal(isMainModule({ argv1: join(root, 'other.mjs'), modulePath: script }), false)

  const upper = join(root, 'SCRIPT.MJS')
  assert.equal(isMainModule({ argv1: upper, modulePath: script, caseInsensitive: true }), true)
  assert.equal(isMainModule({ argv1: upper, modulePath: script, caseInsensitive: false }), false)
  assert.equal(isMainModule({ argv1: upper, modulePath: script }), osPlatform() === 'darwin')

  const link = join(root, 'link.mjs')
  symlinkSync(script, link)
  assert.equal(isMainModule({ argv1: link, modulePath: script }), true)
  assert.equal(isMainModule({ argv1: link, modulePath: link }), true)
})

// ---------- 写入与权限 ----------

test('writeFileAtomic：同目录 tmp 按 mode 创建、rename、chmod 与失败清理', t => {
  const root = tempRoot(t)
  const dest = join(root, 'nested', 'config.json')
  writeFileAtomic(dest, Buffer.from('hello'), 0o600)
  assert.equal(readFileSync(dest, 'utf8'), 'hello')
  assert.equal(modeOf(dest), 0o600)
  assert.deepEqual(readdirSync(dirname(dest)).filter(name => name.includes('.tmp-')), [])

  const calls = []
  const dest2 = join(root, 'atomic.json')
  writeFileAtomic(dest2, 'atomic', 0o640, {
    writeFile: (file, data, options) => {
      calls.push(['write', options?.mode])
      writeFileSync(file, data, options)
    },
    chmod: (file, mode) => {
      calls.push(['chmod', mode])
      chmodSync(file, mode)
    },
  })
  assert.deepEqual(calls, [['write', 0o640], ['chmod', 0o640], ['chmod', 0o640]])
  assert.equal(readFileSync(dest2, 'utf8'), 'atomic')
  assert.equal(modeOf(dest2), 0o640)
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.tmp-')), [])

  let chmodCalls = 0
  writeFileAtomic(join(root, 'no-mode.json'), 'x', undefined, {
    chmod: () => {
      chmodCalls += 1
    },
  })
  assert.equal(chmodCalls, 0)

  const writeFail = join(root, 'write-fail.json')
  assert.throws(() => {
    writeFileAtomic(writeFail, 'x', 0o600, {
      writeFile: file => {
        writeFileSync(file, 'partial')
        throw new Error('disk full')
      },
    })
  }, /disk full/u)
  assert.ok(!existsSync(writeFail))
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.tmp-')), [])

  const renameFail = join(root, 'rename-fail.json')
  assert.throws(() => {
    writeFileAtomic(renameFail, 'x', 0o600, {
      rename: () => {
        const error = new Error('locked')
        error.code = 'EPERM'
        throw error
      },
    })
  }, /locked/u)
  assert.ok(!existsSync(renameFail))
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.tmp-')), [])

  const chmodFail = join(root, 'chmod-fail.json')
  assert.throws(() => {
    writeFileAtomic(chmodFail, 'x', 0o600, {
      chmod: () => {
        throw new Error('chmod denied')
      },
    })
  }, /chmod denied/u)
  assert.ok(!existsSync(chmodFail))
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.tmp-')), [])
})

test('modeForFile、platformDiffForManifest 与 sourcePlatformError：POSIX 权限与源平台契约', () => {
  assert.equal(modeForFile('.env', 0o644), 0o600)
  assert.equal(modeForFile('.credentials.yaml', 0o666), 0o600)
  assert.equal(modeForFile('skills/my-skill/.env', 0o644), 0o600)
  assert.equal(modeForFile('skills/my-skill/.ENV', 0o666), 0o600)
  assert.equal(modeForFile('skills/my-skill/.Credentials.YAML', 0o666), 0o600)
  assert.equal(modeForFile('AGENTS.md', 0o644, { platform: 'linux' }), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0o666, { platform: 'darwin' }), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0o664), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0o622), 0o600)
  assert.equal(modeForFile('skills/s/run.sh', 0o777), 0o755)
  assert.equal(modeForFile('skills/s/run.sh', 0o755), 0o755)
  assert.equal(modeForFile('AGENTS.md', 0o000), 0o644)
  assert.equal(modeForFile('AGENTS.md', 0o022), 0o644)
  assert.equal(modeForFile('AGENTS.md', undefined), 0o600)

  assert.deepEqual(platformDiffForManifest({}, { platform: 'linux' }), {
    source: null,
    local: 'linux',
    differs: false,
  })
  assert.deepEqual(platformDiffForManifest({ source: { platform: '' } }, { platform: 'linux' }), {
    source: null,
    local: 'linux',
    differs: false,
  })
  assert.deepEqual(platformDiffForManifest({ source: { platform: '   ' } }, { platform: 'linux' }), {
    source: null,
    local: 'linux',
    differs: false,
  })
  assert.deepEqual(platformDiffForManifest({ source: { platform: 'linux' } }, { platform: 'linux' }), {
    source: 'linux',
    local: 'linux',
    differs: false,
  })
  assert.deepEqual(platformDiffForManifest({ source: { platform: 'darwin' } }, { platform: 'linux' }), {
    source: 'darwin',
    local: 'linux',
    differs: true,
  })
  assert.deepEqual(platformDiffForManifest({ source: { platform: 'linux' } }, { platform: 'darwin' }), {
    source: 'linux',
    local: 'darwin',
    differs: true,
  })
  assert.deepEqual(platformDiffForManifest({ source: { platform: null } }, { platform: 'darwin' }), {
    source: null,
    local: 'darwin',
    differs: false,
  })

  assert.equal(sourcePlatformError({}), null)
  assert.equal(sourcePlatformError({ source: { platform: '' } }), null)
  assert.equal(sourcePlatformError({ source: { platform: 'linux' } }), null)
  assert.equal(sourcePlatformError({ source: { platform: 'darwin' } }), null)
  assert.equal(
    sourcePlatformError({ source: { platform: 'win32' } }),
    '错误: 同步目录的源平台不受支持: win32（只支持 linux、darwin）',
  )
  assert.equal(
    sourcePlatformError({ source: { platform: 'freebsd' } }),
    '错误: 同步目录的源平台不受支持: freebsd（只支持 linux、darwin）',
  )
})

// ---------- manifest 路径校验 ----------

test('validateManifestPath：POSIX 结构性路径校验与原因文案', () => {
  for (const good of [
    'home/AGENTS.md',
    'home/skills/my-skill/SKILL.md',
    'home/a b/c.txt',
    'home/foo:bar',
    'home/CON',
    'home/COM10.txt',
    'home/trailing.',
    'home/trailing ',
    'home/foo.bar.baz',
  ]) {
    assert.equal(validateManifestPath(good), null, good)
  }
  for (const bad of [
    '',
    'home',
    'profiles/x',
    '/home/AGENTS.md',
    'home/../evil',
    'home/a/../../evil',
    'home//x',
    'home/./x',
    'home/a\\b',
    'home/C:/x',
    'home/a\u0000b',
    'home/a\nb',
    'home/a\rb',
    'home/a\tb',
    'home/a\u0001b',
    'home/a\u001fb',
  ]) {
    const reason = validateManifestPath(bad)
    assert.notEqual(reason, null, JSON.stringify(bad))
    assert.ok(!reason.includes('Windows'), reason)
  }
  for (const bad of ['home/a\nb', 'home/a\u0001b', 'home/a\u0000b']) {
    assert.ok(validateManifestPath(bad).includes('控制字符'), JSON.stringify(bad))
  }
  assert.ok(validateManifestPath('home/a\u0000b').includes('NUL'))
})

test('validateManifestEntries：重复、大小写冲突（仅 darwin）、前缀冲突与结构性非法', () => {
  const caseEntries = [{ path: 'home/AGENTS.md' }, { path: 'home/agents.md' }]
  const darwinConflict = validateManifestEntries(caseEntries, { platform: 'darwin' })
  assert.equal(darwinConflict.kind, 'case-conflict')
  assert.ok(darwinConflict.message.includes('home/AGENTS.md'))
  assert.ok(darwinConflict.message.includes('home/agents.md'))
  assert.ok(darwinConflict.message.includes('darwin'))
  assert.ok(!darwinConflict.message.includes('Windows'))
  assert.equal(validateManifestEntries(caseEntries, { platform: 'darwin', caseInsensitive: false }), null)
  assert.equal(validateManifestEntries(caseEntries, { platform: 'linux' }), null)
  assert.equal(validateManifestEntries(caseEntries, { platform: 'linux', caseInsensitive: true }).kind, 'case-conflict')

  const dup = validateManifestEntries(
    [{ path: 'home/AGENTS.md' }, { path: 'home/AGENTS.md' }],
    { platform: 'linux' },
  )
  assert.equal(dup.kind, 'duplicate')
  assert.ok(dup.message.includes('重复的目标路径'))

  const invalid = validateManifestEntries(
    [{ path: 'home/AGENTS.md' }, { path: 'home/bad\\name' }],
    { platform: 'linux' },
  )
  assert.equal(invalid.kind, 'invalid')
  assert.equal(invalid.path, 'home/bad\\name')
  assert.ok(invalid.message.startsWith('manifest 里的路径不合法:'))
  assert.equal(validateManifestEntries([{ path: 'other/x' }], { platform: 'linux' }).kind, 'invalid')
  assert.equal(validateManifestEntries([{ path: '/etc/passwd' }], { platform: 'linux' }).kind, 'invalid')

  for (const [entry, rendered] of [
    [{ path: 42 }, '42'],
    [{ path: null }, 'null'],
    [{ path: ['home/AGENTS.md'] }, '["home/AGENTS.md"]'],
    [{ path: { a: 1 } }, '{"a":1}'],
    [{ path: true }, 'true'],
    [{ from: 'missing' }, 'undefined'],
  ]) {
    const nonString = validateManifestEntries([entry], { platform: 'linux' })
    assert.equal(nonString.kind, 'invalid', rendered)
    assert.equal(nonString.message, `manifest 里的路径不合法: ${rendered}`)
    assert.ok(!nonString.message.includes('Windows'))
  }

  const prefix = validateManifestEntries(
    [{ path: 'home/a' }, { path: 'home/a/b' }],
    { platform: 'linux' },
  )
  assert.equal(prefix.kind, 'prefix-conflict')
  assert.equal(prefix.message, 'manifest 里的路径互相冲突（一个是另一个的前缀）: home/a 与 home/a/b')

  const prefixReverse = validateManifestEntries(
    [{ path: 'home/a/b' }, { path: 'home/a' }],
    { platform: 'linux' },
  )
  assert.equal(prefixReverse.kind, 'prefix-conflict')
  assert.equal(prefixReverse.message, 'manifest 里的路径互相冲突（一个是另一个的前缀）: home/a/b 与 home/a')

  // 前缀必须按路径段边界判断：home/a 与 home/ab 不冲突。
  assert.equal(
    validateManifestEntries([{ path: 'home/a' }, { path: 'home/ab' }], { platform: 'linux' }),
    null,
  )
  assert.equal(
    validateManifestEntries([{ path: 'home/A' }, { path: 'home/a/b' }], { platform: 'linux' }),
    null,
  )
  const darwinPrefix = validateManifestEntries(
    [{ path: 'home/A' }, { path: 'home/a/b' }],
    { platform: 'darwin' },
  )
  assert.equal(darwinPrefix.kind, 'prefix-conflict')
  assert.equal(darwinPrefix.message, 'manifest 里的路径互相冲突（一个是另一个的前缀）: home/A 与 home/a/b')
})

// ---------- 文本展开、link 适配与补装 ----------

test('expandText：只展开声明且可用的占位符，未声明/未识别保持原样', () => {
  const tokens = new Map([['HOME', '/home/alice'], ['WORKSPACE', '/home/alice/proj']])
  const declared = new Set(['HOME', 'WORKSPACE', 'DSH_INSTALL'])
  const input = 'a={{HOME}}/x b={{WORKSPACE}} c={{DSH_INSTALL}} d={{OTHER}} e={{lower}} {{HOME}}'
  const out = expandText(input, tokens, declared)
  assert.equal(
    out.text,
    'a=/home/alice/x b=/home/alice/proj c={{DSH_INSTALL}} d={{OTHER}} e={{lower}} /home/alice',
  )
  assert.deepEqual(out.unresolved, ['DSH_INSTALL'])
})

test('resolveLinkTarget 与 reconcileProfileJson：POSIX link 解析、workspaceRelative 校验与并集', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  const pluginDir = join(workspace, 'plugins', 'my-plugin')
  const otherDir = join(workspace, 'plugins', 'other')
  const hiddenDir = join(workspace, '..hidden')
  const byNameDir = join(workspace, 'byname')
  const literalDir = join(workspace, 'literal\\dir')
  mkdirSync(pluginDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  mkdirSync(hiddenDir, { recursive: true })
  mkdirSync(byNameDir, { recursive: true })
  mkdirSync(literalDir, { recursive: true })
  mkdirSync(join(root, 'outside', 'escape'), { recursive: true })
  mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
  writeJsonFile(join(home, 'profiles', 'web', 'package.json'), {
    dependencies: { 'local-only': '^1.0.0', 'my-plugin': '^0.0.1' },
    dsh: { profile: { bundles: ['local-bundle', 'web'] } },
  })

  const mixedTarget = workspace + '\\plugins\\my-plugin'
  assert.equal(resolveLinkTarget(pluginDir), pluginDir)
  assert.equal(resolveLinkTarget(literalDir), literalDir)
  assert.equal(resolveLinkTarget(mixedTarget), undefined)
  assert.equal(resolveLinkTarget(''), undefined)

  const oldOther = join(root, 'old-other-missing')
  const incoming = {
    name: 'profile-web',
    dependencies: {
      'my-plugin': 'link:' + pluginDir,
      'other': 'link:' + oldOther,
      'dotdot': 'link:' + join(root, 'old-dotdot-missing'),
      'escape': 'link:' + join(root, 'old-escape-missing'),
      'foreign': 'link:/foreign/host/plugins/foreign',
      'literal-backslash': 'link:' + literalDir,
      'byname': 'link:' + join(root, 'old-byname-missing'),
      'bs-rel': 'link:' + join(root, 'old-bs-rel-missing'),
    },
    dsh: { profile: { bundles: ['web', 'incoming-bundle'] } },
  }
  const manifest = {
    localPlugins: [
      { name: 'other', version: '1.0.0', workspaceRelative: 'plugins/other' },
      { name: 'dotdot', version: '1.0.0', workspaceRelative: '..hidden' },
      { name: 'escape', version: '0.1.0', workspaceRelative: '../outside' },
      { name: 'foreign', version: '2.0.0' },
      { name: 'bs-rel', version: '3.0.0', workspaceRelative: 'plugins\\other' },
    ],
  }
  const result = reconcileProfileJson('web', JSON.stringify(incoming), { home, workspace, manifest })
  assert.equal(result.pkg.dependencies['my-plugin'], 'link:' + pluginDir)
  assert.equal(result.pkg.dependencies['other'], 'link:' + otherDir)
  assert.equal(result.pkg.dependencies['dotdot'], 'link:' + hiddenDir)
  assert.equal(result.pkg.dependencies['byname'], 'link:' + byNameDir)
  assert.equal(result.pkg.dependencies['foreign'], 'link:/foreign/host/plugins/foreign')
  assert.equal(result.pkg.dependencies['literal-backslash'], 'link:' + literalDir)
  assert.equal(result.pkg.dependencies['local-only'], '^1.0.0')
  assert.deepEqual(result.pkg.dsh.profile.bundles, ['web', 'incoming-bundle', 'local-bundle'])

  const rewrites = Object.fromEntries(result.rewrites.map(item => [item.name, item]))
  assert.equal(rewrites['my-plugin'], undefined)
  assert.equal(rewrites['other'].from, oldOther)
  assert.equal(rewrites['other'].to, 'link:' + otherDir)
  assert.equal(rewrites['dotdot'].to, 'link:' + hiddenDir)
  assert.equal(rewrites['byname'].to, 'link:' + byNameDir)
  assert.equal(rewrites['literal-backslash'], undefined)
  assert.equal(rewrites['foreign'], undefined)

  const missingByName = Object.fromEntries(result.missing.map(item => [item.name, item]))
  assert.deepEqual(Object.keys(missingByName).sort(), ['bs-rel', 'escape', 'foreign'])
  assert.equal(missingByName['foreign'].target, '/foreign/host/plugins/foreign')
  assert.equal(missingByName['foreign'].version, '2.0.0')
  assert.equal(missingByName['foreign'].spec, 'foreign@2.0.0')
  assert.equal(missingByName['escape'].workspaceRelative, '../outside')
  // 反斜杠不再当分隔符：workspaceRelative 里的反斜杠不会解析到 workspace/plugins/other。
  assert.equal(result.pkg.dependencies['bs-rel'], 'link:' + join(root, 'old-bs-rel-missing'))
  assert.equal(missingByName['bs-rel'].workspaceRelative, 'plugins\\other')
  assert.equal(JSON.parse(result.text).dependencies.other, 'link:' + otherDir)
})

test('collectInstalls：POSIX link 判定与大小写按平台（linux 敏感、darwin 不敏感）', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(join(profileDir, 'node_modules', 'wired'), { recursive: true })
  mkdirSync(join(profileDir, 'node_modules', 'registry-wired'), { recursive: true })
  const existing = join(root, 'plugins', 'existing')
  mkdirSync(existing, { recursive: true })
  const missing = join(root, 'missing-plugin-dir')
  const missingNodeModules = join(root, 'missing-node-modules')
  const pkg = {
    dependencies: {
      'existing-missing-wire': 'link:' + existing,
      'wired': 'link:' + existing,
      'missing': 'link:' + missing,
      'dsh-posix-internal': 'link:' + join(missingNodeModules, 'node_modules', '@deepseek-ai', 'dsh'),
      'dsh-case-upper': 'link:' + join(missingNodeModules, 'node_modules', '@DeepSeek-AI', 'DSH'),
      'registry-missing': '^1.0.0',
      'registry-wired': '^2.0.0',
    },
  }
  const installs = collectInstalls('web', pkg, home)
  const byName = Object.fromEntries(installs.map(item => [item.name, item]))
  assert.equal(byName['existing-missing-wire'].reason, 'not-linked')
  assert.equal(byName['existing-missing-wire'].target, existing)
  assert.equal(byName['wired'], undefined)
  assert.equal(byName['missing'].reason, 'broken-link')
  assert.equal(byName['missing'].target, missing)
  assert.equal(byName['dsh-posix-internal'].reason, 'dsh-install-mismatch')
  assert.equal(byName['dsh-case-upper'].reason, osPlatform() === 'darwin' ? 'dsh-install-mismatch' : 'broken-link')
  assert.equal(byName['registry-missing'].reason, 'not-installed')
  assert.equal(byName['registry-missing'].spec, 'registry-missing@^1.0.0')
  assert.equal(byName['registry-wired'], undefined)

  const linuxInstalls = collectInstalls('web', pkg, home, { platform: 'linux' })
  assert.equal(linuxInstalls.find(item => item.name === 'dsh-case-upper').reason, 'broken-link')
  const darwinInstalls = collectInstalls('web', pkg, home, { platform: 'darwin' })
  assert.equal(darwinInstalls.find(item => item.name === 'dsh-case-upper').reason, 'dsh-install-mismatch')
})

test('PATH 解析、dsh 可执行探测与 detectDshVersion：POSIX 冒号分隔、X_OK、包根优先、无 shell 回退', t => {
  assert.deepEqual(parsePathEntries('/usr/bin:/opt/x y/bin::'), ['/usr/bin', '/opt/x y/bin'])
  // POSIX PATH 里引号是合法文件名字符，不剥离成对双引号。
  assert.deepEqual(parsePathEntries('/usr/bin:"/opt/quoted dir":'), ['/usr/bin', '"/opt/quoted dir"'])
  assert.deepEqual(parsePathEntries('"/quoted":/plain'), ['"/quoted"', '/plain'])
  assert.deepEqual(parsePathEntries('/usr/bin;/opt'), ['/usr/bin;/opt'])
  assert.deepEqual(parsePathEntries('::'), [])
  assert.deepEqual(parsePathEntries(undefined), [])

  const root = tempRoot(t)
  const binDir = join(root, 'bin with space')
  mkdirSync(binDir, { recursive: true })
  const marker = join(root, 'executed.txt')
  const dshPath = join(binDir, 'dsh')
  writeTextFile(dshPath, '#!/bin/sh\necho executed > "' + marker + '"\necho 9.9.9\n', 0o755)
  const pkgDir = join(binDir, 'node_modules', '@deepseek-ai', 'dsh')
  writeJsonFile(join(pkgDir, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3' })
  const nonExecDir = join(root, 'nonexec')
  mkdirSync(nonExecDir, { recursive: true })
  writeTextFile(join(nonExecDir, 'dsh'), '#!/bin/sh\necho nope\n', 0o644)
  const dirNamedDsh = join(root, 'dir-dsh')
  mkdirSync(join(dirNamedDsh, 'dsh'), { recursive: true })

  const path = ':' + nonExecDir + '::' + binDir + ':' + dirNamedDsh
  assert.deepEqual(findDshExecutables({ path, env: {} }), [realpathSync(dshPath)])
  assert.ok(!existsSync(marker), '探测与定位包根时不应执行 dsh')
  assert.equal(detectDshInstallFromCli({ path, env: {} }), realpathSync(pkgDir))
  assert.ok(!existsSync(marker), '定位包根时不应执行 dsh')
  assert.deepEqual(findDshExecutables({ path: nonExecDir, env: {} }), [])
  assert.equal(detectDshInstallFromCli({ path: join(root, 'no-such-bin'), env: {} }), undefined)

  assert.equal(detectDshVersion(pkgDir, { env: { PATH: join(root, 'no-such-bin') } }), '1.2.3')
  const noVersionDir = join(root, 'no-version')
  writeJsonFile(join(noVersionDir, 'package.json'), { name: '@deepseek-ai/dsh' })
  assert.equal(detectDshVersion(noVersionDir, { env: { PATH: binDir } }), '9.9.9')
  assert.equal(detectDshVersion(undefined, { env: { PATH: join(root, 'no-such-dsh-bin') } }), undefined)
})

// ---------- CLI ----------

test('import CLI：darwin 源平台差异、链接重写、嵌套敏感文件 0600、权限收敛与备份', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dshHome = join(root, 'target', '.dsh')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(join(workspace, 'plugins', 'web-plugin'), { recursive: true })
  mkdirSync(join(workspace, 'plugins', 'moved-plugin'), { recursive: true })
  mkdirSync(join(dshHome, 'profiles', 'web', 'node_modules', 'web-plugin'), { recursive: true })
  mkdirSync(join(dshHome, 'profiles', 'web', 'node_modules', 'moved-plugin'), { recursive: true })

  writeTextFile(join(dshHome, '.env'), 'OLD_KEY=old\n', 0o644)
  writeSourceFile(sync, 'home/AGENTS.md', 'agents for {{HOME}}\n')
  writeSourceFile(sync, 'home/.env', 'API_KEY=secret\nSECRET_PATH={{HOME}}/x\n')
  writeSourceFile(sync, 'home/.credentials.yaml', 'credentials:\n  key: x\n')
  writeSourceFile(sync, 'home/skills/my-skill/SKILL.md', '# Skill\nHOME={{HOME}}\n')
  writeSourceFile(sync, 'home/skills/my-skill/.env', 'NESTED_ENV=1\n')
  writeSourceFile(sync, 'home/skills/upper-env/.ENV', 'NESTED_UPPER=1\n')
  writeSourceFile(sync, 'home/scripts/run.sh', '#!/bin/sh\necho hi\n')
  const packageText = JSON.stringify({
    name: 'profile-web',
    dependencies: {
      'web-plugin': 'link:{{WORKSPACE}}/plugins/web-plugin',
      'moved-plugin': 'link:/old/host/plugins/moved-plugin',
    },
    dsh: { profile: { bundles: ['web-plugin'] } },
  }, null, 2) + '\n'
  writeSourceFile(sync, 'home/profiles/web/package.json', packageText)
  writeManifest(sync, {
    source: { platform: 'darwin', arch: 'arm64', dshVersion: '0.3.0-rc.2' },
    tokens: ['HOME', 'WORKSPACE'],
    profiles: ['web'],
    envKeys: ['API_KEY'],
    localPlugins: [
      { name: 'moved-plugin', version: '1.0.0', workspaceRelative: 'plugins/moved-plugin' },
    ],
    files: [
      { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: true, mode: 0o644 },
      { path: 'home/.env', from: '.env', tokenized: true, mode: 0o644 },
      { path: 'home/.credentials.yaml', from: '.credentials.yaml', tokenized: false, mode: 0o666 },
      { path: 'home/skills/my-skill/SKILL.md', from: 'skills/my-skill/SKILL.md', tokenized: false, mode: 0o644 },
      { path: 'home/skills/my-skill/.env', from: 'skills/my-skill/.env', tokenized: false, mode: 0o644 },
      { path: 'home/skills/upper-env/.ENV', from: 'skills/upper-env/.ENV', tokenized: false, mode: 0o644 },
      { path: 'home/scripts/run.sh', from: 'scripts/run.sh', tokenized: false, mode: 0o777 },
      { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true, mode: 0o644 },
    ],
  })

  const path = emptyPathDir(root)
  const args = ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json']
  const res = runImport(args, { home: fakeHome, path })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.mode, 'apply')
  assert.deepEqual(summary.platform, {
    source: 'darwin',
    local: osPlatform(),
    differs: osPlatform() !== 'darwin',
  })
  assert.equal(summary.files.total, 8)
  assert.equal(summary.files.create, 7)
  assert.equal(summary.files.overwrite, 1)
  assert.equal(summary.files.same, 0)
  assert.equal(summary.modeFixed, 0)
  assert.deepEqual(summary.modeMismatches, [])
  assert.deepEqual(summary.missingLocalPlugins, [])
  assert.deepEqual(summary.installs, [])
  assert.equal(summary.rewrites.length, 1)
  assert.equal(summary.rewrites[0].profile, 'web')
  assert.equal(summary.rewrites[0].name, 'moved-plugin')
  assert.equal(summary.rewrites[0].from, '/old/host/plugins/moved-plugin')
  assert.equal(summary.rewrites[0].to, 'link:' + join(workspace, 'plugins', 'moved-plugin'))
  assert.equal(typeof summary.backupDir, 'string')
  assert.deepEqual(summary.envKeysMissing, [])
  assert.equal(summary.credentialsSynced, true)

  assert.equal(readFileSync(join(dshHome, 'AGENTS.md'), 'utf8'), 'agents for ' + fakeHome + '\n')
  assert.equal(
    readFileSync(join(dshHome, '.env'), 'utf8'),
    'API_KEY=secret\nSECRET_PATH=' + fakeHome + '/x\n',
  )
  assert.equal(
    readFileSync(join(dshHome, 'skills', 'my-skill', 'SKILL.md'), 'utf8'),
    '# Skill\nHOME={{HOME}}\n',
  )
  assert.equal(readFileSync(join(dshHome, 'skills', 'upper-env', '.ENV'), 'utf8'), 'NESTED_UPPER=1\n')
  const targetPkg = JSON.parse(readFileSync(join(dshHome, 'profiles', 'web', 'package.json'), 'utf8'))
  assert.equal(
    targetPkg.dependencies['web-plugin'],
    'link:' + join(workspace, 'plugins', 'web-plugin'),
  )
  assert.equal(
    targetPkg.dependencies['moved-plugin'],
    'link:' + join(workspace, 'plugins', 'moved-plugin'),
  )

  assert.equal(modeOf(join(dshHome, 'AGENTS.md')), 0o644)
  assert.equal(modeOf(join(dshHome, '.env')), 0o600)
  assert.equal(modeOf(join(dshHome, '.credentials.yaml')), 0o600)
  assert.equal(modeOf(join(dshHome, 'skills', 'my-skill', '.env')), 0o600)
  assert.equal(modeOf(join(dshHome, 'skills', 'upper-env', '.ENV')), 0o600)
  assert.equal(modeOf(join(dshHome, 'skills', 'my-skill', 'SKILL.md')), 0o644)
  assert.equal(modeOf(join(dshHome, 'scripts', 'run.sh')), 0o755)
  assert.equal(modeOf(join(dshHome, 'profiles', 'web', 'package.json')), 0o644)

  assert.equal(readFileSync(join(summary.backupDir, '.env'), 'utf8'), 'OLD_KEY=old\n')
  const backupMeta = JSON.parse(readFileSync(join(summary.backupDir, 'backup.json'), 'utf8'))
  assert.deepEqual(backupMeta.files, ['.env'])
  assert.equal(backupMeta.created.length, 7)
  assert.ok(backupMeta.created.includes('AGENTS.md'))

  const textCheck = runImport(['--home', dshHome, '--sync', sync, '--workspace', workspace, '--check'], {
    home: fakeHome,
    path,
  })
  assert.equal(textCheck.status, 0, textCheck.stderr)
  assert.ok(textCheck.stdout.includes('核对结果'), textCheck.stdout)
  if (osPlatform() !== 'darwin') {
    assert.ok(
      textCheck.stdout.includes(
        '平台不同: 源主机 darwin arm64，本机 ' + osPlatform() + ' ' + osArch()
          + '；占位符展开与写入路径统一使用正斜杠，未识别的文本路径保持原样。'
          + '需要向用户确认跨端事项（路径大小写/文件名合法性、文件权限、行尾/编码、外部依赖）后再决定是否导入',
      ),
      textCheck.stdout,
    )
  } else {
    assert.ok(!textCheck.stdout.includes('平台不同'), textCheck.stdout)
  }
  assert.ok(textCheck.stdout.includes('结论: 文件内容一致。'), textCheck.stdout)

  const jsonCheck = runImport([...args, '--check'], { home: fakeHome, path })
  assert.equal(jsonCheck.status, 0, jsonCheck.stderr)
  const checkSummary = JSON.parse(jsonCheck.stdout)
  assert.equal(checkSummary.mode, 'check')
  assert.deepEqual(checkSummary.platform, summary.platform)
  assert.equal(checkSummary.files.same, 8)
  assert.equal(checkSummary.modeFixed, 0)
  assert.deepEqual(checkSummary.modeMismatches, [])
})

test('import CLI：same 文件权限修正，--check/--dry-run 退出 2 并输出 modeFixed/modeMismatches', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dshHome = join(root, 'target', '.dsh')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
  writeSourceFile(sync, 'home/.env', 'API_KEY=1\n')
  writeManifest(sync, {
    source: { platform: osPlatform() },
    files: [
      { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
      { path: 'home/.env', from: '.env', tokenized: false, mode: 0o644 },
    ],
  })
  const path = emptyPathDir(root)
  const baseArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace]

  const first = runImport([...baseArgs, '--json'], { home: fakeHome, path })
  assert.equal(first.status, 0, first.stderr)
  assert.equal(modeOf(join(dshHome, 'AGENTS.md')), 0o644)
  assert.equal(modeOf(join(dshHome, '.env')), 0o600)

  chmodSync(join(dshHome, 'AGENTS.md'), 0o600)
  chmodSync(join(dshHome, '.env'), 0o644)

  const checkJson = runImport([...baseArgs, '--check', '--json'], { home: fakeHome, path })
  assert.equal(checkJson.status, 2, checkJson.stderr)
  const checkSummary = JSON.parse(checkJson.stdout)
  assert.equal(checkSummary.modeFixed, 0)
  assert.equal(checkSummary.modeMismatches.length, 2)
  const agentsMismatch = checkSummary.modeMismatches.find(item => item.path === 'AGENTS.md')
  const envMismatch = checkSummary.modeMismatches.find(item => item.path === '.env')
  assert.deepEqual(agentsMismatch, { path: 'AGENTS.md', expected: 0o644, actual: 0o600 })
  assert.deepEqual(envMismatch, { path: '.env', expected: 0o600, actual: 0o644 })
  assert.equal(modeOf(join(dshHome, 'AGENTS.md')), 0o600, '--check 不应修改权限')
  assert.equal(modeOf(join(dshHome, '.env')), 0o644, '--check 不应修改权限')

  const checkText = runImport([...baseArgs, '--check'], { home: fakeHome, path })
  assert.equal(checkText.status, 2, checkText.stderr)
  assert.ok(checkText.stdout.includes('文件权限不一致 2 个'), checkText.stdout)
  assert.ok(checkText.stdout.includes('AGENTS.md（期望 0644，当前 0600）'), checkText.stdout)
  assert.ok(checkText.stdout.includes('.env（期望 0600，当前 0644）'), checkText.stdout)
  assert.ok(
    checkText.stdout.includes('结论: 目标与同步目录的文件权限不一致，重新运行导入（不带 --check）即可。'),
    checkText.stdout,
  )

  const dryJson = runImport([...baseArgs, '--dry-run', '--json'], { home: fakeHome, path })
  assert.equal(dryJson.status, 2, dryJson.stderr)
  const drySummary = JSON.parse(dryJson.stdout)
  assert.equal(drySummary.mode, 'dry-run')
  assert.equal(drySummary.modeFixed, 0)
  assert.equal(drySummary.modeMismatches.length, 2)
  assert.equal(modeOf(join(dshHome, 'AGENTS.md')), 0o600, '--dry-run 不应修改权限')

  const dryText = runImport([...baseArgs, '--dry-run'], { home: fakeHome, path })
  assert.equal(dryText.status, 2, dryText.stderr)
  assert.ok(dryText.stdout.includes('文件权限待修正 2 个（预演未修改）'), dryText.stdout)

  const applied = runImport([...baseArgs, '--json'], { home: fakeHome, path })
  assert.equal(applied.status, 0, applied.stderr)
  const appliedSummary = JSON.parse(applied.stdout)
  assert.equal(appliedSummary.modeFixed, 2)
  assert.equal(appliedSummary.modeMismatches.length, 2)
  assert.equal(appliedSummary.backupDir, undefined)
  assert.equal(modeOf(join(dshHome, 'AGENTS.md')), 0o644)
  assert.equal(modeOf(join(dshHome, '.env')), 0o600)

  const after = runImport([...baseArgs, '--check', '--json'], { home: fakeHome, path })
  assert.equal(after.status, 0, after.stderr)
  const afterSummary = JSON.parse(after.stdout)
  assert.equal(afterSummary.modeFixed, 0)
  assert.deepEqual(afterSummary.modeMismatches, [])

  const afterText = runImport([...baseArgs, '--check'], { home: fakeHome, path })
  assert.equal(afterText.status, 0, afterText.stderr)
  assert.ok(afterText.stdout.includes('结论: 文件内容一致。'), afterText.stdout)
})

test('import CLI：win32 源平台被拒绝，退出 1 且不写入不备份', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dshHome = join(root, 'target', '.dsh')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
  writeManifest(sync, {
    source: { platform: 'win32', arch: 'x64', dshVersion: '0.3.0' },
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
  })
  const res = runImport(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
    { home: fakeHome, path: emptyPathDir(root) },
  )
  assert.equal(res.status, 1)
  assert.equal(res.stderr.trim(), '错误: 同步目录的源平台不受支持: win32（只支持 linux、darwin）')
  assert.equal(res.stdout, '')
  assert.ok(!existsSync(join(dshHome, 'AGENTS.md')))
  assert.ok(!existsSync(join(dshHome, 'config-sync-backups')))
})

test('import CLI：源平台未知时 source:null 且提示向用户确认跨端事项；同平台不提示', t => {
  const root = tempRoot(t)
  const cases = [
    ['missing-source', undefined],
    ['missing-platform', { hostname: 'unknown' }],
    ['empty-platform', { platform: '' }],
  ]
  for (const [label, source] of cases) {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const workspace = join(base, 'workspace')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
    const manifest = {
      tokens: [],
      profiles: [],
      envKeys: [],
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
    }
    if (source !== undefined) manifest.source = source
    writeManifest(sync, manifest)
    const path = emptyPathDir(base)
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
      { home: fakeHome, path },
    )
    assert.equal(res.status, 0, res.stderr)
    const summary = JSON.parse(res.stdout)
    assert.deepEqual(summary.platform, {
      source: null,
      local: osPlatform(),
      differs: false,
    })
    const check = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--check'],
      { home: fakeHome, path },
    )
    assert.equal(check.status, 0, check.stderr)
    assert.ok(check.stdout.includes('源主机平台未知，本机 ' + osPlatform() + ' ' + osArch()), check.stdout)
    assert.ok(
      check.stdout.includes('需要向用户确认跨端事项（路径大小写/文件名合法性、文件权限、行尾/编码、外部依赖）后再决定是否导入'),
      check.stdout,
    )
  }

  const base = join(root, 'same-platform')
  const fakeHome = join(base, 'home')
  const workspace = join(base, 'workspace')
  const dshHome = join(base, 'target', '.dsh')
  const sync = join(base, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
  writeManifest(sync, {
    source: { platform: osPlatform() },
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
  })
  const path = emptyPathDir(base)
  const applied = runImport(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
    { home: fakeHome, path },
  )
  assert.equal(applied.status, 0, applied.stderr)
  const summary = JSON.parse(applied.stdout)
  assert.deepEqual(summary.platform, {
    source: osPlatform(),
    local: osPlatform(),
    differs: false,
  })
  const check = runImport(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--check'],
    { home: fakeHome, path },
  )
  assert.equal(check.status, 0, check.stderr)
  assert.ok(!check.stdout.includes('平台不同'), check.stdout)
  assert.ok(!check.stdout.includes('源主机平台未知'), check.stdout)
  assert.ok(!check.stdout.includes('需要向用户确认跨端事项'), check.stdout)
})

test('import CLI：重复路径、前缀冲突与结构性非法路径在写入前退出 1', t => {
  const root = tempRoot(t)

  function setupCase(label, files) {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const workspace = join(base, 'workspace')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeManifest(sync, {
      source: { platform: osPlatform() },
      files,
    })
    return { base, fakeHome, workspace, dshHome, sync, path: emptyPathDir(base) }
  }

  function runCase(setup, extra = {}) {
    return runImport(
      ['--home', setup.dshHome, '--sync', setup.sync, '--workspace', setup.workspace, '--json'],
      { home: setup.fakeHome, path: setup.path, ...extra },
    )
  }

  const dup = setupCase('duplicate', [
    { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
    { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
  ])
  writeSourceFile(dup.sync, 'home/AGENTS.md', 'agents\n')
  const dupRes = runCase(dup)
  assert.equal(dupRes.status, 1)
  assert.ok(dupRes.stderr.includes('错误: manifest 里有重复的目标路径: home/AGENTS.md'), dupRes.stderr)
  assert.ok(!existsSync(join(dup.dshHome, 'AGENTS.md')))
  assert.ok(!existsSync(join(dup.dshHome, 'config-sync-backups')))

  const prefix = setupCase('prefix', [
    { path: 'home/a', from: 'a', tokenized: false, mode: 0o644 },
    { path: 'home/a/b', from: 'a/b', tokenized: false, mode: 0o644 },
  ])
  const prefixRes = runCase(prefix)
  assert.equal(prefixRes.status, 1)
  assert.ok(
    prefixRes.stderr.includes('错误: manifest 里的路径互相冲突（一个是另一个的前缀）: home/a 与 home/a/b'),
    prefixRes.stderr,
  )
  assert.ok(!existsSync(join(prefix.dshHome, 'a')))
  assert.ok(!existsSync(join(prefix.dshHome, 'config-sync-backups')))

  const invalid = setupCase('invalid', [
    { path: 'home/../evil', from: '../evil', tokenized: false, mode: 0o644 },
  ])
  const invalidRes = runCase(invalid)
  assert.equal(invalidRes.status, 1)
  assert.ok(invalidRes.stderr.includes('错误: manifest 里的路径不合法: home/../evil'), invalidRes.stderr)
  assert.ok(!invalidRes.stderr.includes('Windows'), invalidRes.stderr)
  assert.ok(!existsSync(join(invalid.fakeHome, 'evil')))
  assert.ok(!existsSync(join(invalid.dshHome, 'config-sync-backups')))

  const absolute = setupCase('absolute', [
    { path: '/etc/passwd', from: 'passwd', tokenized: false, mode: 0o644 },
  ])
  const absoluteRes = runCase(absolute)
  assert.equal(absoluteRes.status, 1)
  assert.ok(
    absoluteRes.stderr.includes('错误: manifest 里的路径不合法: /etc/passwd（必须以 home/ 开头并包含文件路径）'),
    absoluteRes.stderr,
  )
  assert.ok(!existsSync(join(absolute.dshHome, 'config-sync-backups')))

  // 模拟 darwin 目标：大小写折叠后的前缀冲突与重复大小写冲突。
  const darwinPatch = join(root, 'patch-platform-darwin.mjs')
  writeTextFile(darwinPatch, "Object.defineProperty(process, 'platform', { value: 'darwin' })\n")
  const darwinPrefix = setupCase('darwin-prefix', [
    { path: 'home/A', from: 'A', tokenized: false, mode: 0o644 },
    { path: 'home/a/b', from: 'a/b', tokenized: false, mode: 0o644 },
  ])
  // setupCase 写入了 source.platform = linux（当前运行平台）；darwin 模拟下改成 darwin 避免源平台不匹配干扰本用例。
  writeJsonFile(join(darwinPrefix.sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    source: { platform: 'darwin' },
    tokens: [],
    profiles: [],
    files: [
      { path: 'home/A', from: 'A', tokenized: false, mode: 0o644 },
      { path: 'home/a/b', from: 'a/b', tokenized: false, mode: 0o644 },
    ],
  })
  const darwinPrefixRes = runCase(darwinPrefix, { nodeArgs: ['--import', darwinPatch] })
  assert.equal(darwinPrefixRes.status, 1)
  assert.ok(
    darwinPrefixRes.stderr.includes('错误: manifest 里的路径互相冲突（一个是另一个的前缀）: home/A 与 home/a/b'),
    darwinPrefixRes.stderr,
  )

  const darwinCase = setupCase('darwin-case', [
    { path: 'home/A', from: 'A', tokenized: false, mode: 0o644 },
    { path: 'home/a', from: 'a', tokenized: false, mode: 0o644 },
  ])
  writeJsonFile(join(darwinCase.sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    source: { platform: 'darwin' },
    tokens: [],
    profiles: [],
    files: [
      { path: 'home/A', from: 'A', tokenized: false, mode: 0o644 },
      { path: 'home/a', from: 'a', tokenized: false, mode: 0o644 },
    ],
  })
  const darwinCaseRes = runCase(darwinCase, { nodeArgs: ['--import', darwinPatch] })
  assert.equal(darwinCaseRes.status, 1)
  assert.ok(darwinCaseRes.stderr.includes('错误: manifest 里仅大小写不同的路径在目标平台 darwin 上会互相覆盖'), darwinCaseRes.stderr)
})

test('import CLI：--profiles 只导入选中 profile，未知 profile 报错退出 1', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dshHome = join(root, 'target', '.dsh')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeSourceFile(sync, 'home/profiles/web/package.json', JSON.stringify({ name: 'profile-web' }) + '\n')
  writeSourceFile(sync, 'home/profiles/desktop/package.json', JSON.stringify({ name: 'profile-desktop' }) + '\n')
  writeManifest(sync, {
    source: { platform: osPlatform() },
    profiles: ['web', 'desktop'],
    files: [
      { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true, mode: 0o644 },
      { path: 'home/profiles/desktop/package.json', from: 'profiles/desktop/package.json', tokenized: true, mode: 0o644 },
    ],
  })
  const path = emptyPathDir(root)

  const unknown = runImport(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--profiles', 'nope', '--json'],
    { home: fakeHome, path },
  )
  assert.equal(unknown.status, 1)
  assert.ok(unknown.stderr.includes('错误: 同步目录里没有 profile: nope'), unknown.stderr)
  assert.ok(!existsSync(join(dshHome, 'profiles')))

  const selected = runImport(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--profiles', 'web', '--json'],
    { home: fakeHome, path },
  )
  assert.equal(selected.status, 0, selected.stderr)
  const summary = JSON.parse(selected.stdout)
  assert.equal(summary.files.total, 1)
  assert.equal(summary.files.create, 1)
  assert.equal(summary.files.skipped, 1)
  assert.ok(existsSync(join(dshHome, 'profiles', 'web', 'package.json')))
  assert.ok(!existsSync(join(dshHome, 'profiles', 'desktop', 'package.json')))
})

test('import CLI：manifest.files 中 path 非字符串在写入前退出 1', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  for (const [label, badEntry, rendered] of [
    ['number', { path: 42, from: 'x', tokenized: false, mode: 0o644 }, '42'],
    ['null', { path: null, from: 'x', tokenized: false, mode: 0o644 }, 'null'],
    ['array', { path: ['home/AGENTS.md'], from: 'x', tokenized: false, mode: 0o644 }, '["home/AGENTS.md"]'],
    ['missing', { from: 'x', tokenized: false, mode: 0o644 }, 'undefined'],
  ]) {
    const base = join(root, label)
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    writeSourceFile(sync, 'home/AGENTS.md', 'ok\n')
    writeManifest(sync, {
      source: { platform: osPlatform() },
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        badEntry,
      ],
    })
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome, path: emptyPathDir(base) },
    )
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`)
    assert.ok(res.stderr.includes(`错误: manifest 里的路径不合法: ${rendered}`), res.stderr)
    assert.ok(!res.stderr.includes('Windows'), res.stderr)
    assert.equal(res.stdout, '')
    assert.ok(!existsSync(dshHome), `${label} 不应创建目标 DSH 主目录`)
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), `${label} 不应创建备份`)
  }
})

test('import CLI：符号链接逃逸在规划阶段退出 1，不备份不写入且不改外部文件权限', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const path = emptyPathDir(root)

  // 1) 目标子目录 symlink 指向外部：不写入、不备份、不产生部分写入。
  {
    const base = join(root, 'target-dir')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const external = join(base, 'external')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(join(external, 's1'), { recursive: true })
    chmodSync(join(external, 's1'), 0o755)
    symlinkSync(external, join(dshHome, 'skills'))
    writeSourceFile(sync, 'home/AGENTS.md', 'ok\n')
    writeSourceFile(sync, 'home/skills/s1/SKILL.md', '# skill\n')
    writeManifest(sync, {
      source: { platform: osPlatform() },
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        { path: 'home/skills/s1/SKILL.md', from: 'skills/s1/SKILL.md', tokenized: false, mode: 0o644 },
      ],
    })
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome, path },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(res.stderr.includes('错误: 目标路径逃出 DSH 主目录:'), res.stderr)
    assert.ok(res.stderr.includes('SKILL.md'), res.stderr)
    assert.ok(!existsSync(join(external, 's1', 'SKILL.md')), '不应写到外部目录')
    assert.ok(!existsSync(join(dshHome, 'AGENTS.md')), '不应部分写入合法条目')
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
    assert.equal(modeOf(join(external, 's1')), 0o755, '不应改写外部目录权限')
  }

  // 2) 同步目录里的源文件 symlink 指向外部：读取前退出，不写目标也不备份。
  {
    const base = join(root, 'source-link')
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
    writeManifest(sync, {
      source: { platform: osPlatform() },
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
    })
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome, path },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes('错误: 同步目录里的路径逃出同步目录: home/AGENTS.md'),
      res.stderr,
    )
    assert.ok(!existsSync(join(dshHome, 'AGENTS.md')), '不应把外部内容写进目标')
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
    assert.equal(readFileSync(outsideFile, 'utf8'), 'secret\n')
    assert.equal(modeOf(outsideFile), 0o600, '不应改写外部文件权限')
  }

  // 3) 目标文件本身 symlink 指向外部且内容相同仅权限不符：拒绝且不 chmod 外部文件。
  {
    const base = join(root, 'target-file-same')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const external = join(base, 'external')
    const sync = join(base, 'sync')
    const outsideFile = join(external, 'outside.txt')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeTextFile(outsideFile, 'agents\n', 0o644)
    symlinkSync(outsideFile, join(dshHome, 'AGENTS.md'))
    writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
    writeManifest(sync, {
      source: { platform: osPlatform() },
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o600 }],
    })
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome, path },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: 目标路径逃出 DSH 主目录: ${join(dshHome, 'AGENTS.md')}`),
      res.stderr,
    )
    assert.equal(readFileSync(outsideFile, 'utf8'), 'agents\n')
    assert.equal(modeOf(outsideFile), 0o644, '不应 chmod 指向 home 外的符号链接目标')
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
  }

  // 4) 目标文件本身 symlink 指向外部且内容不同：拒绝且不覆盖外部文件。
  {
    const base = join(root, 'target-file-write')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const external = join(base, 'external')
    const sync = join(base, 'sync')
    const outsideFile = join(external, 'outside.txt')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeTextFile(outsideFile, 'keep\n', 0o600)
    symlinkSync(outsideFile, join(dshHome, 'AGENTS.md'))
    writeSourceFile(sync, 'home/AGENTS.md', 'new\n')
    writeManifest(sync, {
      source: { platform: osPlatform() },
      files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
    })
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace],
      { home: fakeHome, path },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes(`错误: 目标路径逃出 DSH 主目录: ${join(dshHome, 'AGENTS.md')}`),
      res.stderr,
    )
    assert.equal(readFileSync(outsideFile, 'utf8'), 'keep\n')
    assert.equal(modeOf(outsideFile), 0o600)
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
  }
})

test('import CLI：tokenized profile package.json 非法 JSON 退出 1 不写入；本机 package.json 损坏给警告并继续', t => {
  const root = tempRoot(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const path = emptyPathDir(root)

  // 1) 同步目录里的 profile package.json 不是合法 JSON：退出 1，不写其它条目也不备份。
  {
    const base = join(root, 'sync-invalid')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    writeTextFile(join(dshHome, 'profiles', 'web', 'package.json'), '{"name":"old"}\n')
    writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
    writeSourceFile(sync, 'home/profiles/web/package.json', '{\n  "name": "profile-web",\n}\n')
    writeManifest(sync, {
      source: { platform: osPlatform() },
      profiles: ['web'],
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true, mode: 0o644 },
      ],
    })
    const res = runImport(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
      { home: fakeHome, path },
    )
    assert.equal(res.status, 1, `${res.stdout}${res.stderr}`)
    assert.ok(
      res.stderr.includes('错误: profiles/web/package.json 不是合法 JSON:'),
      res.stderr,
    )
    assert.equal(res.stdout, '')
    assert.ok(!existsSync(join(dshHome, 'AGENTS.md')), '不应写入其它合法条目')
    assert.equal(
      readFileSync(join(dshHome, 'profiles', 'web', 'package.json'), 'utf8'),
      '{"name":"old"}\n',
    )
    assert.ok(!existsSync(join(dshHome, 'config-sync-backups')), '不应创建备份目录')
  }

  // 2) 本机现有 profile package.json 损坏：给警告并继续导入，不静默吞掉。
  {
    const base = join(root, 'local-invalid')
    const fakeHome = join(base, 'home')
    const dshHome = join(base, 'target', '.dsh')
    const sync = join(base, 'sync')
    mkdirSync(fakeHome, { recursive: true })
    writeTextFile(join(dshHome, 'profiles', 'web', 'package.json'), '{ 本机 JSON 坏了\n')
    writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
    writeSourceFile(
      sync,
      'home/profiles/web/package.json',
      `${JSON.stringify({ name: 'profile-web', dsh: { profile: { bundles: ['web'] } } }, null, 2)}\n`,
    )
    writeManifest(sync, {
      source: { platform: osPlatform() },
      profiles: ['web'],
      files: [
        { path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 },
        { path: 'home/profiles/web/package.json', from: 'profiles/web/package.json', tokenized: true, mode: 0o644 },
      ],
    })
    const args = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
    const dry = runImport([...args, '--dry-run'], { home: fakeHome, path })
    assert.equal(dry.status, 2, dry.stderr)
    assert.ok(
      dry.stdout.includes('- 警告: 本机 profiles/web/package.json 不是合法 JSON'),
      dry.stdout,
    )
    assert.equal(
      readFileSync(join(dshHome, 'profiles', 'web', 'package.json'), 'utf8'),
      '{ 本机 JSON 坏了\n',
      '预演不应写文件',
    )
    const res = runImport([...args, '--json'], { home: fakeHome, path })
    assert.equal(res.status, 0, res.stderr)
    const summary = JSON.parse(res.stdout)
    assert.ok(Array.isArray(summary.warnings), JSON.stringify(summary.warnings))
    assert.ok(
      summary.warnings.some(line => line.includes('本机 profiles/web/package.json 不是合法 JSON')),
      JSON.stringify(summary.warnings),
    )
    const targetPkg = JSON.parse(readFileSync(join(dshHome, 'profiles', 'web', 'package.json'), 'utf8'))
    assert.equal(targetPkg.name, 'profile-web')
    assert.deepEqual(targetPkg.dsh.profile.bundles, ['web'])
  }
})

test('import CLI 经符号链接调用仍执行主流程', t => {
  const root = tempRoot(t)
  const fakeHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  const dshHome = join(root, 'target', '.dsh')
  const sync = join(root, 'sync')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeSourceFile(sync, 'home/AGENTS.md', 'agents\n')
  writeManifest(sync, {
    source: { platform: osPlatform() },
    files: [{ path: 'home/AGENTS.md', from: 'AGENTS.md', tokenized: false, mode: 0o644 }],
  })
  const link = join(root, 'import-link.mjs')
  symlinkSync(IMPORT_SCRIPT, link)
  const res = runImport(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
    { home: fakeHome, path: emptyPathDir(root), script: link },
  )
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.mode, 'apply')
  assert.equal(summary.files.create, 1)
  assert.equal(readFileSync(join(dshHome, 'AGENTS.md'), 'utf8'), 'agents\n')
})
