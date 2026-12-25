/**
 * 动作通路的纯判定：`installActionRequests` 只做「包一层、记一次请求、还原」，本身不滚也不写序。
 *
 * 覆盖：两个入口都被包住；`openWorkspace` 的参数与 `this` 原样转发、返回值原样透传，请求发生在
 * 调用原方法之前（创建失败也算一次触发）；`forkSession` 按源会话的归属记，没有归属时不记；原
 * 方法同步抛错时不吞异常；卸载还原（自有属性与原型方法两种情形）；期间被别的补丁包住时保留外层；
 * 重装不叠层（复用链顶那一层、只换 sink，先装的那一代卸载时不拆后装的）；卸载时被压住的那一层
 * 变哑（不再记请求但照常转发）；记请求本身抛错只告警、不打断主操作；入口不成形时是空操作。
 *
 * 运行：`node test/actions-plan.test.mjs`。
 */
import assert from 'node:assert/strict'
import { installActionRequests } from '../src/actions.ts'

/** 一个按发生顺序记录事件的 sink：`request:<id>` 与假入口自己记的 `open:<id>` / `fork:<id>`。 */
function recorder(workspaces = {}) {
  const events = []
  return {
    events,
    sink: {
      request: (workspaceId) => {
        events.push(`request:${workspaceId}`)
      },
      workspaceOf: (sessionId) => workspaces[sessionId],
    },
  }
}

// 新建会话 / 选择工作区：先记请求，再调用原方法；参数、this 与返回值原样透传

{
  const { events, sink } = recorder()
  const seen = []
  const navigation = {
    openWorkspace(...args) {
      events.push(`open:${args[0]}`)
      seen.push({ args, self: this })
      return Promise.resolve('opened')
    },
    forkSession() {
      return Promise.resolve('child')
    },
  }
  const restore = installActionRequests(navigation, sink)

  const before = () => {}
  const options = { agentPreset: 'preset-1' }
  const opened = navigation.openWorkspace('w-1', before, options)
  assert.deepEqual(events, ['request:w-1', 'open:w-1'], '请求在调用原方法之前记下')
  assert.equal(seen.length, 1, '原方法只被调用一次')
  assert.equal(seen[0].self, navigation, '原方法的 this 是服务实例')
  assert.equal(seen[0].args[0], 'w-1')
  assert.equal(seen[0].args[1], before, 'beforeOpen 原样转发')
  assert.equal(seen[0].args[2], options, '选项原样转发')
  assert.equal(await opened, 'opened', '返回值原样透传')

  restore()
}

// fork：按源会话所在的工作区记；没有归属（Ungrouped / subagent）时不记

{
  const { events, sink } = recorder({ 's-in': 'b' })
  const navigation = {
    openWorkspace() {
      return Promise.resolve()
    },
    forkSession(sessionId) {
      events.push(`fork:${sessionId}`)
      return Promise.resolve(`child-of-${sessionId}`)
    },
  }
  const restore = installActionRequests(navigation, sink)

  const child = navigation.forkSession('s-in')
  assert.deepEqual(events, ['request:b', 'fork:s-in'], 'fork 先记源会话所在的工作区，再调用原方法')
  assert.equal(await child, 'child-of-s-in', 'fork 的返回值原样透传')

  events.length = 0
  await navigation.forkSession('s-out')
  assert.deepEqual(events, ['fork:s-out'], '没有工作区归属的 fork 不记请求')

  restore()
}

// 原方法同步抛错：请求已经记下，异常照常抛出

{
  const { events, sink } = recorder()
  const navigation = {
    openWorkspace() {
      throw new Error('boom')
    },
  }
  const restore = installActionRequests(navigation, sink)
  assert.throws(() => navigation.openWorkspace('w-1'), /boom/)
  assert.deepEqual(events, ['request:w-1'], '异常之前已经记下这次触发')
  restore()
}

// 卸载：自有属性与原型方法两种入口都还原，重复卸载不抛错

{
  const { sink } = recorder()
  const navigation = {
    openWorkspace() {
      return 'own'
    },
    forkSession() {
      return 'own-fork'
    },
  }
  const originalOpen = navigation.openWorkspace
  const originalFork = navigation.forkSession
  const restore = installActionRequests(navigation, sink)
  assert.notEqual(navigation.openWorkspace, originalOpen, '包住 openWorkspace')
  assert.notEqual(navigation.forkSession, originalFork, '包住 forkSession')
  restore()
  assert.equal(navigation.openWorkspace, originalOpen, '自有属性还原成原函数')
  assert.equal(navigation.forkSession, originalFork)
  restore()
}

