/**
 * 面板的控制器：状态轮询、草稿（未应用改动）与所有写操作。
 *
 * 分工约定：这里只有数据与副作用，不渲染任何元素；`Panel.tsx` 负责把它们摆成界面。
 * 轮询 2 秒一次，页面隐藏时跳过，避免后台标签页空转。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, describeError } from './api.ts'
import type {
  CheckResult, Diagnostic, LatencyResponse, LatencyResult, MessageResult, PanelState, Routing,
  SubscriptionImportResult, WriteResult,
} from './api.ts'
import type { LocaleKey } from './locale.ts'

const POLL_INTERVAL_MS = 2000

/** 在拿到第一份快照前，草稿用的空规则库。 */
const DRAFT_SEED: Routing = { default: 'proxy', rules: [] }

/** 面板控制器向外暴露的数据与动作。 */
export interface ProxyPanelController {
  /** 最近一次 `/state` 快照；首次取到之前为 `null`。 */
  readonly state: PanelState | null
  /** 正在编辑的规则库（可能含未应用改动）。 */
  readonly draft: Routing
  /** 草稿是否偏离了服务端。 */
  readonly dirty: boolean
  /** 是否有写操作在途。 */
  readonly busy: boolean
  /** 最近一次 `/check` 或 `/write` 的诊断。 */
  readonly diagnostics: readonly Diagnostic[]
  /** 最近一次成功动作的消息；内核启停成功后为空（状态条已经说明结果）。 */
  readonly message: string
  /** 最近一次失败的原因。 */
  readonly error: string
  /** 是否正在测节点可用性与延迟；独立于 `busy`，不阻塞内核启停与订阅导入。 */
  readonly latencyTesting: boolean
  /** 最近一轮逐节点测速结果（可能来自 `/state` 缓存）；新一轮测速期间保留旧结果。 */
  readonly latencyResults: readonly LatencyResult[]
  /** 最近一轮测速的测试网址；新一轮测速期间保留旧值直到新结果返回。 */
  readonly latencyUrl: string
  /** 后端对最近一轮测速的说明。 */
  readonly latencyMessage: string
  /** 最近采纳的测速结果时间（毫秒时间戳）；没有结果时为 null。 */
  readonly latencyTestedAt: number | null
  /** 用新草稿替换当前草稿，并标记为有改动。 */
  readonly edit: (next: Routing) => void
  /** 丢弃草稿，回到服务端快照。 */
  readonly reset: () => void
  /** 只校验草稿，不落盘。 */
  readonly check: () => void
  /** 校验并落盘草稿。 */
  readonly apply: () => void
  /** 启动内核。 */
  readonly start: () => void
  /** 停止内核。 */
  readonly stop: () => void
  /** 重启内核。 */
  readonly restart: () => void
  /** 导入一条订阅；成功后以服务端快照重置草稿。 */
  readonly importSubscription: (url: string, name: string) => void
  /** 对所有节点测一轮可用性与延迟；测速期间再次触发会排队，结束后用最新节点重测。 */
  readonly testLatency: () => void
}

/**
 * 组装面板控制器。
 * @param t - 当前语言的翻译函数，用于本地生成的提示文案。
 * @returns 快照、草稿与全部动作。
 */
