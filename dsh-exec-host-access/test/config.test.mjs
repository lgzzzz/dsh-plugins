/**
 * 配置校验：默认值、重复 id、与官方本地主机别名冲突、相对 cwd。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, DEFAULT_HOSTS, resolveConfig } from '../src/config.ts'

test('默认配置是 ssh-lgz + /home/lgz', () => {
  assert.deepEqual(DEFAULT_HOSTS, [{ id: 'ssh-lgz', cwd: '/home/lgz' }])
  assert.deepEqual(resolveConfig(undefined, 'local'), { hosts: [{ id: 'ssh-lgz', cwd: '/home/lgz' }] })
  assert.deepEqual(resolveConfig({}, 'local').hosts, [{ id: 'ssh-lgz', cwd: '/home/lgz' }])
  assert.deepEqual(Config({}).hosts, [{ id: 'ssh-lgz', cwd: '/home/lgz' }])
})

test('重复的主机 id 被拒绝', () => {
  assert.throws(
    () => resolveConfig({ hosts: [{ id: 'ssh-a', cwd: '/a' }, { id: 'ssh-a', cwd: '/b' }] }, 'local'),
    /重复/,
  )
})

test('与官方 localAlias 同名的主机 id 被拒绝，其它名字可以通过', () => {
  assert.throws(
    () => resolveConfig({ hosts: [{ id: 'local', cwd: '/work' }] }, 'local'),
    /本地主机别名/,
  )
  assert.throws(
    () => resolveConfig({ hosts: [{ id: 'me', cwd: '/work' }] }, 'me'),
    /本地主机别名/,
  )
  assert.deepEqual(
    resolveConfig({ hosts: [{ id: 'local', cwd: '/work' }] }, 'me').hosts,
    [{ id: 'local', cwd: '/work' }],
  )
})

test('相对 cwd 被拒绝，POSIX 与 Windows 绝对路径接受', () => {
  for (const cwd of ['home/lgz', './lgz', '../lgz', '~/lgz', 'lgz']) {
    assert.throws(
      () => resolveConfig({ hosts: [{ id: 'ssh-x', cwd }] }, 'local'),
      /不是绝对路径/,
      `cwd=${cwd}`,
    )
  }
  assert.deepEqual(
    resolveConfig({
      hosts: [
        { id: 'ssh-a', cwd: '/home/lgz' },
        { id: 'ssh-b', cwd: 'C:\\work' },
        { id: 'ssh-c', cwd: '\\\\server\\share' },
      ],
    }, 'local').hosts,
    [
      { id: 'ssh-a', cwd: '/home/lgz' },
      { id: 'ssh-b', cwd: 'C:\\work' },
      { id: 'ssh-c', cwd: '\\\\server\\share' },
    ],
  )
})

test('空的 hosts 列表可以通过校验（装配时不授予）', () => {
  assert.deepEqual(resolveConfig({ hosts: [] }, 'local'), { hosts: [] })
})

test('结构不合法（空 id、缺少 cwd）被 schema 拒绝', () => {
  assert.throws(() => resolveConfig({ hosts: [{ id: '', cwd: '/work' }] }, 'local'))
  assert.throws(() => resolveConfig({ hosts: [{ id: 'ssh-x' }] }, 'local'))
  assert.throws(() => resolveConfig({ hosts: [{ id: 'ssh-x', cwd: '' }] }, 'local'))
})
