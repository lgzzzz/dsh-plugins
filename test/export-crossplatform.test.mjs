// dsh-config-export POSIX（Linux / macOS）单元与集成测试。
// 只在 /tmp 下创建临时目录读写；不触碰真实 ~/.dsh，PATH 隔离，不执行宿主 dsh。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  cliExecutableCandidates,
  collectFiles,
  detectDshInstallFromCli,
  detectDshVersion,
  findForeignPaths,
  fwd,
  isDistinctCasePath,
  isInside,
  isMainModule,
  isSamePath,
  isSensitiveExportFile,
  isSupportedPlatform,
  isSystemPath,
  manifestFileMode,
  parseSyncManifestPath,
  platformSupported,
  syncManifestPathKey,
  tokenizeText,
  writeFileAtomic,
} from '../.agents/skills/dsh-config-export/scripts/export.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const EXPORT_SCRIPT = join(ROOT, '.agents', 'skills', 'dsh-config-export', 'scripts', 'export.mjs')
const TMP_BASE = '/tmp'
const EMPTY_PATH_DIR = mkdtempSync(join(TMP_BASE, 'dsh-export-xplat-path-'))
const ISOLATED_PATH = join(EMPTY_PATH_DIR, 'bin')
process.once('exit', () => {
  try {
    rmSync(EMPTY_PATH_DIR, { recursive: true, force: true })
  } catch {
    // 临时目录清理失败不影响测试结果
  }
})

function tempRoot(t, prefix = 'dsh-export-xplat-') {
  const root = mkdtempSync(join(TMP_BASE, prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeTextFile(filePath, content, mode) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  if (mode !== undefined) chmodSync(filePath, mode)
}

function writeJsonFile(filePath, value) {
  writeTextFile(filePath, JSON.stringify(value, null, 2) + '\n')
}

function readTextFile(filePath) {
  return readFileSync(filePath, 'utf8')
}

function makeFifo(filePath) {
  const result = spawnSync('mkfifo', [filePath], { encoding: 'utf8' })
  return result.status === 0
}

/** 当前文件系统是否允许同目录下仅大小写不同的两个名字并存（Linux 通常可以）。 */
function supportsCaseDistinctNames(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'Probe'), 'upper')
  writeFileSync(join(dir, 'probe'), 'lower')
  const names = readdirSync(dir)
  return names.includes('Probe') && names.includes('probe')
}

function cliEnv(home, env = {}) {
  return {
    ...process.env,
    HOME: home,
    DSH_HOME: '',
    DSH_CONFIG_SYNC_DIR: '',
    PATH: ISOLATED_PATH,
    ...env,
  }
}

