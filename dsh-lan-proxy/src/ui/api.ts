/** 面板使用的 `/reverse-proxy-api` 线格式与请求封装。 */

/** 与宿主 `ProxyStatus` 对应的快照。 */
export interface ProxyStatus {
  phase: 'stopped' | 'starting' | 'running' | 'error'
  transport: {
    listen: 'http' | 'https'
    target: 'http' | 'https'
    verify: 'ca' | 'fingerprint' | 'insecure'
  }
  listen: {
    host: string
    port: number
    authority: string
    origin: string
    /** 监听所用的证书路径；明文监听为 null。 */
    certFile: string | null
  }
  target: { host: string; port: number; authority: string; origin: string }
  addresses: string[]
  startedAt: number | null
  lastRequestAt: number | null
  counters: {
    requests: number
    activeRequests: number
    upgrades: number
    activeUpgrades: number
  }
  lastError: string | null
}

/** 把响应体里的 `error` 读成一句话；没有就退回状态码。 */
async function describeFailure(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()
    if (typeof body === 'object' && body !== null && 'error' in body) {
      const error = (body as { error?: unknown }).error
      if (typeof error === 'string' && error !== '') return error
    }
  } catch {
    // 不是 JSON（例如 DSH 的登录页）：退回状态码。
  }
  return `${response.status} ${response.statusText}`
}

/**
 * 带超时的同源请求。插件重启会让旧路由短暂消失，可能把请求挂在半途；
 * 超时后让轮询继续，而不是让面板一直停在「保存中」。
 */
async function fetchApi(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => {
    controller.abort()
  }, timeoutMs)
  try {
    return await fetch(path, { ...init, signal: controller.signal })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('request timed out')
    throw error
  } finally {
    globalThis.clearTimeout(timer)
  }
}

/** 读取一份状态快照。 */
async function readStatus(): Promise<ProxyStatus> {
  const response = await fetchApi('/reverse-proxy-api/state', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  }, 5000)
  if (!response.ok) throw new Error(await describeFailure(response))
  return await response.json() as ProxyStatus
}

/** 取当前状态。 */
export function requestStatus(): Promise<ProxyStatus> {
  return readStatus()
}

/** 重启监听并返回新状态；监听失败时宿主仍返回 200，失败原因在 `lastError`。 */
export async function restartProxy(): Promise<ProxyStatus> {
  const response = await fetchApi('/reverse-proxy-api/restart', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  }, 15_000)
  if (!response.ok) throw new Error(await describeFailure(response))
  return await response.json() as ProxyStatus
}

/** 停止监听并返回新状态；已停止时再停一次也是 200。 */
export async function stopProxy(): Promise<ProxyStatus> {
  const response = await fetchApi('/reverse-proxy-api/stop', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  }, 15_000)
  if (!response.ok) throw new Error(await describeFailure(response))
  return await response.json() as ProxyStatus
}

/** 面板「设置」提交的字段；`null` 表示跟随 DSH。 */
export interface SettingsInput {
  listenPort: number
  targetPort: number
  /** 监听是否走 HTTPS；`null` 跟随 DSH。 */
  listenTls: boolean | null
  listenCertFile: string | null
  listenKeyFile: string | null
  targetVerify: 'ca' | 'fingerprint' | 'insecure' | null
  caFile: string | null
  fingerprintSha256: string | null
}

/**
 * 把设置写回插件配置。宿主会重启插件；成功后用状态轮询读取新端口与协议，
 * 不需要也不应该把返回值当成本次监听的结果。
 */
export async function saveSettings(input: SettingsInput): Promise<void> {
  const response = await fetchApi('/reverse-proxy-api/config', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify(input),
  }, 15_000)
  if (!response.ok) throw new Error(await describeFailure(response))
  await response.body?.cancel()
}
