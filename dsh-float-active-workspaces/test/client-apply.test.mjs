/**
 * 浏览器半部的行为测试：假工作区控制器 + 假客户端 ctx + 假侧栏 DOM。
 *
 * 覆盖：某个工作区被排到第一位时排一帧、帧跑到才滚回最上面；同一帧内的多条增量只滚一次；
 * 基线 / 新建插到最前 / 删除第一名 / 改名都不滚；断线恢复后的第一份顺序只当基线；本地工作区
 * 拖拽期间与结束后的静默窗口不滚；单列表视图没有分组行时不滚；卸载取消待排帧、退订、移除
 * document 监听且不再动作；没有 document 时帧跑空也不抛错。
 *
 * 活动事实（工作区本来就在第一位、宿主没有写顺序的那一类）：用户消息与回合结束按会话目录
 * 判定，开始等用户按待答交互表判定；没有工作区归属的会话、目录补齐的新行与目录的第一份完整
 * 投影都不滚；两条新通路同样受拖拽静默窗口约束，卸载时退订。
 *
 * 动作事实（新建会话 / 选择工作区 / fork）：动作本身就要求上浮，与是否真的建出新会话对象无关；
 * 目标工作区不在第一位时由浏览器自己写回顺序，已在第一位时只滚；创建失败、拖拽静默窗口与载体
 * 失联各自的取舍也在这里固定；插件重载的窗口里控制器暂时解析不到时动作照常走完；卸载还原被包的
 * 导航入口。
 *
 * 运行：`node test/client-apply.test.mjs`。
 */
import assert from 'node:assert/strict'
import { apply, inject, name } from '../src/client.ts'
import { DRAG_GRACE_MS, DRAG_STALE_MS } from '../src/scroll.ts'
import {
  createClientContext,
  createSessionSource,
  createSidebarDom,
  createUiSession,
  createUiWorkspace,
  createWorkspaceSource,
  installFrameEnvironment,
  otherDragTarget,
  workspaceDragTarget,
} from './client-helpers.mjs'

// 导出形态：浏览器半部与其它客户端插件一样只用具名导出

assert.equal(name, 'dsh-float-active-workspaces', '模块名与包名一致（浏览器模块 id 取自包名）')
assert.equal(typeof apply, 'function', '导出 apply')
assert.deepEqual(inject, ['workspaces'], '缺工作区控制器时等待，就绪后才挂载')

/**
 * 跑一个隔离的用例：装好假侧栏与帧队列、挂载插件，结束时卸载并还原全局。
 * `scrollTop` 写入次数由这里统计。
 */
function scenario(
  {
    order = ['a', 'b', 'c'],
    scrollTop = 240,
    viewportTop = 0,
    workspaceRows = true,
    document: withDocument = true,
    workspaceSessions = {},
    sessions,
    uiSession,
    uiWorkspace,
  },
  body,
) {
  const workspaces = createWorkspaceSource(order, workspaceSessions)
  const dom = createSidebarDom({ scrollTop, viewportTop, workspaceRows })
  let stored = dom.area.scrollTop
  let writes = 0
  Object.defineProperty(dom.area, 'scrollTop', {
    configurable: true,
    get: () => stored,
    set: (value) => {
      stored = value
      writes += 1
    },
  })
  const env = installFrameEnvironment(withDocument ? dom.document : undefined)
  const { ctx, dispose, drop } = createClientContext(workspaces, {
    ...sessions === undefined ? {} : { sessions },
    ...uiSession === undefined ? {} : { uiSession },
    ...uiWorkspace === undefined ? {} : { uiWorkspace: uiWorkspace.navigation },
  })
  try {
    body({
      workspaces,
      dom,
      env,
      ctx,
      dispose,
      drop,
      sessions,
      uiSession,
      uiWorkspace,
      scrollTop: () => stored,
      writes: () => writes,
    })
  } finally {
    dispose()
    env.restore()
  }
}

// 重排到最前：排一帧，帧跑到才滚