function runCli(args, { home, env = {}, cwd = ROOT } = {}) {
  const result = spawnSync(process.execPath, [EXPORT_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: cliEnv(home, env),
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** 通过预加载脚本伪造 process.platform 后运行导出脚本（验证 darwin 分支与拒绝逻辑）。 */
function runCliWithPlatform(platformName, args, { home, env = {}, cwd = ROOT } = {}) {
  const spoofDir = mkdtempSync(join(TMP_BASE, 'dsh-export-spoof-'))
  try {
    const preload = join(spoofDir, 'spoof.cjs')
    writeFileSync(
      preload,
      "Object.defineProperty(process, 'platform', { value: " + JSON.stringify(platformName) + ' })\n',
    )
    const result = spawnSync(process.execPath, ['-r', preload, EXPORT_SCRIPT, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: cliEnv(home, env),
    })
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  } finally {
    rmSync(spoofDir, { recursive: true, force: true })
  }
}

// ---------- 平台与基础纯函数 ----------

test('平台支持：仅 linux 与 darwin；其他平台入口拒绝且 --help 仍可用', () => {
  assert.equal(platformSupported('linux'), true)
  assert.equal(platformSupported('darwin'), true)
  assert.equal(platformSupported('win32'), false)
  assert.equal(platformSupported('freebsd'), false)
  assert.equal(platformSupported('aix'), false)
  assert.equal(isSupportedPlatform('linux'), true)
  assert.equal(isSupportedPlatform('darwin'), true)
  assert.equal(isSupportedPlatform('win32'), false)
  assert.equal(platformSupported(), process.platform === 'linux' || process.platform === 'darwin')

  for (const unsupported of ['win32', 'freebsd']) {
    const res = runCliWithPlatform(
      unsupported,
      ['--home', '/tmp/dsh-export-unused-home', '--sync', '/tmp/dsh-export-unused-sync'],
      { home: '/tmp' },
    )
    assert.equal(res.status, 1, res.stderr)
    assert.ok(
      res.stderr.includes('错误: 本技能只支持 Linux 与 macOS，不支持 ' + unsupported + '。'),
      res.stderr,
    )
    assert.equal(res.stdout, '')

    const help = runCliWithPlatform(unsupported, ['--help'], { home: '/tmp' })
    assert.equal(help.status, 0, help.stderr)
    assert.ok(help.stdout.includes('用法:'), help.stdout)
  }
})

test('isInside 与 fwd：POSIX 路径语义', () => {
  assert.equal(isInside('/data/home', '/data/home'), true)
  assert.equal(isInside('/data/home/..foo', '/data/home'), true)
  assert.equal(isInside('/data/home/..foo/nested', '/data/home'), true)
  assert.equal(isInside('/data/home/..', '/data/home'), false)
  assert.equal(isInside('/data/home/../other', '/data/home'), false)
  assert.equal(isInside('/data/home2', '/data/home'), false)
  assert.equal(isInside('/data/home/sub', '/data/home/'), true)

  assert.equal(fwd('/opt/a/b'), '/opt/a/b')
  assert.equal(fwd('/opt/a\\b/c'), '/opt/a\\b/c')
  assert.equal(fwd('/opt/a\\b/c', '/'), '/opt/a\\b/c')
  assert.equal(fwd('a\\b', '\\'), 'a/b')
  if (sep === '/') assert.equal(fwd('/opt/a\\b/c'), '/opt/a\\b/c')
})

test('tokenizeText：POSIX 占位符边界、大小写 option 与文件系统默认', () => {
  const tokens = [
    { token: 'DSH_HOME', path: '/home/alice/.dsh' },
    { token: 'HOME', path: '/home/alice' },
  ]
  const strict = { caseInsensitive: false }
  assert.equal(tokenizeText('/home/alice/project', tokens, strict), '{{HOME}}/project')
  assert.equal(tokenizeText('/home/alice/.dsh/config.yml', tokens, strict), '{{DSH_HOME}}/config.yml')
  assert.equal(tokenizeText('/backup/home/alice/project', tokens, strict), '/backup/home/alice/project')
  assert.equal(tokenizeText('/home/alice2/project', tokens, strict), '/home/alice2/project')
  assert.equal(tokenizeText('/home/alice/..foo', tokens, strict), '{{HOME}}/..foo')
  assert.equal(
    tokenizeText('/home/alice/a and /home/alice/b', tokens, strict),
    '{{HOME}}/a and {{HOME}}/b',
  )

  assert.equal(tokenizeText('/HOME/ALICE/Project', tokens, { caseInsensitive: true }), '{{HOME}}/Project')
  assert.equal(tokenizeText('/HOME/ALICE/Project', tokens, strict), '/HOME/ALICE/Project')
  assert.equal(
    tokenizeText('/HOME/ALICE/.DSH/config.yml', tokens, { caseInsensitive: true }),
    '{{DSH_HOME}}/config.yml',
  )
  const defaultExpected = process.platform === 'darwin'
    ? '{{HOME}}/Project'
    : '/HOME/ALICE/Project'
  assert.equal(tokenizeText('/HOME/ALICE/Project', tokens), defaultExpected)

  const spaced = [{ token: 'HOME', path: '/Users/Jane Doe' }]
  assert.equal(
    tokenizeText('path: "/Users/Jane Doe/config.yml"', spaced, strict),
    'path: "{{HOME}}/config.yml"',
  )
})

test('isSamePath 与 isMainModule：真实路径、符号链接、相对 argv[1] 与大小写 option', t => {
  const moduleUrl = pathToFileURL(EXPORT_SCRIPT).href
  assert.equal(isMainModule(EXPORT_SCRIPT, moduleUrl), true)
  assert.equal(isMainModule(EXPORT_SCRIPT, moduleUrl, { caseInsensitive: true }), true)
  assert.equal(isMainModule('', moduleUrl), false)
  assert.equal(isMainModule(undefined, moduleUrl), false)
  assert.equal(isMainModule(join(ROOT, 'missing-export-script.mjs'), moduleUrl), false)
  assert.equal(isMainModule(relative(process.cwd(), EXPORT_SCRIPT), moduleUrl), true)
  assert.equal(isSamePath('/Users/Alice/Project', '/users/alice/project', true), true)
  assert.equal(isSamePath('/Users/Alice/Project', '/users/alice/project', false), false)
  if (process.platform === 'darwin') {
    assert.equal(isSamePath('/Users/Alice/Project', '/users/alice/project'), true)
  } else {
    assert.equal(isSamePath('/Users/Alice/Project', '/users/alice/project'), false)
  }

  const root = tempRoot(t)
  const link = join(root, 'export-link.mjs')
  try {
    symlinkSync(EXPORT_SCRIPT, link)
  } catch {
    return
  }
  assert.equal(isMainModule(link, moduleUrl), true)
})

test('export CLI 通过符号链接调用仍执行主流程（--help）', t => {
  const root = tempRoot(t)
  const link = join(root, 'export-link.mjs')
  symlinkSync(EXPORT_SCRIPT, link)
  const result = spawnSync(process.execPath, [link, '--help'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.ok((result.stdout ?? '').includes('用法:'))
})

// ---------- findForeignPaths / isSystemPath ----------

test('findForeignPaths / isSystemPath：POSIX 空格路径、引号、系统路径、变量前缀与 API 排除', () => {
  const systemPaths = [
    '/usr/local/bin/node',
    '/usr/bin/env',
    '/bin/sh',
    '/sbin/init',
    '/etc/hosts',
    '/lib/ld.so',
    '/tmp/x/y',
    '/opt/homebrew/bin/node',
    '/System/Library/Preferences/com.apple.foo.plist',
    '/Library/Application Support/Vendor/state',
    '/Applications/Google Chrome.app/Contents/Info.plist',
    '/private/etc/hosts',
    '/private/var/db/foo',
    '/var/folders/ab/cd/T/x',
    '/var/log/system.log',
  ]
  for (const systemPath of systemPaths) {
    assert.deepEqual(findForeignPaths('see ' + systemPath + ' here'), [], '应忽略系统路径: ' + systemPath)
    assert.equal(isSystemPath(systemPath), true, 'isSystemPath: ' + systemPath)
  }
  assert.equal(isSystemPath('/Users/alice'), false)
  assert.equal(isSystemPath('/opt/MyApp/data'), false)
  assert.equal(isSystemPath('/home/alice/.dsh'), false)

  const cases = [
    ['see /Users/Jane Doe/notes.md here', ['/Users/Jane Doe/notes.md']],
    ['see /Users/Jane Doe/My Documents here', ['/Users/Jane Doe/My Documents']],
    ['see /Users/Jane Doe/My Documents', ['/Users/Jane Doe/My Documents']],
    ['see /Users/Jane Doe/My File.md here', ['/Users/Jane Doe/My File.md']],
    ['see /Users/Jane Doe/My File.md', ['/Users/Jane Doe/My File.md']],
    ['see /opt/My App/config.yml here', ['/opt/My App/config.yml']],
    ['see "/Users/Jane Doe/My File.md" here', ['/Users/Jane Doe/My File.md']],
    ['see \x60/Users/Jane Doe/My File.md\x60 here', ['/Users/Jane Doe/My File.md']],
    ["see /Users/O'Brien/file.yml here", ["/Users/O'Brien/file.yml"]],
    ['see /opt/app/config.yml. here', ['/opt/app/config.yml']],
    ['(see /Users/alice/project) here', ['/Users/alice/project']],
    [
      'see /Users/Jane Doe/a.md and /opt/My App/config.yml here',
      ['/Users/Jane Doe/a.md', '/opt/My App/config.yml'],
    ],
    [
      'see /Users/Jane Doe/My Documents and /Users/Jane Doe/My File.md here',
      ['/Users/Jane Doe/My Documents', '/Users/Jane Doe/My File.md'],
    ],
  ]
  for (const [input, expected] of cases) {
    assert.deepEqual(findForeignPaths(input), expected, input)
  }

  for (const ignored of [
    'see //server/share/x here',
    'see https://example.com/a/b here',
    'see file:///home/user/x here',
    'see {{HOME}}/projects here',
    'see {{DSH_HOME}}/a/b here',
    'see \${HOME}/projects/name here',
    'see \${VAR}/x here',
    'see $HOME/projects/name here',
    'see ~/projects/name here',
    'see $(pwd)/projects/name here',
    'GET /api/v1/users',
    'see /api/v1/users/1 here',
    'see /v1/items here',
    'see /graphql/query here',
    'see /oauth/token here',
    'see /single here',
    'see /tmp/x here',
  ]) {
    assert.deepEqual(findForeignPaths(ignored), [], ignored)
  }
  assert.deepEqual(
    findForeignPaths('see \${HOME}/a/b and /Users/Jane Doe/My File.md here'),
    ['/Users/Jane Doe/My File.md'],
  )
})

// ---------- collectFiles ----------

test('collectFiles：跳过 .DS_Store/node_modules/.git/.system、大小写冲突(macOS)、符号链接、循环与非普通文件', t => {
  const root = tempRoot(t)
  const skills = join(root, 'skills')
  const caseSensitive = supportsCaseDistinctNames(join(root, 'case-probe'))
  writeTextFile(join(skills, 'a.md'), 'a')
  writeTextFile(join(skills, 'sub', 'keep.md'), 'keep')
  writeTextFile(join(skills, 'Thumbs.db'), 'thumbs')
  writeTextFile(join(skills, 'desktop.ini'), 'ini')
  writeTextFile(join(skills, '.DS_Store'), 'junk')
  writeTextFile(join(skills, 'sub', '.DS_Store'), 'junk')
  writeTextFile(join(skills, 'node_modules', 'pkg', 'index.js'), 'junk')
  writeTextFile(join(skills, '.git', 'config'), 'junk')
  writeTextFile(join(skills, '.system', 'hidden.md'), 'junk')
  writeTextFile(join(skills, 'Node_Modules', 'x.js'), 'junk')
  writeTextFile(join(skills, '.GIT', 'config'), 'junk')
  writeTextFile(join(skills, '.System', 'x.md'), 'junk')
  if (caseSensitive) {
    writeTextFile(join(skills, 'Case.md'), 'upper')
    writeTextFile(join(skills, 'case.md'), 'lower')
  }
  let linksReady = true
  try {
    symlinkSync(skills, join(skills, 'loop'), 'dir')
    symlinkSync(join(skills, 'a.md'), join(skills, 'link.md'))
    symlinkSync(join(skills, 'missing.md'), join(skills, 'broken.md'))
  } catch {
    linksReady = false
  }
  const fifoReady = makeFifo(join(skills, 'pipe'))

  const out = []
  const warnings = []
  collectFiles(skills, 'skills', out, warnings)
  const froms = out.map(item => item.from).sort()
  const expected = ['skills/Thumbs.db', 'skills/a.md', 'skills/desktop.ini', 'skills/sub/keep.md']
  if (caseSensitive) expected.push('skills/Case.md', 'skills/case.md')
  if (linksReady) expected.push('skills/link.md')
  assert.deepEqual(froms, expected.sort())
  assert.ok(!froms.some(name => /\.ds_store|node_modules|\.git|\.system/iu.test(name)))
  for (const skippedName of ['Node_Modules', '.GIT', '.System']) {
    assert.ok(!warnings.some(warning => warning.includes(skippedName)), warnings.join('\n'))
  }
  if (linksReady) {
    assert.ok(warnings.includes('跳过符号链接目录: skills/loop'), warnings.join('\n'))
    assert.ok(warnings.includes('跳过失效的符号链接: skills/broken.md'), warnings.join('\n'))
  }
  if (fifoReady) assert.ok(warnings.includes('跳过非普通文件: skills/pipe'), warnings.join('\n'))
  const conflict = warnings.find(warning => warning.startsWith('大小写冲突:'))
  if (caseSensitive) {
    assert.ok(conflict, warnings.join('\n'))
    assert.ok(conflict.includes('skills/Case.md') && conflict.includes('skills/case.md'), conflict)
    assert.ok(conflict.includes('仅大小写不同，在 macOS 上会互相覆盖'), conflict)
  } else {
    assert.equal(conflict, undefined, '大小写不敏感的文件系统上无法制造大小写冲突')
  }

  const again = []
  const warningsAgain = []
  collectFiles(skills, 'skills', again, warningsAgain)
  assert.equal(again.length, out.length)

  const loopedOut = []
  const loopedWarnings = []
  collectFiles(skills, 'skills', loopedOut, loopedWarnings, {
    visited: new Set([realpathSync(skills)]),
  })
  assert.deepEqual(loopedOut, [])
  assert.ok(loopedWarnings.includes('跳过循环引用的目录: skills'), loopedWarnings.join('\n'))
})

// ---------- writeFileAtomic ----------

test('writeFileAtomic：POSIX 权限、覆盖修正权限与失败清理临时文件', t => {
  const root = tempRoot(t)
  const dest = join(root, 'nested', 'file.txt')
  writeFileAtomic(dest, 'first', 0o600)
  assert.equal(readFileSync(dest, 'utf8'), 'first')
  assert.equal(statSync(dest).mode & 0o777, 0o600)
  writeFileAtomic(dest, 'second', 0o640)
  assert.equal(readFileSync(dest, 'utf8'), 'second')
  assert.equal(statSync(dest).mode & 0o777, 0o640)
  writeFileAtomic(dest, 'third', 0o775)
  assert.equal(statSync(dest).mode & 0o777, 0o775)
  assert.deepEqual(readdirSync(dirname(dest)), ['file.txt'])

  const failedDest = join(root, 'failed.txt')
  assert.throws(
    () => writeFileAtomic(failedDest, 'x', 0o644, {
      renameSync: () => {
        const error = new Error('denied')
        error.code = 'EACCES'
        throw error
      },
    }),
    /denied/u,
  )
  assert.ok(!existsSync(failedDest))
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.tmp-')), [])

  const keepDest = join(root, 'keep.txt')
  writeTextFile(keepDest, 'keep', 0o644)
  assert.throws(
    () => writeFileAtomic(keepDest, 'replacement', 0o600, {
      renameSync: () => {
        throw new Error('boom')
      },
    }),
    /boom/u,
  )
  assert.equal(readFileSync(keepDest, 'utf8'), 'keep')
  assert.equal(statSync(keepDest).mode & 0o777, 0o644)
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.tmp-')), [])
})

// ---------- PATH / DSH 检测 ----------

test('cliExecutableCandidates / detectDshInstallFromCli / detectDshVersion：PATH 冒号原样解析、引号字面量、X_OK 与无 shell 回退', t => {
  assert.deepEqual(
    cliExecutableCandidates('dsh', { env: { PATH: '/usr/bin:"/opt/my tools/bin"::/bin: /padded ' } }),
    ['/usr/bin/dsh', '"/opt/my tools/bin"/dsh', '/bin/dsh', ' /padded /dsh'],
  )
  assert.deepEqual(cliExecutableCandidates('dsh', { env: { PATH: '' } }), [])
  assert.deepEqual(cliExecutableCandidates('dsh', { env: {} }), [])

  const root = tempRoot(t)
  const programDir = join(root, 'Program Tools')
  const pkgDir = join(programDir, 'node_modules', '@deepseek-ai', 'dsh')
  writeJsonFile(join(pkgDir, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3' })
  const binDir = join(programDir, 'bin')
  mkdirSync(binDir, { recursive: true })
  const shim = join(binDir, 'dsh')
  writeTextFile(shim, '#!/bin/sh\necho 9.9.9\n', 0o755)
  const brokenBin = join(root, 'broken-bin')
  writeTextFile(join(brokenBin, 'dsh'), 'not executable', 0o644)

  // 被双引号包裹的条目按字面路径处理，不再剥离引号，因此不命中真实目录。
  assert.equal(detectDshInstallFromCli({ env: { PATH: '"' + binDir + '"' } }), undefined)
  assert.equal(
    detectDshInstallFromCli({ env: { PATH: '"/no/such/bin":"' + brokenBin + '":"' + binDir + '"' } }),
    undefined,
  )
  // 未加引号的真实目录照常探测（跳过不存在目录与不可执行文件）。
  assert.equal(
    detectDshInstallFromCli({ env: { PATH: '/no/such/bin:' + brokenBin + ':' + binDir } }),
    realpathSync(pkgDir),
  )
  // 目录名本身含空格与双引号时，按字面路径命中。
  const quotedDir = join(root, '"Quoted Tools"')
  const quotedPkgDir = join(quotedDir, 'node_modules', '@deepseek-ai', 'dsh')
  writeJsonFile(join(quotedPkgDir, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.4' })
  const quotedBinDir = join(quotedDir, 'bin')
  mkdirSync(quotedBinDir, { recursive: true })
  writeTextFile(join(quotedBinDir, 'dsh'), '#!/bin/sh\necho 1.2.4\n', 0o755)
  assert.equal(detectDshInstallFromCli({ env: { PATH: quotedBinDir } }), realpathSync(quotedPkgDir))
  assert.equal(detectDshInstallFromCli({ env: { PATH: brokenBin } }), undefined)

  assert.equal(detectDshVersion(pkgDir, { env: { PATH: '' } }), '1.2.3')
  assert.equal(detectDshVersion(undefined, { env: { PATH: '' } }), undefined)

  let quotedExecCalled = false
  assert.equal(
    detectDshVersion(undefined, {
      env: { PATH: '"' + binDir + '"' },
      execFileSync: () => {
        quotedExecCalled = true
        return '4.5.6\n'
      },
    }),
    undefined,
  )
  assert.equal(quotedExecCalled, false, '带引号条目不应命中未加引号的 shim')

  let captured
  const version = detectDshVersion(undefined, {
    env: { PATH: binDir },
    execFileSync: (file, args, options) => {
      captured = { file, args, options }
      return '4.5.6\nignored\n'
    },
  })
  assert.equal(version, '4.5.6')
  assert.equal(captured.file, realpathSync(shim))
  assert.deepEqual(captured.args, ['--version'])
  assert.equal('shell' in captured.options, false)
  assert.equal(captured.options.env.PATH, binDir)

  assert.equal(
    detectDshVersion(undefined, { env: { ...process.env, PATH: binDir } }),
    '9.9.9',
  )
})

// ---------- manifest 路径与权限纯函数 ----------

test('manifestFileMode / isSensitiveExportFile / parseSyncManifestPath / syncManifestPathKey / isDistinctCasePath', t => {
  assert.equal(isSensitiveExportFile('.env'), true)
  assert.equal(isSensitiveExportFile('.ENV'), true)
  assert.equal(isSensitiveExportFile('.credentials.yaml'), true)
  assert.equal(isSensitiveExportFile('skills/s/.env'), true)
  assert.equal(isSensitiveExportFile('skills/s/.Credentials.YAML'), true)
  assert.equal(isSensitiveExportFile('AGENTS.md'), false)
  assert.equal(isSensitiveExportFile('skills/s/foo.env'), false)
  assert.equal(isSensitiveExportFile('skills/s/.env.local'), false)

  assert.equal(manifestFileMode('.env', 0o666), 0o600)
  assert.equal(manifestFileMode('.credentials.yaml', 0o644), 0o600)
  assert.equal(manifestFileMode('skills/s/.env', 0o666), 0o600)
  assert.equal(manifestFileMode('skills/s/.ENV', 0o640), 0o600)
  assert.equal(manifestFileMode('AGENTS.md', 0o640), 0o640)
  assert.equal(manifestFileMode('skills/s/run.sh', 0o755), 0o755)

  assert.deepEqual(parseSyncManifestPath('home/AGENTS.md'), ['home', 'AGENTS.md'])
  assert.deepEqual(parseSyncManifestPath('home/..foo'), ['home', '..foo'])
  assert.deepEqual(parseSyncManifestPath('home/skills/a/..foo'), ['home', 'skills', 'a', '..foo'])
  assert.deepEqual(parseSyncManifestPath('home/foo:bar'), ['home', 'foo:bar'])
  assert.deepEqual(parseSyncManifestPath('home/a:b'), ['home', 'a:b'])
  assert.deepEqual(parseSyncManifestPath('home/C:evil'), ['home', 'C:evil'])
  assert.deepEqual(parseSyncManifestPath('home/AGENTS.md.'), ['home', 'AGENTS.md.'])
  assert.deepEqual(parseSyncManifestPath('home/CON'), ['home', 'CON'])
  assert.deepEqual(parseSyncManifestPath('home/a b'), ['home', 'a b'])
  assert.deepEqual(parseSyncManifestPath('home/skills/.env'), ['home', 'skills', '.env'])
  for (const bad of [
    undefined,
    null,
    123,
    '',
    'AGENTS.md',
    'home/',
    'home//AGENTS.md',
    'home/./x',
    'home/../x',
    'home/..',
    'home/a\\b',
    'home/C:/evil.txt',
    'home/C:',
    'home/evil\0x',
    'home/evil\u0001x',
    '../outside.txt',
    'other/x',
  ]) {
    assert.equal(parseSyncManifestPath(bad), undefined, JSON.stringify(bad))
  }

  assert.equal(
    syncManifestPathKey('home/skills/Case.md', true),
    syncManifestPathKey('home/skills/case.md', true),
  )
  assert.notEqual(
    syncManifestPathKey('home/skills/Case.md', false),
    syncManifestPathKey('home/skills/case.md', false),
  )
  const defaultEqual = process.platform === 'darwin'
  assert.equal(
    syncManifestPathKey('home/skills/Case.md') === syncManifestPathKey('home/skills/case.md'),
    defaultEqual,
  )

  const root = tempRoot(t)
  const sync = join(root, 'sync')
  writeTextFile(join(sync, 'home', 'skills', 'Case.md'), 'upper')
  writeTextFile(join(sync, 'home', 'skills', 'case.md'), 'lower')
  assert.equal(
    isDistinctCasePath('home/skills/Case.md', 'home/skills/case.md', { rootDir: sync }),
    true,
  )
  assert.equal(
    isDistinctCasePath('home/skills/Case.md', 'home/skills/case.md', {
      rootDir: sync,
      readdirSync: () => ['case.md'],
    }),
    false,
    '只有一个条目说明大小写不敏感卷上的同一文件',
  )
  rmSync(join(sync, 'home', 'skills', 'case.md'))
  assert.equal(
    isDistinctCasePath('home/skills/Case.md', 'home/skills/case.md', { rootDir: sync }),
    false,
  )
  assert.equal(
    isDistinctCasePath('home/skills/Case.md', 'home/skills/other.md', { rootDir: sync }),
    false,
  )
  assert.equal(
    isDistinctCasePath('home/skills/Case.md', 'home/skills/Case.md', { rootDir: sync }),
    false,
  )

  writeTextFile(join(sync, 'home', 'Skills', 'a.md'), 'upper-dir')
  writeTextFile(join(sync, 'home', 'skills', 'a.md'), 'lower-dir')
  assert.equal(
    isDistinctCasePath('home/Skills/a.md', 'home/skills/a.md', { rootDir: sync }),
    true,
  )
  rmSync(join(sync, 'home', 'Skills'), { recursive: true, force: true })
  assert.equal(
    isDistinctCasePath('home/Skills/a.md', 'home/skills/a.md', { rootDir: sync }),
    false,
  )
})

// ---------- 导出集成 ----------

test('export 集成：嵌套敏感文件默认跳过，--include-env/--include-credentials 才导出且 0600；普通文件保留源权限', t => {
  const root = tempRoot(t)
  const home = join(root, 'Jane Doe')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync dir')
  mkdirSync(join(dshHome, 'skills', 's1'), { recursive: true })
  mkdirSync(join(dshHome, 'skills', 's2'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'home ' + home + '\n', 0o640)
  writeTextFile(join(dshHome, '.env'), 'KEY=secret\nTOP=' + home + '\n', 0o644)
  writeTextFile(join(dshHome, '.credentials.yaml'), 'literal: ' + home + '/cred\n', 0o666)
  writeTextFile(
    join(dshHome, 'skills', 's1', 'SKILL.md'),
    'see ' + home + '/notes.md\nother: /Users/Jane Doe/My File.md\n',
    0o644,
  )
  writeTextFile(join(dshHome, 'skills', 's1', '.env'), 'NESTED=' + home + '\n', 0o666)
  writeTextFile(join(dshHome, 'skills', 's1', '.credentials.yaml'), 'cred: ' + home + '\n', 0o666)
  writeTextFile(join(dshHome, 'skills', 's2', '.ENV'), 'NESTED2=' + home + '\n', 0o666)
  writeTextFile(join(dshHome, 'skills', 's2', 'Thumbs.db'), 'thumbs\n', 0o644)
  writeTextFile(join(dshHome, 'skills', 's2', '.DS_Store'), 'junk\n')
  const fifoReady = makeFifo(join(dshHome, 'skills', 's2', 'pipe'))

  const baseArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace]
  const first = runCli([...baseArgs, '--json'], { home })
  assert.equal(first.status, 0, first.stderr)
  const summary1 = JSON.parse(first.stdout)
  const nestedSensitive = ['skills/s1/.env', 'skills/s1/.credentials.yaml', 'skills/s2/.ENV']
  for (const rel of nestedSensitive) {
    assert.ok(
      summary1.warnings.includes(
        '跳过敏感文件: ' + rel + '（默认不导出；需要时用 --include-env / --include-credentials）',
      ),
      summary1.warnings.join('\n'),
    )
    assert.ok(!existsSync(join(sync, 'home', ...rel.split('/'))), rel + ' 不应导出')
  }
  if (fifoReady) assert.ok(summary1.warnings.includes('跳过非普通文件: skills/s2/pipe'), summary1.warnings.join('\n'))
  assert.ok(!existsSync(join(sync, 'home', '.env')))
  assert.ok(!existsSync(join(sync, 'home', '.credentials.yaml')))
  assert.ok(!existsSync(join(sync, 'home', 'skills', 's2', '.DS_Store')))
  assert.ok(existsSync(join(sync, 'home', 'skills', 's2', 'Thumbs.db')))

  const manifest1 = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  for (const rel of nestedSensitive) {
    assert.ok(
      manifest1.excluded.some(
        item => item.path === rel
          && item.reason === '敏感文件，默认不同步（需要时用 --include-env / --include-credentials）',
      ),
      JSON.stringify(manifest1.excluded),
    )
  }
  assert.ok(manifest1.excluded.some(item => item.path === '.env'))
  assert.ok(manifest1.excluded.some(item => item.path === '.credentials.yaml'))
  const agentsMode = statSync(join(dshHome, 'AGENTS.md')).mode & 0o777
  assert.equal(manifest1.files.find(file => file.from === 'AGENTS.md').mode, agentsMode)
  assert.equal(statSync(join(sync, 'home', 'AGENTS.md')).mode & 0o777, agentsMode)
  assert.equal(
    readTextFile(join(sync, 'home', 'AGENTS.md')),
    'home {{HOME}}\n',
  )

  const second = runCli([...baseArgs, '--include-env', '--include-credentials', '--json'], { home })
  assert.equal(second.status, 0, second.stderr)
  const summary2 = JSON.parse(second.stdout)
  assert.ok(!summary2.warnings.some(warning => warning.startsWith('跳过敏感文件:')))
  const manifest2 = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  const byFrom = new Map(manifest2.files.map(file => [file.from, file]))
  for (const rel of ['.env', '.credentials.yaml', ...nestedSensitive]) {
    assert.ok(byFrom.has(rel), rel + ' 应导出')
    assert.equal(byFrom.get(rel).mode, 0o600, rel)
    const abs = join(sync, 'home', ...rel.split('/'))
    assert.equal(statSync(abs).mode & 0o777, 0o600, rel)
  }
  assert.equal(byFrom.get('.env').tokenized, true)
  assert.equal(readTextFile(join(sync, 'home', '.env')), 'KEY=secret\nTOP={{HOME}}\n')
  assert.equal(byFrom.get('.credentials.yaml').tokenized, false)
  assert.equal(readTextFile(join(sync, 'home', '.credentials.yaml')), 'literal: ' + home + '/cred\n')
  assert.equal(byFrom.get('skills/s1/.env').tokenized, true)
  assert.equal(readTextFile(join(sync, 'home', 'skills', 's1', '.env')), 'NESTED={{HOME}}\n')
  assert.equal(byFrom.get('skills/s1/.credentials.yaml').tokenized, false)
  assert.equal(
    readTextFile(join(sync, 'home', 'skills', 's1', '.credentials.yaml')),
    'cred: ' + home + '\n',
  )
  assert.equal(byFrom.get('skills/s2/.ENV').tokenized, true)
  assert.equal(readTextFile(join(sync, 'home', 'skills', 's2', '.ENV')), 'NESTED2={{HOME}}\n')
  assert.equal(
    readTextFile(join(sync, 'home', 'skills', 's1', 'SKILL.md')),
    'see {{HOME}}/notes.md\nother: /Users/Jane Doe/My File.md\n',
  )
  assert.ok(manifest2.foreignPaths.includes('/Users/Jane Doe/My File.md'))
  assert.equal(byFrom.get('skills/s1/SKILL.md').mode, 0o644)
})

test('export 集成：大小写冲突告警(macOS 文案)、dry-run 输出与旧文件清理', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  const caseSensitive = supportsCaseDistinctNames(join(root, 'case-probe'))
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  writeTextFile(join(dshHome, 'skills', 'Case.md'), 'upper\n')
  if (caseSensitive) writeTextFile(join(dshHome, 'skills', 'case.md'), 'lower\n')
  writeTextFile(join(dshHome, 'skills', 'old.md'), 'old\n')
  const args = ['--home', dshHome, '--sync', sync, '--workspace', workspace]

  const first = runCli([...args, '--json'], { home })
  assert.equal(first.status, 0, first.stderr)
  const summary = JSON.parse(first.stdout)
  const manifest = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  const conflict = summary.warnings.find(warning => warning.startsWith('大小写冲突:'))
  if (caseSensitive) {
    assert.ok(conflict, summary.warnings.join('\n'))
    assert.ok(conflict.includes('skills/Case.md') && conflict.includes('skills/case.md'), conflict)
    assert.ok(conflict.includes('仅大小写不同，在 macOS 上会互相覆盖'), conflict)
    assert.ok(manifest.warnings.includes(conflict))
    assert.ok(manifest.files.some(file => file.from === 'skills/Case.md'))
    assert.ok(manifest.files.some(file => file.from === 'skills/case.md'))
  } else {
    assert.equal(conflict, undefined)
  }
  const dry = runCli([...args, '--dry-run'], { home })
  assert.equal(dry.status, 0, dry.stderr)
  if (caseSensitive) assert.ok(dry.stdout.includes('- 提示: 大小写冲突:'), dry.stdout)
  else assert.ok(!dry.stdout.includes('大小写冲突'), dry.stdout)

  rmSync(join(dshHome, 'skills', 'old.md'))
  const second = runCli(args, { home })
  assert.equal(second.status, 0, second.stderr)
  assert.ok(second.stdout.includes('清理上一次遗留 1 个'), second.stdout)
  assert.ok(!existsSync(join(sync, 'home', 'skills', 'old.md')))
  const secondManifest = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  assert.ok(!secondManifest.files.some(file => file.from === 'skills/old.md'))
})

test('export 清理大小写变体：大小写敏感卷上删除旧文件，只有一个条目时视为同一文件不删', t => {
  const caseSensitive = supportsCaseDistinctNames(join(tempRoot(t), 'case-probe'))
  if (!caseSensitive) return

  // 1) 大小写敏感卷：旧 Case.md 与保留的 case.md 同时存在 -> 删除旧文件。
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(join(sync, 'home', 'skills'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'skills', 'case.md'), 'new\n')
  writeTextFile(join(sync, 'home', 'skills', 'Case.md'), 'old\n')
  writeTextFile(join(sync, 'home', 'skills', 'case.md'), 'stale\n')
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: [{ path: 'home/skills/Case.md' }],
  })
  const args = ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json']
  const res = runCliWithPlatform('darwin', args, { home })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.removed, 1)
  assert.ok(!existsSync(join(sync, 'home', 'skills', 'Case.md')))
  assert.equal(readTextFile(join(sync, 'home', 'skills', 'case.md')), 'new\n')

  // 2) 大小写不敏感卷模拟：只有一个条目 -> 视为同一个文件，不删。
  const root2 = tempRoot(t)
  const home2 = join(root2, 'home')
  const dshHome2 = join(home2, '.dsh')
  const workspace2 = join(root2, 'workspace')
  const sync2 = join(root2, 'sync')
  mkdirSync(join(dshHome2, 'skills'), { recursive: true })
  mkdirSync(join(sync2, 'home', 'skills'), { recursive: true })
  mkdirSync(workspace2, { recursive: true })
  writeTextFile(join(dshHome2, 'skills', 'case.md'), 'new\n')
  writeTextFile(join(sync2, 'home', 'skills', 'case.md'), 'old\n')
  writeJsonFile(join(sync2, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: [{ path: 'home/skills/Case.md' }],
  })
  const res2 = runCliWithPlatform(
    'darwin',
    ['--home', dshHome2, '--sync', sync2, '--workspace', workspace2, '--json'],
    { home: home2 },
  )
  assert.equal(res2.status, 0, res2.stderr)
  const summary2 = JSON.parse(res2.stdout)
  assert.equal(summary2.removed, 0)
  assert.ok(existsSync(join(sync2, 'home', 'skills', 'case.md')))
  assert.equal(readTextFile(join(sync2, 'home', 'skills', 'case.md')), 'new\n')
})

test('export 清理旧 manifest：POSIX 路径校验（..foo 可清理，穿越/反斜杠/盘符段/空段被拒绝）', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  writeTextFile(join(sync, 'home', 'skills', '..foo'), 'old valid\n')
  writeTextFile(join(sync, 'home', 'skills', 'a:b'), 'colon valid\n')
  writeTextFile(join(sync, 'home', 'skills', 'C:evil'), 'drive-like valid\n')
  writeTextFile(join(sync, 'escape.txt'), 'outside must survive\n')
  writeTextFile(join(sync, 'home', 'C:', 'evil.txt'), 'colon must survive\n')
  writeTextFile(join(sync, 'home', 'foo\\bar'), 'backslash must survive\n')
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: [
      { path: 'home/AGENTS.md' },
      { path: 'home/skills/..foo' },
      { path: 'home/skills/a:b' },
      { path: 'home/skills/C:evil' },
      { path: 'home/../escape.txt' },
      { path: 'home/C:/evil.txt' },
      { path: 'home/foo\\bar' },
      { path: 'home/skills/./x' },
      { path: 'home/skills//x' },
      { path: '../outside.txt' },
      null,
      { path: 42 },
    ],
  })
  const res = runCli(['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'], { home })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.removed, 3)
  assert.ok(!existsSync(join(sync, 'home', 'skills', '..foo')))
  assert.ok(!existsSync(join(sync, 'home', 'skills', 'a:b')))
  assert.ok(!existsSync(join(sync, 'home', 'skills', 'C:evil')))
  assert.equal(readTextFile(join(sync, 'escape.txt')), 'outside must survive\n')
  assert.equal(readTextFile(join(sync, 'home', 'C:', 'evil.txt')), 'colon must survive\n')
  assert.equal(readTextFile(join(sync, 'home', 'foo\\bar')), 'backslash must survive\n')
  assert.ok(existsSync(join(sync, 'home', 'AGENTS.md')))
})

test('export 清理旧 manifest：父目录符号链接指向同步目录外时不删除目标', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  const outside = join(root, 'outside')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(outside, 'victim.txt'), 'must survive\n')
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  writeTextFile(join(sync, 'home', 'AGENTS.md'), 'agents\n')
  symlinkSync(outside, join(sync, 'home', 'linked'), 'dir')
  symlinkSync(join(outside, 'victim.txt'), join(sync, 'home', 'victim-link.txt'))
  writeJsonFile(join(sync, 'manifest.json'), {
    format: 2,
    tool: 'dsh-config-sync',
    tokens: [],
    profiles: [],
    files: [
      { path: 'home/AGENTS.md' },
      { path: 'home/linked/victim.txt' },
      { path: 'home/victim-link.txt' },
    ],
  })
  const res = runCli(['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'], { home })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.removed, 1)
  assert.equal(readTextFile(join(outside, 'victim.txt')), 'must survive\n')
  assert.ok(lstatSync(join(sync, 'home', 'linked')).isSymbolicLink(), '符号链接本身不应被误删')
  assert.ok(!existsSync(join(sync, 'home', 'victim-link.txt')), '同步目录内指向外部的文件符号链接应被清理')
})