{
  const { events, sink } = recorder()
  const prototype = {
    openWorkspace() {
      events.push('prototype-open')
      return 'prototype'
    },
  }
  const navigation = Object.create(prototype)
  const restore = installActionRequests(navigation, sink)
  assert.ok(Object.hasOwn(navigation, 'openWorkspace'), '包住原型方法时会装一个自有属性')
  assert.deepEqual(events, [], '只包不调')
  restore()
  assert.equal(Object.hasOwn(navigation, 'openWorkspace'), false, '卸载删掉自己装的自有属性')
  assert.equal(navigation.openWorkspace(), 'prototype', '原型方法重新可见')
}

// 期间被别的补丁又包了一层：只撤自己这一层，保留外层

{
  const { sink } = recorder()
  const navigation = {
    openWorkspace() {
      return 'base'
    },
  }
  const restore = installActionRequests(navigation, sink)
  const mine = navigation.openWorkspace
  const outer = (...args) => mine(...args)
  navigation.openWorkspace = outer
  restore()
  assert.equal(navigation.openWorkspace, outer, '外层补丁保留')
}

// 重装（插件重载 / 依赖重注入）：链顶还是自己那一层就不叠层，只换这次记给谁

{
  const first = recorder()
  const second = recorder()
  const navigation = {
    openWorkspace() {
      return 'base'
    },
  }
  const original = navigation.openWorkspace
  const restoreFirst = installActionRequests(navigation, first.sink)
  const wrapped = navigation.openWorkspace
  const restoreSecond = installActionRequests(navigation, second.sink)
  assert.equal(navigation.openWorkspace, wrapped, '复用链顶那一层，再包一层会把同一个动作记两遍')

  await navigation.openWorkspace('w-2')
  assert.deepEqual(first.events, [], '旧的那次安装不再收到请求')
  assert.deepEqual(second.events, ['request:w-2'], '请求记给后一次安装')

  restoreFirst()
  assert.equal(navigation.openWorkspace, wrapped, '先装的那一代卸载时不拆后装的这一代')
  await navigation.openWorkspace('w-3')
  assert.deepEqual(second.events, ['request:w-2', 'request:w-3'], '后一次安装继续有效')

  restoreSecond()
  assert.equal(navigation.openWorkspace, original, '最后一次卸载还原成原函数')
}

// 卸载时被外部补丁压住：自己那一层变哑（不再记请求），但照常转发

{
  const { events, sink } = recorder()
  const navigation = {
    openWorkspace() {
      return 'base'
    },
  }
  const restore = installActionRequests(navigation, sink)
  const mine = navigation.openWorkspace
  navigation.openWorkspace = (...args) => mine(...args)
  restore()
  assert.equal(await navigation.openWorkspace('w-1'), 'base', '残留的那一层照常转发')
  assert.deepEqual(events, [], '残留的那一层不再记请求（已卸载）')
}

// 记请求本身抛错（上一代上下文已失效）：只告警，原方法照常执行

{
  const navigation = {
    openWorkspace() {
      return 'still-opened'
    },
    forkSession() {
      return 'still-forked'
    },
  }
  const screenshot = []
  const originalWarn = console.warn
  console.warn = (...args) => screenshot.push(args.join(' '))
  try {
    const restore = installActionRequests(navigation, {
      request: () => {
        throw new Error('cannot get required service "workspaces" in inactive context')
      },
      workspaceOf: () => {
        throw new Error('cannot get required service "workspaces" in inactive context')
      },
    })
    assert.equal(await navigation.openWorkspace('w-1'), 'still-opened', '记请求抛错不打断新建会话')
    assert.equal(await navigation.forkSession('s-1'), 'still-forked', '记请求抛错不打断 fork')
    restore()
  } finally {
    console.warn = originalWarn
  }
  assert.equal(screenshot.length, 2, '两次失败各记一条告警')
  assert.match(screenshot[0], /记上浮请求失败/, '告警说清是哪一步失败')
}

// 入口不成形：空操作，不抛错

{
  const { sink } = recorder()
  const restore = installActionRequests({}, sink)
  restore()
}

console.log('actions-plan: 全部通过')
