/**
 * 宿主内存里的 sudo 密码短期缓存。
 *
 * 成功通过 sudo 认证后，密码按「执行目标 + 用户」缓存一段时间；命中时工具可以跳过卡片
 * 直接以 `sudo -S` 执行。缓存只存在本进程内存里，不写日志、会话、HTTP 或磁盘；
 * 过期、删除、插件卸载或 `ttlMs <= 0` 时立即不可用，过期定时器不单独拖住进程退出。
 */

/** 缓存构造选项。 */
export interface PasswordCacheOptions {
  /** 缓存时长（毫秒）；`<= 0` 或非法值表示关闭缓存。 */
  readonly ttlMs: number
  /** 当前时刻（测试可注入）。 */
  readonly now?: () => number
}

/** sudo 密码缓存接口。 */
export interface PasswordCache {
  /** 归一化后的缓存时长（毫秒）；0 表示关闭。 */
  readonly ttlMs: number
  /** 写入 / 覆盖密码并重置过期时间；关闭或已销毁时为空操作。 */
  set(key: string, password: string): void
  /** 读取未过期的密码；过期、不存在、关闭或已销毁时返回 undefined。 */
  get(key: string): string | undefined
  /** 删除单条缓存并取消其过期定时器。 */
  delete(key: string): void
  /** 清空全部缓存并取消所有定时器。 */
  clear(): void
  /** 清空缓存、取消定时器并停止继续写入；可重复调用。 */
  dispose(): void
}

/** 缓存键：执行目标（本地传 undefined，远程传 handle）+ 用户。 */
export function passwordCacheKey(targetId: string | undefined, user: string): string {
  return JSON.stringify([targetId ?? null, user])
}

interface Entry {
  readonly password: string
  readonly expiresAt: number
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * 创建密码缓存。
 * @param options - 缓存时长与可注入时钟。
 * @returns 密码缓存。
 */
export function createPasswordCache(options: PasswordCacheOptions): PasswordCache {
  const requested = options.ttlMs
  const ttlMs = Number.isFinite(requested) && requested > 0 ? requested : 0
  const now = options.now ?? Date.now
  const entries = new Map<string, Entry>()
  let disposed = false

  const clearTimer = (entry: Entry): void => {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  const arm = (key: string, entry: Entry): void => {
    const delay = Math.max(0, entry.expiresAt - now())
    const timer = setTimeout(() => {
      if (entries.get(key) !== entry) return
      entry.timer = undefined
      if (now() >= entry.expiresAt) {
        entries.delete(key)
        return
      }
      arm(key, entry)
    }, delay)
    // 过期定时器不应单独拖住进程退出；真正的可信判断在 get() 里按注入时钟完成。
    timer.unref?.()
    entry.timer = timer
  }

  const drop = (key: string, entry: Entry): void => {
    clearTimer(entry)
    if (entries.get(key) === entry) entries.delete(key)
  }

  const set = (key: string, password: string): void => {
    if (disposed || ttlMs === 0) return
    const previous = entries.get(key)
    if (previous !== undefined) clearTimer(previous)
    const entry: Entry = { password, expiresAt: now() + ttlMs, timer: undefined }
    entries.set(key, entry)
    arm(key, entry)
  }

  const get = (key: string): string | undefined => {
    if (disposed) return undefined
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    if (now() >= entry.expiresAt) {
      drop(key, entry)
      return undefined
    }
    return entry.password
  }

  const del = (key: string): void => {
    const entry = entries.get(key)
    if (entry !== undefined) drop(key, entry)
  }

  const clear = (): void => {
    for (const entry of entries.values()) clearTimer(entry)
    entries.clear()
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clear()
  }

  return { ttlMs, set, get, delete: del, clear, dispose }
}