test('export 写入前校验：目标路径经符号链接逃出同步目录或同步目录真实路径位于 DSH 主目录内时退出 1 且不写文件', t => {
  // 1) 同步目录里的 skills 符号链接指向目录之外。
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  const sync = join(root, 'sync')
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(join(workspace), { recursive: true })
  mkdirSync(join(sync, 'home'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  writeTextFile(join(dshHome, 'skills', 'a.md'), 'skill\n')
  symlinkSync(outside, join(sync, 'home', 'skills'), 'dir')
  const escaped = runCli(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace],
    { home },
  )
  assert.equal(escaped.status, 1, escaped.stdout + escaped.stderr)
  assert.ok(
    escaped.stderr.includes('错误: 同步目录里的路径逃出同步目录: home/skills/a.md'),
    escaped.stderr,
  )
  assert.ok(!existsSync(join(outside, 'a.md')), '不应写到同步目录之外')
  assert.ok(!existsSync(join(sync, 'home', 'AGENTS.md')), '校验失败时不应部分写入')
  assert.ok(!existsSync(join(sync, 'manifest.json')), '校验失败时不应写 manifest')

  // 2) 同步目录经符号链接实际位于 DSH 主目录内。
  const root2 = tempRoot(t)
  const home2 = join(root2, 'home')
  const dshHome2 = join(home2, '.dsh')
  const workspace2 = join(root2, 'workspace')
  mkdirSync(dshHome2, { recursive: true })
  mkdirSync(workspace2, { recursive: true })
  writeTextFile(join(dshHome2, 'AGENTS.md'), 'agents\n')
  const linkSync = join(workspace2, 'sync-link')
  symlinkSync(dshHome2, linkSync, 'dir')
  const syncInside = join(linkSync, 'nested-sync')
  const contained = runCli(
    ['--home', dshHome2, '--sync', syncInside, '--workspace', workspace2],
    { home: home2 },
  )
  assert.equal(contained.status, 1, contained.stdout + contained.stderr)
  assert.ok(
    contained.stderr.includes('错误: 同步目录不能放在 DSH 主目录里: ' + syncInside),
    contained.stderr,
  )
  assert.ok(!existsSync(join(dshHome2, 'nested-sync')))
})

test('export 集成：foreignPaths 超过 50 条时告警且 manifest 只保留前 50 条', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const lines = []
  for (let index = 1; index <= 60; index += 1) {
    const suffix = String(index).padStart(2, '0')
    lines.push('path /Users/Jane Doe/conf-' + suffix + '.yml here')
  }
  writeTextFile(join(dshHome, 'AGENTS.md'), lines.join('\n') + '\n')
  const res = runCli(['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'], { home })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.foreignPaths.length, 50)
  assert.ok(
    summary.warnings.includes('foreignPaths 超过 50 条（共 60 条），只保留前 50 条'),
    summary.warnings.join('\n'),
  )
  const manifest = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  assert.equal(manifest.foreignPaths.length, 50)
  assert.ok(manifest.warnings.includes('foreignPaths 超过 50 条（共 60 条），只保留前 50 条'))
  assert.equal(manifest.foreignPaths[0], '/Users/Jane Doe/conf-01.yml')
  assert.equal(manifest.foreignPaths[49], '/Users/Jane Doe/conf-50.yml')
})

