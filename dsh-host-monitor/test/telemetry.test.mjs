import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  TelemetryParseError,
  classifyTemperatureKind,
  extractSections,
  hasDoneMarker,
  mergeTemperatures,
  parseCpuInfo,
  parseCpuStatLine,
  parseCpuUsage,
  parseDf,
  parseHwmon,
  parseLoadavg,
  parseMeminfo,
  parseMemory,
  parseOsRelease,
  parseSensorsJson,
  parseTelemetry,
  parseThermal,
  parseUptime,
} from '../src/host/telemetry.js'
import { buildProbeOutput, DEFAULT_PROBE_SECTIONS } from './helpers.mjs'

const FIXTURE = fileURLToPath(new URL('./fixtures/real-node1-raw.txt', import.meta.url))

test('parseTelemetry：合成输出解析出完整指标', () => {
  const metrics = parseTelemetry(buildProbeOutput())
  assert.equal(metrics.hostname, 'testhost')
  assert.equal(metrics.os, 'Ubuntu 24.04.5 LTS')
  assert.equal(metrics.kernel, '6.8.0-139-generic')
  assert.equal(metrics.uptimeSec, 12346)
  assert.deepEqual(metrics.cpu, {
    usagePercent: 41.2,
    cores: 4,
    load1: 0.15,
    load5: 0.2,
    load15: 0.25,
    model: 'Test CPU Model',
  })
  assert.deepEqual(metrics.memory, {
    totalBytes: 16000000 * 1024,
    usedBytes: 6144000000,
    availableBytes: 10240000000,
    usagePercent: 37.5,
    swapTotalBytes: 2048000000,
    swapUsedBytes: 512000000,
    swapUsagePercent: 25,
  })
  assert.deepEqual(metrics.disks, [
    { mount: '/', device: '/dev/nvme0n1p2', fsType: 'ext4', totalBytes: 100000000000, usedBytes: 20000000000, availableBytes: 75000000000, usagePercent: 20 },
    { mount: '/boot/efi', device: '/dev/nvme0n1p1', fsType: 'vfat', totalBytes: 1000000000, usedBytes: 100000000, availableBytes: 900000000, usagePercent: 10 },
    { mount: '/data', device: '/dev/sdb1', fsType: 'xfs', totalBytes: 50000000000, usedBytes: 5000000000, availableBytes: 45000000000, usagePercent: 10 },
  ])
  assert.deepEqual(metrics.temperatures, [
    { chip: 'coretemp-isa-0000', label: 'Core 0', kind: 'cpu', celsius: 43 },
    { chip: 'coretemp-isa-0000', label: 'Core 1', kind: 'cpu', celsius: 42 },
    { chip: 'coretemp-isa-0000', label: 'Package id 0', kind: 'cpu', celsius: 45.5 },
    { chip: 'nct6775-isa-0290', label: 'CPUTIN', kind: 'cpu', celsius: 50 },
    { chip: 'thermal', label: 'x86_pkg_temp', kind: 'cpu', celsius: 47 },
    { chip: 'drivetemp', label: 'temp1', kind: 'disk', celsius: 36 },
    { chip: 'nvme-pci-0100', label: 'Composite', kind: 'disk', celsius: 38.9 },
    { chip: 'nvme-pci-0100', label: 'Sensor 1', kind: 'disk', celsius: 40 },
    { chip: 'acpitz-acpi-0', label: 'temp1', kind: 'other', celsius: 27.8 },
    { chip: 'nct6775-isa-0290', label: 'SYSTIN', kind: 'other', celsius: 35 },
  ])
})

