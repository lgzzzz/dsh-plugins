/**
 * 「流量统计」页签的取数：最近 30 天的每日流量。
 *
 * 与 `/state` 的两秒轮询分开：每日累计变化慢，30 秒刷新一次就够，打开页签时立即取一次。
 * 页面隐藏时跳过轮询，避免后台标签页空转。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, describeError } from './api.ts'
import type { UsageView } from './api.ts'

/** 刷新间隔。 */
const REFRESH_MS = 30_000

/** 页签控制器向外暴露的数据与动作。 */
export interface UsageController {
  /** 最近一次快照；首次取到之前为 `null`。 */
  readonly view: UsageView | null
  /** 最近一次失败的原因。 */
  readonly error: string
  /** 是否还在等第一次响应。 */
  readonly loading: boolean
  /** 立即重新取数。 */
  readonly refresh: () => void
}

/**
 * 组装页签控制器。
 * @returns 快照、错误与刷新动作。
 */
export function useUsage(): UsageController {
  const [view, setView] = useState<UsageView | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const mounted = useRef(true)

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await api<UsageView>('/usage?days=30')
      if (!mounted.current) return
      setView(next)
      setError('')
    } catch (caught) {
      if (mounted.current) setError(describeError(caught))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    const timer = window.setInterval(() => {
      if (!document.hidden) void load()
    }, REFRESH_MS)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
    }
  }, [load])

  return {
    view,
    error,
    loading,
    refresh: () => {
      void load()
    },
  }
}