test('export 集成：PATH 中带空格/引号的目录按字面路径处理，不剥离成对双引号', t => {
  const root = tempRoot(t)
  const home = join(root, 'Jane Doe')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace dir')
  const sync = join(root, 'sync')
  const programDir = join(root, 'Program "Tools"')
  const installRoot = join(programDir, 'node_modules', '@deepseek-ai', 'dsh')
  const binDir = join(programDir, 'bin')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  writeJsonFile(join(installRoot, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.2.3' })
  writeTextFile(join(binDir, 'dsh'), '#!/bin/sh\necho 1.2.3\n', 0o755)
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  const jsonArgs = ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json']
  // 目录名含空格与字面双引号：PATH 原样给出时才命中。
  const res = runCli(
    jsonArgs,
    { home, env: { PATH: binDir } },
  )
  assert.equal(res.status, 0, res.stderr)
  const manifest = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  assert.equal(manifest.source.dshInstall, fwd(realpathSync(installRoot)))
  assert.equal(manifest.source.dshVersion, '1.2.3')
  assert.ok(manifest.tokens.includes('DSH_INSTALL'))

  // 用成对双引号包裹同一目录：引号是字面字符，该路径不存在，不能探测到安装根。
  const syncQuoted = join(root, 'sync quoted')
  const quoted = runCli(
    ['--home', dshHome, '--sync', syncQuoted, '--workspace', workspace, '--json'],
    { home, env: { PATH: '"' + binDir + '"' } },
  )
  assert.equal(quoted.status, 0, quoted.stderr)
  const quotedManifest = JSON.parse(readTextFile(join(syncQuoted, 'manifest.json')))
  assert.equal(quotedManifest.source.dshInstall, undefined)
  assert.equal(quotedManifest.source.dshVersion, undefined)
  assert.ok(!quotedManifest.tokens.includes('DSH_INSTALL'))
})

test('export 集成(darwin)：大小写敏感卷上重复导出仅大小写不同的两个文件不误删', t => {
  const caseSensitive = supportsCaseDistinctNames(join(tempRoot(t), 'case-probe'))
  if (!caseSensitive) {
    t.skip('当前文件系统不区分大小写，无法构造仅大小写不同的两个文件')
    return
  }
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'skills', 'Case.md'), 'upper\n')
  writeTextFile(join(dshHome, 'skills', 'case.md'), 'lower\n')
  const args = ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json']

  const first = runCliWithPlatform('darwin', args, { home })
  assert.equal(first.status, 0, first.stderr)
  const firstSummary = JSON.parse(first.stdout)
  assert.equal(firstSummary.files, 2)
  assert.ok(firstSummary.warnings.some(warning => warning.startsWith('大小写冲突:')), firstSummary.warnings.join('\n'))
  assert.equal(readTextFile(join(sync, 'home', 'skills', 'Case.md')), 'upper\n')
  assert.equal(readTextFile(join(sync, 'home', 'skills', 'case.md')), 'lower\n')

  const second = runCliWithPlatform('darwin', args, { home })
  assert.equal(second.status, 0, second.stderr)
  const secondSummary = JSON.parse(second.stdout)
  assert.equal(secondSummary.files, 2)
  assert.equal(secondSummary.removed, 0, secondSummary.warnings.join('\n'))
  assert.equal(readTextFile(join(sync, 'home', 'skills', 'Case.md')), 'upper\n')
  assert.equal(readTextFile(join(sync, 'home', 'skills', 'case.md')), 'lower\n')
  const manifest = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  assert.deepEqual(
    manifest.files.map(file => file.path).sort(),
    ['home/skills/Case.md', 'home/skills/case.md'],
  )
})

