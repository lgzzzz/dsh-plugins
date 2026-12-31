/**
 * MAC 地址校验与规范化。
 *
 * 接受 6 组冒号/连字符、3 组点分（Cisco 风格）与 12 位裸十六进制；
 * 统一返回大写冒号格式（如 0C:47:A9:61:03:04）；非法返回 null。
 */

const MAC_PATTERNS = [
  /^[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}$/,
  /^[0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5}$/,
  /^[0-9a-fA-F]{4}(?:\.[0-9a-fA-F]{4}){2}$/,
  /^[0-9a-fA-F]{12}$/,
]

/**
 * 规范化 MAC 地址。
 * @param {unknown} value
 * @returns {string | null} 大写冒号格式；非法时为 null。
 */
export function normalizeMac(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  if (!MAC_PATTERNS.some(pattern => pattern.test(text))) return null
  const hex = text.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
  return hex.match(/.{2}/g).join(':')
}
