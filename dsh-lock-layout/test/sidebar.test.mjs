/**
 * `src/sidebar.ts` 的行为测试：收起状态只读帧标记；公开的 `toggleSidebar` 在宽窗口展开态
 * 是空操作，窄窗口与收起态原样放行；卸载后还原。只碰公开控制器方法，不读私有动作表。
 *
 * 不需要真实 DOM：文档与控制器都用最小替身。运行：
 * `node test/sidebar.test.mjs`（或 `pnpm test` 跑全部）。
 */
import {
  LEFT_SIDEBAR_COLLAPSED_SELECTOR,
  installSidebarGuard,
  isLeftSidebarCollapsed,
} from '../src/sidebar.ts'

let failures = 0

function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e}，实得 ${a}`}`)
}

function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

/** 只按选择器回答「帧是否收起」、并按 defaultView 回答窗口宽度的最小文档替身。 */
function fakeDocument({ collapsed = false, width } = {}) {
  return {
    collapsed,
    defaultView: width === undefined ? null : { innerWidth: width },
    querySelector(selector) {
      if (selector !== LEFT_SIDEBAR_COLLAPSED_SELECTOR) return null
      return collapsed ? {} : null
    },
  }
}

/** 只暴露公开 `toggleSidebar` 的控制器替身。 */
function fakeLayout() {
  const calls = { controller: 0 }
  const layout = {
    toggleSidebar() {
      calls.controller += 1
    },
  }
  return { layout, calls }
}

console.log('--- S① 收起状态只读帧上的 data-sidebar-collapsed ---')
{
  check('展开态', isLeftSidebarCollapsed(fakeDocument()), false)
  check('收起态', isLeftSidebarCollapsed(fakeDocument({ collapsed: true })), true)
}

console.log('--- S② 宽窗口展开态：公开 toggleSidebar 不再收起 ---')
{
  const doc = fakeDocument({ width: 1440 })
  const { layout, calls } = fakeLayout()
  const dispose = installSidebarGuard(layout, doc)

  layout.toggleSidebar()
  check('控制器调用被吞', calls, { controller: 0 })

  dispose()
}

console.log('--- S②b 读不到窗口宽度：按宽窗口处理，仍吞掉收起 ---')
{
  const doc = fakeDocument()
  const { layout, calls } = fakeLayout()
  const dispose = installSidebarGuard(layout, doc)

  layout.toggleSidebar()
  check('宽度未知时不放行', calls, { controller: 0 })

  dispose()
}

console.log('--- S②c 窄窗口展开态：放行收起 ---')
{
  const doc = fakeDocument({ width: 900 })
  const { layout, calls } = fakeLayout()
  const dispose = installSidebarGuard(layout, doc)

  layout.toggleSidebar()
  check('控制器执行一次', calls, { controller: 1 })

  dispose()
}

console.log('--- S③ 收起态：放行展开 ---')
{
  const doc = fakeDocument({ collapsed: true, width: 1440 })
  const { layout, calls } = fakeLayout()
  const dispose = installSidebarGuard(layout, doc)

  layout.toggleSidebar()
  check('控制器执行一次', calls, { controller: 1 })

  dispose()
}

console.log('--- S③b 窄窗口收起态：同样放行展开 ---')
{
  const doc = fakeDocument({ collapsed: true, width: 600 })
  const { layout, calls } = fakeLayout()
  const dispose = installSidebarGuard(layout, doc)

  layout.toggleSidebar()
  check('控制器执行一次', calls, { controller: 1 })

  dispose()
}

console.log('--- S④ 卸载后还原 toggleSidebar ---')
{
  const doc = fakeDocument({ width: 1440 })
  const { layout, calls } = fakeLayout()
  const original = layout.toggleSidebar
  const dispose = installSidebarGuard(layout, doc)

  check('控制器已包层', layout.toggleSidebar === original, false)

  dispose()
  check('控制器已还原', layout.toggleSidebar, original)

  layout.toggleSidebar()
  check('还原后展开态照常收起', calls, { controller: 1 })
}

console.log('--- S⑤ 没有可包的方法：不抛错，卸载可重复调用 ---')
{
  const doc = fakeDocument({ width: 1440 })
  const layout = {}
  const dispose = installSidebarGuard(layout, doc)
  check('仍是不可调用', layout.toggleSidebar, undefined)
  dispose()
  check('可以再次卸载', typeof dispose, 'function')
}

finish()
