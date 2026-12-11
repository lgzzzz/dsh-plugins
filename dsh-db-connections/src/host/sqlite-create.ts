/** 显式创建一个空的 SQLite 数据库文件（界面上的「创建空库」按钮）。 */

import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DbError, failureOf, type FailureError } from './errors.ts'
import { resolveSqlitePath } from './model.ts'

/** 创建结果。 */
export type CreateSqliteResult =
  | { ok: true; path: string }
  | { ok: false; error: FailureError }

/** 创建空 SQLite 文件；已存在时报错，不覆盖。 */
export async function createSqliteFile(path: unknown, confirm: boolean): Promise<CreateSqliteResult> {
  try {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new DbError('INVALID_INPUT', '缺少文件路径', { field: 'path' })
    }
    if (confirm !== true) {
      throw new DbError('CONFIRM_MISMATCH', '创建 SQLite 文件需要显式确认', { field: 'confirm' })
    }
    const target = resolveSqlitePath(path.trim())
    try {
      await stat(target)
      throw new DbError('INVALID_INPUT', '文件已存在，不会覆盖', { field: 'path' })
    } catch (error) {
      if (error instanceof DbError) throw error
      const code = (error as { code?: string }).code
      if (code !== 'ENOENT') throw error
    }
    await mkdir(dirname(target), { recursive: true })
    const database = new DatabaseSync(target)
    database.close()
    return { ok: true, path: target }
  } catch (error) {
    return failureOf(error)
  }
}
