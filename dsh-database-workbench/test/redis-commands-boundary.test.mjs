/**
 * Redis 命令层边界单测：`src/host/redis/commands.ts` 与 `src/host/serialize.ts` 的
 * `normalizeRedisReply`。
 *
 * 覆盖模块：
 * - `parseCommandLine`：空白 / 非字符串输入、四类分隔符与非分隔空白、单双引号、
 *   相邻引号段拼接、空引号参数、引号内转义语义、未闭合引号、引号外反斜杠、Unicode 与超长 token。
 * - `classifyRedisCommand`：非法命令名、大小写、数字 / 下划线命名、DANGEROUS 前缀 startsWith
 *   边界、OBJECT / SORT / SORT_RO 分支、*STORE 后缀、DEL/UNLINK/LPOP/RPOP 的 token 数边界、
 *   范围清理命令、显式高危集合与近似名。
 * - `isConnectionStateCommand`：空数组 / 非字符串首 token、集合内全部命令、大小写与带参形态、
 *   只看首 token 不误伤参数里的关键字。
 * - `buildRedisWriteCommand`：全部 15 个 op 的 token 契约；key / value / field / score /
 *   index / count / side / ttlMs / newKey 的缺省、空串、非字符串、非整数、非有限值边界；
 *   SET 与 expire 对 ttlMs 的不同策略；未知 op 与多余参数。
 * - `normalizeRedisReply`：标量、BigInt、Uint8Array / Buffer 的 binary 形状、数组与对象递归、
 *   非有限数字、非普通对象（Date / Map / Set / RegExp / ArrayBuffer / class 实例）、
 *   999 / 1000 / 1001 的截断边界、键顺序、undefined 属性、空容器、嵌套二进制、symbol / 函数。
 *
 * 与已有测试的分工：`unit.test.mjs`、`nosql-fixes.test.mjs`、`coverage-sql-approval.test.mjs`、
 * `drivers-fixes.test.mjs`、`coverage-data-layer.test.mjs` 已覆盖基础路径与主要回归；
 * 本文件不重复它们的主干断言，专门打「恰好等于 / 少一 / 多一」「非法类型」「顺序 / 优先级」
 * 「引号与转义字符级语义」「静默忽略 vs 严格拒绝」等边界。
 *
 * 回归契约（原交付复核 findings 中的源码疑点已修复并在此锁定）：
 * - `classifyRedisCommand` 的全部 token 必须是字符串；首 token 与后续参数非字符串
 *   （null / undefined / 布尔 / 数组 / String 对象等）统一报 INVALID_INPUT（field=command），
 *   不抛 TypeError；
 * - `SSUBSCRIBE` / `SUNSUBSCRIBE` 与其他订阅命令一致：属于连接态命令且分类为 dangerous；
 * - `normalizeRedisReply`：非有限数字（NaN / ±Infinity）转字符串，非普通对象
 *   （Date / Map / Set / RegExp / ArrayBuffer / class 实例）走 String，仅普通对象递归。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { DbError } from '../src/host/errors.ts'
import {
  parseCommandLine,
  classifyRedisCommand,
  isConnectionStateCommand,
  buildRedisWriteCommand,
} from '../src/host/redis/commands.ts'
import { normalizeRedisReply } from '../src/host/serialize.ts'

/** 运行并返回抛出的错误；没有抛出时让测试失败。 */
function errorOf(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  assert.fail('期望抛出错误，但没有抛出')
}

/** 断言抛出 DbError，校验错误码与字段，并返回错误对象供进一步检查消息。 */
function expectDbError(fn, code, field) {
  const error = errorOf(fn)
  assert.ok(error instanceof DbError, `期望 DbError，实际：${String(error)}`)
  assert.equal(error.code, code)
  if (field !== undefined) assert.equal(error.field, field)
  return error
}

// ---------------------------------------------------------------------------
// parseCommandLine
// ---------------------------------------------------------------------------

test('解析：空串与纯空白行返回空数组，非字符串一律 INVALID_INPUT（field=command）', () => {
  for (const text of ['', ' ', '\t', '\r', '\n', ' \t\r\n ', '\n\n\t\t']) {
    assert.deepEqual(parseCommandLine(text), [], JSON.stringify(text))
  }
  for (const value of [null, undefined, 42, 0, true, {}, [], ['GET']]) {
    const error = expectDbError(() => parseCommandLine(value), 'INVALID_INPUT', 'command')
    assert.equal(error.message, '命令必须是字符串')
  }
})

test('解析：只有空格/Tab/CR/LF 是分隔符，其它空白与非换行空白留在 token 内', () => {
  // 连续分隔符折叠，首尾分隔符被忽略，CR/LF 也可作分隔。
  assert.deepEqual(parseCommandLine('\r\nGET\r\nk\r\n'), ['GET', 'k'])
  assert.deepEqual(parseCommandLine('GET\t\t\tk'), ['GET', 'k'])
  assert.deepEqual(parseCommandLine(' \tGET\r\nk\t '), ['GET', 'k'])

  // NBSP、行分隔符、垂直 Tab、换页符都不是分隔符，会粘在 token 上且不会被 trim。
  assert.deepEqual(parseCommandLine('GET\u00a0k'), ['GET\u00a0k'])
  assert.deepEqual(parseCommandLine('GET\u2028k'), ['GET\u2028k'])
  assert.deepEqual(parseCommandLine('GET\vk'), ['GET\vk'])
  assert.deepEqual(parseCommandLine('GET\fk'), ['GET\fk'])
  assert.deepEqual(parseCommandLine('GET\u00a0k\u00a0'), ['GET\u00a0k\u00a0'])
  // Tab 与 NBSP 混合：只有 Tab 切分。
  assert.deepEqual(parseCommandLine('GET\t\u00a0\tk'), ['GET', '\u00a0', 'k'])
})

test('解析：引号内空白（含 Tab/换行）不切分，空白参数与空引号参数保留', () => {
  assert.deepEqual(parseCommandLine('SET k "a\tb c"'), ['SET', 'k', 'a\tb c'])
  assert.deepEqual(parseCommandLine('SET k "a\nb"'), ['SET', 'k', 'a\nb'])
  assert.deepEqual(parseCommandLine('SET k " a "'), ['SET', 'k', ' a '])
  assert.deepEqual(parseCommandLine('SET k " " "  "'), ['SET', 'k', ' ', '  '])
  // 仅由引号构成的空白 token 也存在。
  assert.deepEqual(parseCommandLine('  ""  '), [''])
  assert.deepEqual(parseCommandLine("SET k '  '"), ['SET', 'k', '  '])
  // 另一种引号在引号内按字面保留。
  assert.deepEqual(parseCommandLine('SET k "a\'b"'), ['SET', 'k', "a'b"])
  assert.deepEqual(parseCommandLine('SET k \'a"b\''), ['SET', 'k', 'a"b'])
  // 引号闭合后空白恢复切分。
  assert.deepEqual(parseCommandLine('SET k "a b" c'), ['SET', 'k', 'a b', 'c'])
})

