/**
 * 工具执行期间的 `ctx.fs` 服务守卫。
 *
 * 只有模型工具执行期间（`tools/execute` 用 AsyncLocalStorage 打的标记还在）才检查；
 * UI、宿主和其它插件直接调用 `ctx.fs` 时原样放行。检查口径：
 * 内容读要求直接命中任一条目；元数据 / 列目录允许全部直接命中都可列；`listDir`/`watch`
 * 与 `stat`/`lstat` 都只在候选确实是已存在目录时才做祖先判定（普通文件与不存在的路径
 * 不受 folder 规则根的祖先范围影响）；写只在 `protectMutations` 时检查直接命中与写祖先；
 * 移动的 source 按内容读判定（不看 `protectMutations`）。
 *
 * 不运行时 import `@deepseek-ai/dsh-fs`：拒绝时抛普通 Error，避免与宿主不同包实例的
 * `instanceof` 判定不一致。包装保留原型上的原方法，还原时只在当前属性仍是自己的
 * wrapper 时才恢复（原属性在原型上则删除自有属性）。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ProtectedEntry } from './paths.ts'
import {
  ancestorDenial,
  canonicalize,
  expandUserPath,
  matchProtectedAll,
  writeAncestorDenial,
} from './paths.ts'

/** fs 守卫选项：与 `ToolGuardOptions` 同口径。 */
export interface FsGuardOptions {
  readonly entries: readonly ProtectedEntry[]
  readonly protectMutations: boolean
  readonly grepAncestor: 'allow' | 'deny'
  readonly pathsAncestor: 'allow' | 'deny' | 'inherit'
}

/** 工具执行标记：只有 store 存在时才检查 fs 调用。 */
interface ExecutionStore {
  readonly cwd: string
}

const executionStore = new AsyncLocalStorage<ExecutionStore>()

/** Cordis traceable 代理上指向原始服务实例的全局符号。 */
const ORIGINAL_SYMBOL = Symbol.for('cordis.original')

type FsObject = Record<string, unknown>

/** 在 `tools/execute` 期间标记「模型工具执行中」并带上会话 cwd。 */
export function runWithToolExecution<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  return executionStore.run({ cwd }, fn)
}

/** 取一个非空字符串 cwd。 */
function cwdString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** 从 fs 服务配置里读默认 cwd。 */
function configCwdOf(fsObject: FsObject): string | undefined {
  const config = fsObject['config']
  if (config === null || typeof config !== 'object') return undefined
  return cwdString((config as Record<string, unknown>)['cwd'])
}

/** 去掉 Cordis traceable 代理，拿到可直接定义自有属性的服务实例。 */
function unwrapFs(fs: object): FsObject {
  try {
    const original = Reflect.get(fs, ORIGINAL_SYMBOL)
    if (original !== null && (typeof original === 'object' || typeof original === 'function')) {
      return original as FsObject
    }
  } catch {
    // 不是 Cordis 代理：直接用传入对象。
  }
  return fs as FsObject
}