export function useProxyPanel(t: (key: LocaleKey) => string): ProxyPanelController {
  const [state, setState] = useState<PanelState | null>(null)
  const [draft, setDraft] = useState<Routing>(DRAFT_SEED)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([])
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [latencyTesting, setLatencyTesting] = useState(false)
  const [latencyResults, setLatencyResults] = useState<readonly LatencyResult[]>([])
  const [latencyUrl, setLatencyUrl] = useState('')
  const [latencyMessage, setLatencyMessage] = useState('')
  const [latencyTestedAt, setLatencyTestedAt] = useState<number | null>(null)
  // 轮询闭包只读这个 ref，免得把 dirty 写进 refresh 的依赖里、每次改动都重建定时器。
  const dirtyRef = useRef(false)
  // 节点测速独立于 busy：测速只锁住自己的在途请求与排队标记，不碰写操作按钮。
  const latencyInFlightRef = useRef(false)
  const latencyPendingRef = useRef(false)
  const latencyRequestRef = useRef(0)
  const latencyResultsRef = useRef<readonly LatencyResult[]>([])
  const latencyTestedAtRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // 卸载后让在途响应过期：既不再写状态，也不触发排队的重测。
      latencyRequestRef.current += 1
      latencyInFlightRef.current = false
      latencyPendingRef.current = false
    }
  }, [])

  const applyLatency = useCallback(
    (results: readonly LatencyResult[], url: string, message: string, testedAt: number | null) => {
      latencyResultsRef.current = results
      latencyTestedAtRef.current = testedAt
      setLatencyResults(results)
      setLatencyUrl(url)
      setLatencyMessage(message)
      setLatencyTestedAt(testedAt)
    },
    [],
  )

  const refresh = useCallback(async () => {
    try {
      const next = await api<PanelState>('/state')
      setState(next)
      // 有未应用改动时不覆盖草稿：轮询是背景刷新，不能吞掉用户正在编的内容。
      if (!dirtyRef.current) setDraft({ default: next.routing.default, rules: next.routing.rules })
      // 持久化的延迟缓存：测速进行中保留当前展示，不拿 /state 覆盖；其余时间只在缓存
      // 比本地已用结果新、本地还没有结果，或同版本被后端裁剪时采纳，旧快照不会盖掉新结果。
      const cache = next.latency
      if (cache !== undefined && !latencyInFlightRef.current) {
        const cacheResults = cache.results ?? []
        const cacheTestedAt = cache.testedAt ?? null
        const localResults = latencyResultsRef.current
        const localTestedAt = latencyTestedAtRef.current
        const newer = cacheTestedAt !== null
          && (localTestedAt === null || cacheTestedAt > localTestedAt)
        const pruned = cacheTestedAt !== null
          && cacheTestedAt === localTestedAt
          && cacheResults.length < localResults.length
        const noLocalResults = localResults.length === 0
        if (cacheResults.length > 0 && (newer || pruned || noLocalResults)) {
          applyLatency(cacheResults, cache.url ?? '', '', cacheTestedAt)
        }
      }
      setError('')
    } catch (caught) {
      setError(describeError(caught))
    }
  }, [applyLatency])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, POLL_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [refresh])

  const run = useCallback(
    async (action: () => Promise<string>) => {
      setBusy(true)
      setError('')
      try {
        setMessage(await action())
        await refresh()
      } catch (caught) {
        setError(describeError(caught))
      } finally {
        setBusy(false)
      }
    },
    [refresh],
  )

  const edit = useCallback((next: Routing) => {
    dirtyRef.current = true
    setDirty(true)
    setDraft(next)
  }, [])

  const reset = useCallback(() => {
    if (state === null) return
    dirtyRef.current = false
    setDirty(false)
    setDraft({ default: state.routing.default, rules: state.routing.rules })
    setDiagnostics([])
  }, [state])

  const check = useCallback(() => {
    void run(async () => {
      const result = await api<CheckResult>('/check', { mode: 'replace', routing: draft })
      setDiagnostics(result.diagnostics)
      return result.valid ? t('message.checkOk') : t('message.checkFailed')
    })
  }, [run, draft, t])

  const apply = useCallback(() => {
    void run(async () => {
      const result = await api<WriteResult>('/write', {
        mode: 'replace',
        routing: draft,
        reason: '面板编辑',
      })
      setDiagnostics(result.diagnostics)
      if (result.saved) {
        dirtyRef.current = false
        setDirty(false)
        const next = await api<PanelState>('/state')
        setDraft({ default: next.routing.default, rules: next.routing.rules })
      }
      return result.message
    })
  }, [run, draft])

  const coreAction = useCallback(
    (action: 'start' | 'stop' | 'restart') => {
      void run(async () => {
        const result = await api<MessageResult>('/core', { action })
        // 启停结果状态条上已经写着了（状态点、按钮、lastError），成功的「内核已启动 /
        // 已停止」只是重复播报，不弹横幅；失败的说明（如还没选节点）没有别的出口，保留。
        return result.ok === false ? result.message : ''
      })
    },
    [run],
  )

  const importSubscription = useCallback(
    (url: string, name: string) => {
      void (async () => {
        setBusy(true)
        setError('')
        try {
          const result = await api<SubscriptionImportResult>('/subscription', {
            url,
            ...(name === '' ? {} : { name }),
          })
          setMessage(result.message)
          const succeeded = result.subscription !== undefined
            ? result.subscription !== null
            : (result.added ?? 0) > 0 || (result.updated ?? 0) > 0
          if (!succeeded) return
          // 导入成功会删除旧订阅/节点并让旧规则失效；即使用户有未应用草稿，也必须丢弃它，
          // 否则下一次应用会用旧草稿覆盖后端刚写入的失效状态。
          dirtyRef.current = false
          setDirty(false)
          setDiagnostics([])
          const next = await api<PanelState>('/state')
          setState(next)
          setDraft({ default: next.routing.default, rules: next.routing.rules })
        } catch (caught) {
          setError(describeError(caught))
        } finally {
          setBusy(false)
        }
      })()
    },
    [],
  )

  const testLatency = useCallback(() => {
    if (latencyInFlightRef.current) {
      // 期间节点集合可能变了（例如导入替换订阅）；记下，等本轮结束后用最新节点集合重测。
      latencyPendingRef.current = true
      return
    }
    const start = async (): Promise<void> => {
      const requestId = ++latencyRequestRef.current
      latencyInFlightRef.current = true
      latencyPendingRef.current = false
      setLatencyTesting(true)
      // 开始新一轮不清空旧结果与网址：先用缓存或上一轮结果排序展示，成功后再整体替换。
      try {
        const result = await api<LatencyResponse>('/latency', {})
        if (!mountedRef.current || requestId !== latencyRequestRef.current) return
        if (latencyPendingRef.current) return
        applyLatency(
          result.results ?? [],
          result.url ?? '',
          result.message ?? '',
          result.testedAt ?? null,
        )
      } catch (caught) {
        if (!mountedRef.current || requestId !== latencyRequestRef.current) return
        if (latencyPendingRef.current) return
        setError(describeError(caught))
      } finally {
        if (!mountedRef.current || requestId !== latencyRequestRef.current) return
        latencyInFlightRef.current = false
        if (latencyPendingRef.current) {
          latencyPendingRef.current = false
          void start()
        } else {
          setLatencyTesting(false)
        }
      }
    }
    void start()
  }, [applyLatency])

  return {
    state,
    draft,
    dirty,
    busy,
    diagnostics,
    message,
    error,
    latencyTesting,
    latencyResults,
    latencyUrl,
    latencyMessage,
    latencyTestedAt,
    edit,
    reset,
    check,
    apply,
    start: () => {
      coreAction('start')
    },
    stop: () => {
      coreAction('stop')
    },
    restart: () => {
      coreAction('restart')
    },
    importSubscription,
    testLatency,
  }
}
