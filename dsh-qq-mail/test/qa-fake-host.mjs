/**
 * QA 独立验收用的宿主替身。与各实现方自己的测试替身分开，避免「用自己的假宿主验证
 * 自己的实现」：这里只按 DSH 公开契约（tools / skills / webServer / agents / 事件）
 * 建模，验收真实插件模块的行为。
 *
 * 提供：
 * - createFakeHost()：替身 Context，记录工具注册、include 的按 Agent 注册表、技能、
 *   HTTP 路由与事件监听；`visible(agent)` 表示该 Agent 当前真正能看到的受控工具。
 * - fakeAgent()：带 session.id / requestHeader() 的替身 Agent。
 * - startApiServer(routes)：把注册的路由挂到真实 node:http 服务上，按 webserver 的
 *   exact → 最长 prefix 规则派发；请求头 `x-qa-peer` 控制传给 handler 的 peer：
 *   省略 = owner，`viewer` = 非 owner，`none` = 无 peer（undefined）。
 * - readJsonRequest / request 等小工具。
 */

import { createServer } from 'node:http'

/** 造一个替身 Agent；`tools` 给定时模拟 resume/fork 的请求头工具声明。 */
export function fakeAgent(options = {}) {
  const id = options.id ?? `sess-${Math.random().toString(36).slice(2)}`
  const session = {
    id,
    requestHeader: () => {
      if (options.tools === undefined) return undefined
      return {
        config: {},
        tools: options.tools.map((name) => ({ name, description: '', parameters: {} })),
      }
    },
  }
  return { id, session }
}

/**
 * 建一套替身宿主 Context。
 */
export function createFakeHost(options = {}) {
  const routes = []
  const skills = []
  const listeners = new Map()
  const disposers = []
  /** 通过 `ctx.tools.register()` 直接注册的工具：门控插件不应把 email_* 放在这里。 */
  const directTools = []
  /** 通过 `ctx.tools.include()` 挂入的注册表。 */
  const included = []
  /** 仅按名字记录的顶层注册（供静态/动态旁路检查）。 */
  const toolRegistrations = []
  const agents = new Map()
  agents.list = () => [...agents.values()]
  const services = new Map()
  const logs = []

  const ctx = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name)?.delete(listener)
    },
    get(name) {
      if (name === 'agents') return agents
      return services.get(name)
    },
    tools: {
      register(definition) {
        directTools.push(definition)
        toolRegistrations.push(definition.name)
        return () => {
          const index = directTools.indexOf(definition)
          if (index !== -1) directTools.splice(index, 1)
        }
      },
      include(registry) {
        included.push(registry)
        return () => {
          const index = included.indexOf(registry)
          if (index !== -1) included.splice(index, 1)
        }
      },
    },
    skills: {
      register(skill) {
        skills.push(skill)
        return () => {
          const index = skills.indexOf(skill)
          if (index !== -1) skills.splice(index, 1)
        }
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index !== -1) routes.splice(index, 1)
        }
      },
    },
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
      debug: (...args) => logs.push(['debug', ...args]),
    },
    ...options.ctx,
  }

  /** 某个 Agent 当前可见的受控工具名集合（真实宿主里按 Agent 收窄后的结果）。 */
  const visible = (agent) =>
    new Set(included.flatMap((registry) => registry.getAll(agent).map((definition) => definition.name)))

  /** 全部已注册（含被门控的）工具定义：从 include 的注册表与顶层注册里收集。 */
  const allToolDefinitions = () => [
    ...included.flatMap((registry) => registry.getAll().map((definition) => definition)),
    ...directTools,
  ]

  /** 同步触发一个事件；监听器抛错时原样冒出（cordis 行为）。 */
  const emit = (name, ...args) => {
    for (const listener of listeners.get(name) ?? []) listener(...args)
  }

  return {
    ctx,
    routes,
    skills,
    listeners,
    disposers,
    directTools,
    toolRegistrations,
    included,
    agents,
    services,
    logs,
    visible,
    allToolDefinitions,
    emit,
    dispose() {
      while (disposers.length > 0) disposers.pop()()
    },
  }
}

/**
 * 把路由注册表挂到真实 `node:http` 服务上，模拟 webserver 的匹配与 peer 注入。
 * @param routes - `{ kind, path, handler }` 的数组（插件注册进去的那个数组，实时读取）。
 * @param options - `host` / `port` 默认 127.0.0.1:0。
 */
export async function startApiServer(routes, options = {}) {
  const server = createServer((req, res) => {
    let pathname
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname
    } catch {
      res.statusCode = 400
      res.end('bad request target')
      return
    }
    let matched
    const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname)
    if (exact !== undefined) matched = exact
    else {
      let best
      for (const route of routes) {
        if (route.kind !== 'prefix') continue
        if (pathname !== route.path && !pathname.startsWith(`${route.path}/`)) continue
        if (best === undefined || route.path.length > best.path.length) best = route
      }
      matched = best
    }
    if (matched === undefined) {
      res.statusCode = 404
      res.end('no route')
      return
    }
    const peerHeader = req.headers['x-qa-peer']
    let peer
    if (peerHeader === 'none') peer = undefined
    else if (peerHeader === 'viewer') peer = { principal: { kind: 'viewer' } }
    else if (peerHeader === 'owner' || peerHeader === undefined) peer = { principal: { kind: 'owner' } }
    else peer = { principal: { kind: String(peerHeader) } }
    Promise.resolve(matched.handler(req, res, peer)).catch(() => {
      if (!res.headersSent) res.statusCode = 500
      if (!res.writableEnded) res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}

/**
 * 发一个请求；返回 `{ status, headers, text, json }`。
 * @param options - `method` / `body`（对象自动 JSON 序列化，Buffer/string 原样）/ `headers` / `peer`
 */
export async function request(base, path, options = {}) {
  const headers = { ...(options.headers ?? {}) }
  if (options.peer !== undefined) headers['x-qa-peer'] = options.peer
  let body = options.body
  if (body !== undefined && !(typeof body === 'string') && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    body = JSON.stringify(body)
    headers['content-type'] ??= 'application/json'
  }
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: 'manual',
  })
  const text = await response.text()
  let json
  try {
    json = text === '' ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}