test('解析：相邻引号段与无引号段拼成同一个 token，空引号段不产生空 token', () => {
  assert.deepEqual(parseCommandLine(String.raw`SET ab"cd ef" ghi`), ['SET', 'abcd ef', 'ghi'])
  assert.deepEqual(parseCommandLine('SET k a""b'), ['SET', 'k', 'ab'])
  assert.deepEqual(parseCommandLine('SET k ""b'), ['SET', 'k', 'b'])
  assert.deepEqual(parseCommandLine('SET k "a""b"'), ['SET', 'k', 'ab'])
  assert.deepEqual(parseCommandLine('SET "a b"c'), ['SET', 'a bc'])
  assert.deepEqual(parseCommandLine('SET k a"b c"d'), ['SET', 'k', 'ab cd'])
  assert.deepEqual(parseCommandLine('SET k a""b""'), ['SET', 'k', 'ab'])
  // 空引号段叠加仍只有一个空 token。
  assert.deepEqual(parseCommandLine(String.raw`SET k ""''`), ['SET', 'k', ''])
  // 前置空引号段不会额外生成空 token。
  assert.deepEqual(parseCommandLine('""GET'), ['GET'])
})

test('解析：引号内反斜杠转义下一个字符（引号/反斜杠/n/t/空格/未知字符），单双引号一致', () => {
  // \\ → 单个反斜杠；\" 在单引号内也转义出双引号；\' 在双引号内同理。
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\\b"`), ['SET', 'k', 'a\\b'])
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\"b"`), ['SET', 'k', 'a"b'])
  assert.deepEqual(parseCommandLine(String.raw`SET k 'a\'b'`), ['SET', 'k', "a'b"])
  assert.deepEqual(parseCommandLine(String.raw`SET k 'it\'s'`), ['SET', 'k', "it's"])
  assert.deepEqual(parseCommandLine(String.raw`SET k 'a\"b'`), ['SET', 'k', 'a"b'])
  // \n、\t 不是控制字符转义，而是去掉反斜杠得到字面 n / t。
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\nb"`), ['SET', 'k', 'anb'])
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\tb"`), ['SET', 'k', 'atb'])
  // 反斜杠可转义空格；未知转义同样只去掉反斜杠。
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\ b"`), ['SET', 'k', 'a b'])
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\qb"`), ['SET', 'k', 'aqb'])
  // 转义反斜杠后紧跟的引号才真正闭合。
  assert.deepEqual(parseCommandLine(String.raw`SET k "a\\"`), ['SET', 'k', 'a\\'])
  // 整个 token 只有一个转义引号。
  assert.deepEqual(parseCommandLine(String.raw`"\""`), ['"'])
})

test('解析：未闭合引号（单/双、末尾单独引号、引号内末尾反斜杠、引号外反斜杠引出引号）报 INVALID_INPUT', () => {
  const unclosed = [
    '"',
    'SET k "',
    "SET k '",
    'SET k "abc',
    "SET k 'abc",
    'SET k abc"def',
    'SET k "abc\\', // 引号内末尾落单反斜杠：不会消费到引号，引号始终未闭合
    'SET k "abc\\"', // 末尾 \" 是转义引号，不能闭合
    "SET k 'abc\\'", // 单引号内末尾转义单引号，同样未闭合
    String.raw`SET k a\"b`, // 引号外反斜杠是字面量，其后的 " 会开启引号
  ]
  for (const text of unclosed) {
    const error = expectDbError(() => parseCommandLine(text), 'INVALID_INPUT', 'command')
    assert.match(error.message, /引号/, JSON.stringify(text))
  }
})

test('解析：引号外反斜杠按字面保留，不转义后续字符；只有 " 或 \' 开启引号', () => {
  assert.deepEqual(parseCommandLine(String.raw`SET k C:\tmp\new`), ['SET', 'k', 'C:\\tmp\\new'])
  assert.deepEqual(parseCommandLine(String.raw`SET k a\\b`), ['SET', 'k', 'a\\\\b'])
  assert.deepEqual(parseCommandLine('GET k \\'), ['GET', 'k', '\\'])
  // 字面反斜杠后接引号：引号开启，闭合后反斜杠留在 token 里。
  assert.deepEqual(parseCommandLine(String.raw`SET k a\"b"`), ['SET', 'k', 'a\\b'])
  // 引号内未转义的引号不会因引号外反斜杠而被转义。
  assert.deepEqual(parseCommandLine(String.raw`SET k a\ b`), ['SET', 'k', 'a\\', 'b'])
})

test('解析：Unicode、emoji 与超长 token 原样保留，不截断不规范化', () => {
  assert.deepEqual(parseCommandLine('SET 键 "值 🚀 空格"'), ['SET', '键', '值 🚀 空格'])
  assert.deepEqual(parseCommandLine('GET 🚀'), ['GET', '🚀'])
  assert.deepEqual(parseCommandLine('SET k 𝄞'), ['SET', 'k', '𝄞'])

  const long = 'x'.repeat(100_000)
  const tokens = parseCommandLine(`SET k ${long}`)
  assert.equal(tokens.length, 3)
  assert.equal(tokens[2], long)

  const longQuoted = 'a '.repeat(10_000)
  const quoted = parseCommandLine(`SET k "${longQuoted}"`)
  assert.equal(quoted[2].length, 20_000)
  assert.equal(quoted[2], longQuoted)
})

// ---------------------------------------------------------------------------
// classifyRedisCommand
// ---------------------------------------------------------------------------

test('分类：空 token 与非法命令名报 INVALID_INPUT 且 field=command，合法数字/下划线命名被接受', () => {
  expectDbError(() => classifyRedisCommand([]), 'INVALID_INPUT', 'command')
  const invalidNames = [
    '', ' ', '\t', ' GET', 'GET ', 'GET\t', 'GET;', 'CONFIG-GET', '_GET', '1GET',
    'GET$', 'GET.', 'GE T', 'GÉT', '€GET', 'GET-DEL',
  ]
  for (const name of invalidNames) {
    expectDbError(() => classifyRedisCommand([name, 'k']), 'INVALID_INPUT', 'command')
  }

  // 数字与下划线可出现在命令名首字母之后；这些名字都不在原白名单里，落 write。
  for (const name of ['G2', 'GET2', 'HGET_ALL', 'X_1', 'a1_B2', 'GETTER']) {
    assert.equal(classifyRedisCommand([name]), 'write', name)
  }
  // 混合大小写：白名单命中仍为 read。
  assert.equal(classifyRedisCommand(['gEt', 'k']), 'read')
  assert.equal(classifyRedisCommand(['GeT', 'k']), 'read')
  assert.equal(classifyRedisCommand(['sEt', 'k', 'v']), 'write')
})

