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

/**
 * 把文本里出现的秘密值（可能是授权码）替换成 `***`。
 *
 * 除原值 / 去首尾空白值外，也覆盖 URL 编码与 base64 / base64url 形式，避免上游错误
 * 或存储错误把授权码编码后再带出。变体按长度从长到短替换，避免短串先替换破坏长串。
 */
export function redactSecret(text: string, secret: string | undefined | null): string {
  if (typeof secret !== 'string' || secret.length === 0) return text
  const variants = new Set<string>()
  const add = (value: string): void => {
    if (value !== '') variants.add(value)
  }
  add(secret)
  const trimmed = secret.trim()
  add(trimmed)
  for (const value of [...variants]) {
    try {
      add(encodeURIComponent(value))
    } catch {
      // 非合法 UTF-16 文本时跳过 URL 编码变体。
    }
    try {
      const bytes = Buffer.from(value, 'utf8')
      add(bytes.toString('base64'))
      add(bytes.toString('base64url'))
    } catch {
      // 编码失败时保留原值替换。
    }
  }
  let out = text
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (out.includes(variant)) out = out.split(variant).join('***')
  }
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
