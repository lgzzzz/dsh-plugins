/**
 * 宿主半部的小工具：凭据脱敏、邮箱地址校验与错误文案清洗。
 *
 * 所有给用户看的错误消息都要经过这里，保证授权码不会因为上游报错而被拼进文案。
 */

/** 邮箱地址的宽松但真实的校验；QQ 邮箱地址为 ASCII。 */
export function isValidEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > 254) return false
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value)
}

/** 把文本里出现的秘密值（可能是授权码）替换成 `***`。 */
export function redactSecret(text: string, secret: string | undefined | null): string {
  if (typeof secret !== 'string' || secret.length === 0) return text
  let out = text
  if (out.includes(secret)) out = out.split(secret).join('***')
  const trimmed = secret.trim()
  if (trimmed.length > 0 && trimmed !== secret && out.includes(trimmed)) out = out.split(trimmed).join('***')
  return out
}

/** 清掉错误文案里的控制字符 / 换行，折成单行并截断，避免日志与界面里出现奇怪内容。 */
export function sanitizeErrorText(text: string, secret?: string | undefined, maxLength = 300): string {
  let out = redactSecret(text, secret)
  out = out.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (out.length > maxLength) out = `${out.slice(0, maxLength - 1)}…`
  return out
}

/** 把字节数格式化成 `20 MiB` 这样的可读单位。 */
export function formatMiB(bytes: number): string {
  const value = bytes / (1024 * 1024)
  const rounded = Math.abs(value - Math.round(value)) < 0.05 ? String(Math.round(value)) : value.toFixed(1)
  return `${rounded} MiB`
}
