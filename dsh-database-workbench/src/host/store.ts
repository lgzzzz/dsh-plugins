/**
 * 原子 JSON 文档存储：连接配置与查询历史共用。
 *
 * 六条硬保证：
 *   - 原子写：先写同目录临时文件（0600）再 `rename` 覆盖，读者永远看不到半截 JSON；
 *   - 落盘持久化：写临时文件后 `fsync` 数据、`rename` 后尽力 `fsync` 目录，
 *     避免断电后留下 0 字节配置（那样会被当成「损坏」整份留档，见 E-10）；
 *   - 跨进程 CAS：文件顶层带单调递增的 `revision`。每次写入前重新读盘比对版本，
 *     磁盘版本与本实例不一致时**拒绝覆盖**、抛 `CONFLICT`，并把内存切到磁盘版本，
 *     让调用方刷新后重试（E-1：两个宿主实例先后各写一次会静默整份覆盖）；
 *   - 损坏留档：解析 / 形状校验失败时把原文件改名为
 *     `<file>.corrupt-<时间戳>-<随机后缀>.json`（0600），以空文档启动并告警，
 *     同时把留档路径记录在 {@link StoreStatus.lastBackup} 里供界面回显（E-4）；
 *   - 丢弃留档：`sanitize` 丢了记录时，下一次写盘前先把**原始文件**另存为
 *     `<file>.dropped-<时间戳>-<随机后缀>.json`，被截断/跳过的记录不再随下一次写盘永久消失（E-12）；
 *   - 串行写：同一实例的所有 `update()` 排在同一条 promise 队列上，一次事务写完才换内存。
 *
 * 文件格式（向后兼容）：
 * ```json
 * { "version": 1, "revision": 7, "updatedAt": "…", "connections": [ … ] }
 * ```
 * 旧文件没有 `revision` 字段时按 0 处理，第一次成功写盘后变成 1；不认识 `revision` 的
 * 旧版本读取时会忽略它（JSON 多余字段），所以降级回旧版本仍然可用。
 *
 * 残余竞态：CAS 的「读 → 比对 → rename」之间仍有一个极短窗口，两个进程恰好同时进入
 * 时后写者可能覆盖先写者；本实现用「rename 前再读一次 + rename 后再读一次」把这个窗口
 * 压到最小，但真正的强互斥需要跨进程锁（不在本轮范围，见 FIXLOG）。
 */

import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DbError } from './errors.ts'

/** 信封格式版本。 */
export const STATE_VERSION = 1

/** 状态目录权限：仅当前用户可进入。 */
const DIRECTORY_MODE = 0o700

/** 状态文件与临时文件权限：仅当前用户可读写。 */
const FILE_MODE = 0o600

/** 所有落盘文档都带这两个字段；`revision` 为后加的可选字段（旧文件缺失按 0 处理）。 */
export interface StoredDocument {
  version: number
  updatedAt: string
  /** 单调递增的写入版本：每次成功写盘 +1；旧文件没有该字段按 0 处理。 */
  revision?: number
}

/** 告警出口：`sanitize` 用它报告「已截断但未留档」之类的可恢复问题。 */
export type StoreReporter = (message: string, error?: unknown) => void

/** `sanitize` 丢弃记录时的回调：供存储把「被丢弃条数」暴露给状态视图（E-12）。 */
export type DroppedReporter = (count: number, reason: string) => void

/** 最近一次整份留档（供界面显示「配置已备份为 …」并给出恢复入口）。 */
export interface StoreBackupInfo {
  /** 留档文件的绝对路径。 */
  file: string
  /** 留档时刻（ISO 字符串）。 */
  at: string
}

/** 存储运行时状态：只读快照，供 `/state` / `connections.stateView()` 暴露。 */
export interface StoreStatus {
  /** 磁盘文件当前 revision（0 表示尚未成功写过）。 */
  revision: number
  /** 最近一次「整份留档」信息；没有留档过时为 undefined。 */
  lastBackup?: StoreBackupInfo
  /** 最近一次读盘 / 写盘时被 `sanitize` 丢弃的记录条数；无丢弃时为 undefined。 */
  droppedRecords?: number
}

/** 可注入的文件系统（测试用 stub 统计 fsync 调用顺序）。 */
export interface StoreFileHandle {
  sync(): Promise<void>
  close(): Promise<void>
}

