/**
 * Wake-on-LAN：构造标准 magic packet 并通过 Node dgram(udp4) 广播发送。
 *
 * magic packet = 6 字节 0xFF + 16 次重复目标 MAC（6 字节），共 102 字节。
 * 每次发送创建一个新 socket，设置 SO_BROADCAST 后发往 broadcastAddress:wolPort，
 * 完成后立即关闭；带超时与错误处理，不把底层异常原文暴露给调用方。
 */

import dgram from 'node:dgram'
import { normalizeMac } from './mac.js'

/** 默认发送超时（毫秒）。 */
export const DEFAULT_WOL_TIMEOUT_MS = 3000
/** magic packet 固定长度：6 + 16 * 6 = 102 字节。 */
export const MAGIC_PACKET_LENGTH = 102

/**
 * 构造 magic packet。
 * @param {string} mac - 目标 MAC（任意受支持格式）。
 * @returns {Buffer} 102 字节。
 */
export function buildMagicPacket(mac) {
  const normalized = normalizeMac(mac)
  if (normalized === null) throw new TypeError('MAC 地址无效')
  const bytes = normalized.split(':').map(part => Number.parseInt(part, 16))
  const packet = Buffer.alloc(MAGIC_PACKET_LENGTH, 0xff)
  for (let repeat = 0; repeat < 16; repeat += 1) {
    for (let index = 0; index < 6; index += 1) {
      packet[6 + repeat * 6 + index] = bytes[index]
    }
  }
  return packet
}

/**
 * 创建 WoL 发送器。
 * @param {object} [options]
 * @param {string} [options.broadcastAddress] - 广播地址，默认 192.168.2.255。
 * @param {number} [options.wolPort] - UDP 端口，默认 9。
 * @param {number} [options.timeoutMs] - 发送超时，默认 3000。
 * @param {(type: string) => import('node:dgram').Socket} [options.createSocket] - 测试注入。
 */
export function createWakeSender(options = {}) {
  const broadcastAddress = typeof options.broadcastAddress === 'string' && options.broadcastAddress.trim() !== ''
    ? options.broadcastAddress.trim()
    : '192.168.2.255'
  const wolPort = Number.isInteger(options.wolPort) ? options.wolPort : 9
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_WOL_TIMEOUT_MS
  const createSocket = typeof options.createSocket === 'function'
    ? options.createSocket
    : () => dgram.createSocket('udp4')

  /**
   * 发送唤醒包。
   * @param {string} mac
   * @returns {Promise<{ bytes: number, address: string, port: number }>}
   */
  function wake(mac) {
    let packet
    try {
      packet = buildMagicPacket(mac)
    } catch {
      return Promise.reject(new Error('WoL 发送失败'))
    }
    return new Promise((resolve, reject) => {
      let socket = null
      let settled = false
      let timer = null

      const finish = (error, result) => {
        if (settled) return
        settled = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (socket !== null) {
          try {
            if (typeof socket.close === 'function') socket.close()
          } catch {
            // socket 可能已关闭或未绑定。
          }
        }
        if (error) reject(error)
        else resolve(result)
      }

      try {
        socket = createSocket('udp4')
      } catch {
        reject(new Error('WoL 发送失败'))
        return
      }
      if (socket === null || typeof socket !== 'object' || typeof socket.on !== 'function') {
        reject(new Error('WoL 发送失败'))
        return
      }

      timer = setTimeout(() => finish(new Error('WoL 发送超时')), timeoutMs)
      socket.on('error', () => finish(new Error('WoL 发送失败')))

      const sendPacket = () => {
        if (settled) return
        try {
          if (typeof socket.setBroadcast === 'function') socket.setBroadcast(true)
          socket.send(packet, 0, packet.length, wolPort, broadcastAddress, (error, bytes) => {
            if (error) finish(new Error('WoL 发送失败'))
            else finish(null, { bytes, address: broadcastAddress, port: wolPort })
          })
        } catch {
          finish(new Error('WoL 发送失败'))
        }
      }

      if (typeof socket.bind === 'function') {
        try {
          socket.bind(0, sendPacket)
        } catch {
          finish(new Error('WoL 发送失败'))
        }
      } else {
        sendPacket()
      }
    })
  }

  return { wake, broadcastAddress, wolPort, timeoutMs }
}