/** 取 FsTarget 的路径写法：优先 `fs.processPath`，失败退回 `displayPath` / `targetKey` / 字符串。 */
function pathFromTarget(fsObject: FsObject, target: unknown): string {
  if (typeof target === 'string') return target
  if (target !== null && (typeof target === 'object' || typeof target === 'function')) {
    const processor = fsObject['processPath']
    if (typeof processor === 'function') {
      try {
        const value = (processor as (this: FsObject, value: unknown) => unknown).call(fsObject, target)
        if (typeof value === 'string' && value.trim() !== '' && value !== 'undefined') return value
      } catch {
        // 后端不支持或目标形状不对：退回 target 自带字段。
      }
    }
    const record = target as Record<string, unknown>
    for (const key of ['displayPath', 'targetKey']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
  }
  try {
    return String(target)
  } catch {
    return ''
  }
}

/** 把原始路径按基准目录解析并归一成候选路径（realpath 后的绝对路径）。 */
function candidateOf(rawPath: string, baseCwd: string): string {
  return canonicalize(resolve(baseCwd, expandUserPath(rawPath)))
}

/** 把 FsTarget 转成候选路径。 */
function targetCandidate(fsObject: FsObject, target: unknown, baseCwd: string): string {
  return candidateOf(pathFromTarget(fsObject, target), baseCwd)
}

/** 拒绝读文件内容。 */
function denyRead(evidence: string): never {
  throw new Error(
    `读取被拒绝：「${evidence}」受 dsh-file-read-blocking 保护。`
    + '不要换命令或换工具重试；如需读取这个文件，先请用户调整插件配置。',
  )
}

/** 拒绝列目录 / 查看元数据。 */
function denyList(evidence: string, entry?: ProtectedEntry): never {
  if (entry !== undefined) {
    throw new Error(
      `列目录被拒绝：「${evidence}」的范围内包含受保护路径「${entry.input}」；`
      + '受 dsh-file-read-blocking 保护。不要换命令或换工具重试；'
      + '如需查看这个目录，先请用户调整插件配置。',
    )
  }
  throw new Error(
    `列目录被拒绝：「${evidence}」受 dsh-file-read-blocking 保护。`
    + '不要换命令或换工具重试；如需查看这个目录，先请用户调整插件配置。',
  )
}

/** 拒绝写入。 */
function denyWrite(evidence: string): never {
  throw new Error(
    `写入被拒绝：「${evidence}」受 dsh-file-read-blocking 保护，当前配置不允许写这个路径。`
    + '如需修改，先请用户调整插件配置。',
  )
}

/** 内容读：任一直接命中即拒绝。 */
function assertContentRead(options: FsGuardOptions, candidate: string): void {
  const hits = matchProtectedAll(options.entries, candidate)
  if (hits.length > 0) denyRead(candidate)
}

/**
 * 元数据 / 列目录的直接命中判定：全部命中条目可列才放行，否则抛拒绝。
 * @returns 是否直接命中（命中且全部可列时为 `true`，未命中为 `false`）。
 */
function assertDirectMetadata(options: FsGuardOptions, candidate: string): boolean {
  const hits = matchProtectedAll(options.entries, candidate)
  if (hits.length > 0) {
    if (hits.every(entry => entry.listable === true)) return true
    denyList(candidate)
  }
  return false
}

/** 候选路径是否存在且确实是目录（用于 listDir/watch 的祖先判定）。 */
function isExistingDirectory(candidate: string): boolean {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

/** `listDir`/`watch`：直接命中不变；直接未命中时只有已存在的目录才按祖先策略拒绝。 */
function assertListTarget(options: FsGuardOptions, candidate: string): void {
  if (assertDirectMetadata(options, candidate)) return
  if (!isExistingDirectory(candidate)) return
  const denied = ancestorDenial(options.entries, candidate, options)
  if (denied !== undefined) denyList(candidate, denied)
}

/** `stat`/`lstat` 的结果是否为目录（按 FsInfo / FsPathInfo 的 `type` 字段）。 */
function isDirectoryInfo(info: unknown): boolean {
  return info !== null && typeof info === 'object' && (info as { type?: unknown }).type === 'directory'
}

/** 写：仅 protectMutations 时检查；直接命中或写祖先都拒绝。 */
function assertWrite(options: FsGuardOptions, candidate: string): void {
  if (!options.protectMutations) return
  const hits = matchProtectedAll(options.entries, candidate)
  if (hits.length > 0) denyWrite(candidate)
  const ancestor = writeAncestorDenial(options.entries, candidate)
  if (ancestor !== undefined) denyWrite(candidate)
}

/** 移动的 source：会被读出内容，直接命中即拒绝（不看 protectMutations）。 */
function assertMoveSource(options: FsGuardOptions, candidate: string): void {
  const hits = matchProtectedAll(options.entries, candidate)
  if (hits.length > 0) denyRead(candidate)
}

const CONTENT_READ_METHODS = new Set([
  'readText',
  'streamText',
  'readBytes',
  'readByteRange',
  'readRegular',
])

const METADATA_METHODS = new Set(['stat', 'lstat', 'listDir', 'watch'])

const WRITE_METHODS = new Set([
  'writeText',
  'writeBytes',
  'editText',
  'patchText',
  'deleteFile',
  'moveFile',
])

/**
 * 被包装的方法名（存在才包）。
 * 注意：`stat`/`lstat` 需要先拿原方法结果判断目标是否为目录，在 wrapper 里单独处理。
 */
const GUARDED_METHODS = [
  'stat',
  'lstat',
  'listDir',
  'watch',
  'readText',
  'streamText',
  'readBytes',
  'readByteRange',
  'readRegular',
  'writeText',
  'writeBytes',
  'editText',
  'patchText',
  'deleteFile',
  'moveFile',
] as const

/** 工具执行期间的默认基准目录。 */
function defaultBaseCwd(fsObject: FsObject, store: ExecutionStore): string {
  return cwdString(store.cwd) ?? configCwdOf(fsObject) ?? process.cwd()
}

/** 解析一次调用（stat/lstat 之外）的目标候选路径；参数不完整时返回 `undefined`。 */
function candidateForCall(
  name: string,
  fsObject: FsObject,
  store: ExecutionStore,
  args: readonly unknown[],
): string | undefined {
  // lstat 接收路径字符串与可选 cwd，不是 FsTarget。
  if (name === 'lstat') {
    const path = args[0]
    if (typeof path !== 'string' || path.trim() === '') return undefined
    const opts = args[1] !== null && typeof args[1] === 'object'
      ? args[1] as Record<string, unknown>
      : undefined
    const cwd = cwdString(opts?.['cwd'])
      ?? configCwdOf(fsObject)
      ?? cwdString(store.cwd)
      ?? process.cwd()
    return candidateOf(path, cwd)
  }

  const target = args[0]
  if (target === undefined || target === null) return undefined
  return targetCandidate(fsObject, target, defaultBaseCwd(fsObject, store))
}

/** 按方法名执行调用前守卫判定（stat/lstat 在 wrapper 里单独处理）。 */
function guardCall(
  name: string,
  fsObject: FsObject,
  options: FsGuardOptions,
  store: ExecutionStore,
  args: readonly unknown[],
): void {
  // moveFile(source, destination, ...)：source 按内容读，destination 按写。
  if (name === 'moveFile') {
    const baseCwd = defaultBaseCwd(fsObject, store)
    const source = args[0]
    const destination = args[1]
    if (source !== undefined && source !== null) {
      assertMoveSource(options, targetCandidate(fsObject, source, baseCwd))
    }
    if (destination !== undefined && destination !== null) {
      assertWrite(options, targetCandidate(fsObject, destination, baseCwd))
    }
    return
  }

  const candidate = candidateForCall(name, fsObject, store, args)
  if (candidate === undefined) return
  if (CONTENT_READ_METHODS.has(name)) {
    assertContentRead(options, candidate)
    return
  }
  if (METADATA_METHODS.has(name)) {
    assertListTarget(options, candidate)
    return
  }
  if (WRITE_METHODS.has(name)) assertWrite(options, candidate)
}

/**
 * 包装 `ctx.fs` 的读写 / 列目录方法；返回还原函数。
 * @param fs - `ctx.fs`（Cordis 代理或普通对象）。
 * @param options - 受保护条目与开关。
 * @returns 还原函数；entries 为空或 fs 不可用时为 no-op。
 */
export function installFsGuard(fs: unknown, options: FsGuardOptions): () => void {
  if (options.entries.length === 0) return () => {}
  if (fs === null || (typeof fs !== 'object' && typeof fs !== 'function')) return () => {}

  const raw = unwrapFs(fs)
  const restores: (() => void)[] = []

  for (const name of GUARDED_METHODS) {
    const original = Reflect.get(raw, name) as unknown
    if (typeof original !== 'function') continue
    const originalFn = original as (...args: unknown[]) => unknown
    const ownDescriptor = Object.getOwnPropertyDescriptor(raw, name)
    // 访问器属性没法安全替换；不可重定义的由下面的 try/catch 跳过。
    if (ownDescriptor !== undefined && !('value' in ownDescriptor)) continue

    const wrapper = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const store = executionStore.getStore()
      if (store === undefined) return await originalFn.apply(this, args)

      // stat/lstat：直接命中照旧在调用前判定；直接未命中时先取原结果，只有目标确实是
      // 目录才做祖先判定（避免 folder 规则根内的普通文件被当成祖先范围误拒）。
      if (name === 'stat' || name === 'lstat') {
        const candidate = candidateForCall(name, raw, store, args)
        if (candidate !== undefined) {
          const directlyMatched = assertDirectMetadata(options, candidate)
          if (!directlyMatched) {
            const result = await originalFn.apply(this, args)
            if (isDirectoryInfo(result)) {
              const denied = ancestorDenial(options.entries, candidate, options)
              if (denied !== undefined) denyList(candidate, denied)
            }
            return result
          }
        }
        return await originalFn.apply(this, args)
      }

      guardCall(name, raw, options, store, args)
      return await originalFn.apply(this, args)
    }

    const nextDescriptor: PropertyDescriptor = ownDescriptor === undefined
      ? { value: wrapper, writable: true, configurable: true, enumerable: false }
      : { ...ownDescriptor, value: wrapper }
    try {
      Object.defineProperty(raw, name, nextDescriptor)
    } catch {
      // 属性不可重定义：跳过这个方法。
      continue
    }

    restores.push(() => {
      const current = Object.getOwnPropertyDescriptor(raw, name)
      // 只还原仍是我们自己的 wrapper 的属性，避免覆盖之后装上的实现。
      if (current === undefined || current.value !== wrapper) return
      if (ownDescriptor !== undefined) {
        Object.defineProperty(raw, name, ownDescriptor)
      } else {
        Reflect.deleteProperty(raw, name)
      }
    })
  }

  return () => {
    for (const restore of restores.reverse()) restore()
  }
}