test('分类：首 token 非字符串（null/undefined/布尔/数组/String 对象等）统一报 INVALID_INPUT，不抛 TypeError', () => {
  const nonStrings = [
    null, undefined, true, false, 42, 0, {}, [], ['GET'], ['get', 'k'],
    new String('GET'), Symbol('GET'), () => 'GET', /GET/, new Date(0),
  ]
  for (const first of nonStrings) {
    const error = expectDbError(() => classifyRedisCommand([first]), 'INVALID_INPUT', 'command')
    assert.match(error.message, /字符串/, `first=${String(first)}`)
  }
  // String 对象的 toString 虽能匹配命令名，但 typeof 仍不是 string，不享受合法命令分支。
  expectDbError(() => classifyRedisCommand([new String('GET'), 'k']), 'INVALID_INPUT', 'command')
  // 合法字符串命令的原有分类不受影响。
  assert.equal(classifyRedisCommand(['GET', 'k']), 'read')
  assert.equal(classifyRedisCommand(['get', 'k']), 'read')
  assert.equal(classifyRedisCommand(['SET', 'k', '1']), 'write')
})

test('分类：后续 token 非字符串统一报 INVALID_INPUT（field=command），不抛 TypeError', () => {
  const cases = [
    ['GET', null],
    ['GET', undefined],
    ['GET', 1],
    ['GET', true],
    ['GET', {}],
    ['GET', []],
    ['GET', ['k']],
    ['GET', new String('k')],
    ['SORT', 'k', 'STORE', 2],
    ['OBJECT', 1],
  ]
  for (const tokens of cases) {
    const error = expectDbError(() => classifyRedisCommand(tokens), 'INVALID_INPUT', 'command')
    assert.match(error.message, /字符串/, JSON.stringify(tokens))
  }
  assert.equal(classifyRedisCommand(['GET', 'k']), 'read')
  assert.equal(classifyRedisCommand(['SET', 'k', '1']), 'write')
})

test('分类：读白名单带任意参数仍为 read，未知/仅前缀相似命令一律落 write', () => {
  const readCases = [
    ['GET', 'k'],
    ['get', 'k'],
    ['MGET', 'a', 'b', 'c'],
    ['HMGET', 'h', 'f1', 'f2'],
    ['SCAN', '0', 'MATCH', 'session:*', 'COUNT', '100'],
    ['HGETALL', 'h'],
    ['ZRANGE', 'z', '0', '-1', 'WITHSCORES'],
    ['XINFO', 'STREAM', 's'],
    ['COMMAND', 'DOCS'],
    ['OBJECT', 'ENCODING', 'k'],
  ]
  for (const tokens of readCases) {
    assert.equal(classifyRedisCommand(tokens), 'read', tokens.join(' '))
  }

  const writeCases = [
    ['INCR', 'k'],
    ['INCRBY', 'k', '2'],
    ['APPEND', 'k', 'x'],
    ['GETSET', 'k', 'v'],
    ['SETEX', 'k', '1', 'v'],
    ['GETDEL', 'k'],
    ['XADD', 's', '*', 'f', 'v'],
    ['PUBLISH', 'ch', 'm'],
    ['FOOBAR'],
    ['foobar'],
    ['GET2'],
    ['MGETX', 'a'],
    ['GETRANGEX', 'k', '0', '1'],
  ]
  for (const tokens of writeCases) {
    assert.equal(classifyRedisCommand(tokens), 'write', tokens.join(' '))
  }
})

test('分类：DANGEROUS 前缀按 startsWith 命中延伸名，前缀之前出现其它字符则不命中', () => {
  const prefixes = ['EVAL', 'FCALL', 'SCRIPT', 'FUNCTION', 'ACL', 'CLIENT', 'CLUSTER', 'CONFIG', 'MODULE']
  for (const prefix of prefixes) {
    assert.equal(classifyRedisCommand([prefix]), 'dangerous', prefix)
    assert.equal(classifyRedisCommand([`${prefix}X`]), 'dangerous', `${prefix}X`)
    assert.equal(classifyRedisCommand([`${prefix}_LIST`]), 'dangerous', `${prefix}_LIST`)
    assert.equal(classifyRedisCommand([`${prefix}X`.toLowerCase()]), 'dangerous', `${prefix}X`.toLowerCase())
  }
  // 完整脚本族命令。
  for (const name of ['EVALSHA', 'EVAL_RO', 'EVALSHA_RO', 'FCALL_RO', 'evalsha']) {
    assert.equal(classifyRedisCommand([name, '0']), 'dangerous', name)
  }
  // 前缀必须是开头：中间或结尾出现只算普通未知命令。
  for (const name of ['XEVAL', 'MYCONFIG', 'XCLIENT', 'XCLUSTER', 'XMODULE', 'XACL', 'XFCALL', 'XFUNCTION', 'XSCRIPT', 'RE_CONFIG']) {
    assert.equal(classifyRedisCommand([name]), 'write', name)
  }
  // 显式高危集合不依赖前缀：精确名 dangerous，加后缀后回落 write（fail-closed）。
  for (const name of ['FLUSHDB', 'DEBUG', 'MIGRATE', 'XGROUP', 'SLOWLOG']) {
    assert.equal(classifyRedisCommand([name]), 'dangerous', name)
    assert.equal(classifyRedisCommand([`${name}X`]), 'write', `${name}X`)
  }
  // 不在高危集合、也没有前缀规则的命令，不会因为名字像而升级。
  assert.equal(classifyRedisCommand(['AUTHX']), 'write')
  assert.equal(classifyRedisCommand(['RENAMEX']), 'write')
  assert.equal(classifyRedisCommand(['SORTX']), 'write')
})

test('分类：OBJECT 各子命令（含无子命令 / 未知子命令）均为 read，子命令里的 STORE 不触发 *STORE 后缀', () => {
  for (const sub of ['ENCODING', 'REFCOUNT', 'IDLETIME', 'FREQ', 'encoding', 'freq']) {
    assert.equal(classifyRedisCommand(['OBJECT', sub, 'k']), 'read', sub)
  }
  // 白名单分支与前置分支最终都归 read。
  assert.equal(classifyRedisCommand(['OBJECT']), 'read')
  assert.equal(classifyRedisCommand(['OBJECT', 'HELP']), 'read')
  assert.equal(classifyRedisCommand(['OBJECT', 'STORE']), 'read')
  assert.equal(classifyRedisCommand(['OBJECT', 'ENCODING', 'k', 'STORE']), 'read')
  assert.equal(classifyRedisCommand(['object', 'encoding', 'k']), 'read')
  // 名字以 OBJECT 开头但不是 OBJECT 的命令不享受该分支。
  assert.equal(classifyRedisCommand(['OBJECTX']), 'write')
})