/** 存储用到的文件操作；默认实现走 `node:fs/promises`。 */
export interface StoreFs {
  readFile(file: string): Promise<string>
  writeFile(file: string, text: string, mode: number): Promise<void>
  /** 以只读方式打开，用于 fsync。 */
  open(file: string, flags: 'r'): Promise<StoreFileHandle>
  rename(from: string, to: string): Promise<void>
  chmod(file: string, mode: number): Promise<void>
  mkdir(directory: string, mode: number): Promise<void>
  remove(file: string): Promise<void>
}

/** 默认文件系统实现。 */
const defaultFs: StoreFs = {
  readFile: file => readFile(file, 'utf8'),
  writeFile: (file, text, mode) => writeFile(file, text, { mode }),
  async open(file, flags) {
    const handle = await open(file, flags)
    return { sync: () => handle.sync(), close: () => handle.close() }
  },
  rename: (from, to) => rename(from, to),
  async chmod(file, mode) {
    await chmod(file, mode)
  },
  async mkdir(directory, mode) {
    await mkdir(directory, { recursive: true, mode })
  },
  async remove(file) {
    await rm(file, { force: true })
  },
}

/** 存储句柄。 */
export interface JsonStore<T extends StoredDocument> {
  /** 状态文件路径，供日志与自测用（不要返回给浏览器）。 */
  readonly file: string
  /** 当前已知的 revision（单调递增）。 */
  readonly revision: number
  /** 运行时状态快照（留档 / 丢弃条数 / 版本）。 */
  status(): StoreStatus
  /** 读回磁盘状态；文件不存在或损坏时返回空文档。并发调用共享同一次读取。 */
  load(): Promise<T>
  /** 当前快照（深拷贝）。 */
  snapshot(): T
  /** 串行事务：`mutate` 收当前快照，返回下一个快照；写盘成功后才替换缓存。 */
  update(mutate: (current: T) => T): Promise<T>
  /**
   * 同步事务：只用于「进程退出兜底」（历史 flushSync）。
   * 版本冲突时不覆盖磁盘，而是把本次结果写到 `<file>.conflict-<时间戳>.json` 并抛 CONFLICT。
   */
  updateSync(mutate: (current: T) => T): T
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
   * 可恢复的问题（例如超出条数上限）应截断后返回，并用 `report` 说明原因；
   * 丢弃了记录时还要调用 `onDropped`，存储才会在下次写盘前给原文件留档。
   */
  sanitize: (value: unknown, report: StoreReporter, onDropped?: DroppedReporter) => T
  /** 告警出口。 */
  onError?: (message: string, error?: unknown) => void
  /** 时钟（测试注入）。 */
  now?: () => Date
  /** 文件系统（测试注入；默认走 node:fs/promises）。 */
  fs?: Partial<StoreFs>
}

/** 当前时刻的 ISO 字符串。 */
function nowIso(now: () => Date): string {
  return now().toISOString()
}

/** 读出一个合法的 revision；缺省 / 非法值按 0 处理（旧文件兼容）。 */
export function readRevision(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
}

/** 确保状态目录存在且权限为 0700。 */
async function ensureDirectory(fs: StoreFs, directory: string): Promise<void> {
  await fs.mkdir(directory, DIRECTORY_MODE)
  try {
    await fs.chmod(directory, DIRECTORY_MODE)
  } catch {
    // 非 POSIX 文件系统或权限不足时不阻塞写盘；文件权限仍是首要防线。
  }
}