test('export 拒绝：DSH 主目录位于同步目录的 home 子目录里时退出 1 且不改源文件', t => {
  const root = tempRoot(t)
  const dshHome = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const sourceAgents = 'source ' + dshHome + '\n'
  const sourceSkill = 'skill ' + dshHome + '\n'
  writeTextFile(join(dshHome, 'AGENTS.md'), sourceAgents)
  writeTextFile(join(dshHome, 'skills', 'a.md'), sourceSkill)

  const res = runCli(
    ['--home', dshHome, '--sync', root, '--workspace', workspace],
    { home: join(root, 'fake-user-home') },
  )
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.ok(
    res.stderr.includes('错误: DSH 主目录不能位于同步目录的 home 子目录里: ' + dshHome),
    res.stderr,
  )
  assert.equal(readTextFile(join(dshHome, 'AGENTS.md')), sourceAgents, '源 AGENTS.md 不应被改写')
  assert.equal(readTextFile(join(dshHome, 'skills', 'a.md')), sourceSkill, '源技能文件不应被改写')
  assert.ok(!existsSync(join(root, 'manifest.json')), '不应写 manifest')
})

test('export 集成：$DSH_HOME/skills 为符号链接时跳过并告警、不导出其中文件', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  const externalSkills = join(root, 'external-skills')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(externalSkills, 'linked-skill', 'SKILL.md'), 'linked\n')
  symlinkSync(externalSkills, join(dshHome, 'skills'), 'dir')
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')

  const res = runCli(['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'], { home })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.ok(summary.warnings.includes('跳过符号链接目录: skills'), summary.warnings.join('\n'))
  assert.equal(summary.files, 1)
  assert.ok(!existsSync(join(sync, 'home', 'skills')))
  const manifest = JSON.parse(readTextFile(join(sync, 'manifest.json')))
  assert.equal(manifest.files.some(file => file.from.startsWith('skills/')), false)
  assert.ok(manifest.warnings.includes('跳过符号链接目录: skills'))
})

