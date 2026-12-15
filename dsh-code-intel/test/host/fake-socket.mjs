/**
 * 测试用的 WebSocket / WebSocketServer 替身；不启动任何 HTTP 服务器。
 */
import { EventEmitter } from 'node:events'

export class FakeSocket extends EventEmitter {
  constructor(options = {}) {
    super()
    this.readyState = 1
    this.bufferedAmount = 0
    this.sent = []
    this.messages = []
    this.closeCalls = []
    this.terminateCalls = 0
    this.pingCalls = 0
    this.autoClose = options.autoClose ?? true
    this.closeEmitted = false
  }

  send(data, callback) {
    if (this.readyState !== 1) {
      callback?.(new Error('socket closed'))
      return
    }
    this.sent.push(data)
    try { this.messages.push(JSON.parse(data)) } catch { /* 非 JSON 也记录原文 */ }
    // 真实 ws 成功发送时以 null 调用回调；保持同形以覆盖回调内的空值处理。
    callback?.(null)
  }

  close(code, reason) {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
    if (this.autoClose && !this.closeEmitted) {
      this.closeEmitted = true
      queueMicrotask(() => { this.emit('close', code, reason) })
    }
  }

  terminate() {
    this.terminateCalls += 1
    this.readyState = 3
    if (!this.closeEmitted) {
      this.closeEmitted = true
      queueMicrotask(() => { this.emit('close', 1006, Buffer.alloc(0)) })
    }
  }

  ping() {
    this.pingCalls += 1
  }

  receive(message, isBinary = false) {
    const data = typeof message === 'string' ? Buffer.from(message, 'utf8') : message
    this.emit('message', data, isBinary)
  }

  receiveObject(object) {
    this.receive(JSON.stringify(object))
  }

  /** 模拟服务端 pong。 */
  pong() {
    this.emit('pong')
  }

  messagesAfter(index) {
    return this.messages.slice(index)
  }
}

export function createFakeWss(options = {}) {
  const socket = options.socket ?? new FakeSocket()
  return {
    socket,
    handleCalls: 0,
    closeCalls: 0,
    failWith: options.failWith,
    handleUpgrade(req, rawSocket, head, callback) {
      this.handleCalls += 1
      if (this.failWith !== undefined) throw this.failWith
      callback(socket)
    },
    close() {
      this.closeCalls += 1
    },
  }
}

export function createFakeRawSocket() {
  const socket = {
    destroyed: false,
    ended: [],
    destroyCalls: 0,
    end(data) {
      socket.ended.push(String(data ?? ''))
      socket.destroyed = true
    },
    destroy() {
      socket.destroyCalls += 1
      socket.destroyed = true
    },
    on() { return socket },
    once() { return socket },
  }
  return socket
}
