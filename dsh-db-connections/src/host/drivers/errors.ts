/** 驱动异常 → DbError 的统一包装。 */

import { DbError, hintForDriverError } from '../errors.ts'

/** 把驱动异常包装成 DbError；已经是 DbError 的原样返回。 */
export function wrapDriverError(error: unknown): DbError {
  if (error instanceof DbError) return error
  const message = error instanceof Error ? error.message : String(error)
  const mapped = hintForDriverError(message, error)
  return new DbError(
    mapped.code,
    mapped.hint === '' ? `数据库操作失败：${message}` : mapped.hint,
    { detail: mapped.detail },
  )
}