test('collectFiles：反斜杠/C0 控制字符/盘符段路径段跳过并告警，其它 POSIX 合法名保留', t => {
  const root = tempRoot(t)
  const skills = join(root, 'skills')
  writeTextFile(join(skills, 'ok.md'), 'ok')
  writeTextFile(join(skills, 'a:b'), 'colon ok')
  writeTextFile(join(skills, 'CON'), 'con ok')
  writeTextFile(join(skills, 'trailing.'), 'dot ok')
  writeTextFile(join(skills, 'back\\slash.md'), 'bad backslash')
  writeTextFile(join(skills, 'ctrl\u0001name.md'), 'bad control')
  writeTextFile(join(skills, 'C:', 'evil.txt'), 'bad drive')

  const out = []
  const warnings = []
  collectFiles(skills, 'skills', out, warnings)
  const froms = out.map(item => item.from).sort()
  assert.deepEqual(froms, ['skills/CON', 'skills/a:b', 'skills/ok.md', 'skills/trailing.'])
  const prefix = '跳过文件名不符合清单路径规则: '
  assert.deepEqual(
    warnings.slice().sort(),
    [
      prefix + 'skills/back\\slash.md',
      prefix + 'skills/ctrl\u0001name.md',
      prefix + 'skills/C:',
    ].sort(),
  )
})

