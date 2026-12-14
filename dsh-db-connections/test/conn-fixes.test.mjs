/**
 * 连接串 / 脱敏 / TLS 参数 / 错误映射 / 客户端展示的回归测试。
 *
 * 覆盖真实 MySQL 审计（/private/tmp/mysql-live-audit）发现的：
 * - P1-3：密码含未编码 `#` / `?` 时 maskUrl 与 urlHasPassword 完全失效；
 * - P2-5：`?ssl-mode=`（MySQL 惯用名）被静默忽略；
 * - P2-10：1054 / 1064 / 1044 / 1142 / 1792 落兜底、1205 误判 TIMEOUT、死分支；
 * - P2-16：SQL 视图不显示 hasMore；P3-1：DataGrid 认不出数字类型码 245。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  maskUrl,
  normalizeCreateInput,
  normalizeStored,
  toView,
  urlHasPassword,
} from '../src/host/model.ts'
import { sslModeFromQuery } from '../src/host/drivers/ssl.ts'
import { wrapDriverError } from '../src/host/drivers/errors.ts'
import { hintForDriverError } from '../src/host/errors.ts'

/** 读源码文本：客户端组件是 .tsx，Node 不能直接 import，这里做源码级断言。 */
function source(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')
}

// ---------------------------------------------------------------------------
// P1-3：畸形 URL 的 userinfo 脱敏
// ---------------------------------------------------------------------------

test('P1-3：密码含未编码 # / ? / 残留 userinfo 时也整体脱敏', () => {
  const cases = [
    // 密码里未编码的 `#`：旧实现先按 `#` 切串，`@` 落到地址段外，整条原文回显。
    ['mysql://u:pass#word@127.0.0.1:33306/db', 'mysql://***:***@127.0.0.1:33306/db'],
    // 未编码的 `?`：旧实现先按 `?` 切 query。
    ['mysql://u:p?ss@127.0.0.1:33306/db', 'mysql://***:***@127.0.0.1:33306/db'],
    // 多个 `@`（密码里既有 `@` 又有 `/`）：旧实现只遮第一段，残留 `ss:w/rd?#%25x`。
    ['mysql://u:p@ss:w/rd?#%25x@127.0.0.1/db', 'mysql://***:***@127.0.0.1/db'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(maskUrl(input), expected)
    assert.equal(urlHasPassword(input), true)
    assert.equal(maskUrl(input).includes('pass'), false)
    assert.equal(maskUrl(input).includes('ss:w'), false)
  }
})

test('P1-3：toView() 不把畸形 URL 的密码带进接口响应', () => {
  const record = normalizeStored({
    id: 'c_abcdefghij',
    name: 'malformed-url',
    type: 'mysql',
    url: 'mysql://u:pass#word@127.0.0.1:33306/db',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  const view = toView(record)
  assert.equal(view.url, 'mysql://***:***@127.0.0.1:33306/db')
  assert.equal(view.hasPassword, true)
  assert.equal(JSON.stringify(view).includes('pass#word'), false)
  assert.equal(JSON.stringify(view).includes('pass'), false)
})

test('P1-3 回归：正常 URL 的脱敏与 query 参数处理保持不变', () => {
  assert.equal(
    maskUrl('postgres://db/app?password=s3cret&sslmode=require'),
    'postgres://db/app?password=***&sslmode=require',
  )
  assert.equal(
    maskUrl('redis://user:p%40ss@cache:6379/0?auth=tok&token=a&schema=app'),
    'redis://***:***@cache:6379/0?auth=***&token=***&schema=app',
  )
  assert.equal(
    maskUrl('mysql://user@host/db?tlsCertificateKeyFilePassword=zzz&PASSWORD=yyy&pass='),
    'mysql://***:***@host/db?tlsCertificateKeyFilePassword=***&PASSWORD=***&pass=',
  )
  // query / fragment 里的 `@` 不是 userinfo，不能被误当成凭据整段遮掉。
  assert.equal(maskUrl('mysql://host/db?email=a@b'), 'mysql://host/db?email=a@b')
  assert.equal(urlHasPassword('mysql://host/db?email=a@b'), false)
  // 只有用户名不算密码；编码后的密码照旧识别。
  assert.equal(urlHasPassword('mysql://user@host/db'), false)
  assert.equal(urlHasPassword('mysql://u:p%40ss@host/db'), true)
  assert.equal(urlHasPassword('postgres://db/app?password=s3cret'), true)
  assert.equal(urlHasPassword('mysql://host/db?password='), false)
})

// ---------------------------------------------------------------------------
// P2-5：?ssl-mode= / ssl_mode / sslmode 别名与取值
// ---------------------------------------------------------------------------

test('P2-5：ssl-mode 的 MySQL 惯用取值映射到四档语义', () => {
  const from = url => normalizeCreateInput({ name: 'a', type: 'mysql', url }).sslMode
  assert.equal(from('mysql://u:p@h/db?ssl-mode=disable'), 'disable')
  assert.equal(from('mysql://u:p@h/db?ssl-mode=DISABLED'), 'disable')
  assert.equal(from('mysql://u:p@h/db?ssl_mode=DISABLED'), 'disable')
  assert.equal(from('mysql://u:p@h/db?sslmode=disable'), 'disable')
  assert.equal(from('mysql://u:p@h/db?ssl-mode=PREFERRED'), 'prefer')
  assert.equal(from('mysql://u:p@h/db?ssl-mode=REQUIRED'), 'require')
  // 协议只有四档：verify-ca 收紧为带主机名校验的 verify-full。
  assert.equal(from('mysql://u:p@h/db?ssl-mode=VERIFY_CA'), 'verify-full')
  assert.equal(from('mysql://u:p@h/db?ssl-mode=VERIFY_IDENTITY'), 'verify-full')
  assert.equal(from('mysql://u:p@h/db?ssl-mode=verify_identity'), 'verify-full')
  // 布尔式写法保持原语义。
  assert.equal(from('mysql://u:p@h/db?tls=false'), 'disable')
  assert.equal(from('mysql://u:p@h/db?ssl=true'), 'require')
  // 显式字段仍然优先。
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'mysql', url: 'mysql://u:p@h/db?ssl-mode=disable', sslMode: 'require' }).sslMode,
    'require',
  )
})