test('分类：SORT 任意位置出现 STORE token 即 dangerous（大小写不敏感），SORT_RO 带 STORE 仍 read', () => {
  assert.equal(classifyRedisCommand(['SORT', 'k']), 'read')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'LIMIT', '0', '10']), 'read')
  assert.equal(classifyRedisCommand(['SORT', 'STORE']), 'dangerous')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'STORE']), 'dangerous')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'store', 'dest']), 'dangerous')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'LIMIT', '0', '10', 'STORE', 'dest']), 'dangerous')
  assert.equal(classifyRedisCommand(['sort', 'k', 'STORE', 'dest']), 'dangerous')
  // 只有完整 token 等于 STORE 才升级；含 STORE 子串的参数不算。
  assert.equal(classifyRedisCommand(['SORT', 'k', 'storekey']), 'read')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'GET', 'store:*']), 'read')

  // SORT_RO 是只读变体，源码分支直接放行 read。
  assert.equal(classifyRedisCommand(['SORT_RO', 'k']), 'read')
  assert.equal(classifyRedisCommand(['SORT_RO', 'k', 'STORE', 'dest']), 'read')
  assert.equal(classifyRedisCommand(['sort_ro', 'k', 'store', 'dest']), 'read')
})

test('分类：*STORE 后缀（含单独 STORE 与 RESTORE）判 dangerous，近似名与中间含 STORE 的名字回落 write', () => {
  for (const name of ['SINTERSTORE', 'SUNIONSTORE', 'SDIFFSTORE', 'ZUNIONSTORE', 'ZINTERSTORE', 'ZDIFFSTORE', 'STORE', 'XSTORE', 'RESTORE', 'sinterstore']) {
    assert.equal(classifyRedisCommand([name, 'dest', 'a', 'b']), 'dangerous', name)
  }
  for (const name of ['STORE2', 'RESTOREX', 'RESTORENX', 'SINTERSTORE2', 'SINTER', 'ZUNION', 'GEORADIUS']) {
    assert.equal(classifyRedisCommand([name, 'dest', 'a']), 'write', name)
  }
})

test('分类：DEL/UNLINK 与 LPOP/RPOP 的 token 数边界（1/2 为 write，3 起 dangerous）', () => {
  for (const name of ['DEL', 'UNLINK', 'del', 'unlink']) {
    assert.equal(classifyRedisCommand([name]), 'write', `${name} (1 token)`)
    assert.equal(classifyRedisCommand([name, 'k']), 'write', `${name} (2 tokens)`)
    assert.equal(classifyRedisCommand([name, 'k1', 'k2']), 'dangerous', `${name} (3 tokens)`)
    assert.equal(classifyRedisCommand([name, 'k1', 'k2', 'k3', 'k4']), 'dangerous', `${name} (5 tokens)`)
  }
  for (const name of ['LPOP', 'RPOP', 'lpop', 'rpop']) {
    assert.equal(classifyRedisCommand([name]), 'write', `${name} (1 token)`)
    assert.equal(classifyRedisCommand([name, 'k']), 'write', `${name} (2 tokens)`)
    assert.equal(classifyRedisCommand([name, 'k', '0']), 'dangerous', `${name} count=0`)
    assert.equal(classifyRedisCommand([name, 'k', '1']), 'dangerous', `${name} count=1`)
    assert.equal(classifyRedisCommand([name, 'k', '100000']), 'dangerous', `${name} 大 count`)
  }
  // 名字相似的其它命令不按 token 数升级。
  for (const tokens of [['DELX', 'a', 'b'], ['UNLINKX', 'a', 'b'], ['LPOPX', 'k', '1'], ['RPOPX', 'k', '1']]) {
    assert.equal(classifyRedisCommand(tokens), 'write', tokens.join(' '))
  }
})

test('分类：LTRIM/XTRIM/ZREMRANGEBY* 按命令名固定 dangerous（与参数个数无关），RENAME 与近似名边界', () => {
  for (const name of ['LTRIM', 'XTRIM', 'ZREMRANGEBYRANK', 'ZREMRANGEBYSCORE', 'ZREMRANGEBYLEX', 'ltrim', 'zremrangebyrank']) {
    assert.equal(classifyRedisCommand([name]), 'dangerous', `${name} 无参数`)
    assert.equal(classifyRedisCommand([name, 'k', '0', '-1']), 'dangerous', `${name} 带参数`)
  }
  // RENAME 固定 dangerous，RENAMENX 与近似名保持 write。
  assert.equal(classifyRedisCommand(['RENAME', 'src', 'dest']), 'dangerous')
  assert.equal(classifyRedisCommand(['rename', 'src', 'dest']), 'dangerous')
  assert.equal(classifyRedisCommand(['RENAMENX', 'src', 'dest']), 'write')
  assert.equal(classifyRedisCommand(['RENAME_RO', 'src', 'dest']), 'write')
  // 范围清理命令的近似名与其它命令不升级。
  for (const name of ['LTRIMX', 'XTRIMX', 'XTRIM2', 'ZREMRANGEBYRANKS', 'ZREMRANGEBY', 'ZREMRANGEBYRANKX']) {
    assert.equal(classifyRedisCommand([name, 'k']), 'write', name)
  }
})

// ---------------------------------------------------------------------------
// isConnectionStateCommand
// ---------------------------------------------------------------------------

test('连接态判定：空数组、非字符串首 token、空串与近似名返回 false', () => {
  const falseCases = [
    [], [''], [null], [undefined], [42], [{}], [true],
    ['GET'], ['get'], ['SET', 'k', 'v'], ['DEL', 'k'],
    ['CLIENTX'], ['SELECTX'], ['SELECT_'], ['SUNSUBSCRIBEX'], ['MONITORED'],
    ['SLOWLOGS'], ['HELLOX'], ['RESETX'], ['AUTHENTICATE'], ['SUBSCRIBED'],
    ['GET', 'SELECT'], ['SET', 'k', 'AUTH'], ['DEL', 'CLIENT'],
  ]
  for (const tokens of falseCases) {
    assert.equal(isConnectionStateCommand(tokens), false, JSON.stringify(tokens))
  }
})

test('连接态判定：集合内 17 个命令在无参/带参/大小写混合形态均为 true，且分类均为 dangerous', () => {
  const commands = [
    'SELECT', 'MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH',
    'SUBSCRIBE', 'PSUBSCRIBE', 'UNSUBSCRIBE', 'SSUBSCRIBE', 'SUNSUBSCRIBE',
    'AUTH', 'HELLO', 'RESET', 'MONITOR', 'CLIENT', 'SLOWLOG',
  ]
  // 分片订阅 SSUBSCRIBE / SUNSUBSCRIBE 与 SUBSCRIBE / UNSUBSCRIBE 一致：
  // 同属高危集合与连接态集合，执行后需要丢弃客户端。
  for (const command of commands) {
    assert.equal(isConnectionStateCommand([command]), true, command)
    assert.equal(isConnectionStateCommand([command, 'arg']), true, `${command} 带参`)
    assert.equal(isConnectionStateCommand([command.toLowerCase(), 'arg']), true, `${command} 小写`)
    const mixed = [...command].map((char, index) => (index % 2 === 0 ? char.toLowerCase() : char)).join('')
    assert.equal(isConnectionStateCommand([mixed]), true, mixed)
    assert.equal(classifyRedisCommand([command]), 'dangerous', `${command} 分类`)
    assert.equal(classifyRedisCommand([command, 'arg']), 'dangerous', `${command} 分类带参`)
    assert.equal(classifyRedisCommand([command.toLowerCase(), 'arg']), 'dangerous', `${command} 小写分类`)
  }
  // 只有精确命令名命中；带后缀的近似名不升级为高危，也不算连接态。
  for (const command of ['SSUBSCRIBE_', 'SSUBSCRIBEX', 'SUNSUBSCRIBE_', 'SUNSUBSCRIBEX']) {
    assert.equal(classifyRedisCommand([command, 'ch']), 'write', `${command} 分类`)
    assert.equal(isConnectionStateCommand([command, 'ch']), false, `${command} 连接态`)
  }
})

