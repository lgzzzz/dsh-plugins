/**
 * 每日流量账本的纯逻辑测试：差分、跨天、重启归零、窗口补齐、裁剪与落盘。
 *
 * 不连内核、不开 socket；真实内核到账本的链路见 `e2e.test.mjs` 的「流量统计」一节。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatBytes } from '../src/format.ts'
import { localDateKey, TrafficLedger } from '../src/usage.ts'
import { check, checkEqual, finish } from './helpers.mjs'

const dir = mkdtempSync(join(tmpdir(), 'dsh-proxy-usage-'))

/** 本地时间 12:00 的时间戳；避免用 UTC 构造，测试与时区无关。 */
function noon(year, month, day) {
  return new Date(year, month - 1, day, 12).getTime()
}

/* --------------------------------------------------------------- 增量 */

console.log('usage: 增量')

let now = noon(2026, 12, 2)
const ledger = new TrafficLedger({
  filePath: join(dir, 'basic.json'),
  windowDays: 3,
  flushIntervalMs: 0,
  now: () => now,
})

checkEqual(ledger.ingest({ time: now, up: 100, down: 1000 }), { up: 0, down: 0 }, '第一份样本只用来定基线')
checkEqual(ledger.today(), { date: '2026-12-02', up: 0, down: 0 }, '基线样本不产生累计')
checkEqual(ledger.ingest({ time: now, up: 300, down: 3000 }), { up: 200, down: 2000 }, '第二份样本记两个方向的增量')
checkEqual(ledger.today(), { date: '2026-12-02', up: 200, down: 2000 }, '今日累计是增量之和')
checkEqual(ledger.ingest({ time: now, up: 300, down: 3000 }), { up: 0, down: 0 }, '计数没变时不新增')
checkEqual(ledger.today().up, 200, '计数没变时累计不变')

checkEqual(ledger.ingest({ time: now, up: 10, down: 20 }), { up: 0, down: 0 }, '计数回退时这一轮按 0 处理')
checkEqual(ledger.today().up, 200, '计数回退不产生负流量')
checkEqual(ledger.ingest({ time: now, up: 110, down: 220 }), { up: 100, down: 200 }, '回退后的下一份样本按新基线累计')

ledger.reset()
checkEqual(ledger.ingest({ time: now, up: 999, down: 999 }), { up: 0, down: 0 }, 'reset 后的第一份样本只定基线')
checkEqual(ledger.today().up, 300, 'reset 不影响已经记下的累计')

/* --------------------------------------------------------------- 跨天与窗口 */

console.log('usage: 跨天与窗口')

const dayFile = join(dir, 'days.json')
let clock = noon(2026, 12, 2)
const dayOf = (time) => {
  if (time < noon(2026, 12, 3)) return '2026-12-02'
  if (time < noon(2026, 12, 6)) return '2026-12-03'
  return '2026-12-06'
}
const days = new TrafficLedger({
  filePath: dayFile,
  windowDays: 3,
  flushIntervalMs: 0,
  now: () => clock,
  dateOf: dayOf,
})

days.ingest({ time: clock, up: 0, down: 0 })
days.ingest({ time: clock, up: 10, down: 20 })
clock = noon(2026, 12, 3)
days.ingest({ time: clock, up: 10, down: 20 })
days.ingest({ time: clock, up: 30, down: 60 })

checkEqual(
  days.window(3),
  [
    { date: '2026-12-01', up: 0, down: 0 },
    { date: '2026-12-02', up: 10, down: 20 },
    { date: '2026-12-03', up: 20, down: 40 },
  ],
  '窗口按日期升序，缺失的天补 0，增量记到干净的那一天',
)
checkEqual(days.window(1), [{ date: '2026-12-03', up: 20, down: 40 }], '可以只要今天一天')
checkEqual(days.window(99).length, 3, '超过窗口的天数按窗口截断')
checkEqual(days.window(Number.NaN).length, 3, '非法天数按满窗口返回')

clock = noon(2026, 12, 6)
days.ingest({ time: clock, up: 40, down: 80 })
checkEqual(
  days.window(3).map((day) => day.date),
  ['2026-12-04', '2026-12-05', '2026-12-06'],
  '展示窗口只覆盖最近三天',
)
checkEqual(days.window(3)[2], { date: '2026-12-06', up: 10, down: 20 }, '新一天的增量正确')

