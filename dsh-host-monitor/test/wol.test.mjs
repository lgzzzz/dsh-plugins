import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { normalizeMac } from '../src/host/mac.js'
import { buildMagicPacket, createWakeSender, MAGIC_PACKET_LENGTH } from '../src/host/wol.js'

const TARGET_MAC = '0C:47:A9:61:03:04'

test('normalizeMac：接受常见格式并统一为大写冒号格式', () => {
  for (const input of [
    '0C:47:A9:61:03:04',
    '0c:47:a9:61:03:04',
    '0c-47-a9-61-03-04',
    '0C-47-A9-61-03-04',
    '0c47.a961.0304',
    '0c47a9610304',
    '0C47A9610304',
    '  0c:47:a9:61:03:04  ',
  ]) {
    assert.equal(normalizeMac(input), TARGET_MAC, input)
  }
  assert.equal(normalizeMac('aabbccddeeff'), 'AA:BB:CC:DD:EE:FF')
})

test('normalizeMac：非法输入返回 null', () => {
  for (const input of [
    undefined, null, 123, {}, [],
    '', '   ',
    '0c:47:a9:61:03',          // 少一组
    '0c:47:a9:61:03:04:05',    // 多一组
    '0c:47:a9:61:03:0g',       // 非十六进制
    '0c-47:a9:61:03:04',       // 混合分隔符
    '0c:47:a961:0304',         // 分组错误
    '0c47.a961.030',           // 点分长度错误
    '0c 47 a9 61 03 04',       // 空格分隔
    '0c47a9610304ff',          // 过长
  ]) {
    assert.equal(normalizeMac(input), null, String(input))
  }
})

test('buildMagicPacket：6×0xFF + 16 次重复 MAC，共 102 字节', () => {
  const packet = buildMagicPacket(TARGET_MAC)
  assert.equal(packet.length, MAGIC_PACKET_LENGTH)
  assert.equal(packet.length, 102)
  for (let index = 0; index < 6; index += 1) assert.equal(packet[index], 0xff)
  const macBytes = [0x0c, 0x47, 0xa9, 0x61, 0x03, 0x04]
  for (let repeat = 0; repeat < 16; repeat += 1) {
    for (let index = 0; index < 6; index += 1) {
      assert.equal(packet[6 + repeat * 6 + index], macBytes[index], 'repeat=' + repeat + ' byte=' + index)
    }
  }
  assert.deepEqual(buildMagicPacket('0c-47-a9-61-03-04'), packet)
  assert.deepEqual(buildMagicPacket('0c47a9610304'), packet)
  assert.throws(() => buildMagicPacket('bad'), TypeError)
})