scenario({}, ({ ctx, workspaces, dom, env, scrollTop, writes }) => {
  apply(ctx)
  assert.equal(env.pending(), 0, '挂载本身不滚动')
  workspaces.setOrder(['c', 'a', 'b'])
  assert.equal(env.pending(), 1, '重排到最前排了一帧')
  assert.equal(scrollTop(), 240, '帧还没跑，滚动位置不动')
  assert.equal(writes(), 0, '帧还没跑，不写 scrollTop')
  env.flush()
  assert.equal(scrollTop(), 0, '帧跑到：滚回最上面')
  assert.equal(writes(), 1, '只写一次')
  assert.equal(dom.area.scrollTop, 0, '写入的是侧栏区块自己的滚动容器')
})

// 同一帧内的多条增量只滚一次

scenario({}, ({ ctx, workspaces, env, scrollTop, writes }) => {
  apply(ctx)
  workspaces.setOrder(['b', 'a', 'c'])
  workspaces.setOrder(['c', 'b', 'a'])
  assert.equal(env.pending(), 1, '帧已排上时不再重复排')
  env.flush()
  assert.equal(scrollTop(), 0, '两跳之后仍然滚到最上面')
  assert.equal(writes(), 1, '同一帧只写一次')
  workspaces.setOrder(['b', 'c', 'a'])
  assert.equal(env.pending(), 1, '下一跳重新排帧')
})

// 不构成重排到最前：不排帧

scenario({ order: [] }, ({ ctx, workspaces, env, scrollTop, writes }) => {
  apply(ctx)
  workspaces.setOrder(['a', 'b', 'c'])
  assert.equal(env.pending(), 0, '空列表 → 完整顺序是基线，不滚动')
  workspaces.setOrder(['n', 'a', 'b', 'c'])
  assert.equal(env.pending(), 0, '新建工作区插到最前不算重排')
  workspaces.setOrder(['a', 'b', 'c'])
  assert.equal(env.pending(), 0, '删除原第一名后下一个顶上来不算重排')
  env.flush()
  assert.equal(scrollTop(), 240, '滚动位置始终没动')
  assert.equal(writes(), 0, '一次 scrollTop 都没写')
})

scenario({}, ({ ctx, workspaces, env, scrollTop }) => {
  apply(ctx)
  workspaces.notify()
  assert.equal(env.pending(), 0, '改名 / 视图更新（顺序不变）不滚动')
  workspaces.setOrder(['a', 'b', 'c'])
  assert.equal(env.pending(), 0, '顺序没变不滚动')
  env.flush()
  assert.equal(scrollTop(), 240, '滚动位置没动')
})

// 单列表视图：没有分组行，不滚

scenario({ workspaceRows: false }, ({ ctx, workspaces, env, scrollTop, writes }) => {
  apply(ctx)
  workspaces.setOrder(['c', 'a', 'b'])
  assert.equal(env.pending(), 1, '判定已经成立，仍然排帧')
  env.flush()
  assert.equal(scrollTop(), 240, '单列表视图里工作区顺序不可见，不滚动')
  assert.equal(writes(), 0, '没有写 scrollTop')
})

// 已经在最上面：帧跑空，不写

scenario({ order: ['a', 'b'], scrollTop: 0 }, ({ ctx, workspaces, env, writes }) => {
  apply(ctx)
  workspaces.setOrder(['b', 'a'])
  env.flush()
  assert.equal(writes(), 0, '本来就在最上面：不重复写')
})

// 卸载：取消待排帧、退订、不再动作

scenario({}, ({ workspaces, dom, env, ctx, dispose, scrollTop }) => {
  apply(ctx)
  assert.equal(dom.listenerCount(), 3, '挂载时注册 dragstart / dragend / drop 三个 document 监听')
  workspaces.setOrder(['c', 'a', 'b'])
  assert.equal(env.pending(), 1, '卸载前排了一帧')
  dispose()
  assert.equal(env.pending(), 0, '卸载取消待排帧')
  assert.equal(workspaces.listenerCount(), 0, '卸载退订顺序变化')
  assert.equal(dom.listenerCount(), 0, '卸载移除 document 监听')
  workspaces.setOrder(['b', 'c', 'a'])
  assert.equal(env.pending(), 0, '卸载后不再排帧')
  assert.equal(scrollTop(), 240, '卸载后不再写滚动位置')
  assert.equal(dom.area.scrollTop, 240, '滚动容器保持原样')
})

