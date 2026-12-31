/**
 * 遥测输出解析：把远端只读采集脚本的原始文本解析成 HostState 里的指标。
 *
 * 所有解析函数都是纯函数，便于 node --test 单独覆盖；任何关键段落缺失或
 * 数值非法都抛出 TelemetryParseError，由 SSH 探测层转成简短的离线原因。
 */

import { DONE_MARKER, SECTION_BEGIN_PREFIX, SECTION_END_PREFIX } from './probe-script.js'

/** 采集输出无法解析或明显不完整。 */
export class TelemetryParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TelemetryParseError'
  }
}

function round1(value) {
  const rounded = Math.round(value * 10) / 10
  return rounded === 0 ? 0 : rounded
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstNonEmptyLine(text) {
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (line !== '') return line
  }
  return ''
}

/** 输出末尾是否带完整结束标记。 */
export function hasDoneMarker(text) {
  return String(text ?? '').split('\n').some(line => line.trim() === DONE_MARKER)
}

/**
 * 按 `@@HM:SECTION:<name>@@` / `@@HM:END:<name>@@` 提取各段落文本。
 * 未闭合或重复的段落按“首个完整段落优先”处理；行内容原样保留（整体去掉首尾空白）。
 * @param {string} text - 原始输出。
 * @returns {Record<string, string>} 段落名到文本的映射（缺失段落没有键）。
 */
export function extractSections(text) {
  const out = {}
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  let current = null
  let buffer = []
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (current === null) {
      if (trimmed.startsWith(SECTION_BEGIN_PREFIX) && trimmed.endsWith('@@')) {
        const name = trimmed.slice(SECTION_BEGIN_PREFIX.length, -2)
        if (/^[a-z0-9-]+$/.test(name)) {
          current = name
          buffer = []
        }
      }
      continue
    }
    if (trimmed.startsWith(SECTION_END_PREFIX) && trimmed.endsWith('@@')) {
      const name = trimmed.slice(SECTION_END_PREFIX.length, -2)
      if (name === current) {
        if (!Object.hasOwn(out, current)) out[current] = buffer.join('\n').trim()
        current = null
        buffer = []
        continue
      }
    }
    if (trimmed.startsWith(SECTION_BEGIN_PREFIX) && trimmed.endsWith('@@')) {
      const name = trimmed.slice(SECTION_BEGIN_PREFIX.length, -2)
      if (/^[a-z0-9-]+$/.test(name)) {
        current = name
        buffer = []
        continue
      }
    }
    buffer.push(raw)
  }
  return out
}

