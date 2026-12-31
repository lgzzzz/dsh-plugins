/**
 * 主机电源控制：网络唤醒（WoL）与 SSH 关机。
 *
 * - wake：要求目标主机配置了 MAC，否则 WAKE_UNAVAILABLE；发送失败/超时 → WAKE_FAILED。
 * - shutdown：通过注入的 shutdown 执行器跑 SSH 关机命令；是否成功以执行结果为准，
 *   只有确认命令被远端接受才返回 ok；不等待主机离线。
 * - dispose：中止所有在途关机（通过 AbortSignal 让 SSH 子进程被 kill）。
 */

/** 电源操作错误：带 HTTP 状态码与机器可读 code，message 可直接展示。 */
export class PowerError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'PowerError'
    this.status = status
    this.code = code
  }
}

export const POWER_ACTIONS = Object.freeze(['wake', 'shutdown'])

function hostDisplayName(host) {
  return typeof host.name === 'string' && host.name.trim() !== '' ? host.name.trim() : host.id
}

/**
 * 创建电源控制器。
 * @param {object} options
 * @param {Array<{ id: string, name: string, mac?: string | null }>} options.hosts - 已解析配置的主机。
 * @param {{ wake: (mac: string) => Promise<unknown> }} options.wakeSender - WoL 发送器。
 * @param {(host: object, options: { signal: AbortSignal }) => Promise<{ ok: boolean, error?: string }>} options.shutdown - SSH 关机执行器。
 * @param {() => number} [options.now]
 * @param {{ warn?: (message: string) => void } | null} [options.logger]
 */
export function createPowerController(options) {
  const hosts = options.hosts ?? []
  const wakeSender = options.wakeSender
  const shutdown = options.shutdown
  const now = options.now ?? (() => Date.now())
  const logger = options.logger ?? null
  const hostMap = new Map()
  for (const host of hosts) hostMap.set(host.id, host)
  const abortController = new AbortController()
  let disposed = false

  const log = (message, error) => {
    if (!logger || typeof logger.warn !== 'function') return
    try {
      const detail = error === undefined ? '' : '：' + (error instanceof Error ? error.message : String(error))
      logger.warn('[dsh-host-monitor] ' + message + detail)
    } catch {
      // 日志失败不影响电源操作。
    }
  }

  async function wakeHost(host, requestedAt) {
    if (typeof host.mac !== 'string' || host.mac.trim() === '') {
      throw new PowerError(400, 'WAKE_UNAVAILABLE', '该主机未配置 MAC 地址，无法网络唤醒')
    }
    if (!wakeSender || typeof wakeSender.wake !== 'function') {
      throw new PowerError(502, 'WAKE_FAILED', '发送网络唤醒包失败')
    }
    try {
      await wakeSender.wake(host.mac)
    } catch (error) {
      log('唤醒 ' + host.id + ' 失败', error)
      const message = error instanceof Error && error.message === 'WoL 发送超时'
        ? '发送网络唤醒包超时'
        : '发送网络唤醒包失败'
      throw new PowerError(502, 'WAKE_FAILED', message)
    }
    return {
      ok: true,
      hostId: host.id,
      action: 'wake',
      message: '已向 ' + hostDisplayName(host) + ' 发送网络唤醒包',
      requestedAt,
    }
  }

  async function shutdownHost(host, requestedAt) {
    if (typeof shutdown !== 'function') {
      throw new PowerError(502, 'SHUTDOWN_FAILED', 'SSH 关机失败')
    }
    let result
    try {
      result = await shutdown(host, { signal: abortController.signal })
    } catch (error) {
      log('关闭 ' + host.id + ' 失败', error)
      throw new PowerError(502, 'SHUTDOWN_FAILED', 'SSH 关机失败')
    }
    if (!result || result.ok !== true) {
      const reason = result && typeof result.error === 'string' && result.error.trim() !== ''
        ? result.error.trim()
        : 'SSH 关机失败'
      log('关闭 ' + host.id + ' 失败', new Error(reason))
      throw new PowerError(502, 'SHUTDOWN_FAILED', reason)
    }
    return {
      ok: true,
      hostId: host.id,
      action: 'shutdown',
      message: '已向 ' + hostDisplayName(host) + ' 发送关机指令',
      requestedAt,
    }
  }

  /**
   * 执行一次电源操作。
   * @param {string} hostId
   * @param {'wake' | 'shutdown'} action
   * @returns {Promise<{ ok: true, hostId: string, action: string, message: string, requestedAt: number }>}
   */
  async function power(hostId, action) {
    if (disposed) throw new Error('电源控制已停止')
    if (typeof hostId !== 'string' || hostId.trim() === '') {
      throw new PowerError(400, 'INVALID_REQUEST', 'hostId 必须是非空字符串')
    }
    if (!POWER_ACTIONS.includes(action)) {
      throw new PowerError(400, 'INVALID_REQUEST', 'action 只能是 wake 或 shutdown')
    }
    const host = hostMap.get(hostId.trim())
    if (host === undefined) throw new PowerError(404, 'HOST_NOT_FOUND', '未知主机')
    const requestedAt = now()
    if (action === 'wake') return await wakeHost(host, requestedAt)
    return await shutdownHost(host, requestedAt)
  }

  /** 中止在途关机并拒绝后续操作；可重复调用。 */
  function dispose() {
    if (disposed) return
    disposed = true
    try {
      abortController.abort()
    } catch {
      // 忽略同步回调异常。
    }
  }

  return {
    power,
    dispose,
    get disposed() {
      return disposed
    },
    get signal() {
      return abortController.signal
    },
  }
}