test('P2-5：无法识别的 ssl-mode 取值报错，而不是静默回落 prefer', () => {
  for (const url of [
    'mysql://u:p@h/db?ssl-mode=VERIFYIDENTIFY',
    'mysql://u:p@h/db?ssl_mode=bogus',
    'mysql://u:p@h/db?tls=maybe',
  ]) {
    assert.throws(
      () => normalizeCreateInput({ name: 'a', type: 'mysql', url }),
      error => error.code === 'INVALID_INPUT' && error.field === 'url' && /无法识别/.test(error.message),
      url,
    )
  }
  // 历史记录迁移保持宽松：脏数据不让整份状态失效。
  assert.equal(
    normalizeStored({ id: 'c_x', name: 'old', type: 'mysql', url: 'mysql://u:p@h/db?ssl-mode=bogus' }).sslMode,
    'prefer',
  )
})

test('P2-5：运行期宽松解析仍识别别名（endpoint 复用 URL query）', () => {
  assert.equal(sslModeFromQuery(new URLSearchParams('ssl-mode=DISABLED')), 'disable')
  assert.equal(sslModeFromQuery(new URLSearchParams('ssl_mode=VERIFY_IDENTITY')), 'verify-full')
  // 宽松模式不认识的值返回 undefined，不抛错。
  assert.equal(sslModeFromQuery(new URLSearchParams('ssl-mode=bogus')), undefined)
})

// ---------------------------------------------------------------------------
// P2-10：错误映射
// ---------------------------------------------------------------------------

/** 造一个 mysql2 形状的错误：数字码在 errno，sqlState 是 SQLSTATE。 */
function mysqlError(errno, code, sqlState, message) {
  const error = new Error(message)
  error.errno = errno
  error.code = code
  error.sqlState = sqlState
  return error
}

