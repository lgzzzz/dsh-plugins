/**
 * 宿主半部：把 `ui-theme.fontSize` 固定为 14px。
 *
 * 用户在设置页、其它标签页或配置重载把应用字号改成别的值时，这里通过
 * `settings/document-updated` 发现并立即用 `settings.update(NS, FORCED, revision)`
 * 合并写回 14。`settings.update` 是字段级 merge，只提交 `fontSize`，
 * 保留 `codeFontSize` / `terminalFontSize` / `preference` 等其它字段。
 *
 * 行为边界：
 * - 初始检查延迟到当前任务之后（等 Loader 稳定），之后靠事件触发；
 * - 事件去抖合并，写入串行（同一时间只有一个在途写）；
 * - `SETTINGS_CONFLICT` / revision 过期时重新 `describe()` 取最新 revision 重试，
 *   每次触发最多重试 `MAX_RETRIES` 次并短退避；事件会重置重试预算；
 * - 写入在途期间（含验证）忽略 document-updated，避免自己写入引发的再写；
 *   写入后读到的值仍未生效时只告警一次，并记住该 revision，避免自激循环；
 *   若写入期间字段被其它入口改成别的值，则按新 revision 在预算内退避重试；
 * - 描述符暂时不存在时静默等待后续事件；
 * - 卸载时取消定时器、解绑事件、置 disposed 后不再写；不恢复旧值。
 *
 * HMR 上下文：`settings/document-updated` 在 config-editor 的 HMR 事务
 * （AsyncLocalStorage）里同步触发，定时器会继承该上下文；若在回调里直接写设置，
 * `settings.update` 会因嵌套 HMR 事务被拒。因此在模块首次求值时捕获
 * `AsyncLocalStorage.snapshot()` 的干净上下文（挂到 globalThis，HMR 热加载复用），
 * 所有会触发 `settings.update` 的定时器回调都在该上下文里执行。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { AsyncLocalStorage } from 'node:async_hooks'

/** `ui-theme` 设置的命名空间（配置表里的 profile entry id）。 */
export const NS = 'ui-theme'

/** 本插件要求的固定值：只锁应用字号，不动代码字号与终端字号。 */
export const FORCED = { fontSize: 14 } as const

/** 每次触发允许的冲突重试次数（不含首次写入）。 */
export const MAX_RETRIES = 3

/** `settings/document-updated` 事件的去抖时间（毫秒）。 */
export const EVENT_DEBOUNCE_MS = 25

/** 冲突重试的退避时间（毫秒）。 */
export const RETRY_BACKOFF_MS = 50

/** 诊断前缀：与插件名一致。 */
const PREFIX = '[dsh-unified-font-sizes]'

/** 干净异步上下文的恢复函数：`AsyncLocalStorage.snapshot()` 的返回值。 */
export type RootContext = <T>(fn: () => T) => T

/** globalThis 上的稳定 key：HMR 热加载后复用启动时捕获的干净上下文。 */
export const ROOT_CONTEXT_KEY = '__dshUnifiedFontSizesRootContext'

/**
 * 捕获不在 HMR 事务里的异步上下文。
 *
 * 首次模块求值（正常启动）时捕获并挂到 globalThis；HMR 热加载在事务上下文里
 * 重新求值模块时复用已捕获的 snapshot，避免把事务上下文带进定时器。
 */
function captureRootContext(): RootContext {
  const holder = globalThis as unknown as Record<string, unknown>
  const existing = holder[ROOT_CONTEXT_KEY]
  if (typeof existing === 'function') return existing as RootContext
  const snapshot = AsyncLocalStorage.snapshot()
  holder[ROOT_CONTEXT_KEY] = snapshot
  return snapshot
}

/** 启动时捕获的干净异步上下文。 */
const rootContext = captureRootContext()

function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`${PREFIX} ${message}`)
  else console.warn(`${PREFIX} ${message}`, detail)
}

/**
 * 给定的 `ui-theme` 设置值是否需要回写固定值。
 *
 * `fontSize` 缺失、非法或不等于 `FORCED.fontSize` 就返回 `true`
 * （`null` / 非对象一律视为需要写）。纯函数，不读全局状态。
 * @param value - `settings.describe()` 里命名空间描述符的 `value`。
 * @returns 是否需要 `settings.update(NS, FORCED, revision)`。
 */