function unquoteOsValue(raw) {
  let value = raw.trim()
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    const quote = value[0]
    value = value.slice(1, -1)
    if (quote === '"') value = value.replace(/\\(["\\$`])/g, '$1')
  }
  return value
}

/**
 * 解析 /etc/os-release；优先 PRETTY_NAME，退回 NAME + VERSION / NAME / VERSION。
 * @param {string} text - os-release 内容。
 * @returns {string | null} 可读的系统名称；无法识别时为 null。
 */
export function parseOsRelease(text) {
  const fields = {}
  for (const raw of String(text ?? '').split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw.trim())
    if (match) fields[match[1]] = unquoteOsValue(match[2])
  }
  const pretty = (fields.PRETTY_NAME ?? '').trim()
  if (pretty !== '') return pretty
  const name = (fields.NAME ?? '').trim()
  const version = (fields.VERSION ?? '').trim()
  if (name !== '' && version !== '') return name + ' ' + version
  if (name !== '') return name
  if (version !== '') return version
  return null
}

/**
 * 解析 /proc/uptime 的第一个数值（秒，四舍五入）。
 * @param {string} text - /proc/uptime 内容。
 * @returns {number} uptime 秒数。
 */
export function parseUptime(text) {
  const token = String(text ?? '').trim().split(/\s+/)[0]
  if (token === undefined || token === '') throw new TelemetryParseError('uptime 解析失败')
  const seconds = Number(token)
  if (!Number.isFinite(seconds) || seconds < 0) throw new TelemetryParseError('uptime 解析失败')
  return Math.round(seconds)
}

/**
 * 解析 /proc/loadavg 的前三个数值。
 * @param {string} text - /proc/loadavg 内容。
 * @returns {{ load1: number, load5: number, load15: number }}
 */
export function parseLoadavg(text) {
  const parts = String(text ?? '').trim().split(/\s+/)
  const values = parts.slice(0, 3).map(Number)
  if (values.length < 3 || values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new TelemetryParseError('loadavg 解析失败')
  }
  return { load1: values[0], load5: values[1], load15: values[2] }
}

/**
 * 解析 /proc/cpuinfo：型号名与逻辑核心数；核心数缺失时用 nproc 输出兜底。
 * @param {string} text - /proc/cpuinfo 内容。
 * @param {string} [nprocText] - nproc / getconf 输出。
 * @returns {{ model: string, cores: number }}
 */
export function parseCpuInfo(text, nprocText = '') {
  let model = null
  let cores = 0
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (/^processor\s*:/i.test(line)) {
      cores += 1
      continue
    }
    if (model === null) {
      const byName = /^model name\s*:\s*(.+)$/i.exec(line)
      if (byName) {
        model = byName[1].trim()
        continue
      }
      const byAlt = /^(?:Hardware|Processor)\s*:\s*(.+)$/i.exec(line)
      if (byAlt && !/^\d+$/.test(byAlt[1].trim())) model = byAlt[1].trim()
    }
  }
  if (model === null || model === '') model = 'Unknown'
  if (cores <= 0) {
    const token = String(nprocText ?? '').trim().split(/\s+/).find(part => /^\d+$/.test(part))
    const parsed = token === undefined ? Number.NaN : Number.parseInt(token, 10)
    if (Number.isFinite(parsed) && parsed > 0) cores = parsed
  }
  if (cores <= 0) throw new TelemetryParseError('CPU 核心数解析失败')
  return { model, cores }
}

/**
 * 解析 /proc/meminfo 为字段名到数值（kB）的映射。
 * @param {string} text - /proc/meminfo 内容。
 * @returns {Record<string, number>}
 */
export function parseMeminfo(text) {
  const fields = {}
  for (const raw of String(text ?? '').split('\n')) {
    const match = /^([A-Za-z0-9_()]+):\s*(\d+)(?:\s+kB)?\s*$/.exec(raw.trim())
    if (match) fields[match[1]] = Number(match[2])
  }
  return fields
}

/**
 * 解析内存与 swap 指标；MemAvailable 缺失时退回 MemFree + Buffers + Cached。
 * @param {string} text - /proc/meminfo 内容。
 * @returns {{ totalBytes: number, usedBytes: number, availableBytes: number, usagePercent: number, swapTotalBytes: number, swapUsedBytes: number, swapUsagePercent: number }}
 */
export function parseMemory(text) {
  const fields = parseMeminfo(text)
  const totalKb = fields.MemTotal
  if (!Number.isFinite(totalKb) || totalKb <= 0) throw new TelemetryParseError('内存信息解析失败')
  const availableKb = fields.MemAvailable !== undefined
    ? fields.MemAvailable
    : (fields.MemFree ?? 0) + (fields.Buffers ?? 0) + (fields.Cached ?? 0)
  const totalBytes = Math.round(totalKb * 1024)
  const availableBytes = Math.round(clamp(availableKb, 0, totalKb) * 1024)
  const usedBytes = Math.max(0, totalBytes - availableBytes)
  const usagePercent = totalBytes > 0 ? round1(clamp((usedBytes / totalBytes) * 100, 0, 100)) : 0

  const swapTotalKb = Number.isFinite(fields.SwapTotal) && fields.SwapTotal > 0 ? fields.SwapTotal : 0
  const swapFreeKb = Number.isFinite(fields.SwapFree) ? fields.SwapFree : swapTotalKb
  const swapTotalBytes = Math.round(swapTotalKb * 1024)
  const swapFreeBytes = Math.round(clamp(swapFreeKb, 0, swapTotalKb) * 1024)
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes)
  const swapUsagePercent = swapTotalBytes > 0 ? round1(clamp((swapUsedBytes / swapTotalBytes) * 100, 0, 100)) : 0

  return { totalBytes, usedBytes, availableBytes, usagePercent, swapTotalBytes, swapUsedBytes, swapUsagePercent }
}

