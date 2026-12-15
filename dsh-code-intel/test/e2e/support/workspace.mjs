/**
 * verifier 的临时工作区工具：只允许在 /private/tmp 下创建和删除目录。
 *
 * 真实语言端到端、只读边界快照与测试日志都从这里取临时目录，
 * 避免把任何夹具或缓存写进仓库或用户目录。
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

/** 系统临时目录的真实路径。 */
export const TEMP_ROOT = '/private/tmp'

/**
 * 确认路径确实位于 /private/tmp 之下（不包含根目录本身）。
 * @param path - 任意路径
 * @returns 解析后的绝对路径
 */
export function assertUnderTempDir(path) {
  const resolved = resolve(path)
  const root = resolve(TEMP_ROOT)
  if (resolved === root || !resolved.startsWith(`${root}${sep}`)) {
    throw new Error(`refusing path outside ${TEMP_ROOT}: ${resolved}`)
  }
  return resolved
}

/**
 * 在 /private/tmp 下建一个唯一目录。
 * @param prefix - 目录名前缀（只允许字母数字、点、下划线与短横）
 * @returns 绝对路径
 */
export function createTempDir(prefix = 'dsh-code-intel') {
  if (!/^[A-Za-z0-9._-]+$/.test(prefix)) {
    throw new Error(`invalid temp dir prefix: ${prefix}`)
  }
  return mkdtempSync(join(TEMP_ROOT, `${prefix}-`))
}

/** 递归恢复目录和文件的可写权限（清理只读夹具前调用）。 */
export function makeTreeWritable(root) {
  assertUnderTempDir(root)
  if (!existsSync(root)) return
  const visit = path => {
    const info = lstatSync(path)
    if (info.isDirectory()) {
      chmodSync(path, 0o755)
      for (const entry of readdirSync(path)) visit(join(path, entry))
    } else if (!info.isSymbolicLink()) {
      chmodSync(path, 0o644)
    }
  }
  visit(resolve(root))
}

/**
 * 删除 /private/tmp 下的测试目录；只读树会先恢复权限。
 * @param root - createTempDir 或 language fixtures 返回的根
 */
export function removeTempDir(root) {
  const resolved = assertUnderTempDir(root)
  if (!existsSync(resolved)) return
  makeTreeWritable(resolved)
  rmSync(resolved, { recursive: true, force: true })
}

/** 把目录树设为只读：文件 0444、目录 0555（自底向上）。 */
export function setTreeReadOnly(root) {
  const resolved = assertUnderTempDir(root)
  const directories = []
  const visit = path => {
    const info = lstatSync(path)
    if (info.isDirectory()) {
      directories.push(path)
      for (const entry of readdirSync(path)) visit(join(path, entry))
    } else if (!info.isSymbolicLink()) {
      chmodSync(path, 0o444)
    }
  }
  visit(resolved)
  for (const directory of directories.reverse()) chmodSync(directory, 0o555)
}

/** 取路径的内容哈希（UTF-8 文本以外的二进制也适用）。 */
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 对目录树做完整快照：相对路径、类型、权限、大小、内容哈希或符号链接目标。
 * @param root - 快照根目录
 * @returns 以 `/` 分隔相对路径为键的对象
 */
export function snapshotTree(root) {
  const resolved = assertUnderTempDir(root)
  const result = {}
  const visit = directory => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry)
      const relativePath = relative(resolved, path).split(sep).join('/')
      const info = lstatSync(path)
      if (info.isSymbolicLink()) {
        result[relativePath] = { type: 'symlink', mode: info.mode & 0o777, target: readlinkSync(path) }
      } else if (info.isDirectory()) {
        result[relativePath] = { type: 'dir', mode: info.mode & 0o777 }
        visit(path)
      } else if (info.isFile()) {
        result[relativePath] = {
          type: 'file',
          mode: info.mode & 0o777,
          size: statSync(path).size,
          sha256: sha256File(path),
        }
      } else {
        result[relativePath] = { type: 'other', mode: info.mode & 0o777 }
      }
    }
  }
  visit(resolved)
  return result
}

/**
 * 比较两份快照，返回所有增删改。
 * @returns {Array<{ path: string, before?: unknown, after?: unknown }>}
 */
export function diffSnapshots(before, after) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)])
  const differences = []
  for (const path of [...paths].sort()) {
    const a = before[path]
    const b = after[path]
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      differences.push({ path, before: a, after: b })
    }
  }
  return differences
}

/** 把一段毫秒数推到事件循环，用于轮询等待。 */
export function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}
