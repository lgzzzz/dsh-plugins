/**
 * 显式创建一个空的 SQLite 数据库文件（界面上的「创建空库」按钮）。
 *
 * 安全边界：
 *   - 文件以 `wx` + 0600 创建，已存在时报错、绝不覆盖；
 *   - 拒绝在敏感目录（SSH / 云凭据 / DSH 状态目录、系统目录）下创建文件，
 *     判断使用 `~` 展开后的绝对路径，并解析最近已存在祖先的真实路径，防止符号链接绕过。
 */

import { chmod, mkdir, open, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DbError, failureOf, type FailureError } from './errors.ts'
import { resolveSqlitePath } from './model.ts'

/** 创建结果。 */
export type CreateSqliteResult =
  | { ok: true; path: string }
  | { ok: false; error: FailureError }

/** 敏感目录：展示用名称 + 绝对路径。 */
interface ForbiddenDirectory {
  label: string
  path: string
}

/** 不允许在其中创建 SQLite 文件的目录（`~` 已展开）。 */
function forbiddenDirectories(): ForbiddenDirectory[] {
  const home = homedir()
  return [
    { label: '~/.ssh', path: join(home, '.ssh') },
    { label: '~/.aws', path: join(home, '.aws') },
    { label: '~/.dsh', path: join(home, '.dsh') },
    { label: '~/.gnupg', path: join(home, '.gnupg') },
    { label: '~/.kube', path: join(home, '.kube') },
    { label: '/etc', path: '/etc' },
    { label: '/private/etc', path: '/private/etc' },
    { label: '/usr', path: '/usr' },
    { label: '/System', path: '/System' },
    { label: '/bin', path: '/bin' },
    { label: '/sbin', path: '/sbin' },
    { label: '/boot', path: '/boot' },
    { label: '/dev', path: '/dev' },
    { label: '/proc', path: '/proc' },
    { label: '/sys', path: '/sys' },
  ]
}

/** 路径是否等于目录或在目录之内（大小写不敏感，避免 macOS 默认文件系统绕过）。 */
function isInside(candidate: string, directory: string): boolean {
  const path = candidate.toLowerCase()
  const root = directory.toLowerCase()
  if (path === root) return true
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/**
 * 解析路径上最近已存在祖先的真实路径，再拼回尚不存在的尾部：
 * 这样 `/tmp/link/db.sqlite`（link → `~/.ssh`）也能按 `~/.ssh/db.sqlite` 判断。
 * 无法解析（权限等）时退回原路径，由字符串前缀判断兜底。
 */
async function canonicalTarget(target: string): Promise<string> {
  let current = target
  const trailing: string[] = []
  for (;;) {
    try {
      const real = await realpath(current)
      return trailing.length === 0 ? real : join(real, ...trailing.reverse())
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return target
      const parent = dirname(current)
      if (parent === current) return target
      trailing.push(basename(current))
      current = parent
    }
  }
}

/** 拒绝敏感目录；错误信息说明命中的目录与替代建议。 */
function assertDirectoryAllowed(target: string, canonical: string): void {
  for (const directory of forbiddenDirectories()) {
    const root = directory.path
    if (!isInside(target, root) && !isInside(canonical, root)) continue
    throw new DbError(
      'INVALID_INPUT',
      `不允许在敏感目录「${directory.label}」下创建 SQLite 文件：${target}`,
      {
        field: 'path',
        hint: '请换一个普通数据目录（例如项目目录或用户主目录下的工作目录）。',
      },
    )
  }
}

/**
 * 创建空 SQLite 文件；已存在时报错，不覆盖。
 * @param path 目标路径（支持 `~` 与相对路径）。
 * @param confirm 必须显式为 `true`。
 */
export async function createSqliteFile(path: unknown, confirm: boolean): Promise<CreateSqliteResult> {
  try {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new DbError('INVALID_INPUT', '缺少文件路径', { field: 'path' })
    }
    if (confirm !== true) {
      throw new DbError('CONFIRM_MISMATCH', '创建 SQLite 文件需要显式确认', { field: 'confirm' })
    }
    const target = resolveSqlitePath(path.trim())
    assertDirectoryAllowed(target, await canonicalTarget(target))

    await mkdir(dirname(target), { recursive: true })
    try {
      // `wx`：文件已存在（或路径指向目录）时失败，避免 stat 与创建之间的 TOCTOU。
      const handle = await open(target, 'wx', 0o600)
      await handle.close()
    } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST') {
        throw new DbError('INVALID_INPUT', '文件已存在，不会覆盖', { field: 'path' })
      }
      throw error
    }
    try {
      await chmod(target, 0o600)
    } catch {
      // 权限收紧失败不阻塞创建：文件通常已按 0600 创建。
    }
    try {
      const database = new DatabaseSync(target)
      database.close()
    } catch (error) {
      // 建库失败时清掉刚创建的空文件，避免留下看似可用的坏文件。
      await rm(target, { force: true }).catch(() => {})
      throw error
    }
    return { ok: true, path: target }
  } catch (error) {
    return failureOf(error)
  }
}
