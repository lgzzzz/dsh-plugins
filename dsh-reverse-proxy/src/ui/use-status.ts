/**
 * 面板控制器：轮询状态、手动刷新与启停动作。
 * 页面隐藏时跳过轮询；重新可见时立刻补一次。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { requestStatus, restartProxy, stopProxy, type ProxyStatus } from './api.ts'

/** 轮询间隔。 */
const POLL_INTERVAL_MS = 2000

/** 把未知异常折成一句话。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 面板需要的状态与动作。 */
export interface ProxyStatusController {
  readonly status: ProxyStatus | null
  readonly error: string
  readonly busy: boolean
  readonly refresh: () => Promise<void>
  readonly restart: () => Promise<void>
  readonly stop: () => Promise<void>
}

/**
 * 组装状态控制器。
 * @returns 最近快照、错误、忙碌标记与两个动作。
 */
export function useProxyStatus(): ProxyStatusController {
  const [status, setStatus] = useState<ProxyStatus | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const queued = useRef(false)

  const refresh = useCallback(async () => {
    // 插件重启时旧路由可能把请求挂在半途；同一时间只留一个状态请求，
    // 但期间到来的刷新请求要记下来，等旧请求超时结束后补跑一次。
    if (inFlight.current) {
      queued.current = true
      return
    }
    do {
      queued.current = false
      inFlight.current = true
      try {
        setStatus(await requestStatus())
        setError('')
      } catch (caught) {
        setError(messageOf(caught))
      } finally {
        inFlight.current = false
      }
    } while (queued.current)
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, POLL_INTERVAL_MS)
    const onVisibility = (): void => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refresh])

  const restart = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      setStatus(await restartProxy())
    } catch (caught) {
      setError(messageOf(caught))
      // 重启请求本身失败（不是监听失败）时，补一次状态，尽量显示当前阶段。
      void refresh()
    } finally {
      setBusy(false)
    }
  }, [refresh])

  const stop = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      setStatus(await stopProxy())
    } catch (caught) {
      setError(messageOf(caught))
      // 停止请求失败时补一次状态，避免面板停在旧阶段。
      void refresh()
    } finally {
      setBusy(false)
    }
  }, [refresh])

  return { status, error, busy, refresh, restart, stop }
}