test('export 拒绝：已有 manifest.json 损坏时退出 1 且不写任何文件', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(sync, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  writeTextFile(join(sync, 'manifest.json'), '{ not valid json')

  const res = runCli(
    ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
    { home },
  )
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.ok(
    res.stderr.includes('错误: ' + join(sync, 'manifest.json') + ' 不是合法 JSON'),
    res.stderr,
  )
  assert.equal(readTextFile(join(sync, 'manifest.json')), '{ not valid json', '损坏的 manifest 不应被覆盖')
  assert.ok(!existsSync(join(sync, 'home')), '不应写入任何导出文件')
})

test('export：skills 子目录读取失败时按致命错误退出 1 且不写任何文件', t => {
  const root = tempRoot(t)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const workspace = join(root, 'workspace')
  const sync = join(root, 'sync')
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeTextFile(join(dshHome, 'AGENTS.md'), 'agents\n')
  writeTextFile(join(dshHome, 'skills', 'ok.md'), 'ok\n')

  const notDir = join(root, 'not-a-dir.txt')
  writeTextFile(notDir, 'file\n')
  assert.throws(
    () => collectFiles(notDir, 'skills', [], []),
    error => error instanceof Error && error.message.startsWith('读不了目录 ' + notDir + ': '),
  )

  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('以 root 运行时可读权限 000 的目录，跳过权限不足用例')
    return
  }
  const locked = join(dshHome, 'skills', 'locked')
  writeTextFile(join(locked, 'secret.md'), 'secret\n')
  chmodSync(locked, 0o000)
  let res
  try {
    res = runCli(
      ['--home', dshHome, '--sync', sync, '--workspace', workspace, '--json'],
      { home },
    )
  } finally {
    chmodSync(locked, 0o755)
  }
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.ok(res.stderr.includes('错误: 读不了目录 ' + locked + ': '), res.stderr)
  assert.ok(!existsSync(sync), '不应创建同步目录或写入任何文件')
  assert.ok(!existsSync(join(sync, 'manifest.json')), '不应写 manifest')
})