test('parseTelemetry：真实 node1 采集输出（fixture）可解析且字段完整', async () => {
  const raw = await readFile(FIXTURE, 'utf8')
  assert.equal(hasDoneMarker(raw), true)
  const metrics = parseTelemetry(raw)
  assert.equal(metrics.hostname, 'ubuntu1')
  assert.match(metrics.os, /^Ubuntu /)
  assert.equal(metrics.kernel, '6.8.0-139-generic')
  assert.ok(metrics.uptimeSec > 0)
  assert.equal(metrics.cpu.cores, 16)
  assert.match(metrics.cpu.model, /AMD Ryzen/)
  assert.ok(metrics.cpu.usagePercent >= 0 && metrics.cpu.usagePercent <= 100)
  for (const key of ['load1', 'load5', 'load15']) assert.equal(typeof metrics.cpu[key], 'number')
  assert.ok(metrics.memory.totalBytes > 0)
  assert.ok(metrics.memory.availableBytes > 0)
  assert.ok(metrics.memory.usedBytes > 0)
  assert.equal(metrics.memory.usagePercent >= 0 && metrics.memory.usagePercent <= 100, true)
  const mounts = metrics.disks.map(disk => disk.mount)
  assert.ok(mounts.includes('/'))
  assert.ok(mounts.includes('/boot/efi'))
  assert.ok(!mounts.some(mount => mount.startsWith('/run') || mount.startsWith('/sys') || mount.startsWith('/snap') || mount.startsWith('/dev')))
  for (const disk of metrics.disks) {
    assert.ok(['ext4', 'vfat'].includes(disk.fsType))
    assert.ok(Number.isFinite(disk.totalBytes) && disk.totalBytes > 0)
  }
  assert.equal(metrics.temperatures.length, 6)
  const keys = metrics.temperatures.map(item => item.chip.split('-')[0] + '|' + item.label.toLowerCase())
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(metrics.temperatures.some(item => item.kind === 'cpu' && item.chip === 'k10temp' && item.label === 'Tctl'))
  assert.ok(metrics.temperatures.some(item => item.kind === 'disk' && item.chip === 'nvme'))
  assert.ok(metrics.temperatures.filter(item => item.chip === 'acpitz').length === 1)
  for (const item of metrics.temperatures) {
    assert.ok(['cpu', 'disk', 'other'].includes(item.kind))
    assert.ok(Number.isFinite(item.celsius) && item.celsius > -50 && item.celsius < 150)
  }
})

test('extractSections：CRLF、段落外噪声、未闭合丢弃、重复取首个', () => {
  const text = [
    'noise before',
    '@@HM:SECTION:alpha@@',
    'line1',
    'line2',
    '@@HM:END:alpha@@',
    '@@HM:SECTION:beta@@',
    'closed',
    '@@HM:END:beta@@',
    '@@HM:SECTION:beta@@',
    'second',
    '@@HM:END:beta@@',
    '@@HM:SECTION:gamma@@',
    'unterminated',
    '@@HM:END:delta@@',
    '@@HM:SECTION:delta@@',
    'ok',
    '@@HM:END:delta@@',
  ].join('\r\n')
  const sections = extractSections(text)
  assert.equal(sections.alpha, 'line1\nline2')
  assert.equal(sections.beta, 'closed')
  assert.equal(sections.gamma, undefined)
  assert.equal(sections.delta, 'ok')
})

test('hasDoneMarker：只有独立成行的结束标记才有效', () => {
  assert.equal(hasDoneMarker('@@HM:DONE@@\n'), true)
  assert.equal(hasDoneMarker('x\n  @@HM:DONE@@  '), true)
  assert.equal(hasDoneMarker('@@HM:DONE@@trailing'), false)
  assert.equal(hasDoneMarker(''), false)
})

test('parseOsRelease：PRETTY_NAME 优先、回退 NAME+VERSION、去引号与转义', () => {
  assert.equal(parseOsRelease('PRETTY_NAME="Ubuntu 24.04.5 LTS"\nNAME="Ubuntu"\nVERSION="24.04.5 LTS (Noble Numbat)"'), 'Ubuntu 24.04.5 LTS')
  assert.equal(parseOsRelease('NAME="Debian GNU/Linux"\nVERSION="12 (bookworm)"'), 'Debian GNU/Linux 12 (bookworm)')
  assert.equal(parseOsRelease('NAME=Arch\nVERSION_ID=rolling'), 'Arch')
  assert.equal(parseOsRelease("ID=ubuntu\nVERSION='24.04'"), '24.04')
  assert.equal(parseOsRelease('PRETTY_NAME="Say \\"hi\\""'), 'Say "hi"')
  assert.equal(parseOsRelease(''), null)
  assert.equal(parseOsRelease('garbage'), null)
})

test('parseUptime 与 parseLoadavg', () => {
  assert.equal(parseUptime('12345.67 23456.78\n'), 12346)
  assert.equal(parseUptime('0.40 0.50'), 0)
  assert.throws(() => parseUptime(''), TelemetryParseError)
  assert.throws(() => parseUptime('NaN 1'), TelemetryParseError)
  assert.deepEqual(parseLoadavg('0.15 0.20 0.25 1/310 1728'), { load1: 0.15, load5: 0.2, load15: 0.25 })
  assert.throws(() => parseLoadavg('0.1 0.2'), TelemetryParseError)
  assert.throws(() => parseLoadavg('0.1 x 0.3'), TelemetryParseError)
})

