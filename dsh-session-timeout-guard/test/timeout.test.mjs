/**
 * 纯判定：截止时间、失败形态、迟到的结算、安装与还原。
 */
import {
  CREATE_TIMEOUT_MS,
  SessionCreateTimeoutError,
  boundCreate,
  installCreateTimeout,
} from '../src/timeout.ts'
import { check, checkTrue, deferred, finish } from './helpers.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

console.log('--- A⓪ 默认上限：1 秒 ---')
{
  check('CREATE_TIMEOUT_MS', CREATE_TIMEOUT_MS, 1000)
}

console.log('--- A① 截止前结算：原样拿到结果 ---')
{
  const run = async () => 'session-1'
  const call = boundCreate(run, 50, () => new Error('timed out'))
  check('原结果透传', await call(), 'session-1')
  await sleep(60)
}

console.log('--- A② 超过截止：以错误工厂的结果 reject ---')
{
  const never = new Promise(() => {})
  const call = boundCreate(() => never, 10, () => new Error('超时了'))
  let caught
  try {
    await call()
  } catch (error) {
    caught = error
  }
  checkTrue('是 Error', caught instanceof Error)
  check('是错误工厂的那一条', caught.message, '超时了')
}

console.log('--- A③ 原调用同步抛出：直接按该错误 reject ---')
{
  const call = boundCreate(() => {
    throw new Error('同步炸了')
  }, 50, () => new Error('超时了'))
  let caught
  try {
    await call()
  } catch (error) {
    caught = error
  }
  check('保留原错误', caught.message, '同步炸了')
}

console.log('--- A④ 超时之后才成功：不二次结算，只回调 onLate ---')
{
  const slot = deferred()
  const late = []
  const call = boundCreate(() => slot.promise, 10, () => new Error('超时了'), (outcome) => late.push(outcome))
  let caught
  try {
    await call()
  } catch (error) {
    caught = error
  }
  check('先按超时失败', caught.message, '超时了')
  slot.resolve('session-late')
  await sleep(20)
  check('迟到的成功被记录', late, [{ ok: true, value: 'session-late' }])
}

console.log('--- A⑤ 超时之后才失败：同样只回调 onLate ---')
{
  const slot = deferred()
  const late = []
  const call = boundCreate(() => slot.promise, 10, () => new Error('超时了'), (outcome) => late.push(outcome))
  await call().catch(() => {})
  slot.reject(new Error('Host 报错'))
  await sleep(20)
  check('迟到的失败被记录', late.length, 1)
  checkTrue('记录的是失败形态', late[0].ok === false)
}

console.log('--- B① 安装：包住 create，未超时时透传结果与参数 ---')
{
  const surface = {
    calls: [],
    create(...args) {
      this.calls.push(args)
      return Promise.resolve('session-2')
    },
  }
  const dispose = installCreateTimeout(surface, { timeoutMs: 50, makeError: () => new Error('超时了') })
  check('结果透传', await surface.create({ workspaceId: 'w1' }), 'session-2')
  check('参数透传', surface.calls, [[{ workspaceId: 'w1' }]])
  dispose()
}

console.log('--- B② 安装：超时后以 SessionCreateTimeoutError reject，并带上上限 ---')
{
  const surface = { create() { return new Promise(() => {}) } }
  const dispose = installCreateTimeout(surface, {
    timeoutMs: 10,
    makeError: () => new SessionCreateTimeoutError(10, 'Host 10 秒没有回包'),
  })
  let caught
  try {
    await surface.create()
  } catch (error) {
    caught = error
  }
  checkTrue('是超时错误', caught instanceof SessionCreateTimeoutError)
  check('错误名固定', caught.name, 'SessionCreateTimeoutError')
  check('带上上限', caught.timeoutMs, 10)
  check('文案原样交给上游', caught.message, 'Host 10 秒没有回包')
  dispose()
}

console.log('--- B③ 还原：已被别人再包一层时保留外层 ---')
{
  const original = () => Promise.resolve('original')
  const surface = { create: original }
  const dispose = installCreateTimeout(surface, { timeoutMs: 50, makeError: () => new Error('超时了') })
  checkTrue('装上了自有属性', Object.prototype.hasOwnProperty.call(surface, 'create'))
  checkTrue('换成了新函数', surface.create !== original)
  surface.create = () => Promise.resolve('outer')
  dispose()
  checkTrue('外层补丁被保留', await surface.create() === 'outer')
}

console.log('--- B④ 还原：原型上的入口卸载后恢复成没有自有属性 ---')
{
  class Service {
    create() {
      return Promise.resolve('proto')
    }
  }
  const service = new Service()
  const dispose = installCreateTimeout(service, { timeoutMs: 50, makeError: () => new Error('超时了') })
  checkTrue('自有属性只在安装期间存在', Object.prototype.hasOwnProperty.call(service, 'create'))
  dispose()
  checkTrue('卸载后没有自有属性', Object.prototype.hasOwnProperty.call(service, 'create') === false)
  check('回到原型方法', await service.create(), 'proto')
}

console.log('--- B⑤ 入口不成形：不安装、不报错 ---')
{
  const surface = {}
  const dispose = installCreateTimeout(surface, { timeoutMs: 10, makeError: () => new Error('超时了') })
  check('没有 create 也没有新增', Object.keys(surface), [])
  dispose()
}

finish()