test('连接态判定：只看首 token，参数里出现连接态关键字不误判；普通命令与 FLUSHALL/EVAL 不算连接态', () => {
  for (const tokens of [['SET', 'SELECT'], ['GET', 'AUTH'], ['ECHO', 'HELLO'], ['DEL', 'CLIENT'], ['SET', 'k', 'RESET']]) {
    assert.equal(isConnectionStateCommand(tokens), false, tokens.join(' '))
  }
  for (const tokens of [['PING'], ['INFO'], ['SCAN', '0', 'TYPE', 'string'], ['FLUSHALL'], ['EVAL', 'return 1', '0']]) {
    assert.equal(isConnectionStateCommand(tokens), false, tokens.join(' '))
  }
  // 确实是连接态命令时，带更多参数仍为 true。
  assert.equal(isConnectionStateCommand(['CLIENT', 'SETNAME', 'x']), true)
  assert.equal(isConnectionStateCommand(['SLOWLOG', 'GET', '10']), true)
  assert.equal(isConnectionStateCommand(['SELECT', '3', 'extra']), true)
})

// ---------------------------------------------------------------------------
// buildRedisWriteCommand
// ---------------------------------------------------------------------------

test('结构化写：全部 15 个 op 的缺省生成结果与 token 顺序', () => {
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: 'v' }), ['SET', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashSet', key: 'k', field: 'f', value: 'v' }), ['HSET', 'k', 'f', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashDel', key: 'k', field: 'f' }), ['HDEL', 'k', 'f'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listPush', key: 'k', value: 'v' }), ['RPUSH', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listPush', key: 'k', value: 'v', side: 'left' }), ['LPUSH', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listSet', key: 'k', index: 0, value: 'v' }), ['LSET', 'k', '0', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'listRemove', key: 'k', value: 'v' }), ['LREM', 'k', '0', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'setAdd', key: 'k', value: 'v' }), ['SADD', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'setRemove', key: 'k', value: 'v' }), ['SREM', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'zsetAdd', key: 'k', score: 2, value: 'v' }), ['ZADD', 'k', '2', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'zsetRemove', key: 'k', value: 'v' }), ['ZREM', 'k', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'expire', key: 'k', ttlMs: 1000 }), ['PEXPIRE', 'k', '1000'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'persist', key: 'k' }), ['PERSIST', 'k'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'del', key: 'k' }), ['DEL', 'k'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'rename', key: 'k', newKey: 'n' }), ['RENAME', 'k', 'n'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'copy', key: 'k', newKey: 'n' }), ['COPY', 'k', 'n'])
})

test('结构化写：key 必填且不 trim，空串/非字符串拒绝，空白/Unicode key 原样保留（先于 op 检查）', () => {
  const bases = [
    { op: 'set', value: 'v' },
    { op: 'del' },
    { op: 'hashSet', field: 'f', value: 'v' },
    { op: 'expire', ttlMs: 1000 },
    { op: 'rename', newKey: 'n' },
    { op: 'copy', newKey: 'n' },
  ]
  for (const base of bases) {
    for (const key of [undefined, '', null, 42, {}, false, []]) {
      expectDbError(() => buildRedisWriteCommand({ ...base, key }), 'INVALID_INPUT', 'key')
    }
  }
  // key 校验发生在 op 分派之前：未知 op 缺 key 报 key 而不是 op。
  expectDbError(() => buildRedisWriteCommand({ op: 'bogus' }), 'INVALID_INPUT', 'key')
  expectDbError(() => buildRedisWriteCommand({ op: null }), 'INVALID_INPUT', 'key')

  assert.deepEqual(buildRedisWriteCommand({ op: 'del', key: '  spaced  ' }), ['DEL', '  spaced  '])
  assert.deepEqual(buildRedisWriteCommand({ op: 'del', key: '键🚀' }), ['DEL', '键🚀'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'del', key: ' ' }), ['DEL', ' '])
  assert.deepEqual(buildRedisWriteCommand({ op: 'del', key: 'a\nb' }), ['DEL', 'a\nb'])
})

test('结构化写：value 必填但允许空串/空白/超长，不 trim 不截断不转义（含 Unicode 与引号）', () => {
  const bases = [
    { op: 'set', key: 'k' },
    { op: 'hashSet', key: 'k', field: 'f' },
    { op: 'listPush', key: 'k' },
    { op: 'listSet', key: 'k', index: 0 },
    { op: 'listRemove', key: 'k', count: 1 },
    { op: 'setAdd', key: 'k' },
    { op: 'setRemove', key: 'k' },
    { op: 'zsetAdd', key: 'k', score: 1 },
    { op: 'zsetRemove', key: 'k' },
  ]
  for (const base of bases) {
    for (const value of [undefined, null, 42, {}, false, ['v']]) {
      expectDbError(() => buildRedisWriteCommand({ ...base, value }), 'INVALID_INPUT', 'value')
    }
    assert.equal(buildRedisWriteCommand({ ...base, value: '' }).at(-1), '', `${base.op} 空串`)
    assert.equal(buildRedisWriteCommand({ ...base, value: '  padded  ' }).at(-1), '  padded  ', `${base.op} 首尾空白`)
    assert.equal(buildRedisWriteCommand({ ...base, value: ' ' }).at(-1), ' ', `${base.op} 单空格`)
  }
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: '  padded  ' }), ['SET', 'k', '  padded  '])
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: '值 🚀' }), ['SET', 'k', '值 🚀'])
  // 值里的引号 / 反斜杠不经过解析器，原样作为单个 token。
  assert.deepEqual(
    buildRedisWriteCommand({ op: 'set', key: 'k', value: String.raw`a"b\c` }),
    ['SET', 'k', String.raw`a"b\c`],
  )
  const longValue = 'v'.repeat(100_000)
  const longCommand = buildRedisWriteCommand({ op: 'set', key: 'k', value: longValue })
  assert.equal(longCommand.length, 3)
  assert.equal(longCommand[2].length, 100_000)
})