test('parseCpuInfo：型号、核心数、nproc 兜底与错误', () => {
  assert.deepEqual(parseCpuInfo(DEFAULT_PROBE_SECTIONS.cpuinfo), { model: 'Test CPU Model', cores: 4 })
  assert.deepEqual(parseCpuInfo('processor\t: 0\nprocessor\t: 1\n', '8\n'), { model: 'Unknown', cores: 2 })
  assert.deepEqual(parseCpuInfo('Hardware\t: Raspberry Pi 4\n', '4\n'), { model: 'Raspberry Pi 4', cores: 4 })
  assert.deepEqual(parseCpuInfo('processor\t: 0\nmodel name\t: X\n', '16'), { model: 'X', cores: 1 })
  assert.equal(parseCpuInfo('processor\t: 0\n').model, 'Unknown')
  assert.throws(() => parseCpuInfo('', ''), TelemetryParseError)
  assert.throws(() => parseCpuInfo('', 'none'), TelemetryParseError)
})

test('parseMemory：MemAvailable 缺失时用 MemFree+Buffers+Cached 兜底', () => {
  const memory = parseMemory([
    'MemTotal:       1000 kB',
    'MemFree:         100 kB',
    'Buffers:          50 kB',
    'Cached:          150 kB',
    'SwapTotal:      1000 kB',
    'SwapFree:        250 kB',
  ].join('\n'))
  assert.deepEqual(memory, {
    totalBytes: 1024000,
    usedBytes: 716800,
    availableBytes: 307200,
    usagePercent: 70,
    swapTotalBytes: 1024000,
    swapUsedBytes: 768000,
    swapUsagePercent: 75,
  })
  const noSwap = parseMemory('MemTotal: 1000 kB\nMemAvailable: 1000 kB\n')
  assert.deepEqual(noSwap, {
    totalBytes: 1024000,
    usedBytes: 0,
    availableBytes: 1024000,
    usagePercent: 0,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapUsagePercent: 0,
  })
  assert.equal(parseMeminfo('MemTotal: 10 kB\nHugePages_Total: 0\n').HugePages_Total, 0)
  assert.throws(() => parseMemory(''), TelemetryParseError)
  assert.throws(() => parseMemory('MemTotal: 0 kB'), TelemetryParseError)
})

test('CPU 使用率：两次采样差值、零差值、iowait 计入空闲、guest 不计入', () => {
  assert.equal(parseCpuUsage('cpu  100 0 100 800 0 0 0 0 0 0\ncpu  150 0 120 900 0 0 0 0 0 0'), 41.2)
  assert.equal(parseCpuUsage('cpu  100 0 100 800 0 0 0 0\ncpu  150 0 120 900 0 0 0 0 999 999'), 41.2)
  assert.equal(parseCpuUsage('cpu  1 2 3 4 5 6 7 8\ncpu  1 2 3 4 5 6 7 8'), 0)
  assert.equal(parseCpuUsage('cpu  0 0 0 100 0 0 0 0\ncpu  50 0 0 100 50 0 0 0'), 50)
  assert.equal(parseCpuStatLine('cpu  1 2 3 4').total, 10)
  assert.equal(parseCpuStatLine('cpu  1 2 3 4').idle, 4)
  assert.throws(() => parseCpuStatLine('cpu  1 2'), TelemetryParseError)
  assert.throws(() => parseCpuStatLine('cpu  1 2 x 4'), TelemetryParseError)
  assert.throws(() => parseCpuUsage('cpu  1 2 3 4'), TelemetryParseError)
  assert.throws(() => parseCpuUsage(''), TelemetryParseError)
})