// 断线恢复：恢复后的第一份顺序只当基线

scenario({}, ({ ctx, workspaces, env, scrollTop, writes }) => {
  apply(ctx)
  workspaces.setState('loading')
  assert.equal(env.pending(), 0, '载体失联本身不排帧')
  workspaces.resync(['c', 'a', 'b'])
  assert.equal(env.pending(), 0, '恢复后的整份替换不当作上浮')
  env.flush()
  assert.equal(writes(), 0, '恢复基线不写 scrollTop')
  workspaces.setOrder(['b', 'c', 'a'])
  assert.equal(env.pending(), 1, '恢复后真正的重排照常排帧')
  env.flush()
  assert.equal(scrollTop(), 0, '恢复后重排仍滚回最上面')
})

scenario({ order: [] }, ({ ctx, workspaces, env, writes }) => {
  workspaces.setState('loading')
  apply(ctx)
  workspaces.resync(['a', 'b', 'c'])
  assert.equal(env.pending(), 0, '页面加载时控制器还在 loading：第一份完整顺序是基线')
  env.flush()
  assert.equal(writes(), 0, '页面加载完成不写 scrollTop')
})

// 本地工作区拖拽：期间与刚结束都不滚

scenario({}, ({ ctx, workspaces, dom, env, scrollTop }) => {
  apply(ctx)
  dom.dispatch('dragstart', { target: workspaceDragTarget() })
  workspaces.setOrder(['b', 'a', 'c'])
  assert.equal(env.pending(), 1, '拖拽期间顺序变化仍排帧')
  env.flush()
  assert.equal(scrollTop(), 240, '拖拽期间不滚')
  dom.dispatch('drop')
  workspaces.setOrder(['c', 'b', 'a'])
  env.flush()
  assert.equal(scrollTop(), 240, '拖拽结束后静默窗口内不滚')
  env.advance(DRAG_GRACE_MS + 1)
  workspaces.setOrder(['a', 'c', 'b'])
  env.flush()
  assert.equal(scrollTop(), 0, '静默窗口过去后照常滚回最上面')
})

scenario({}, ({ ctx, workspaces, dom, env, scrollTop }) => {
  apply(ctx)
  dom.dispatch('dragstart', { target: otherDragTarget() })
  workspaces.setOrder(['c', 'a', 'b'])
  env.flush()
  assert.equal(scrollTop(), 0, '会话行上的拖拽不静默工作区滚动')
})

scenario({}, ({ ctx, workspaces, dom, env, scrollTop }) => {
  apply(ctx)
  dom.dispatch('dragstart', { target: workspaceDragTarget() })
  env.advance(DRAG_STALE_MS + 1)
  workspaces.setOrder(['c', 'a', 'b'])
  env.flush()
  assert.equal(scrollTop(), 0, '丢失 dragend 的拖拽超过上限后不再静默')
})

// 非浏览器环境：没有 document 时帧跑空也不抛错

scenario({ document: false }, ({ ctx, workspaces, env }) => {
  apply(ctx)
  workspaces.setOrder(['c', 'a', 'b'])
  assert.equal(env.pending(), 1, '判定与排帧不依赖 document')
  env.flush()
})

// 活动事实：工作区本来就在第一位时宿主不写顺序，只看顺序会漏掉这一次上浮请求

