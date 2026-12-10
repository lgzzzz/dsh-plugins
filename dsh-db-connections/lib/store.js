/**
 * 连接配置的 JSON 落盘：`connections.json`，信封是 `{ version, updatedAt, connections[] }`。
 *
 * 三条硬保证：
 *   - 原子写：先写同目录临时文件 `<file>.<pid>.<rand>.tmp`，再 `rename` 覆盖。rename 在同一
 *     文件系统内原子，读者永远看不到半截 JSON，崩溃也不会留下写坏的正式文件。
 *   - 损坏留档：解析失败或信封形状不对时，把原文件改名为 `connections.corrupt-<时间戳>.json`，
 *     以空列表启动并告警，绝不静默覆盖用户数据。
 *   - 串行写：所有 `update()` 排在同一条 promise 队列上，一次事务写完才换内存，杜绝交错。
 *
 * 安全：状态目录 0700、文件与临时文件 0600，避免同机其它用户读到明文密码。
 * 落盘只做「信封 + 记录是对象」级别的校验；业务字段由 service 校验，密码原样保存（脱敏在视图层）。
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 信封格式版本；字段语义变化时加一，读到更高版本按损坏处理。 */
export const STATE_VERSION = 1

/** 最多保存的连接条数（与架构契约一致）。 */
export const MAX_CONNECTIONS = 200

/** 状态目录权限：仅当前用户可进入。 */
const DIRECTORY_MODE = 0o700

/** 状态文件与临时文件权限：仅当前用户可读写。 */
const FILE_MODE = 0o600

/**
 * 当前时刻的 ISO 字符串（测试可注入时钟）。
 * @param {() => Date} now 时钟。
 * @returns {string} ISO 时间。
 */
function nowIso(now) {
  return now().toISOString()
}

/**
 * 空信封。每次调用返回新对象。
 * @param {() => Date} [now] 时钟。
 * @returns {{version: number, updatedAt: string, connections: Array<Record<string, unknown>>}} 空状态。
 */
export function emptyState(now = () => new Date()) {
  return { version: STATE_VERSION, updatedAt: nowIso(now), connections: [] }
}

/**
 * 校验信封形状；形状不可修复时抛错，由调用方按「文件损坏」处理。
 * 单条记录只要求是对象且 `id` 是非空字符串，其余字段交给 service。
 * @param {unknown} value `JSON.parse` 的结果。
 * @returns {{version: number, updatedAt: string, connections: Array<Record<string, unknown>>}} 规整后的信封（新对象）。
 */
export function sanitizeState(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('状态文件不是 JSON 对象')
  }
  if (value.version !== STATE_VERSION) {
    throw new Error(`状态文件版本 ${String(value.version)} 不受支持（期望 ${STATE_VERSION}）`)
  }
  if (!Array.isArray(value.connections)) throw new Error('状态文件缺少 connections 数组')
  if (value.connections.length > MAX_CONNECTIONS) {
    throw new Error(`连接数超过上限 ${MAX_CONNECTIONS}`)
  }
  const connections = value.connections.filter(entry => (
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    && typeof entry.id === 'string' && entry.id !== ''
  ))
  return {
    version: STATE_VERSION,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date(0).toISOString(),
    connections: connections.map(entry => ({ ...entry })),
  }
}

/**
 * 确保状态目录存在且权限为 0700（已存在的目录也会收紧）。
 * @param {string} directory 目录路径。
 */
async function ensureDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  try {
    await chmod(directory, DIRECTORY_MODE)
  } catch {
    // 非 POSIX 文件系统或权限不足时不阻塞写盘；文件权限仍是首要防线。
  }
}

/**
 * 原子写：同目录临时文件（0600）+ rename；失败时清理临时文件。
 * @param {string} file 目标路径。
 * @param {string} text 完整文件内容。
 */
async function writeAtomic(file, text) {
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

/**
 * 创建连接存储。
 * @param {object} options 选项。
 * @param {string} options.file 状态文件绝对路径（{@link import('./paths.js').connectionsFile}）。
 * @param {(message: string, error?: unknown) => void} [options.onError] 存储层告警出口；读失败/损坏留档会走它。
 * @param {() => Date} [options.now] 时钟（测试用）。
 * @returns {object} 未加载的 store；调用方必须先 `await load()`。
 */
export function createConnectionStore(options) {
  if (typeof options?.file !== 'string' || options.file === '') {
    throw new TypeError('createConnectionStore 需要 file（状态文件绝对路径）')
  }
  const file = options.file
  const report = typeof options.onError === 'function' ? options.onError : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  let state = emptyState(now)
  let loaded = false
  let queue = Promise.resolve()

  /** 当前快照；浅拷贝，调用方改返回值不会改到缓存。 */
  const snapshot = () => ({
    version: state.version,
    updatedAt: state.updatedAt,
    connections: state.connections.map(entry => ({ ...entry })),
  })

  /** 把读不出来的文件改名留档；改名失败只告警，随后仍以空状态继续。 */
  const quarantine = async error => {
    const stamp = nowIso(now).replace(/[:.]/g, '-')
    const base = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file
    const backup = `${base}.corrupt-${stamp}.json`
    try {
      await rename(file, backup)
      report(`connections.json 无法解析，已留档为 ${backup}`, error)
    } catch (renameError) {
      report('connections.json 无法解析，且留档失败', renameError)
    }
  }

  return {
    /** 状态文件路径，供日志与自测用（不要返回给浏览器）。 */
    get file() {
      return file
    },
    /**
     * 读回磁盘状态：文件不存在按空信封；内容损坏留档后按空信封。
     * @returns {Promise<{version: number, updatedAt: string, connections: Array<Record<string, unknown>>}>} 当前快照。
     */
    async load() {
      if (loaded) return snapshot()
      loaded = true
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        if (error.code !== 'ENOENT') report('connections.json 读取失败，按空状态继续', error)
        return snapshot()
      }
      try {
        state = sanitizeState(JSON.parse(text))
      } catch (error) {
        await quarantine(error)
        state = emptyState(now)
      }
      return snapshot()
    },
    /** 当前快照。 */
    snapshot,
    /**
     * 串行事务：`mutate` 收当前信封的副本，返回下一个信封（或抛错放弃本次写入）。
     * 写盘成功后缓存才替换；写盘失败会把本次错误原样抛给调用方（service 映射成 IO_ERROR）。
     * @param {(state: {version: number, updatedAt: string, connections: Array<Record<string, unknown>>}) => {version: number, updatedAt: string, connections: Array<Record<string, unknown>>}} mutate 纯函数，不要在里面做 I/O。
     * @returns {Promise<{version: number, updatedAt: string, connections: Array<Record<string, unknown>>}>} 写入后的新快照。
     */
    update(mutate) {
      const run = async () => {
        const draft = snapshot()
        const proposed = mutate(draft)
        const next = sanitizeState({
          ...proposed,
          version: STATE_VERSION,
          updatedAt: nowIso(now),
        })
        await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
        state = next
        return snapshot()
      }
      const settled = queue.then(run)
      // 队列自身必须继续可用：失败只记在 settled 上，不让后续 update 永久 reject。
      queue = settled.catch(() => {})
      return settled
    },
  }
}