test('parseDf：过滤伪文件系统、按挂载点去重、支持带空格挂载点、排序', () => {
  const text = [
    'Filesystem     Type         1-blocks        Used    Available Capacity Mounted on',
    'tmpfs          tmpfs      1000  100  900   10% /run',
    'devtmpfs       devtmpfs   1000  100  900   10% /dev',
    'squashfs       squashfs   1000  100  900   10% /snap/core',
    'overlay        overlay    1000  100  900   10% /var/lib/docker',
    'efivarfs       efivarfs   1000  100  900   10% /sys/firmware/efi/efivars',
    'proc           proc       1000  100  900   10% /proc',
    'sysfs          sysfs      1000  100  900   10% /sys',
    'cgroup2        cgroup2    1000  100  900   10% /sys/fs/cgroup',
    '/dev/sda1      ext4       1000  333  667   33% /',
    '/dev/sda1      ext4       1000  333  667   33% /',
    '/dev/sdb1      xfs        3000  1000 2000  33% /mnt/my disk',
    '/dev/sdc1      btrfs      2000  1000 1000  50% /data',
    'server:/export nfs4       1000  100  900   10% /srv/export',
    'garbage line without enough columns',
    'tmpfs          tmpfs      1000  100  900   10% /run',
  ].join('\n')
  const disks = parseDf(text)
  assert.deepEqual(disks.map(disk => disk.mount), ['/', '/data', '/mnt/my disk', '/srv/export'])
  assert.deepEqual(disks[0], { mount: '/', device: '/dev/sda1', fsType: 'ext4', totalBytes: 1000, usedBytes: 333, availableBytes: 667, usagePercent: 33.3 })
  assert.deepEqual(disks[2], { mount: '/mnt/my disk', device: '/dev/sdb1', fsType: 'xfs', totalBytes: 3000, usedBytes: 1000, availableBytes: 2000, usagePercent: 33.3 })
  assert.deepEqual(disks[3], { mount: '/srv/export', device: 'server:/export', fsType: 'nfs4', totalBytes: 1000, usedBytes: 100, availableBytes: 900, usagePercent: 10 })
  assert.deepEqual(parseDf(''), [])
  assert.deepEqual(parseDf('Filesystem Type 1-blocks Used Available Capacity Mounted on'), [])
})

test('温度解析：sensors -j 可用（含平铺结构、忽略非温度键）', () => {
  const json = JSON.stringify({
    'coretemp-isa-0000': {
      Adapter: 'ISA adapter',
      'Package id 0': { temp1_input: 45.5, temp1_max: 100, temp1_crit: 110 },
      'Core 0': { temp2_input: 43 },
    },
    'nvme-pci-0100': { Adapter: 'PCI adapter', Composite: { temp1_input: 38.85 } },
    'acpitz-acpi-0': { Adapter: 'ACPI interface', temp1: { temp1_input: 27.8 } },
    'nct6775-isa-0290': { Adapter: 'ISA adapter', fan1: { fan1_input: 1200 }, in0: { in0_input: 1.2 } },
    flat: { temp1_input: 30.5 },
  })
  assert.deepEqual(parseSensorsJson(json), [
    { chip: 'coretemp-isa-0000', label: 'Package id 0', celsius: 45.5 },
    { chip: 'coretemp-isa-0000', label: 'Core 0', celsius: 43 },
    { chip: 'nvme-pci-0100', label: 'Composite', celsius: 38.85 },
    { chip: 'acpitz-acpi-0', label: 'temp1', celsius: 27.8 },
    { chip: 'flat', label: 'temp1', celsius: 30.5 },
  ])
  assert.deepEqual(parseSensorsJson(''), [])
  assert.deepEqual(parseSensorsJson('{not json'), [])
  assert.deepEqual(parseSensorsJson('[]'), [])
  assert.deepEqual(parseSensorsJson('{"x": {"Adapter":"a", "Group": {"fan1_input": 100}}}'), [])
})

test('温度解析：hwmon 与 thermal 段落行格式与异常行容错', () => {
  // 畸形行（列数不足、数值非数字、缺芯片名与标签）直接跳过，不报错。
  assert.deepEqual(parseHwmon('nvme\tComposite\t29850\nacpitz\ttemp1\t20000\nbadline\nnope\t1\txx\n\t\t2500'), [
    { chip: 'nvme', label: 'Composite', celsius: 29.85 },
    { chip: 'acpitz', label: 'temp1', celsius: 20 },
  ])
  assert.deepEqual(parseThermal('acpitz\t20000\nx86_pkg_temp\t47000\nbad\nfoo\tnotnum'), [
    { chip: 'thermal', label: 'acpitz', celsius: 20, thermalType: 'acpitz' },
    { chip: 'thermal', label: 'x86_pkg_temp', celsius: 47, thermalType: 'x86_pkg_temp' },
  ])
  assert.deepEqual(parseHwmon(''), [])
  assert.deepEqual(parseThermal(''), [])
})