scenario(
  {
    order: ['a', 'b'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', updatedAt: 100 }]),
  },
  ({ ctx, sessions, env, scrollTop, writes }) => {
    apply(ctx)
    assert.equal(env.pending(), 0, '挂载本身不滚动')
    sessions.update('s-a', { updatedAt: 200 })
    assert.equal(env.pending(), 1, '工作区已排在第一位，用户消息活动仍排一帧')
    env.flush()
    assert.equal(scrollTop(), 0, '滚回最上面')
    assert.equal(writes(), 1, '只写一次')
  },
)

// 回合结束（running 由 true 转 false）同样算一次活动

scenario(
  {
    order: ['a', 'b'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', running: true }]),
  },
  ({ ctx, sessions, env, scrollTop }) => {
    apply(ctx)
    sessions.update('s-a', { running: false })
    assert.equal(env.pending(), 1, '回合结束排一帧')
    env.flush()
    assert.equal(scrollTop(), 0, '滚回最上面')
  },
)

// 没有工作区归属的会话（subagent / Ungrouped）：宿主不会为它上浮，这里也不滚

scenario(
  { sessions: createSessionSource([{ sessionId: 's-x', updatedAt: 100 }]) },
  ({ ctx, sessions, env, writes }) => {
    apply(ctx)
    sessions.update('s-x', { updatedAt: 200 })
    assert.equal(env.pending(), 0, '不属于任何工作区的会话不排帧')
    env.flush()
    assert.equal(writes(), 0, '没有写 scrollTop')
  },
)

// 目录补齐的新行不算活动：没有前值可比较

scenario(
  {
    order: ['a'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', updatedAt: 100 }]),
  },
  ({ ctx, sessions, env, writes }) => {
    apply(ctx)
    sessions.update('s-b', { updatedAt: 500 })
    assert.equal(env.pending(), 0, '新出现的行不当作活动')
    env.flush()
    assert.equal(writes(), 0, '没有写 scrollTop')
  },
)

// 目录的第一份完整投影只当基线（page load / 断线恢复）

scenario(
  {
    order: ['a'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([], 'pending'),
  },
  ({ ctx, sessions, env, scrollTop }) => {
    apply(ctx)
    sessions.update('s-a', { updatedAt: 400 })
    assert.equal(env.pending(), 0, '目录还没就绪：只更新基线')
    sessions.setPhase('ready')
    assert.equal(env.pending(), 0, '就绪那一拍不当作活动')
    sessions.update('s-a', { updatedAt: 500 })
    assert.equal(env.pending(), 1, '就绪之后的活动照常排帧')
    env.flush()
    assert.equal(scrollTop(), 0, '滚回最上面')
  },
)

// 开始等用户：待答交互表里出现请求

scenario(
  { order: ['a'], workspaceSessions: { a: ['s-a'] }, uiSession: createUiSession() },
  ({ ctx, uiSession, env, scrollTop }) => {
    apply(ctx)
    uiSession.ask('s-a')
    assert.equal(env.pending(), 1, '开始等用户排一帧')
    env.flush()
    assert.equal(scrollTop(), 0, '滚回最上面')
    uiSession.answer('s-a')
    assert.equal(env.pending(), 0, '作答（交互消失）不排帧')
  },
)

// 同一帧里的活动与待答交互只滚一次

scenario(
  {
    order: ['a', 'b'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', updatedAt: 100 }]),
    uiSession: createUiSession(),
  },
  ({ ctx, sessions, uiSession, env, scrollTop, writes }) => {
    apply(ctx)
    sessions.update('s-a', { updatedAt: 200 })
    uiSession.ask('s-a')
    assert.equal(env.pending(), 1, '帧已排上时不再重复排')
    env.flush()
    assert.equal(scrollTop(), 0, '两跳之后仍然滚到最上面')
    assert.equal(writes(), 1, '同一帧只写一次')
  },
)

// 活动通路同样受本地拖拽的静默窗口约束

scenario(
  {
    order: ['a'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', updatedAt: 100 }]),
  },
  ({ ctx, sessions, dom, env, scrollTop }) => {
    apply(ctx)
    dom.dispatch('dragstart', { target: workspaceDragTarget() })
    sessions.update('s-a', { updatedAt: 200 })
    env.flush()
    assert.equal(scrollTop(), 240, '拖拽期间的活动也不滚')
  },
)

// 卸载：两条活动通路也退订

scenario(
  {
    order: ['a'],
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', updatedAt: 100 }]),
    uiSession: createUiSession(),
  },
  ({ ctx, sessions, uiSession, env, dispose }) => {
    apply(ctx)
    assert.equal(sessions.listenerCount(), 1, '挂载订阅会话目录')
    assert.equal(uiSession.listenerCount(), 1, '挂载订阅待答交互表')
    dispose()
    assert.equal(sessions.listenerCount(), 0, '卸载退订会话目录')
    assert.equal(uiSession.listenerCount(), 0, '卸载退订待答交互表')
    sessions.update('s-a', { updatedAt: 200 })
    uiSession.ask('s-a')
    assert.equal(env.pending(), 0, '卸载后不再排帧')
  },
)

// 单列表视图：活动通路排帧，但分组不可见时不写

scenario(
  {
    order: ['a'],
    workspaceRows: false,
    workspaceSessions: { a: ['s-a'] },
    sessions: createSessionSource([{ sessionId: 's-a', updatedAt: 100 }]),
  },
  ({ ctx, sessions, env, writes }) => {
    apply(ctx)
    sessions.update('s-a', { updatedAt: 200 })
    assert.equal(env.pending(), 1, '判定成立仍然排帧')
    env.flush()
    assert.equal(writes(), 0, '单列表视图没有分组行：不写 scrollTop')
  },
)

// 动作事实：新建会话 / 选择工作区本身就要求上浮，哪怕真的没有建出新会话对象

scenario(
  { order: ['a', 'b', 'c'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace, env, scrollTop, writes }) => {
    apply(ctx)
    void uiWorkspace.navigation.openWorkspace('c')
    assert.deepEqual(workspaces.moves(), [['c', 'a']], '新建会话把目标工作区写回最前')
    assert.deepEqual(workspaces.order, ['c', 'a', 'b'], '顺序立刻生效')
    assert.equal(env.pending(), 1, '动作排一帧')
    env.flush()
    assert.equal(scrollTop(), 0, '滚回最上面')
    assert.equal(writes(), 1, '同一帧只写一次')
  },
)

// 动作落在已在第一位的工作区：不写顺序，只滚

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace, env, scrollTop }) => {
    apply(ctx)
    void uiWorkspace.navigation.openWorkspace('a')
    assert.deepEqual(workspaces.moves(), [], '已在最前：一次写盘都不做')
    assert.equal(env.pending(), 1, '仍然排一帧')
    env.flush()
    assert.equal(scrollTop(), 0, '已在最前：只滚回最上面')
  },
)

// 侧栏外层（导航被滚走）推到尽头：工作区区块顶到左边栏顶部

scenario(
  { order: ['a', 'b'], viewportTop: 140, uiWorkspace: createUiWorkspace() },
  ({ ctx, uiWorkspace, dom, env, scrollTop }) => {
    apply(ctx)
    void uiWorkspace.navigation.openWorkspace('a')
    env.flush()
    assert.equal(scrollTop(), 0, '内层区块归零')
    assert.equal(dom.viewport.scrollTop, 200, '外层 viewport 推到尽头，工作区顶在侧栏顶部')
  },
)

// 侧栏本来停在最上面也照样顶上去（目标位置始终是「工作区贴在侧栏顶部」）

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, uiWorkspace, dom, env, scrollTop }) => {
    apply(ctx)
    assert.equal(dom.viewport.scrollTop, 0, '初始停在最上面')
    void uiWorkspace.navigation.openWorkspace('a')
    env.flush()
    assert.equal(scrollTop(), 0, '内层归零')
    assert.equal(dom.viewport.scrollTop, 200, '外层推到尽头：导航被滚走，工作区贴顶')
  },
)

