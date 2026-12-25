/**
 * 聚焦的重试节奏：焦点真落地就停、浮层还没摘掉就逐帧再试、始终落不进就有限次收手、
 * 没有 document 或没有 requestAnimationFrame 时只试一次。
 */
import { FOCUS_ATTEMPT_LIMIT, restoreComposerFocus } from '../src/restore.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/**
 * 假宿主：`visible` 决定输入框这一帧能不能接住焦点（false 模拟浮层期间的 display:none）。
 * `activeElement` 返回 'none' 时表示没有 document 可读。
 */
function fakeHost({ visible = true, document = true, frames = true } = {}) {
  const host = {
    active: 'body',
    visible,
    focusCalls: 0,
    queued: [],
    fake: {
      activeElement: () => (document ? host.active : undefined),
      requestFrame(step) {
        if (frames) host.queued.push(step)
      },
    },
    /** 模拟一次聚焦：输入框可见才接得住，否则焦点留在原处。 */
    run() {
      restoreComposerFocus(() => {
        host.focusCalls += 1
        if (host.visible) host.active = 'composer'
      }, host.fake)
    },
    /** 跑完所有已排队的帧（运行中新排的帧也一起跑）。 */
    flush() {
      let guard = 0
      while (host.queued.length > 0 && guard < 100) {
        guard += 1
        const step = host.queued.shift()
        step()
      }
    },
  }
  return host
}

console.log('--- R① 输入框已可见：一次落地就停 ---')
{
  const host = fakeHost()
  host.run()
  check('只试一次', host.focusCalls, 1)
  check('没有排队下一帧', host.queued.length, 0)
  check('焦点落在 composer', host.active, 'composer')
}

console.log('--- R② 首帧还被浮层藏着：下一帧补齐 ---')
{
  const host = fakeHost({ visible: false })
  host.run()
  check('首试没接住', host.active, 'body')
  check('排了一帧', host.queued.length, 1)
  host.visible = true
  host.flush()
  check('第二帧接住', host.active, 'composer')
  check('总共两次尝试', host.focusCalls, 2)
  check('落地后不再排队', host.queued.length, 0)
}

console.log('--- R③ 始终接不住：有限次收手，不无限占帧 ---')
{
  const host = fakeHost({ visible: false })
  host.run()
  host.flush()
  check('尝试次数上限', host.focusCalls, FOCUS_ATTEMPT_LIMIT)
  check('收手后不再排队', host.queued.length, 0)
}

console.log('--- R④ 没有 document / 没有 requestAnimationFrame：只试一次 ---')
{
  const noDocument = fakeHost({ document: false })
  noDocument.run()
  check('没有 document 可读也只调一次', noDocument.focusCalls, 1)
  check('不排队帧', noDocument.queued.length, 0)

  const noFrames = fakeHost({ visible: false, frames: false })
  noFrames.run()
  check('不支持 requestAnimationFrame 时只调一次', noFrames.focusCalls, 1)
  check('不排队帧', noFrames.queued.length, 0)
}

console.log('--- R⑤ 上限的形态 ---')
{
  checkTrue('上限是大于 1 的整数', Number.isInteger(FOCUS_ATTEMPT_LIMIT) && FOCUS_ATTEMPT_LIMIT > 1)
}

finish()