export function needsForcedWrite(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true
  const record = value as Record<string, unknown>
  return record.fontSize !== FORCED.fontSize
}

/** 受控字段在两次读到的值之间是否发生变化（判断外部并发改写还是写入未生效）。 */
function watchedFieldChanged(before: unknown, after: unknown): boolean {
  const a = before !== null && typeof before === 'object' ? before as Record<string, unknown> : undefined
  const b = after !== null && typeof after === 'object' ? after as Record<string, unknown> : undefined
  if (a === undefined || b === undefined) return true
  return a.fontSize !== b.fontSize
}

/** 冲突判定：`SETTINGS_CONFLICT` 错误码，或消息里明确提到 revision / stale / conflict。 */
function isConflict(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const record = error as { code?: unknown; message?: unknown }
  if (record.code === 'SETTINGS_CONFLICT') return true
  return typeof record.message === 'string' && /SETTINGS_CONFLICT|revision|stale|conflict|过期/i.test(record.message)
}

/** 测试接缝：设置描述符的最小形状（真实类型来自 `@deepseek-ai/dsh-settings`）。 */
export interface SettingsDescriptorLike {
  readonly ns: string
  readonly value?: unknown
  readonly revision: number
}

/** 测试接缝：设置服务的最小形状。 */
export interface SettingsLike {
  describe(): ArrayLike<SettingsDescriptorLike>
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}

/** 测试接缝：`ctx.inject(['settings'], scope => ...)` 里 scope 的最小形状。 */
export interface SettingsLockScope {
  readonly settings: SettingsLike
  on(
    event: 'settings/document-updated',
    listener: (ns: string, revision?: number) => void,
  ): (() => unknown) | void
}

/**
 * 在一个已经注入 `settings` 的 scope 上安装字号锁定控制器。
 *
 * 返回卸载函数（`scope.effect` 的清理）：取消定时器、解绑事件、置 disposed，
 * 之后不再写配置，也不恢复旧值。
 * @param scope - 带 `settings` 与事件监听的 scope。
 * @returns 卸载函数。
 */
