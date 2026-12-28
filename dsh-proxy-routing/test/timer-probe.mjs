/**
 * 测试用定时器探针：记录 `setTimeout` 的 delay / cleared / fired，用来断言临时规则
 * 到期定时器在替换导入、移除订阅与启动归一化时被取消。只统计，不改变调度语义。
 */

/**
 * 安装探针。
 * @returns `{ records, timersBetween, restore }`；测试结束务必调用 `restore()`。
 */
export function installTimerProbe() {
  const records = []
  const byHandle = new WeakMap()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout

  globalThis.setTimeout = function patchedSetTimeout(callback, delay, ...args) {
    let record
    const handle = realSetTimeout(() => {
      record.fired = true
      callback(...args)
    }, delay)
    record = {
      handle,
      delay: Number.isFinite(Number(delay)) ? Number(delay) : 0,
      cleared: false,
      fired: false,
      unrefed: false,
    }
    byHandle.set(handle, record)
    if (typeof handle.unref === 'function') {
      const originalUnref = handle.unref
      handle.unref = () => {
        record.unrefed = true
        return originalUnref.call(handle)
      }
    }
    records.push(record)
    return handle
  }

  globalThis.clearTimeout = function patchedClearTimeout(handle) {
    const record = byHandle.get(handle)
    if (record !== undefined) record.cleared = true
    return realClearTimeout(handle)
  }

  return {
    records,
    /** 从 `index` 之后创建、delay 落在 [minDelay, maxDelay] 的定时器。 */
    timersBetween(index, minDelay, maxDelay) {
      return records.slice(index).filter((record) => record.delay >= minDelay && record.delay <= maxDelay)
    },
    restore() {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}