test('P2-10：1044 / 1054 / 1064 / 1142 / 1792 / 1205 不再落兜底', () => {
  const cases = [
    [mysqlError(1044, 'ER_DBACCESS_DENIED_ERROR', '42000', "Access denied for user 'u'@'h' to database 'mysql'"), 'FORBIDDEN', '数据库'],
    [mysqlError(1142, 'ER_TABLEACCESS_DENIED_ERROR', '42000', "SELECT command denied to user 'u'@'h' for table 'user'"), 'FORBIDDEN', '权限'],
    [mysqlError(1054, 'ER_BAD_FIELD_ERROR', '42S22', "Unknown column 'nope' in 'field list'"), 'QUERY_FAILED', '列不存在'],
    [mysqlError(1064, 'ER_PARSE_ERROR', '42000', "You have an error in your SQL syntax near 'SLECT 1'"), 'QUERY_FAILED', '语法'],
    [mysqlError(1792, 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', '25006', 'Cannot execute statement in a READ ONLY transaction.'), 'WRITES_DISABLED', '只读'],
    [mysqlError(1205, 'ER_LOCK_WAIT_TIMEOUT', 'HY000', 'Lock wait timeout exceeded; try restarting transaction'), 'CONFLICT', '锁等待'],
  ]
  for (const [error, expectedCode, keyword] of cases) {
    const wrapped = wrapDriverError(error)
    assert.equal(wrapped.code, expectedCode, error.message)
    assert.match(wrapped.message, new RegExp(keyword))
    // 中文提示里不能夹带驱动英文原文 / SQL 片段。
    assert.equal(/Unknown column|SQL syntax|Access denied|READ ONLY|Lock wait/.test(wrapped.message), false)
  }
})

test('P2-10：1205 不再被消息里的 timeout 误判成 TIMEOUT', () => {
  const wrapped = wrapDriverError(mysqlError(1205, 'ER_LOCK_WAIT_TIMEOUT', 'HY000', 'Lock wait timeout exceeded'))
  assert.notEqual(wrapped.code, 'TIMEOUT')
  assert.equal(wrapped.code, 'CONFLICT')
})

test('P2-10：死分支修复——按 errno 而不是把数字塞进 sqlState', () => {
  // mysql2：code=ER_NO_SUCH_TABLE、sqlState=42S02、errno=1146；旧代码比较 sqlState==='1146' 永不成立。
  const table = wrapDriverError(mysqlError(1146, 'ER_NO_SUCH_TABLE', '42S02', "Table 'db.t' doesn't exist"))
  assert.equal(table.code, 'QUERY_FAILED')
  assert.match(table.message, /表不存在/)

  // 只有数字 errno（没有 ER_* 字符串 code）也应命中。
  const errnoOnly = wrapDriverError({ errno: 1054, sqlState: '42S22', message: "Unknown column 'x'" })
  assert.equal(errnoOnly.code, 'QUERY_FAILED')
  assert.match(errnoOnly.message, /列不存在/)

  const db = wrapDriverError({ errno: 1049, sqlState: '42000', message: "Unknown database 'nope'" })
  assert.equal(db.code, 'CONNECTION_FAILED')
  assert.match(db.message, /数据库不存在/)
})

test('P2-10：认证 / 网络 / 未知错误的关键行为不回退', () => {
  const auth = wrapDriverError(mysqlError(1045, 'ER_ACCESS_DENIED_ERROR', '28000', "Access denied for user 'u'@'h' (using password: YES)"))
  assert.equal(auth.code, 'AUTH_FAILED')
  assert.match(auth.message, /认证失败/)

  const numericAuth = wrapDriverError({ errno: 1045, message: 'Access denied' })
  assert.equal(numericAuth.code, 'AUTH_FAILED')

  // PostgreSQL 的 SQLSTATE 没有数字 errno。
  const pgSyntax = wrapDriverError(Object.assign(new Error('syntax error at or near "SLECT"'), { code: '42601' }))
  assert.equal(pgSyntax.code, 'QUERY_FAILED')
  assert.match(pgSyntax.message, /语法错误/)

  const pgPriv = wrapDriverError(Object.assign(new Error('permission denied for table t'), { code: '42501' }))
  assert.equal(pgPriv.code, 'FORBIDDEN')

  // 未识别的错误仍然透出原文，保留可诊断性（没有命中专用映射时才这样做）。
  const unknown = wrapDriverError(Object.assign(new Error('something odd'), { errno: 99999 }))
  assert.equal(unknown.code, 'QUERY_FAILED')
  assert.match(unknown.message, /something odd/)

  // caching_sha2 明文连接的英文原文不再作为用户消息。
  const sha2 = wrapDriverError(new Error("Server requested authentication using caching_sha2_password, which needs the server's RSA public key."))
  assert.equal(sha2.code, 'AUTH_FAILED')
  assert.match(sha2.message, /caching_sha2_password/)
})

test('P2-10：hintForDriverError 不把 SQL 片段写进 detail', () => {
  const mapped = hintForDriverError(
    "You have an error in your SQL syntax near 'SLECT 1'",
    mysqlError(1064, 'ER_PARSE_ERROR', '42000', "You have an error in your SQL syntax near 'SLECT 1'"),
  )
  assert.equal(mapped.code, 'QUERY_FAILED')
  assert.equal(mapped.detail.includes('SLECT'), false)
  assert.match(mapped.detail, /1064/)
})

// ---------------------------------------------------------------------------
// P2-16 / P3-1：客户端展示（源码级）
// ---------------------------------------------------------------------------

test('P2-16：SQL 查询视图在 hasMore 时显示徽标', () => {
  const text = source('src/client/SqlView.tsx')
  assert.match(text, /result\.hasMore === true/)
  assert.match(text, /t\('loadMore'\)/)
})

test('P3-1：DataGrid 把数字类型码 245 也认作 JSON 列', () => {
  const text = source('src/client/DataGrid.tsx')
  assert.match(text, /MYSQL_JSON_TYPE_CODE\s*=\s*245/)
  assert.match(text, /typeof dataType === 'number'/)
  assert.match(text, /dataType === MYSQL_JSON_TYPE_CODE/)
  assert.match(text, /\/json\/i\.test\(text\)/)
  // 数字码以字符串形式到达时也要认。
  assert.match(text, /text === String\(MYSQL_JSON_TYPE_CODE\)/)
})
