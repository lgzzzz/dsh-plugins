/**
 * 真实库实测验出的共享错误映射回归：
 * - PostgreSQL 的 CHECK / NOT NULL / 数据格式 SQLSTATE 以前没有映射，落到 QUERY_FAILED + 英文原文；
 * - pg 连接池的连接超时（「Connection terminated due to connection timeout」）被
 *   「connection terminated」的断连分支抢走，返回 CONNECTION_FAILED 而不是 TIMEOUT。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { wrapDriverError } from '../src/host/drivers/errors.ts'

/** 构造带 SQLSTATE 的 PG 风格驱动错误。 */
function pgError(code, message) {
  return Object.assign(new Error(message), { code })
}

test('PostgreSQL SQLSTATE：CHECK / NOT NULL 归 CONFLICT，格式 / 范围类归 QUERY_FAILED', () => {
  const check = wrapDriverError(pgError('23514', 'new row for relation "w" violates check constraint "w_c_check"'))
  assert.equal(check.code, 'CONFLICT')
  assert.match(check.message, /CHECK 约束/)
  assert.equal(check.detail, 'SQLSTATE 23514')

  const notNull = wrapDriverError(pgError('23502', 'null value in column "name" violates not-null constraint'))
  assert.equal(notNull.code, 'CONFLICT')
  assert.match(notNull.message, /非空约束/)

  const badFormat = wrapDriverError(pgError('22P02', 'invalid input syntax for type integer: "abc"'))
  assert.equal(badFormat.code, 'QUERY_FAILED')
  assert.match(badFormat.message, /数据格式与列类型/)

  const tooLong = wrapDriverError(pgError('22001', 'value too long for type character varying(3)'))
  assert.equal(tooLong.code, 'QUERY_FAILED')
  const overflow = wrapDriverError(pgError('22003', 'numeric field overflow'))
  assert.equal(overflow.code, 'QUERY_FAILED')
})

test('pg 连接池的连接超时归 TIMEOUT，普通断连仍是 CONNECTION_FAILED', () => {
  const timeout = wrapDriverError(new Error('Connection terminated due to connection timeout'))
  assert.equal(timeout.code, 'TIMEOUT')
  assert.match(timeout.message, /连接超时/)

  const expired = wrapDriverError(new Error('timeout expired'))
  assert.equal(expired.code, 'TIMEOUT')

  const gone = wrapDriverError(new Error('Connection terminated unexpectedly'))
  assert.equal(gone.code, 'CONNECTION_FAILED')
})
