/**
 * 远端只读采集脚本（POSIX sh，由 ssh 通过 stdin 以 `sh -s` 执行）。
 *
 * 约束：不写远端任何文件，只读取 /etc/os-release、/proc/* 与 /sys/class/*。
 * 输出格式：每个段落用 `@@HM:SECTION:<name>@@` / `@@HM:END:<name>@@` 包裹，
 * 末尾输出 `@@HM:DONE@@`；解析端据此判断输出是否完整。
 */

export const SECTION_BEGIN_PREFIX = '@@HM:SECTION:'
export const SECTION_END_PREFIX = '@@HM:END:'
export const DONE_MARKER = '@@HM:DONE@@'

/** 采集脚本会输出的全部段落名。 */
export const PROBE_SECTIONS = Object.freeze([
  'hostname',
  'os-release',
  'kernel',
  'uptime',
  'loadavg',
  'cpuinfo',
  'nproc',
  'stat',
  'meminfo',
  'df',
  'sensors',
  'hwmon',
  'thermal',
])

/** 每台主机一次 SSH 调用执行的完整采集脚本。 */
export const PROBE_SCRIPT = [
  '# dsh-host-monitor: 只读采集脚本，不修改远端任何文件。',
  "sec_begin() { printf '@@HM:SECTION:%s@@\\n' \"$1\"; }",
  "sec_end() { printf '\\n@@HM:END:%s@@\\n' \"$1\"; }",
  'sec_begin hostname; hostname 2>/dev/null; sec_end hostname',
  'sec_begin os-release; cat /etc/os-release 2>/dev/null; sec_end os-release',
  'sec_begin kernel; uname -r 2>/dev/null; sec_end kernel',
  'sec_begin uptime; cat /proc/uptime 2>/dev/null; sec_end uptime',
  'sec_begin loadavg; cat /proc/loadavg 2>/dev/null; sec_end loadavg',
  'sec_begin cpuinfo; cat /proc/cpuinfo 2>/dev/null; sec_end cpuinfo',
  'sec_begin nproc; nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null; sec_end nproc',
  'sec_begin stat; head -n 1 /proc/stat 2>/dev/null; sleep 0.3; head -n 1 /proc/stat 2>/dev/null; sec_end stat',
  'sec_begin meminfo; cat /proc/meminfo 2>/dev/null; sec_end meminfo',
  'sec_begin df; LC_ALL=C df -B1 -P -T 2>/dev/null; sec_end df',
  'sec_begin sensors',
  'if command -v sensors >/dev/null 2>&1; then sensors -j 2>/dev/null || true; fi',
  'sec_end sensors',
  'sec_begin hwmon',
  'for d in /sys/class/hwmon/hwmon*; do',
  '  [ -d "$d" ] || continue',
  '  name=$(cat "$d/name" 2>/dev/null) || name=""',
  '  [ -n "$name" ] || name="hwmon"',
  '  for f in "$d"/temp*_input; do',
  '    [ -f "$f" ] || continue',
  '    base=${f##*/}',
  '    base=${base%_input}',
  '    label=$(cat "$d/${base}_label" 2>/dev/null) || label=""',
  '    [ -n "$label" ] || label="$base"',
  '    val=$(cat "$f" 2>/dev/null) || continue',
  "    printf '%s\\t%s\\t%s\\n' \"$name\" \"$label\" \"$val\"",
  '  done',
  'done',
  'sec_end hwmon',
  'sec_begin thermal',
  'for d in /sys/class/thermal/thermal_zone*; do',
  '  [ -d "$d" ] || continue',
  '  ttype=$(cat "$d/type" 2>/dev/null) || continue',
  '  val=$(cat "$d/temp" 2>/dev/null) || continue',
  "  printf '%s\\t%s\\n' \"$ttype\" \"$val\"",
  'done',
  'sec_end thermal',
  "printf '@@HM:DONE@@\\n'",
  '',
].join('\n')
