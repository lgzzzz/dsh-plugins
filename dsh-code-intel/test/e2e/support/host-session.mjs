/**
 * Host 级端到端测试的辅助：收集 Host 发给 ClientSession 的消息并做带超时的等待。
 */
import { waitFor } from './lsp-stdio-client.mjs'

/**
 * 构造一个只记录消息的假 ClientSession。
 * @param {number} id - 会话 id
 */
export function createTestSession(id = 1) {
  const messages = []
  let open = true
  const session = {
    id,
    messages,
    send(message) {
      if (!open) return
      messages.push(message)
    },
    isOpen() {
      return open
    },
    close() {
      open = false
    },
    /** 最近一条指定地址的 serverStatus。 */
    latestStatus(address) {
      const statuses = messages.filter(message => message.type === 'serverStatus' && message.address === address)
      return statuses[statuses.length - 1]
    },
    /** 最近一条指定地址的 diagnostics。 */
    latestDiagnostics(address) {
      const list = messages.filter(message => message.type === 'diagnostics' && message.address === address)
      return list[list.length - 1]
    },
    /** 指定地址的全部消息。 */
    messagesFor(address) {
      return messages.filter(message => message.address === address)
    },
    /**
     * 等待某个文档/错误先到达，并返回 document 消息。
     * 如果期间收到 fileError 或服务启动失败，会立即带错误码与消息失败。
     */
    async waitForDocument(address, timeoutMs = 60000) {
      try {
        const result = await waitFor(() => {
          const error = [...messages].reverse().find(message => message.type === 'fileError' && message.address === address)
          if (error !== undefined) {
            return { ok: false, error }
          }
          const document = messages.find(message => message.type === 'document' && message.address === address)
          if (document !== undefined) return { ok: true, document }
          return undefined
        }, { timeoutMs, intervalMs: 25, label: `document ${address}` })
        if (!result.ok) {
          throw new Error(`open failed: ${result.error.error.code}: ${result.error.error.message}`)
        }
        return result.document
      } catch (error) {
        const status = session.latestStatus(address)
        error.message += `; latestStatus=${JSON.stringify(status?.status ?? null)}`
        throw error
      }
    },
    /**
     * 等待服务进入 ready；若进入 failed 或收到 fileError 立即失败。
     * @returns {Promise<object>} ready 的 ServerStatus
     */
    async waitForReady(address, timeoutMs = 60000) {
      try {
        const result = await waitFor(() => {
          const status = session.latestStatus(address)
          if (status?.status?.state === 'ready') return { ok: true, status: status.status }
          if (status?.status?.state === 'failed') {
            return { ok: false, reason: `serverStatus failed: ${status.status.error?.code ?? '?'}: ${status.status.error?.message ?? '?'}` }
          }
          const error = [...messages].reverse().find(message => message.type === 'fileError' && message.address === address)
          if (error !== undefined) return { ok: false, reason: `fileError: ${error.error.code}: ${error.error.message}` }
          return undefined
        }, { timeoutMs, intervalMs: 25, label: `server ready ${address}` })
        if (!result.ok) throw new Error(result.reason)
        return result.status
      } catch (error) {
        const status = session.latestStatus(address)
        error.message += `; latestStatus=${JSON.stringify(status?.status ?? null)}`
        error.message += `; recent=${JSON.stringify(messages.slice(-6))}`
        throw error
      }
    },
    /**
     * 等待诊断满足条件；超时时附带最后一份诊断原文。
     * @param address - 文件地址
     * @param predicate - 参数是诊断数组
     */
    async waitForDiagnostics(address, predicate, timeoutMs = 45000, label = 'diagnostics') {
      try {
        const message = await waitFor(() => {
          const status = session.latestStatus(address)
          if (status?.status?.state === 'failed') {
            throw new Error(`server failed while waiting for ${label}: `
              + `${status.status.error?.code ?? '?'}: ${status.status.error?.message ?? '?'}`)
          }
          const latest = session.latestDiagnostics(address)
          if (latest !== undefined && predicate(latest.diagnostics)) return latest
          return undefined
        }, { timeoutMs, intervalMs: 50, label })
        return message.diagnostics
      } catch (error) {
        const latest = session.latestDiagnostics(address)
        const status = session.latestStatus(address)
        error.message += `; lastDiagnostics=${JSON.stringify(latest?.diagnostics ?? null)}`
        error.message += `; latestStatus=${JSON.stringify(status?.status ?? null)}`
        throw error
      }
    },
    /**
     * 等待某文档变更消息（指定文本）到达，并返回该消息。
     */
    async waitForDocumentChanged(address, predicate, timeoutMs = 45000) {
      return waitFor(() => messages.find(message => message.type === 'documentChanged'
        && message.address === address && predicate(message)), {
        timeoutMs,
        intervalMs: 50,
        label: `documentChanged ${address}`,
      })
    },
    /**
     * 等待地址出现在某类消息中（例如 fileGone）。
     */
    async waitForMessage(predicate, timeoutMs = 45000, label = 'message') {
      return waitFor(() => messages.find(predicate), { timeoutMs, intervalMs: 50, label })
    },
  }
  return session
}

/** 递归收集 OutlineSymbol 的名称。 */
export function outlineNames(symbols, out = []) {
  for (const symbol of symbols ?? []) {
    out.push(symbol.name)
    if (Array.isArray(symbol.children)) outlineNames(symbol.children, out)
  }
  return out
}