days.flush(true)
const keptDates = JSON.parse(readFileSync(dayFile, 'utf8')).days.map((day) => day.date)
checkEqual(keptDates, ['2026-12-02', '2026-12-03', '2026-12-06'], '窗口外的旧日期仍写进文件')

const reopenedDays = new TrafficLedger({
  filePath: dayFile,
  windowDays: 3,
  flushIntervalMs: 0,
  now: () => clock,
  dateOf: dayOf,
})
reopenedDays.ingest({ time: clock, up: 100, down: 200 })
reopenedDays.ingest({ time: clock, up: 120, down: 240 })
reopenedDays.flush(true)
checkEqual(
  JSON.parse(readFileSync(dayFile, 'utf8')).days.map((day) => day.date),
  ['2026-12-02', '2026-12-03', '2026-12-06'],
  '重新加载与再落盘都不丢历史日期',
)

/* --------------------------------------------------------------- 落盘 */

console.log('usage: 落盘')

const persistedFile = join(dir, 'persisted.json')
let savedNow = noon(2026, 12, 2)
const first = new TrafficLedger({
  filePath: persistedFile,
  windowDays: 30,
  flushIntervalMs: 60_000,
  now: () => savedNow,
})
first.ingest({ time: savedNow, up: 0, down: 0 })
first.ingest({ time: savedNow, up: 500, down: 700 })
check(first.flush(true), '有改动时 flush 写入文件')
const raw = JSON.parse(readFileSync(persistedFile, 'utf8'))
checkEqual(raw.version, 1, '文件带格式版本')
checkEqual(raw.days, [{ date: '2026-12-02', up: 500, down: 700 }], '文件里是当天的累计值')

const reloaded = new TrafficLedger({
  filePath: persistedFile,
  windowDays: 30,
  flushIntervalMs: 60_000,
  now: () => savedNow,
})
checkEqual(reloaded.error, null, '重新加载不报错')
checkEqual(reloaded.today(), { date: '2026-12-02', up: 500, down: 700 }, '重新加载后今日累计保留')
reloaded.ingest({ time: savedNow, up: 100, down: 100 })
reloaded.ingest({ time: savedNow, up: 200, down: 300 })
checkEqual(reloaded.today(), { date: '2026-12-02', up: 600, down: 900 }, '重新加载后继续在旧值上累计')

const corrupt = join(dir, 'corrupt.json')
writeFileSync(corrupt, '{ this is not json', { mode: 0o600 })
const broken = new TrafficLedger({ filePath: corrupt, windowDays: 2, now: () => savedNow })
check(broken.error !== null, '文件损坏时给出错误')
checkEqual(broken.window(2), [
  { date: '2026-12-01', up: 0, down: 0 },
  { date: '2026-12-02', up: 0, down: 0 },
], '文件损坏时按空统计继续工作')

const missing = new TrafficLedger({ filePath: join(dir, 'missing.json'), windowDays: 2, now: () => savedNow })
checkEqual(missing.error, null, '文件不存在不算错误')
checkEqual(missing.window(2).length, 2, '没有文件时窗口仍然补满')

/* --------------------------------------------------------------- 格式化与日期 */

console.log('usage: 格式化与日期')

checkEqual(formatBytes(null), '—', 'null 显示破折号')
checkEqual(formatBytes(Number.NaN), '—', 'NaN 显示破折号')
checkEqual(formatBytes(0), '0 B', '0 字节')
checkEqual(formatBytes(1023), '1023 B', '不足 1 KB')
checkEqual(formatBytes(1024), '1.0 KB', '刚好 1 KB')
checkEqual(formatBytes(1536), '1.5 KB', '保留一位小数')
checkEqual(formatBytes(1024 * 1024), '1.0 MB', '1 MB')
checkEqual(formatBytes(1024 ** 3), '1.0 GB', '1 GB')
checkEqual(formatBytes(1024 ** 4), '1.0 TB', '1 TB')
checkEqual(formatBytes(1024 ** 5), '1.0 PB', '1 PB')

checkEqual(localDateKey(new Date(2026, 11, 2, 0, 0).getTime()), '2026-12-02', '凌晨归到当天')
checkEqual(localDateKey(new Date(2026, 11, 2, 23, 59).getTime()), '2026-12-02', '深夜仍归当天')

rmSync(dir, { recursive: true, force: true })
finish('usage')