test('结构化写：field 必填且不 trim，空串/非字符串拒绝；hashSet 先校验 field 再校验 value', () => {
  for (const op of ['hashSet', 'hashDel']) {
    const base = op === 'hashSet' ? { op, key: 'k', value: 'v' } : { op, key: 'k' }
    for (const field of [undefined, '', null, 42, {}, false, []]) {
      expectDbError(() => buildRedisWriteCommand({ ...base, field }), 'INVALID_INPUT', 'field')
    }
  }
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashSet', key: 'k', field: '  f  ', value: 'v' }), ['HSET', 'k', '  f  ', 'v'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashDel', key: 'k', field: '🚀' }), ['HDEL', 'k', '🚀'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashDel', key: 'k', field: ' ' }), ['HDEL', 'k', ' '])

  // field 合法但 value 缺失 → 报 value；field 也非法时先报 field。
  expectDbError(() => buildRedisWriteCommand({ op: 'hashSet', key: 'k', field: 'f' }), 'INVALID_INPUT', 'value')
  expectDbError(() => buildRedisWriteCommand({ op: 'hashSet', key: 'k', field: '', value: undefined }), 'INVALID_INPUT', 'field')
  // hashDel 不需要 value。
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashDel', key: 'k', field: 'f' }), ['HDEL', 'k', 'f'])
})

test('结构化写：score 只接受有限数字（0、负数、小数均可写），NaN/Infinity/字符串/缺失拒绝', () => {
  for (const score of [0, -1, 1.5, -0.5, 3.25, 100]) {
    assert.deepEqual(buildRedisWriteCommand({ op: 'zsetAdd', key: 'k', score, value: 'v' }), ['ZADD', 'k', String(score), 'v'], String(score))
  }
  // -0 序列化为 '0'。
  assert.deepEqual(buildRedisWriteCommand({ op: 'zsetAdd', key: 'k', score: -0, value: 'v' }), ['ZADD', 'k', '0', 'v'])

  for (const score of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1', '0', null, undefined, true, {}, []]) {
    expectDbError(() => buildRedisWriteCommand({ op: 'zsetAdd', key: 'k', score, value: 'v' }), 'INVALID_INPUT', 'score')
  }
  // score 合法但 value 缺失 → 报 value。
  expectDbError(() => buildRedisWriteCommand({ op: 'zsetAdd', key: 'k', score: 1 }), 'INVALID_INPUT', 'value')
})

