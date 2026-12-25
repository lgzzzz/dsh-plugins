/**
 * 真实数据库冒烟测试（默认跳过）。
 *
 * 设置以下环境变量后运行，例如：
 *   DSH_DB_MYSQL_URL='mysql://user:pass@127.0.0.1:3306/db' \
 *   DSH_DB_POSTGRES_URL='postgres://user:pass@127.0.0.1:5432/db' \
 *   DSH_DB_MONGO_URL='mongodb://127.0.0.1:27017' \
 *   DSH_DB_REDIS_URL='redis://127.0.0.1:6379/0' \
 *   node --test test/live/*.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createMysqlAdapter } from '../../src/host/drivers/mysql.ts'
import { createPostgresAdapter } from '../../src/host/drivers/postgres.ts'
import { createMongoAdapter } from '../../src/host/drivers/mongodb.ts'
import { createRedisAdapter } from '../../src/host/drivers/redis.ts'

/** 由 URL 拼一条临时连接记录。 */
function recordOf(type, url, extra = {}) {
  return {
    id: `c_${type}0000000`,
    name: `live-${type}`,
    type,
    url,
    allowWrites: false,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...extra,
  }
}

test('MySQL 真实连接', { skip: process.env.DSH_DB_MYSQL_URL === undefined }, async () => {
  const adapter = createMysqlAdapter(recordOf('mysql', process.env.DSH_DB_MYSQL_URL))
  try {
    const info = await adapter.test()
    assert.ok(info.serverVersion.length > 0)
    const result = await adapter.runStatements({
      statements: [{ sql: 'SELECT 1 AS n' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 1,
      timeoutMs: 10000,
    })
    assert.equal(result[0].ok, true)
    // MySQL 驱动有意开启 bigNumberStrings（保精度），SELECT 1 返回字符串 '1'；按数值语义比较。
    assert.equal(Number(result[0].rows[0][0]), 1)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL 真实连接', { skip: process.env.DSH_DB_POSTGRES_URL === undefined }, async () => {
  const adapter = createPostgresAdapter(recordOf('postgres', process.env.DSH_DB_POSTGRES_URL))
  try {
    const info = await adapter.test()
    assert.ok(info.serverVersion.length > 0)
    const result = await adapter.runStatements({
      statements: [{ sql: 'SELECT 1 AS n' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 1,
      timeoutMs: 10000,
    })
    assert.equal(result[0].ok, true)
    assert.equal(Number(result[0].rows[0][0]), 1)
  } finally {
    await adapter.close()
  }
})

test('MongoDB 真实连接', { skip: process.env.DSH_DB_MONGO_URL === undefined }, async () => {
  const adapter = createMongoAdapter(recordOf('mongodb', process.env.DSH_DB_MONGO_URL))
  try {
    const info = await adapter.test()
    assert.ok(info.serverVersion.length > 0)
    const result = await adapter.mongo.find({
      op: 'find',
      database: 'admin',
      collection: 'system.version',
      maxRows: 5,
      timeoutMs: 10000,
    })
    assert.ok(result.rowCount <= 5)
  } finally {
    await adapter.close()
  }
})

test('Redis 真实连接', { skip: process.env.DSH_DB_REDIS_URL === undefined }, async () => {
  const adapter = createRedisAdapter(recordOf('redis', process.env.DSH_DB_REDIS_URL))
  try {
    const info = await adapter.test()
    assert.ok(info.serverVersion.startsWith('Redis'))
    const result = await adapter.keyspace.command({ tokens: ['PING'], timeoutMs: 10000 })
    assert.equal(result.reply, 'PONG')
    assert.equal(result.class, 'read')
  } finally {
    await adapter.close()
  }
})