/**
 * 解析一行 /proc/stat 的汇总 cpu 行。
 * @param {string} line - 形如 `cpu  user nice system idle iowait irq softirq steal guest guest_nice`。
 * @returns {{ total: number, idle: number }}
 */
export function parseCpuStatLine(line) {
  const parts = String(line ?? '').trim().split(/\s+/)
  if (parts[0] !== 'cpu') throw new TelemetryParseError('CPU 统计行无效')
  const values = parts.slice(1).map(Number)
  if (values.length < 4 || values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new TelemetryParseError('CPU 统计行无效')
  }
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = values
  return {
    total: user + nice + system + idle + iowait + irq + softirq + steal,
    idle: idle + iowait,
  }
}

/**
 * 用两次 /proc/stat 采样的差值计算 CPU 使用率（0–100，一位小数）。
 * @param {string} text - 两行 cpu 汇总行。
 * @returns {number} CPU 使用率百分比。
 */
export function parseCpuUsage(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^cpu(?:\s|$)/.test(line))
  if (lines.length < 2) throw new TelemetryParseError('CPU 统计采样不足')
  const first = parseCpuStatLine(lines[0])
  const second = parseCpuStatLine(lines[1])
  const totalDelta = second.total - first.total
  const idleDelta = second.idle - first.idle
  if (!(totalDelta > 0)) return 0
  const usage = ((totalDelta - idleDelta) / totalDelta) * 100
  return round1(clamp(usage, 0, 100))
}

/** 不应作为真实磁盘展示的伪文件系统类型（小写）。 */
export const PSEUDO_FILESYSTEMS = new Set([
  'tmpfs', 'devtmpfs', 'squashfs', 'overlay', 'efivarfs',
  'proc', 'procfs', 'sysfs', 'cgroup', 'cgroup2', 'pstore', 'bpf',
  'tracefs', 'debugfs', 'securityfs', 'configfs', 'fusectl', 'mqueue',
  'hugetlbfs', 'devpts', 'autofs', 'ramfs', 'rpc_pipefs', 'nsfs',
  'binfmt_misc', 'selinuxfs', 'resctrl', 'rootfs', 'aufs', 'devfs',
  'fuse.portal', 'fuse.gvfsd-fuse', 'squashfuse', 'none',
  'fdescfs', 'linprocfs', 'linsysfs',
])

/**
 * 解析 `df -B1 -P -T` 输出：过滤伪文件系统，按挂载点去重并排序。
 * @param {string} text - df 输出。
 * @returns {Array<{ mount: string, device: string, fsType: string, totalBytes: number, usedBytes: number, availableBytes: number, usagePercent: number }>}
 */
export function parseDf(text) {
  const disks = []
  const seenMounts = new Set()
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('Filesystem')) continue
    const match = /^(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line)
    if (!match) continue
    const device = match[1]
    const fsType = match[2]
    const totalBytes = Number(match[3])
    const usedBytes = Number(match[4])
    const availableBytes = Number(match[5])
    const mount = match[7].trim()
    if (mount === '' || PSEUDO_FILESYSTEMS.has(fsType.toLowerCase())) continue
    if (![totalBytes, usedBytes, availableBytes].every(value => Number.isFinite(value))) continue
    if (seenMounts.has(mount)) continue
    seenMounts.add(mount)
    const usagePercent = totalBytes > 0 ? round1(clamp((usedBytes / totalBytes) * 100, 0, 100)) : 0
    disks.push({ mount, device, fsType, totalBytes, usedBytes, availableBytes, usagePercent })
  }
  disks.sort((a, b) => (a.mount < b.mount ? -1 : a.mount > b.mount ? 1 : 0))
  return disks
}

