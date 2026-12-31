/**
 * 测试共用工具：合成探针输出、假子进程、deferred。
 */
import { EventEmitter } from 'node:events'
import { DONE_MARKER, SECTION_BEGIN_PREFIX, SECTION_END_PREFIX } from '../src/host/probe-script.js'

/** 合成输出的默认段落（约 0.3s 两次 /proc/stat 差值 → CPU 41.2%）。 */
export const DEFAULT_PROBE_SECTIONS = {
  hostname: 'testhost',
  'os-release': 'PRETTY_NAME="Ubuntu 24.04.5 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"',
  kernel: '6.8.0-139-generic',
  uptime: '12345.67 23456.78',
  loadavg: '0.15 0.20 0.25 1/310 1728',
  cpuinfo: 'processor\t: 0\nmodel name\t: Test CPU Model\n\nprocessor\t: 1\n\nprocessor\t: 2\n\nprocessor\t: 3\n',
  nproc: '4',
  stat: 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu  150 0 120 900 0 0 0 0 0 0',
  meminfo: 'MemTotal:       16000000 kB\nMemFree:         4000000 kB\nMemAvailable:   10000000 kB\nBuffers:          500000 kB\nCached:          2000000 kB\nSwapTotal:       2000000 kB\nSwapFree:        1500000 kB\n',
  df: [
    'Filesystem     Type         1-blocks        Used    Available Capacity Mounted on',
    'tmpfs          tmpfs      1000000000     1000000    999000000       1% /run',
    'efivarfs       efivarfs      131072       44567        81385      36% /sys/firmware/efi/efivars',
    '/dev/nvme0n1p2 ext4     100000000000 20000000000 75000000000      20% /',
    '/dev/nvme0n1p1 vfat       1000000000    100000000   900000000      10% /boot/efi',
    'overlay        overlay    1000000000     1000000    999000000       1% /var/lib/docker/overlay2/x',
    'squashfs       squashfs    100000000      1000000     99000000       1% /snap/core/123',
    '/dev/sdb1      xfs        50000000000   5000000000  45000000000      10% /data',
  ].join('\n'),
  sensors: JSON.stringify({
    'coretemp-isa-0000': {
      Adapter: 'ISA adapter',
      'Package id 0': { temp1_input: 45.5, temp1_max: 100 },
      'Core 0': { temp2_input: 43.0 },
      'Core 1': { temp3_input: 42.0 },
    },
    'nvme-pci-0100': {
      Adapter: 'PCI adapter',
      Composite: { temp1_input: 38.85, temp1_max: 81.85 },
      'Sensor 1': { temp2_input: 40.0 },
    },
    'acpitz-acpi-0': { Adapter: 'ACPI interface', temp1: { temp1_input: 27.8 } },
    'nct6775-isa-0290': {
      Adapter: 'ISA adapter',
      fan1: { fan1_input: 1200 },
      CPUTIN: { temp1_input: 50 },
      SYSTIN: { temp2_input: 35 },
    },
  }),
  hwmon: [
    'coretemp\tPackage id 0\t46000',
    'coretemp\tCore 0\t44000',
    'nvme\tComposite\t39000',
    'acpitz\ttemp1\t27800',
    'drivetemp\ttemp1\t36000',
  ].join('\n'),
  thermal: 'acpitz\t27800\nx86_pkg_temp\t47000\n',
}

/**
 * 生成一份完整的探针输出。
 * @param {Record<string, string | null | undefined>} [overrides] - 覆盖/删除（null 或 undefined）段落。
 * @param {{ done?: boolean }} [options]
 */
export function buildProbeOutput(overrides = {}, options = {}) {
  const sections = { ...DEFAULT_PROBE_SECTIONS }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null || value === undefined) delete sections[name]
    else sections[name] = value
  }
  const lines = []
  for (const [name, content] of Object.entries(sections)) {
    lines.push(SECTION_BEGIN_PREFIX + name + '@@')
    if (String(content) !== '') lines.push(String(content))
    lines.push(SECTION_END_PREFIX + name + '@@')
  }
  if (options.done !== false) lines.push(DONE_MARKER)
  return lines.join('\n') + '\n'
}

/** 可直接挂到 spawnImpl 上的假子进程（EventEmitter）。 */
export class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdin = new EventEmitter()
    this.stdin.ended = false
    this.stdin.data = undefined
    this.stdin.end = (data) => {
      this.stdin.ended = true
      this.stdin.data = data
      return this.stdin
    }
    this.kills = []
  }

  kill(signal) {
    this.kills.push(signal)
    return true
  }

  sendStdout(text) {
    this.stdout.emit('data', Buffer.from(text))
  }

  sendStderr(text) {
    this.stderr.emit('data', Buffer.from(text))
  }

  close(code = 0, signal = null) {
    this.emit('close', code, signal)
  }
}

/**
 * 创建假 spawn：记录调用并返回 FakeChild；behavior 在监听器挂载前同步执行，
 * 需要异步发射事件时请在 behavior 里使用 queueMicrotask / setImmediate。
 */
export function createFakeSpawn(behavior) {
  const calls = []
  const children = []
  const spawnImpl = (command, args, options) => {
    const child = new FakeChild()
    calls.push({ command, args, options, child })
    children.push(child)
    if (typeof behavior === 'function') behavior(child, calls.length - 1)
    return child
  }
  return { spawnImpl, calls, children }
}

/** 简单 deferred。 */
export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 等待若干毫秒。 */
export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