test('温度去重与归类：sensors 优先、hwmon 补缺、thermal 仅补未覆盖的 type', () => {
  const merged = mergeTemperatures({
    sensorsJson: JSON.stringify({
      'coretemp-isa-0000': { 'Package id 0': { temp1_input: 45 } },
      'nvme-pci-0100': { Composite: { temp1_input: 38 } },
    }),
    hwmon: [
      'coretemp\tPackage id 0\t99000',
      'coretemp\tCore 0\t44000',
      'nvme\tComposite\t99000',
      'k10temp\tTctl\t55000',
    ].join('\n'),
    thermal: 'acpitz\t20000\nacpitz\t21000\nx86_pkg_temp\t47000\n',
  })
  assert.deepEqual(merged, [
    { chip: 'coretemp', label: 'Core 0', kind: 'cpu', celsius: 44 },
    { chip: 'coretemp-isa-0000', label: 'Package id 0', kind: 'cpu', celsius: 45 },
    { chip: 'k10temp', label: 'Tctl', kind: 'cpu', celsius: 55 },
    { chip: 'thermal', label: 'x86_pkg_temp', kind: 'cpu', celsius: 47 },
    { chip: 'nvme-pci-0100', label: 'Composite', kind: 'disk', celsius: 38 },
    { chip: 'thermal', label: 'acpitz', kind: 'other', celsius: 20 },
  ])
  assert.deepEqual(mergeTemperatures({}), [])
})

test('sensors 不可用或 JSON 损坏时用 hwmon 兜底，thermal 去重', () => {
  for (const sensors of ['', 'not json at all', '{}', '{"x": "bad"}']) {
    const metrics = parseTelemetry(buildProbeOutput({ sensors }))
    assert.deepEqual(metrics.temperatures, [
      { chip: 'coretemp', label: 'Core 0', kind: 'cpu', celsius: 44 },
      { chip: 'coretemp', label: 'Package id 0', kind: 'cpu', celsius: 46 },
      { chip: 'thermal', label: 'x86_pkg_temp', kind: 'cpu', celsius: 47 },
      { chip: 'drivetemp', label: 'temp1', kind: 'disk', celsius: 36 },
      { chip: 'nvme', label: 'Composite', kind: 'disk', celsius: 39 },
      { chip: 'acpitz', label: 'temp1', kind: 'other', celsius: 27.8 },
    ])
  }
})

test('温度分类：cpu / disk / other 关键词', () => {
  assert.equal(classifyTemperatureKind('k10temp', 'Tctl'), 'cpu')
  assert.equal(classifyTemperatureKind('coretemp', 'Core 0'), 'cpu')
  assert.equal(classifyTemperatureKind('nct6775', 'CPUTIN'), 'cpu')
  assert.equal(classifyTemperatureKind('thermal', 'x86_pkg_temp'), 'cpu')
  assert.equal(classifyTemperatureKind('nvme', 'Composite'), 'disk')
  assert.equal(classifyTemperatureKind('drivetemp', 'temp1'), 'disk')
  assert.equal(classifyTemperatureKind('nvme', 'Sensor 1'), 'disk')
  assert.equal(classifyTemperatureKind('acpitz', 'temp1'), 'other')
  assert.equal(classifyTemperatureKind('amdgpu', 'edge'), 'other')
  assert.equal(classifyTemperatureKind('nct6775', 'SYSTIN'), 'other')
})

test('parseTelemetry：解析失败场景（截断、缺必需段、缺 DONE、非法数值）', () => {
  assert.throws(() => parseTelemetry(''), TelemetryParseError)
  assert.throws(() => parseTelemetry('hello world'), TelemetryParseError)
  // 缺少 DONE（截断输出）
  assert.throws(() => parseTelemetry(buildProbeOutput({}, { done: false })), TelemetryParseError)
  // 缺少必需段落
  for (const name of ['hostname', 'kernel', 'uptime', 'loadavg', 'cpuinfo', 'stat', 'meminfo']) {
    const without = buildProbeOutput({ [name]: null })
    assert.throws(() => parseTelemetry(without), TelemetryParseError, '缺少 ' + name + ' 应失败')
  }
  // 必需段落内容非法
  assert.throws(() => parseTelemetry(buildProbeOutput({ hostname: '   ' })), TelemetryParseError)
  assert.throws(() => parseTelemetry(buildProbeOutput({ stat: 'cpu bad' })), TelemetryParseError)
  assert.throws(() => parseTelemetry(buildProbeOutput({ meminfo: 'MemTotal: 0 kB' })), TelemetryParseError)
  assert.throws(() => parseTelemetry(buildProbeOutput({ cpuinfo: '', nproc: '' })), TelemetryParseError)
})

test('parseTelemetry：传感器/磁盘/系统信息段落缺失时仍可解析（空数组/null）', () => {
  const metrics = parseTelemetry(buildProbeOutput({
    'os-release': null,
    df: null,
    sensors: null,
    hwmon: null,
    thermal: null,
    nproc: null,
  }))
  assert.equal(metrics.os, null)
  assert.deepEqual(metrics.disks, [])
  assert.deepEqual(metrics.temperatures, [])
  assert.equal(metrics.cpu.cores, 4)
})