/**
 * 解析 `sensors -j` 输出；空文本、非法 JSON 或不含温度时返回 []（不抛错，后续用 hwmon 兜底）。
 * @param {string} text - sensors -j 的 JSON 文本。
 * @returns {Array<{ chip: string, label: string, celsius: number }>}
 */
export function parseSensorsJson(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return []
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return []
  }
  if (!isPlainObject(data)) return []
  const temps = []
  for (const [chip, chipValue] of Object.entries(data)) {
    if (!isPlainObject(chipValue)) continue
    for (const [groupKey, groupValue] of Object.entries(chipValue)) {
      if (groupKey === 'Adapter') continue
      if (isPlainObject(groupValue)) {
        for (const [sensorKey, sensorValue] of Object.entries(groupValue)) {
          if (!/^temp\d+_input$/.test(sensorKey)) continue
          if (typeof sensorValue !== 'number' || !Number.isFinite(sensorValue)) continue
          temps.push({ chip, label: groupKey, celsius: sensorValue })
        }
      } else if (/^temp\d+_input$/.test(groupKey) && typeof groupValue === 'number' && Number.isFinite(groupValue)) {
        temps.push({ chip, label: groupKey.replace(/_input$/, ''), celsius: groupValue })
      }
    }
  }
  return temps
}

/**
 * 解析 /sys/class/hwmon 段落：每行 `name<TAB>label<TAB>millideg`。
 * @param {string} text - 脚本输出。
 * @returns {Array<{ chip: string, label: string, celsius: number }>}
 */
export function parseHwmon(text) {
  const temps = []
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const chip = parts[0].trim() || 'hwmon'
    const rawValue = Number((parts.pop() ?? '').trim())
    if (!Number.isFinite(rawValue)) continue
    const label = parts.slice(1).join('\t').trim() || 'temp'
    temps.push({ chip, label, celsius: rawValue / 1000 })
  }
  return temps
}

/**
 * 解析 /sys/class/thermal 段落：每行 `type<TAB>millideg`。
 * @param {string} text - 脚本输出。
 * @returns {Array<{ chip: string, label: string, celsius: number, thermalType: string }>}
 */
export function parseThermal(text) {
  const temps = []
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const rawValue = Number((parts.pop() ?? '').trim())
    const thermalType = parts.join('\t').trim()
    if (thermalType === '' || !Number.isFinite(rawValue)) continue
    temps.push({ chip: 'thermal', label: thermalType, celsius: rawValue / 1000, thermalType })
  }
  return temps
}

function tempChipBase(chip) {
  const lower = String(chip ?? '').trim().toLowerCase()
  const dash = lower.indexOf('-')
  return dash > 0 ? lower.slice(0, dash) : lower
}

/**
 * 温度类别：cpu / disk / other。
 * @param {string} chip - 传感器芯片名。
 * @param {string} label - 传感器标签。
 * @returns {'cpu' | 'disk' | 'other'}
 */
export function classifyTemperatureKind(chip, label) {
  const text = (String(chip ?? '') + ' ' + String(label ?? '')).toLowerCase()
  if (/(coretemp|k10temp|zenpower|cputin|cpu|package|pkg|tctl|tccd|peci|soc_thermal|cpu_thermal|x86_pkg_temp|\bcore\s*\d+\b)/.test(text)) return 'cpu'
  if (/(nvme|drivetemp|disk|ssd|hdd|sata|scsi|composite|\bata\d*\b)/.test(text)) return 'disk'
  return 'other'
}

const KIND_ORDER = { cpu: 0, disk: 1, other: 2 }

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 合并 sensors -j、hwmon 与 thermal 三个来源的温度并去重：
 * - sensors -j 优先于 hwmon；同一芯片前缀 + label 视为同一传感器；
 * - thermal zone 的 type 已被某个 chip 或 label 覆盖时跳过，否则作为独立条目保留；
 * - 按 cpu → disk → other、chip、label 排序。
 * @param {{ sensorsJson?: string, hwmon?: string, thermal?: string }} input
 * @returns {Array<{ chip: string, label: string, kind: 'cpu' | 'disk' | 'other', celsius: number }>}
 */