/** 尽力 fsync 一个文件；失败只告警，不改变「已原子写入」的事实。 */
async function syncFile(fs: StoreFs, file: string, report: StoreReporter): Promise<void> {
  let handle: StoreFileHandle | undefined
  try {
    handle = await fs.open(file, 'r')
    await handle.sync()
  } catch (error) {
    report(`${file} fsync 失败：崩溃时可能丢失本次写入`, error)
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** 尽力 fsync 目录（macOS 上可能不支持）；失败静默，因为它只是额外的顺序屏障。 */
async function syncDirectory(fs: StoreFs, directory: string): Promise<void> {
  let handle: StoreFileHandle | undefined
  try {
    handle = await fs.open(directory, 'r')
    await handle.sync()
  } catch {
    // 目录 fsync 不是所有平台都支持：rename 已经是原子的，这里只是加固。
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * 原子写：同目录临时文件（0600）→ fsync → `beforeRename` 校验 → rename → fsync 目录。
 * `beforeRename` 抛错时删除临时文件、不覆盖目标（CAS 的最后一道检查）。
 */
async function writeAtomic(
  fs: StoreFs,
  file: string,
  text: string,
  report: StoreReporter,
  beforeRename?: () => Promise<void>,
): Promise<void> {
  const directory = dirname(file)
  await ensureDirectory(fs, directory)
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await fs.writeFile(temporary, text, FILE_MODE)
    await fs.chmod(temporary, FILE_MODE)
    // 数据块先落到稳定存储，再 rename；否则崩溃后可能看到 0 字节的新文件。
    await syncFile(fs, temporary, report)
    if (beforeRename !== undefined) await beforeRename()
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.remove(temporary).catch(() => {})
    throw error
  }
  await syncDirectory(fs, directory)
  try {
    await fs.chmod(file, FILE_MODE)
  } catch {
    // 权限收紧是加固项，失败不改变「已原子写入」的事实。
  }
}

/** 同步版原子写（仅进程退出兜底使用）：tmp → fsync → rename → fsync 目录。 */
function writeAtomicSync(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: DIRECTORY_MODE })
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, text, { mode: FILE_MODE })
    chmodSync(temporary, FILE_MODE)
    const descriptor = openSync(temporary, 'r')
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, file)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // 清理失败不掩盖原始错误。
    }
    throw error
  }
  try {
    const descriptor = openSync(dirname(file), 'r')
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
  } catch {
    // 目录 fsync 尽力而为。
  }
  try {
    chmodSync(file, FILE_MODE)
  } catch {
    // 与异步版一致：收紧失败不影响「已写入」。
  }
}

/** 深拷贝（文档只包含 JSON 值）。 */
function clone<T>(value: T): T {
  return structuredClone(value)
}

/** 一次读盘结果。 */
interface DiskRead<T> {
  /** 文件是否存在且可解析（损坏时留档后视为不存在）。 */
  exists: boolean
  /** 磁盘上的 revision（不存在为 0）。 */
  revision: number
  /** 解析后的状态。 */
  state?: T
  /** 原始文本，供「丢弃留档」使用。 */
  text?: string
}

/**
 * 创建存储句柄；调用方必须先 `await load()`。
 */