test('结构化写：index 只接受整数（0 与负数合法），小数/非有限/字符串/缺失拒绝', () => {
  for (const index of [0, 1, 2, -1, -5, 100]) {
    assert.deepEqual(buildRedisWriteCommand({ op: 'listSet', key: 'k', index, value: 'v' }), ['LSET', 'k', String(index), 'v'], String(index))
  }
  // -0 序列化为 '0'。
  assert.deepEqual(buildRedisWriteCommand({ op: 'listSet', key: 'k', index: -0, value: 'v' }), ['LSET', 'k', '0', 'v'])

  for (const index of [1.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1', '0', null, undefined, true, {}, []]) {
    expectDbError(() => buildRedisWriteCommand({ op: 'listSet', key: 'k', index, value: 'v' }), 'INVALID_INPUT', 'index')
  }
  // index 合法但 value 缺失 → 报 value。
  expectDbError(() => buildRedisWriteCommand({ op: 'listSet', key: 'k', index: 0 }), 'INVALID_INPUT', 'value')
})

test('结构化写：LREM count 缺省或非整数回落 0，整数（含负数）原样写入', () => {
  const cases = [
    [undefined, '0'], [0, '0'], [1, '1'], [5, '5'], [-2, '-2'],
    [1.5, '0'], [-0.5, '0'], [Number.NaN, '0'],
    [Number.POSITIVE_INFINITY, '0'], [Number.NEGATIVE_INFINITY, '0'],
    ['2', '0'], [null, '0'], [true, '0'], [{}, '0'],
  ]
  for (const [count, expected] of cases) {
    assert.deepEqual(
      buildRedisWriteCommand({ op: 'listRemove', key: 'k', count, value: 'v' }),
      ['LREM', 'k', expected, 'v'],
      `count=${String(count)}`,
    )
  }
  // 完全不传 count 同样落 0。
  assert.deepEqual(buildRedisWriteCommand({ op: 'listRemove', key: 'k', value: 'v' }), ['LREM', 'k', '0', 'v'])
  // count 不改变 value 校验。
  expectDbError(() => buildRedisWriteCommand({ op: 'listRemove', key: 'k', count: 1 }), 'INVALID_INPUT', 'value')
})

test('结构化写：listPush 仅精确 side=left 生成 LPUSH，其余（right/缺省/大写/非法值）一律 RPUSH', () => {
  const cases = [
    ['left', 'LPUSH'],
    ['right', 'RPUSH'],
    [undefined, 'RPUSH'],
    ['LEFT', 'RPUSH'],
    ['Left', 'RPUSH'],
    [' left', 'RPUSH'],
    ['left ', 'RPUSH'],
    ['middle', 'RPUSH'],
    ['', 'RPUSH'],
    [null, 'RPUSH'],
    [1, 'RPUSH'],
    [{}, 'RPUSH'],
  ]
  for (const [side, command] of cases) {
    assert.deepEqual(
      buildRedisWriteCommand({ op: 'listPush', key: 'l', value: 'v', side }),
      [command, 'l', 'v'],
      `side=${String(side)}`,
    )
  }
  // side 不改变 value 校验。
  expectDbError(() => buildRedisWriteCommand({ op: 'listPush', key: 'l', side: 'left' }), 'INVALID_INPUT', 'value')
})

test('结构化写：SET 的 ttlMs 仅正整数生成 PX，其余静默忽略；expire 对 ttlMs 严格拒绝非正整数', () => {
  const setCases = [
    [undefined, ['SET', 'k', 'v']],
    [0, ['SET', 'k', 'v']],
    [-1, ['SET', 'k', 'v']],
    [1.5, ['SET', 'k', 'v']],
    [Number.NaN, ['SET', 'k', 'v']],
    [Number.POSITIVE_INFINITY, ['SET', 'k', 'v']],
    [Number.NEGATIVE_INFINITY, ['SET', 'k', 'v']],
    ['1000', ['SET', 'k', 'v']],
    [null, ['SET', 'k', 'v']],
    [true, ['SET', 'k', 'v']],
    [1, ['SET', 'k', 'v', 'PX', '1']],
    [1000, ['SET', 'k', 'v', 'PX', '1000']],
    [2_000_000_000, ['SET', 'k', 'v', 'PX', '2000000000']],
  ]
  for (const [ttlMs, expected] of setCases) {
    assert.deepEqual(
      buildRedisWriteCommand({ op: 'set', key: 'k', value: 'v', ttlMs }),
      expected,
      `set ttlMs=${String(ttlMs)}`,
    )
  }

  for (const ttlMs of [1, 1000, 2_000_000_000]) {
    assert.deepEqual(
      buildRedisWriteCommand({ op: 'expire', key: 'k', ttlMs }),
      ['PEXPIRE', 'k', String(ttlMs)],
      `expire ttlMs=${ttlMs}`,
    )
  }
  for (const ttlMs of [0, -1, 1.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1000', null, undefined, true, {}, []]) {
    const error = expectDbError(() => buildRedisWriteCommand({ op: 'expire', key: 'k', ttlMs }), 'INVALID_INPUT', 'ttlMs')
    assert.match(error.message, /ttlMs/, `expire ttlMs=${String(ttlMs)}`)
  }
})

test('结构化写：rename/copy 的 newKey 必填不 trim，空串/非字符串拒绝，空白/Unicode/同 key 均可', () => {
  for (const op of ['rename', 'copy']) {
    for (const newKey of [undefined, '', null, 42, {}, false, []]) {
      expectDbError(() => buildRedisWriteCommand({ op, key: 'a', newKey }), 'INVALID_INPUT', 'newKey')
    }
    assert.deepEqual(buildRedisWriteCommand({ op, key: 'a', newKey: '  b  ' }), [op.toUpperCase(), 'a', '  b  '])
    assert.deepEqual(buildRedisWriteCommand({ op, key: 'a', newKey: '新键🚀' }), [op.toUpperCase(), 'a', '新键🚀'])
    assert.deepEqual(buildRedisWriteCommand({ op, key: 'a', newKey: ' ' }), [op.toUpperCase(), 'a', ' '])
    // 新旧 key 相同不报错（由 Redis 侧决定语义）。
    assert.deepEqual(buildRedisWriteCommand({ op, key: 'a', newKey: 'a' }), [op.toUpperCase(), 'a', 'a'])
  }
})

test('结构化写：未知 op（含缺失/null/数字/大写/空白）报 INVALID_INPUT（field=op），多余参数被忽略', () => {
  for (const op of ['bogus', 'SET', 'Set', '', 'set ', null, undefined, 123, true, {}]) {
    const error = expectDbError(() => buildRedisWriteCommand({ op, key: 'k' }), 'INVALID_INPUT', 'op')
    assert.match(error.message, /不支持的 Redis 写操作/, `op=${String(op)}`)
  }

  // 与当前 op 无关的参数完全不参与 token 生成。
  assert.deepEqual(
    buildRedisWriteCommand({ op: 'set', key: 'k', value: 'v', field: 'f', score: 1, index: 2, count: 3, side: 'left', newKey: 'x' }),
    ['SET', 'k', 'v'],
  )
  assert.deepEqual(
    buildRedisWriteCommand({ op: 'del', key: 'k', value: 'v', ttlMs: 1000, newKey: 'x', field: 'f' }),
    ['DEL', 'k'],
  )
  assert.deepEqual(
    buildRedisWriteCommand({ op: 'hashSet', key: 'k', field: 'f', value: 'v', ttlMs: 1000, newKey: 'x' }),
    ['HSET', 'k', 'f', 'v'],
  )
  assert.deepEqual(
    buildRedisWriteCommand({ op: 'listPush', key: 'l', value: 'v', side: 'left', count: 5, index: 9, newKey: 'n' }),
    ['LPUSH', 'l', 'v'],
  )
  assert.deepEqual(
    buildRedisWriteCommand({ op: 'zsetAdd', key: 'z', score: 1, value: 'v', count: 2, index: 3 }),
    ['ZADD', 'z', '1', 'v'],
  )
})

// ---------------------------------------------------------------------------
// normalizeRedisReply
// ---------------------------------------------------------------------------

test('回复归一化：null/undefined 变 null，字符串与有限数字/布尔原样返回（长字符串不截断）', () => {
  assert.equal(normalizeRedisReply(null), null)
  assert.equal(normalizeRedisReply(undefined), null)

  for (const value of ['', 'ok', '  ', '0', 'false', 'x'.repeat(100_000)]) {
    assert.equal(normalizeRedisReply(value), value)
  }
  for (const value of [0, -1, 3.14, 42, 1e21]) {
    assert.equal(normalizeRedisReply(value), value)
  }
  assert.equal(normalizeRedisReply(true), true)
  assert.equal(normalizeRedisReply(false), false)
})

test('回复归一化：非有限数字（NaN / ±Infinity）转字符串，有限数字保持数字（顶层与容器内）', () => {
  assert.equal(normalizeRedisReply(Number.NaN), 'NaN')
  assert.equal(normalizeRedisReply(Number.POSITIVE_INFINITY), 'Infinity')
  assert.equal(normalizeRedisReply(Number.NEGATIVE_INFINITY), '-Infinity')
  // 对象与数组内嵌套同样转换。
  assert.deepEqual(
    normalizeRedisReply({ nan: Number.NaN, list: [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1] }),
    { nan: 'NaN', list: ['Infinity', '-Infinity', 1] },
  )
  // 有限数字（含 0 / -0 / 负数 / 小数 / 极值）仍原样返回。
  for (const value of [0, -0, -1, 3.14, 42, 1e21, Number.MAX_VALUE, Number.MIN_VALUE]) {
    assert.equal(normalizeRedisReply(value), value, String(value))
  }
})

test('回复归一化：非普通对象（Date/Map/Set/RegExp/ArrayBuffer/class 实例）走 String，仅普通对象递归', () => {
  const date = new Date('2020-01-01T00:00:00.000Z')
  assert.equal(normalizeRedisReply(date), String(date))

  const map = new Map([['a', 1]])
  const set = new Set([1, 2])
  const regexp = /ab+c/gi
  const arrayBuffer = new ArrayBuffer(2)
  assert.equal(normalizeRedisReply(map), '[object Map]')
  assert.equal(normalizeRedisReply(set), '[object Set]')
  assert.equal(normalizeRedisReply(regexp), String(regexp))
  assert.equal(normalizeRedisReply(arrayBuffer), '[object ArrayBuffer]')

  // class 实例不遍历自有属性，也不变成 {}：无自定义 toString 走默认 [object Object]。
  class PlainLike {
    constructor() {
      this.x = 1
    }
  }
  class CustomString {
    constructor(id) {
      this.id = id
    }
    toString() {
      return `CustomString#${this.id}`
    }
  }
  assert.equal(normalizeRedisReply(new PlainLike()), '[object Object]')
  assert.equal(normalizeRedisReply(new CustomString(7)), 'CustomString#7')

  // 顶层与容器内（对象 / 数组 / 多层嵌套）一致走 String。
  assert.deepEqual(
    normalizeRedisReply({
      when: date,
      map,
      list: [set, regexp, new CustomString(1), new PlainLike()],
      deep: { inner: [new CustomString(2)] },
    }),
    {
      when: String(date),
      map: '[object Map]',
      list: ['[object Set]', String(regexp), 'CustomString#1', '[object Object]'],
      deep: { inner: ['CustomString#2'] },
    },
  )

  // 真正的普通对象（含 null 原型）继续递归；数组容器不受影响。
  const nullProto = Object.create(null)
  nullProto.b = 2
  nullProto.nested = Object.assign(Object.create(null), { c: 3 })
  assert.deepEqual(normalizeRedisReply(nullProto), { b: 2, nested: { c: 3 } })
  assert.deepEqual(normalizeRedisReply({ a: nullProto }), { a: { b: 2, nested: { c: 3 } } })
})
test('回复归一化：bigint 转十进制字符串（0、负数、超大值及容器内嵌套）', () => {
  assert.equal(normalizeRedisReply(0n), '0')
  assert.equal(normalizeRedisReply(123n), '123')
  assert.equal(normalizeRedisReply(-7n), '-7')
  assert.equal(normalizeRedisReply(2n ** 64n), '18446744073709551616')
  assert.deepEqual(
    normalizeRedisReply({ big: 1n, list: [2n, -3n], nested: { zero: 0n } }),
    { big: '1', list: ['2', '-3'], nested: { zero: '0' } },
  )
})

test('回复归一化：Uint8Array 与 Buffer 都转成固定 binary 形状，空字节与嵌套位置一致', () => {
  assert.deepEqual(normalizeRedisReply(new Uint8Array(0)), { type: 'binary', bytes: 0, base64: '' })
  assert.deepEqual(normalizeRedisReply(Uint8Array.from([0, 255, 16])), { type: 'binary', bytes: 3, base64: 'AP8Q' })
  assert.deepEqual(normalizeRedisReply(Buffer.from('hi')), { type: 'binary', bytes: 2, base64: 'aGk=' })
  assert.deepEqual(normalizeRedisReply(Buffer.from([0, 255])), { type: 'binary', bytes: 2, base64: 'AP8=' })

  // 数组与对象里的二进制同样展开，且结构保持。
  assert.deepEqual(
    normalizeRedisReply([Uint8Array.from([1, 2]), { raw: Buffer.from([3]) }]),
    [
      { type: 'binary', bytes: 2, base64: 'AQI=' },
      { raw: { type: 'binary', bytes: 1, base64: 'Aw==' } },
    ],
  )
  // Buffer 是 Uint8Array 子类，两者输出形状完全一致（不多出字段）。
  assert.deepEqual(Object.keys(normalizeRedisReply(Buffer.from([1]))), ['type', 'bytes', 'base64'])
  assert.deepEqual(Object.keys(normalizeRedisReply(Uint8Array.from([1]))), ['type', 'bytes', 'base64'])
})

test('回复归一化：数组递归并在 999/1000/1001 处截断到 1000，截断先于逐项归一化', () => {
  for (const length of [999, 1000, 1001]) {
    const input = Array.from({ length }, (_, index) => index)
    const result = normalizeRedisReply(input)
    const expectedLength = Math.min(length, 1000)
    assert.equal(Array.isArray(result), true)
    assert.equal(result.length, expectedLength, `输入长度 ${length}`)
    assert.equal(result[0], 0)
    assert.equal(result[expectedLength - 1], expectedLength - 1)
  }
  // 嵌套数组在各自层级独立截断。
  const nested = normalizeRedisReply([Array.from({ length: 1001 }, (_, index) => index)])
  assert.equal(nested.length, 1)
  assert.equal(nested[0].length, 1000)

  // 第 1001 项不被归一化：若被处理会因 toString 抛错而失败。
  const bomb = () => {}
  bomb.toString = () => {
    throw new Error('第 1001 项不应被归一化')
  }
  const input = Array.from({ length: 1000 }, (_, index) => index)
  input.push(bomb)
  const result = normalizeRedisReply(input)
  assert.equal(result.length, 1000)
  assert.deepEqual(result, Array.from({ length: 1000 }, (_, index) => index))
})

test('回复归一化：对象递归、保留键插入顺序，按 1000 个键截断（999/1000/1001 边界）', () => {
  const ordered = normalizeRedisReply({ b: 1, a: 2, c: 3 })
  assert.deepEqual(Object.keys(ordered), ['b', 'a', 'c'])
  assert.deepEqual(ordered, { b: 1, a: 2, c: 3 })
  assert.deepEqual(
    normalizeRedisReply({ outer: { inner: [1, { deep: true }], empty: [] } }),
    { outer: { inner: [1, { deep: true }], empty: [] } },
  )

  for (const size of [999, 1000, 1001]) {
    const wide = {}
    for (let index = 0; index < size; index += 1) wide[`k${index}`] = index
    const result = normalizeRedisReply(wide)
    const keys = Object.keys(result)
    assert.equal(keys.length, Math.min(size, 1000), `键数 ${size}`)
    assert.equal(keys[0], 'k0')
    assert.equal(result[keys[keys.length - 1]], keys.length - 1)
    if (size === 1001) {
      assert.equal('k1000' in result, false)
      assert.equal(keys.includes('k1000'), false)
    }
  }
  // 嵌套对象的键上限也在各自层级生效。
  const innerWide = {}
  for (let index = 0; index < 1005; index += 1) innerWide[`k${index}`] = index
  assert.equal(Object.keys(normalizeRedisReply({ inner: innerWide }).inner).length, 1000)
})

test('回复归一化：对象 undefined 属性变 null，空容器与多层嵌套保持结构', () => {
  assert.deepEqual(normalizeRedisReply({}), {})
  assert.deepEqual(normalizeRedisReply([]), [])
  assert.deepEqual(
    normalizeRedisReply({ a: undefined, b: [undefined, 1], c: { d: undefined } }),
    { a: null, b: [null, 1], c: { d: null } },
  )
  assert.deepEqual(normalizeRedisReply([null, undefined]), [null, null])
  assert.deepEqual(
    normalizeRedisReply({ a: [], b: {}, c: [[], {}], d: [{ e: [] }], f: [[{ g: {} }]] }),
    { a: [], b: {}, c: [[], {}], d: [{ e: [] }], f: [[{ g: {} }]] },
  )
})

test('回复归一化：symbol 与函数转 String（顶层与容器内），symbol 键被忽略', () => {
  assert.equal(normalizeRedisReply(Symbol('标记')), 'Symbol(标记)')
  assert.equal(normalizeRedisReply(Symbol()), 'Symbol()')
  assert.deepEqual(
    normalizeRedisReply({ s: Symbol('标记'), list: [Symbol('')] }),
    { s: 'Symbol(标记)', list: ['Symbol()'] },
  )

  const named = function demo() {}
  const arrow = () => {}
  assert.equal(normalizeRedisReply(named), String(named))
  assert.equal(normalizeRedisReply(arrow), String(arrow))
  assert.deepEqual(normalizeRedisReply([named, { fn: arrow }]), [String(named), { fn: String(arrow) }])

  // symbol 不是字符串键，Object.entries 不会枚举它。
  const withSymbolKey = { [Symbol('hidden')]: 1, visible: 2 }
  assert.deepEqual(normalizeRedisReply(withSymbolKey), { visible: 2 })
})