export function installSettingsLockScope(scope: SettingsLockScope): () => void {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let dirty = false
  /** 正在写 / 验证本次写入：这期间的事件是自触发的，不能重置预算或安排重试。 */
  let writing = false
  /** 本次触发剩余的重试次数（事件触发时重置）。 */
  let retriesLeft = MAX_RETRIES
  /** 本次触发是否已经告警过。 */
  let warned = false
  /**
   * 写入后读到的值仍未生效时，记下那次读到的 revision：同一个 revision 上的事件
   * 不再重复写，直到外部变更把 revision 推进。
   */
  let stalledRevision: number | undefined
  let off: (() => unknown) | void

  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const warnOnce = (message: string, detail?: unknown): void => {
    if (warned) return
    warned = true
    warn(message, detail)
  }

  const findDescriptor = (): SettingsDescriptorLike | undefined => {
    const descriptors = scope.settings.describe()
    for (let i = 0; i < descriptors.length; i++) {
      const descriptor = descriptors[i]
      if (descriptor !== undefined && descriptor.ns === NS) return descriptor
    }
    return undefined
  }

  /** 排一次检查；已有定时器就沿用（去抖合并 / 串行）。 */
  const schedule = (delay: number): void => {
    if (disposed || timer !== undefined) return
    timer = setTimeout(() => {
      // 定时器继承事件回调的 HMR 事务上下文；切回干净上下文再执行 run，
      // 避免 settings.update 嵌套 HMR 事务（run/pass 的 await 链随之保持干净）。
      rootContext(() => {
        timer = undefined
        void run()
      })
    }, delay)
  }

  /** 单次检查 + 必要时回写。失败全部收敛，不向外抛。 */
  const pass = async (): Promise<void> => {
    if (disposed) return
    let descriptor: SettingsDescriptorLike | undefined
    try {
      descriptor = findDescriptor()
    } catch (error) {
      warnOnce('读取设置描述失败，停止回写；等待下一次设置变更事件', error)
      return
    }
    // 描述符暂时不存在：不报错，靠后续 document-updated 重试。
    if (descriptor === undefined) return
    if (!needsForcedWrite(descriptor.value)) {
      stalledRevision = undefined
      return
    }
    if (stalledRevision !== undefined && descriptor.revision === stalledRevision) return
    stalledRevision = undefined
    let after: SettingsDescriptorLike | undefined
    writing = true
    try {
      // update 是合并写：只提交 fontSize，保留 codeFontSize / terminalFontSize / preference 等字段。
      await scope.settings.update(NS, { ...FORCED }, descriptor.revision)
      if (disposed) return
      // 验证写入是否真的落地（先于 finally 关闭事件屏蔽：验证期间也不接收自触发事件）。
      try {
        after = findDescriptor()
      } catch {
        return
      }
    } catch (error) {
      if (disposed) return
      if (isConflict(error)) {
        if (retriesLeft > 0) {
          retriesLeft -= 1
          schedule(RETRY_BACKOFF_MS)
          return
        }
        warnOnce('设置回写 revision 冲突，重试已达上限，停止回写；等待下一次设置变更事件', error)
        return
      }
      warnOnce('设置回写失败，停止回写；等待下一次设置变更事件', error)
      return
    } finally {
      writing = false
    }
    if (disposed) return
    if (after === undefined) return
    if (!needsForcedWrite(after.value)) {
      stalledRevision = undefined
      retriesLeft = MAX_RETRIES
      return
    }
    if (watchedFieldChanged(descriptor.value, after.value)) {
      // 写入期间有其它入口改了设置（例如另一标签页 / 配置重载）：不是自激，
      // 在本次触发的重试预算内按新 revision 退避重试。
      if (retriesLeft > 0) {
        retriesLeft -= 1
        schedule(EVENT_DEBOUNCE_MS)
      } else {
        stalledRevision = after.revision
        warnOnce('设置回写期间反复被其它入口改写，重试已达上限，停止回写；等待下一次设置变更事件')
      }
      return
    }
    // 读到的值仍是写入前那份：写入没有生效（上游拒收 / 归一化 / 读延迟）。
    // 把当前 revision 记为已尝试，避免「写入 → document-updated → 发现不等 → 再写」。
    stalledRevision = after.revision
    warnOnce('设置回写后读到的值仍不是固定值，停止回写；等待下一次设置变更事件')
  }

  /** 串行执行：同一时间只有一个在途检查 / 写；期间来的请求合并成一次补跑。 */
  const run = async (): Promise<void> => {
    if (disposed) return
    if (running) {
      dirty = true
      return
    }
    running = true
    try {
      do {
        dirty = false
        await pass()
      } while (dirty && !disposed)
    } catch (error) {
      // pass 内部已收敛；兜底避免未处理的 rejection。
      warnOnce('设置回写意外失败，停止回写；等待下一次设置变更事件', error)
    } finally {
      running = false
    }
  }

  const onUpdated = (ns: string): void => {
    if (disposed) return
    if (ns !== NS) return
    // 写入 / 验证在途：这是本次 update 自触发的事件，忽略；写入期间的外部并发变更
    // 由写入后的 describe 验证比较字段值来识别并重试。
    if (writing) return
    // 后续 document-updated 重置本次触发的重试预算与告警状态。
    retriesLeft = MAX_RETRIES
    warned = false
    schedule(EVENT_DEBOUNCE_MS)
  }

  off = scope.on('settings/document-updated', onUpdated)

  // 初始检查延迟到当前任务之后，等 Loader 稳定。
  schedule(0)

  return () => {
    if (disposed) return
    disposed = true
    clearTimer()
    dirty = false
    try {
      if (typeof off === 'function') off()
    } catch {
      // 事件已随 scope 卸载：忽略。
    }
    off = undefined
  }
}

/**
 * 宿主入口：在可选注入的 `settings` scope 上安装字号锁定。
 *
 * 没有 `settings` 服务时 `ctx.inject` 不会回调，本插件照常运行（只剩浏览器半部）。
 * @param ctx - 宿主插件上下文。
 */
export function installSettingsLock(ctx: Context): void {
  ctx.inject(['settings'], (scope) => {
    scope.effect(
      () => installSettingsLockScope(scope as unknown as SettingsLockScope),
      'dsh-unified-font-sizes: font size lock',
    )
  })
}