export function createJsonStore<T extends StoredDocument>(options: JsonStoreOptions<T>): JsonStore<T> {
  const { file, version } = options
  const report: StoreReporter = typeof options.onError === 'function' ? options.onError : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const fs: StoreFs = { ...defaultFs, ...options.fs }
  let state = options.empty(now())
  let currentRevision = 0
  /** 最近一次读到 / 写过的磁盘原文：用来发现「revision 没变但内容被手工改过」的覆盖风险。 */
  let lastText: string | undefined
  let lastBackup: StoreBackupInfo | undefined
  let droppedRecords: number | undefined
  /** 进行中 / 已完成的首次读取；并发 `load()` 共享同一个 promise，避免读到空状态。 */
  let loading: Promise<void> | undefined
  let queue = Promise.resolve()

  const snapshot = (): T => clone(state)

  /** `sanitize` 的丢弃回调：记录下来供状态视图显示，并在下次写盘前留档。 */
  const onDropped: DroppedReporter = (count, reason) => {
    droppedRecords = count > 0 ? count : undefined
    if (count > 0) report(`有 ${count} 条记录未被采纳（${reason}），写盘前会把原文件另存为 .dropped-* 留档`)
  }

  const sanitize = (value: unknown): T => options.sanitize(value, report, onDropped)

  /** 把读不出来的文件改名留档（随机后缀避免同毫秒互相覆盖，留档文件收紧到 0600）。 */
  const quarantine = async (error: unknown): Promise<void> => {
    const stamp = nowIso(now).replace(/[:.]/g, '-')
    const suffix = randomBytes(4).toString('hex')
    const base = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file
    const backup = `${base}.corrupt-${stamp}-${suffix}.json`
    try {
      await fs.rename(file, backup)
    } catch (renameError) {
      report(`${file} 无法解析，且留档失败`, renameError)
      return
    }
    try {
      await fs.chmod(backup, FILE_MODE)
    } catch {
      // 老文件的权限可能更宽；收紧失败不改变「已留档」的事实。
    }
    // E-4：留档路径必须回显给界面，否则用户只看到「还没有连接」。
    lastBackup = { file: backup, at: nowIso(now) }
    report(`${file} 无法解析，已留档为 ${backup}`, error)
  }

  /** 读盘并解析；损坏时留档并按「不存在」处理。 */
  const readDisk = async (): Promise<DiskRead<T>> => {
    let text: string
    try {
      text = await fs.readFile(file)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOENT') report(`${file} 读取失败，按空状态继续`, error)
      return { exists: false, revision: 0 }
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('状态文件不是 JSON 对象')
      }
      if ((parsed as { version?: unknown }).version !== version) {
        throw new Error(`状态文件版本 ${String((parsed as { version?: unknown }).version)} 不受支持（期望 ${version}）`)
      }
      const next = sanitize(parsed)
      return { exists: true, revision: readRevision((parsed as { revision?: unknown }).revision), state: next, text }
    } catch (error) {
      await quarantine(error)
      return { exists: false, revision: 0 }
    }
  }

  /** 采用磁盘版本（冲突后 / 首次读取）。 */
  const adopt = (disk: DiskRead<T>): void => {
    state = disk.state ?? options.empty(now())
    currentRevision = disk.revision
    lastText = disk.text
  }

  /**
   * 构造冲突错误：消息里带双方 revision，调用方可以据此重试。
   * `sameRevision` 为真但内容变了，说明是手工编辑 / 非本插件的写入方，单独给一句说明。
   */
  const conflictError = (diskRevision: number, ownRevision: number, sameRevision: boolean): DbError => new DbError(
    'CONFLICT',
    sameRevision
      ? `状态文件内容已被其他进程修改（revision 仍为 ${diskRevision}，可能是手工编辑）：`
        + '为避免覆盖，本次写入已拒绝，磁盘内容保持不变。'
      : `状态文件已被其他宿主实例修改（磁盘 revision ${diskRevision}，本实例 revision ${ownRevision}）：`
        + '为避免覆盖对方写入，本次写入已拒绝，磁盘内容保持不变。',
    {
      field: 'revision',
      hint: '已自动读取磁盘上的最新版本；请刷新界面后重试本次操作。',
    },
  )

  /** 写盘前把「内存已截断」的原始文件另存，避免被丢弃的记录随下一次写盘永久消失（E-12）。 */
  const archiveDropped = async (text: string): Promise<void> => {
    const stamp = nowIso(now).replace(/[:.]/g, '-')
    const suffix = randomBytes(4).toString('hex')
    const base = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file
    const backup = `${base}.dropped-${stamp}-${suffix}.json`
    try {
      await fs.writeFile(backup, text, FILE_MODE)
      await fs.chmod(backup, FILE_MODE)
      report(`写盘前已把含未采纳记录的原始文件另存为 ${backup}`)
    } catch (error) {
      report(`${file} 丢弃留档失败`, error)
    }
  }

  /** 首次读取：只执行一次，并发调用共享结果。 */
  const readOnce = async (): Promise<void> => {
    const disk = await readDisk()
    if (disk.exists) adopt(disk)
    else state = options.empty(now())
  }

  /** 提交一次写入（异步版）：写前读盘比对 + rename 前后二次比对。 */
  const commit = async (mutate: (current: T) => T): Promise<T> => {
    // 1. 写前 reload：磁盘版本（或内容）与本实例不同 → 拒绝覆盖（并把内存切到磁盘版本）。
    const before = await readDisk()
    const sameRevision = before.exists && before.revision === currentRevision
    const sameContent = before.exists && before.text === lastText
    if (before.exists && (!sameRevision || !sameContent)) {
      const ownRevision = currentRevision
      adopt(before)
      throw conflictError(before.revision, ownRevision, sameRevision)
    }
    if (before.exists && droppedRecords !== undefined && before.text !== undefined) {
      await archiveDropped(before.text)
    }
    // 2. 基于当前快照计算新文档；revision 由存储统一维护（sanitize 不允许改它）。
    const baseRevision = currentRevision
    const proposed = mutate(snapshot())
    const nextRevision = baseRevision + 1
    const sanitized = sanitize({ ...proposed, version, updatedAt: nowIso(now) })
    const next = { ...sanitized, revision: nextRevision }
    // 3. rename 前再读一次：检查在写 tmp 期间磁盘是否被别人改过。
    const verify = async (): Promise<void> => {
      const disk = await readDisk()
      const unchangedRevision = disk.exists && disk.revision === baseRevision
      const unchangedContent = disk.exists && disk.text === lastText
      if (disk.exists && (!unchangedRevision || !unchangedContent)) {
        const ownRevision = currentRevision
        adopt(disk)
        throw conflictError(disk.revision, ownRevision, unchangedRevision)
      }
      // 文件被外部删除时允许重建：内存是唯一副本，不把它当成冲突。
    }
    const written = `${JSON.stringify(next, null, 2)}\n`
    await writeAtomic(fs, file, written, report, verify)
    state = next
    currentRevision = nextRevision
    lastText = written
    droppedRecords = undefined
    // 4. rename 后再读一次：确认磁盘上留下的是本实例刚写的版本（极短窗口内别人又写了则报冲突）。
    const after = await readDisk()
    if (after.exists && (after.revision !== nextRevision || after.text !== written)) {
      const ownRevision = currentRevision
      adopt(after)
      throw conflictError(after.revision, ownRevision, after.revision === nextRevision)
    }
    return snapshot()
  }

  return {
    get file() {
      return file
    },

    get revision() {
      return currentRevision
    },

    status(): StoreStatus {
      return {
        revision: currentRevision,
        ...(lastBackup === undefined ? {} : { lastBackup: { ...lastBackup } }),
        ...(droppedRecords === undefined ? {} : { droppedRecords }),
      }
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
      const settled = queue.then(() => commit(mutate))
      // 队列自身必须继续可用：失败只记在 settled 上，不让后续 update 永久 reject。
      queue = settled.then(() => undefined, () => undefined)
      return settled
    },

    updateSync(mutate: (current: T) => T): T {
      // 退出兜底路径：只做一次同步读盘比对；冲突时把本次结果写到旁路文件，绝不覆盖磁盘。
      let before: DiskRead<T> = { exists: false, revision: 0 }
      try {
        const text = readFileSync(file, 'utf8')
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          && (parsed as { version?: unknown }).version === version) {
          before = {
            exists: true,
            revision: readRevision((parsed as { revision?: unknown }).revision),
            state: sanitize(parsed),
            text,
          }
        }
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code !== 'ENOENT') report(`${file} 退出前同步读取失败，按空状态继续`, error)
      }
      const proposed = mutate(before.exists && before.state !== undefined ? clone(before.state) : snapshot())
      const nextRevision = (before.exists ? before.revision : currentRevision) + 1
      const sanitized = sanitize({ ...proposed, version, updatedAt: nowIso(now) })
      const next = { ...sanitized, revision: nextRevision }
      const written = `${JSON.stringify(next, null, 2)}\n`
      // 状态目录已被删除（用户清理 / 临时目录回收）：不在退出阶段把目录重新建出来。
      if (!existsSync(dirname(file))) {
        throw new DbError('IO_ERROR', `状态目录 ${dirname(file)} 不存在，跳过退出前写入`, { field: 'file' })
      }
      if (before.exists && (before.revision !== currentRevision || before.text !== lastText)) {
        // 其他实例仍在写：把本次内容写成旁路文件，磁盘交给对方，冲突有明确错误。
        const stamp = nowIso(now).replace(/[:.]/g, '-')
        const base = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file
        const sidecar = `${base}.conflict-${stamp}-${randomBytes(4).toString('hex')}.json`
        try {
          writeFileSync(sidecar, written, { mode: FILE_MODE })
          chmodSync(sidecar, FILE_MODE)
          report(`退出前发现磁盘版本已更新，本次内容已另存为 ${sidecar}`)
        } catch (error) {
          report(`${file} 退出前冲突留档失败`, error)
        }
        throw new DbError('CONFLICT', `状态文件已被其他宿主实例修改（磁盘 revision ${before.revision}）：退出前的同步写入未覆盖磁盘。`, {
          field: 'revision',
          hint: `本次内容已另存为 ${sidecar}`,
        })
      }
      writeAtomicSync(file, written)
      state = next
      currentRevision = nextRevision
      lastText = written
      droppedRecords = undefined
      return snapshot()
    },
  }
}