// 动作落在不在投影里的工作区（刚被删掉）：什么都不做

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace, env }) => {
    apply(ctx)
    void uiWorkspace.navigation.openWorkspace('gone')
    assert.deepEqual(workspaces.moves(), [], '不认识的工作区不写顺序')
    assert.equal(env.pending(), 0, '也不排帧')
  },
)

// fork：按源会话所在的工作区上浮

scenario(
  {
    order: ['a', 'b'],
    workspaceSessions: { a: ['s-a'], b: ['s-b'] },
    uiWorkspace: createUiWorkspace(),
  },
  ({ ctx, workspaces, uiWorkspace, env, scrollTop }) => {
    apply(ctx)
    void uiWorkspace.navigation.forkSession('s-b')
    assert.deepEqual(workspaces.moves(), [['b', 'a']], 'fork 上浮源会话所在的工作区')
    env.flush()
    assert.equal(scrollTop(), 0, '滚回最上面')
  },
)

// fork 的源会话没有工作区归属（Ungrouped / subagent）：不上浮

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace, env, writes }) => {
    apply(ctx)
    void uiWorkspace.navigation.forkSession('s-ungrouped')
    assert.deepEqual(workspaces.moves(), [], '没有归属的 fork 不写顺序')
    assert.equal(env.pending(), 0, '也不排帧')
    env.flush()
    assert.equal(writes(), 0, '没有写 scrollTop')
  },
)