test('WoL 真实 dgram 发送路径：通过本机回环 UDP 监听收到完整 magic packet', async (t) => {
  const listener = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.bind(0, '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })
  t.after(() => {
    try {
      listener.close()
    } catch {
      // 已关闭。
    }
  })
  const port = listener.address().port
  const received = new Promise((resolve, reject) => {
    listener.once('message', (message, rinfo) => resolve({ message, rinfo }))
    listener.once('error', reject)
  })
  const sender = createWakeSender({ broadcastAddress: '127.0.0.1', wolPort: port, timeoutMs: 1500 })
  assert.equal(sender.broadcastAddress, '127.0.0.1')
  assert.equal(sender.wolPort, port)
  const sent = await sender.wake(TARGET_MAC)
  assert.equal(sent.bytes, 102)
  assert.equal(sent.address, '127.0.0.1')
  assert.equal(sent.port, port)
  const { message, rinfo } = await received
  assert.equal(message.length, 102)
  assert.deepEqual(message, buildMagicPacket(TARGET_MAC))
  assert.equal(rinfo.address, '127.0.0.1')
})

test('createWakeSender 默认配置：192.168.2.255 / 端口 9 / 超时 3000ms', () => {
  const sender = createWakeSender()
  assert.equal(sender.broadcastAddress, '192.168.2.255')
  assert.equal(sender.wolPort, 9)
  assert.equal(sender.timeoutMs, 3000)
})

test('每次发送创建新 socket 并在完成后关闭', async () => {
  let created = 0
  const sockets = []
  class FakeSocket extends EventEmitter {
    constructor() {
      super()
      this.closed = 0
      this.broadcast = false
      this.sent = []
      sockets.push(this)
    }
    bind(port, callback) {
      this.boundPort = port
      callback()
    }
    setBroadcast(value) {
      this.broadcast = value
    }
    send(message, offset, length, port, address, callback) {
      this.sent.push({ message, offset, length, port, address })
      callback(null, length)
    }
    close() {
      this.closed += 1
    }
  }
  const sender = createWakeSender({
    broadcastAddress: '192.168.2.255',
    wolPort: 9,
    timeoutMs: 500,
    createSocket: (type) => {
      created += 1
      assert.equal(type, 'udp4')
      return new FakeSocket()
    },
  })
  const first = await sender.wake(TARGET_MAC)
  const second = await sender.wake(TARGET_MAC)
  assert.equal(created, 2)
  assert.equal(first.bytes, 102)
  assert.equal(second.bytes, 102)
  assert.equal(sockets.length, 2)
  for (const socket of sockets) {
    assert.equal(socket.closed, 1, '每次发送后必须关闭 socket')
    assert.equal(socket.broadcast, true)
    assert.equal(socket.boundPort, 0)
    assert.equal(socket.sent.length, 1)
    assert.equal(socket.sent[0].port, 9)
    assert.equal(socket.sent[0].address, '192.168.2.255')
    assert.equal(socket.sent[0].length, 102)
  }
})

test('发送失败与超时：抛 WoL 发送失败 / WoL 发送超时 并关闭 socket', async () => {
  class SendErrorSocket extends EventEmitter {
    constructor() {
      super()
      this.closed = 0
    }
    bind(port, callback) {
      callback()
    }
    setBroadcast() {}
    send(message, offset, length, port, address, callback) {
      callback(new Error('EACCES'))
    }
    close() {
      this.closed += 1
    }
  }
  const errorSocket = new SendErrorSocket()
  const sender1 = createWakeSender({ createSocket: () => errorSocket, timeoutMs: 500 })
  await assert.rejects(() => sender1.wake(TARGET_MAC), /WoL 发送失败/)
  assert.equal(errorSocket.closed, 1)

  class HangSocket extends EventEmitter {
    constructor() {
      super()
      this.closed = 0
    }
    bind(port, callback) {
      callback()
    }
    setBroadcast() {}
    send() {
      // 永不回调，触发超时。
    }
    close() {
      this.closed += 1
    }
  }
  const hangSocket = new HangSocket()
  const sender2 = createWakeSender({ createSocket: () => hangSocket, timeoutMs: 20 })
  const started = Date.now()
  await assert.rejects(() => sender2.wake(TARGET_MAC), /WoL 发送超时/)
  assert.ok(Date.now() - started >= 15)
  assert.equal(hangSocket.closed, 1)

  class ErrorEventSocket extends EventEmitter {
    constructor() {
      super()
      this.closed = 0
    }
    bind() {}
    setBroadcast() {}
    close() {
      this.closed += 1
    }
  }
  const eventSocket = new ErrorEventSocket()
  const sender3 = createWakeSender({ createSocket: () => eventSocket, timeoutMs: 500 })
  const pending = sender3.wake(TARGET_MAC)
  queueMicrotask(() => eventSocket.emit('error', new Error('boom')))
  await assert.rejects(() => pending, /WoL 发送失败/)
  assert.equal(eventSocket.closed, 1)

  const sender4 = createWakeSender({
    createSocket: () => {
      throw new Error('no socket')
    },
    timeoutMs: 500,
  })
  await assert.rejects(() => sender4.wake(TARGET_MAC), /WoL 发送失败/)

  const sender5 = createWakeSender({ createSocket: () => ({}), timeoutMs: 500 })
  await assert.rejects(() => sender5.wake(TARGET_MAC), /WoL 发送失败/)
})
