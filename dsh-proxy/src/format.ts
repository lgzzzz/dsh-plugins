/**
 * 纯格式化工具：宿主与浏览器半部共用，不碰 Node 内置模块。
 *
 * 单独成文件是因为两个 bundle 都要用它：宿主的采样层与浏览器面板共用同一套
 * 单位与小数位，免得「1.5 MB/s」在两边写法不一致。
 */

/**
 * 把字节数格式化成面板上的短文本。
 * @param bytes - 字节数；null 表示没有读数。
 * @returns 例如 `1.2 GB`、`0 B`；null 时为 `—`。
 */
export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const text = unit === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${text} ${units[unit]}`
}

/**
 * 把字节/秒格式化成面板上的短文本。
 * @param bytesPerSecond - 速率；null 表示还算不出来。
 * @returns 例如 `1.2 MB/s`、`0 B/s`；null 时为 `—`。
 */
export function formatRate(bytesPerSecond: number | null): string {
  if (bytesPerSecond === null || !Number.isFinite(bytesPerSecond)) return '—'
  return `${formatBytes(bytesPerSecond)}/s`
}