export function mergeTemperatures(input = {}) {
  const entries = []
  const seen = new Set()
  const add = (chip, label, celsius) => {
    if (!Number.isFinite(celsius)) return
    const cleanLabel = String(label ?? '').trim() || 'temp'
    const base = tempChipBase(chip)
    const key = base + '|' + cleanLabel.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    entries.push({
      chip: String(chip ?? '').trim() || 'unknown',
      label: cleanLabel,
      kind: classifyTemperatureKind(chip, cleanLabel),
      celsius: round1(celsius),
    })
  }
  for (const item of parseSensorsJson(input.sensorsJson ?? '')) add(item.chip, item.label, item.celsius)
  for (const item of parseHwmon(input.hwmon ?? '')) add(item.chip, item.label, item.celsius)

  for (const item of parseThermal(input.thermal ?? '')) {
    const type = item.thermalType
    const typeLower = type.trim().toLowerCase()
    const firstToken = typeLower.split(/[\s-]+/)[0] || typeLower
    const covered = entries.some(entry => {
      const chipBase = tempChipBase(entry.chip)
      const labelLower = entry.label.toLowerCase()
      return chipBase === typeLower || labelLower === typeLower || chipBase === firstToken || labelLower === firstToken
    })
    if (covered) continue
    const key = 'thermal|' + typeLower
    if (seen.has(key)) continue
    seen.add(key)
    if (!Number.isFinite(item.celsius)) continue
    entries.push({
      chip: 'thermal',
      label: type,
      kind: classifyTemperatureKind('thermal', type),
      celsius: round1(item.celsius),
    })
  }

  entries.sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    || compareText(a.chip, b.chip)
    || compareText(a.label, b.label))
  return entries
}

const REQUIRED_SECTIONS = ['hostname', 'kernel', 'uptime', 'loadavg', 'cpuinfo', 'stat', 'meminfo']

/**
 * 解析一台主机的完整采集输出。
 * @param {string} text - SSH 标准输出。
 * @returns {{ hostname: string, os: string | null, kernel: string, uptimeSec: number, cpu: { usagePercent: number, cores: number, load1: number, load5: number, load15: number, model: string }, memory: Record<string, number>, disks: Array<Record<string, unknown>>, temperatures: Array<Record<string, unknown>> }}
 */
export function parseTelemetry(text) {
  const source = String(text ?? '')
  if (!hasDoneMarker(source)) throw new TelemetryParseError('采集输出不完整')
  const sections = extractSections(source)
  for (const name of REQUIRED_SECTIONS) {
    if (sections[name] === undefined) throw new TelemetryParseError('缺少 ' + name + ' 段落')
  }
  const hostname = firstNonEmptyLine(sections.hostname)
  if (hostname === '') throw new TelemetryParseError('hostname 解析失败')
  const kernel = firstNonEmptyLine(sections.kernel)
  if (kernel === '') throw new TelemetryParseError('kernel 解析失败')
  const os = parseOsRelease(sections['os-release'] ?? '')
  const uptimeSec = parseUptime(sections.uptime)
  const load = parseLoadavg(sections.loadavg)
  const cpuInfo = parseCpuInfo(sections.cpuinfo, sections.nproc ?? '')
  const usagePercent = parseCpuUsage(sections.stat)
  const memory = parseMemory(sections.meminfo)
  const disks = parseDf(sections.df ?? '')
  const temperatures = mergeTemperatures({
    sensorsJson: sections.sensors ?? '',
    hwmon: sections.hwmon ?? '',
    thermal: sections.thermal ?? '',
  })
  return {
    hostname,
    os,
    kernel,
    uptimeSec,
    cpu: {
      usagePercent,
      cores: cpuInfo.cores,
      load1: load.load1,
      load5: load.load5,
      load15: load.load15,
      model: cpuInfo.model,
    },
    memory,
    disks,
    temperatures,
  }
}
