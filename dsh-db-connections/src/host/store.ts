/**
 * 原子 JSON 文档存储：连接配置与查询历史共用。
 *
 * 四条硬保证：
 *   - 原子写：先写同目录临时文件（0600）再 `rename` 覆盖，读者永远看不到半截 JSON；
 *   - 损坏留档：解析 / 形状校验失败时把原文件改名为
 *     `<file>.corrupt-<时间戳>-<随机后缀>.json`（0600），以空文档启动并告警，
 *     绝不静默覆盖用户数据；
 *   - 超限截断：`sanitize` 可以只截断而不抛错（例如连接数超过上限），此时原文件保留、
 *     内存使用截断后的状态，并通过告警出口说明原因；
 *   - 串行写：所有 `update()` 排在同一条 promise 队列上，一次事务写完才换内存。
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 信封格式版本。 */
export const STATE_VERSION = 1

/** 状态目录权限：仅当前用户可进入。 */
const DIRECTORY_MODE = 0o700

/** 状态文件与临时文件权限：仅当前用户可读写。 */
const FILE_MODE = 0o600

/** 所有落盘文档都带这两个字段。 */
export interface StoredDocument {
  version: number
  updatedAt: string
}

/** 告警出口：`sanitize` 用它报告「已截断但未留档」之类的可恢复问题。 */
export type StoreReporter = (message: string, error?: unknown) => void

/** 存储句柄。 */
export interface JsonStore<T extends StoredDocument> {
  /** 状态文件路径，供日志与自测用（不要返回给浏览器）。 */
  readonly file: string
  /** 读回磁盘状态；文件不存在或损坏时返回空文档。并发调用共享同一次读取。 */
  load(): Promise<T>
  /** 当前快照（深拷贝）。 */
  snapshot(): T
  /** 串行事务：`mutate` 收当前快照，返回下一个快照；写盘成功后才替换缓存。 */
  update(mutate: (current: T) => T): Promise<T>
}

/** 创建选项。 */
export interface JsonStoreOptions<T extends StoredDocument> {
  /** 状态文件绝对路径。 */
  file: string
  /** 信封版本。 */
  version: number
  /** 空文档工厂。 */
  empty: (now: Date) => T
  /**
   * 形状校验；不可修复时抛错，由存储按「文件损坏」处理。
   * 可恢复的问题（例如超出条数上限）应截断后返回，并用 `report` 说明原因。
   */
  sanitize: (value: unknown, report: StoreReporter) => T
  /** 告警出口。 */
  onError?: (message: string, error?: unknown) => void
  /** 时钟（测试注入）。 */
  now?: () => Date
}

/** 当前时刻的 ISO 字符串。 */
function nowIso(now: () => Date): string {
  return now().toISOString()
}

/** 确保状态目录存在且权限为 0700。 */
async function ensureDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  try {
    await chmod(directory, DIRECTORY_MODE)
  } catch {
    // 非 POSIX 文件系统或权限不足时不阻塞写盘；文件权限仍是首要防线。
  }
}

/** 原子写：同目录临时文件（0600）+ rename；失败时清理临时文件。 */
async function writeAtomic(file: string, text: string): Promise<void> {
  const directory = dirname(file)
  await ensureDirectory(directory)
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await writeFile(temporary, text, { mode: FILE_MODE })
    await chmod(temporary, FILE_MODE)
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  try {
    await chmod(file, FILE_MODE)
  } catch {
    // 权限收紧是加固项，失败不改变「已原子写入」的事实。
  }
}

/** 深拷贝（文档只包含 JSON 值）。 */
function clone<T>(value: T): T {
  return structuredClone(value)
}

/**
 * 创建存储句柄；调用方必须先 `await load()`。
 */
export function createJsonStore<T extends StoredDocument>(options: JsonStoreOptions<T>): JsonStore<T> {
  const { file, version } = options
  const report: StoreReporter = typeof options.onError === 'function' ? options.onError : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  let state = options.empty(now())
  /** 进行中 / 已完成的首次读取；并发 `load()` 共享同一个 promise，避免读到空状态。 */
  let loading: Promise<void> | undefined
  let queue = Promise.resolve()

  const snapshot = (): T => clone(state)

  /** 把读不出来的文件改名留档（随机后缀避免同毫秒互相覆盖，留档文件收紧到 0600）。 */
  const quarantine = async (error: unknown): Promise<void> => {
    const stamp = nowIso(now).replace(/[:.]/g, '-')
    const suffix = randomBytes(4).toString('hex')
    const base = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file
    const backup = `${base}.corrupt-${stamp}-${suffix}.json`
    try {
      await rename(file, backup)
    } catch (renameError) {
      report(`${file} 无法解析，且留档失败`, renameError)
      return
    }
    try {
      await chmod(backup, FILE_MODE)
    } catch {
      // 老文件的权限可能更宽；收紧失败不改变「已留档」的事实。
    }
    report(`${file} 无法解析，已留档为 ${backup}`, error)
  }

  /** 首次读取：只执行一次，并发调用共享结果。 */
  const readOnce = async (): Promise<void> => {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOENT') report(`${file} 读取失败，按空状态继续`, error)
      return
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('状态文件不是 JSON 对象')
      }
      if ((parsed as { version?: unknown }).version !== version) {
        throw new Error(`状态文件版本 ${String((parsed as { version?: unknown }).version)} 不受支持（期望 ${version}）`)
      }
      state = options.sanitize(parsed, report)
    } catch (error) {
      await quarantine(error)
      state = options.empty(now())
    }
  }

  return {
    get file() {
      return file
    },

    load(): Promise<T> {
      if (loading === undefined) {
        loading = readOnce()
        // 读取本身不会抛错；万一将来变了，允许下一次 load 重试。
        void loading.catch(() => {
          loading = undefined
        })
      }
      return loading.then(() => snapshot())
    },

    snapshot,

    update(mutate: (current: T) => T): Promise<T> {
      const run = async (): Promise<T> => {
        const draft = snapshot()
        const proposed = mutate(draft)
        const next = options.sanitize({ ...proposed, version, updatedAt: nowIso(now) }, report)
        await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
        state = next
        return snapshot()
      }
      const settled = queue.then(run)
      // 队列自身必须继续可用：失败只记在 settled 上，不让后续 update 永久 reject。
      queue = settled.then(() => undefined, () => undefined)
      return settled
    },
  }
}