// 创建失败（Host 拒绝、预设不合法）：触发即上浮，失败由上游照常提示

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace({ reject: 'openWorkspace' }) },
  ({ ctx, workspaces, uiWorkspace, env }) => {
    apply(ctx)
    void uiWorkspace.navigation.openWorkspace('b').catch(() => {})
    assert.deepEqual(workspaces.moves(), [['b', 'a']], '创建失败也照样上浮')
    assert.equal(env.pending(), 1, '创建失败也照样排帧')
  },
)

// 动作同样受本地拖拽的静默窗口约束：顺序照写，滚动不抢

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace, dom, env, scrollTop }) => {
    apply(ctx)
    dom.dispatch('dragstart', { target: workspaceDragTarget() })
    void uiWorkspace.navigation.openWorkspace('b')
    assert.deepEqual(workspaces.moves(), [['b', 'a']], '静默窗口不影响动作写顺序')
    env.flush()
    assert.equal(scrollTop(), 240, '拖拽期间不滚')
  },
)

// 载体不在 idle（断线）：不写顺序

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace }) => {
    apply(ctx)
    workspaces.setState('loading')
    void uiWorkspace.navigation.openWorkspace('b')
    assert.deepEqual(workspaces.moves(), [], '载体失联时不写顺序')
  },
)

// 卸载：还原被包的入口，之后动作不再起效

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, workspaces, uiWorkspace, dispose, env }) => {
    const original = uiWorkspace.navigation.openWorkspace
    apply(ctx)
    assert.notEqual(uiWorkspace.navigation.openWorkspace, original, '挂载后入口被包住')
    dispose()
    assert.equal(uiWorkspace.navigation.openWorkspace, original, '卸载还原入口')
    void uiWorkspace.navigation.openWorkspace('b')
    assert.equal(env.pending(), 0, '卸载后动作不再排帧')
    assert.deepEqual(workspaces.moves(), [], '卸载后不再写顺序')
  },
)

// 插件重载的窗口：工作区控制器暂时解析不到时，动作不抛错，原入口照常执行

scenario(
  { order: ['a', 'b'], uiWorkspace: createUiWorkspace() },
  ({ ctx, uiWorkspace, drop, env }) => {
    apply(ctx)
    // 上一代已卸载、新一代还没就位：服务这一刻解析不到
    drop('workspaces')
    const opened = uiWorkspace.navigation.openWorkspace('b')
    assert.equal(uiWorkspace.last('openWorkspace')?.workspaceId, 'b', '原入口照常被调用')
    assert.equal(env.pending(), 0, '没有控制器可读，排不进帧')
    assert.equal(typeof opened.then, 'function', '返回值照常透传')
  },
)

console.log('client-apply: 全部通过')
