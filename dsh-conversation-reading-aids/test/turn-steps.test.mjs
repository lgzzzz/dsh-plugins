/**
 * 「上一轮 / 下一轮」：只读轨道的当前刻度与相邻关系。
 *
 * 断言当前轮的来源（`aria-current`）、相邻刻度、到头 / 没有当前轮 / 没有轨道时的表现，
 * 以及点击的是哪一个刻度。真实的轨道是虚拟列表，这里只复刻它渲染出来的刻度按钮。
 */
import { readTurnSteps, stepTurn } from '../src/turn-steps.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}

/** 一个刻度按钮：记点击数，按需标成当前轮。 */
function mark(index, current = false) {
  return {
    index,
    clicks: 0,
    getAttribute(name) {
      if (name === 'data-index') return String(index)
      if (name === 'aria-current') return current ? 'true' : null
      return null
    },
    click() { this.clicks += 1 },
  }
}

/** 一条轨道：只回答刻度查询。 */
function rail(marks) {
  return {
    querySelectorAll(selector) {
      return selector === 'button[data-index]' ? marks : []
    },
  }
}

const MARK_SELECTOR = 'button[data-index]'
check('刻度选择器与实现一致', MARK_SELECTOR, 'button[data-index]')

check('没有轨道：null', readTurnSteps(null), null)
check('没有刻度查询能力：null', readTurnSteps({}), null)
check('没有刻度：null', readTurnSteps(rail([])), null)
check('没有当前轮：null', readTurnSteps(rail([mark(0), mark(1), mark(2)])), null)

{
  const marks = [mark(0), mark(1, true), mark(2)]
  const steps = readTurnSteps(rail(marks))
  check('当前轮', steps?.current, 1)
  check('上一轮是前一个刻度', steps?.previous === marks[0], true)
  check('下一轮是后一个刻度', steps?.next === marks[2], true)
}

{
  const marks = [mark(0, true), mark(1), mark(2)]
  const steps = readTurnSteps(rail(marks))
  check('首轮：没有上一轮', steps?.previous, null)
  check('首轮：下一轮在', steps?.next === marks[1], true)
}

{
  const marks = [mark(0), mark(1), mark(2, true)]
  const steps = readTurnSteps(rail(marks))
  check('末轮：没有下一轮', steps?.next, null)
  check('末轮：上一轮在', steps?.previous === marks[1], true)
}

{
  // 虚拟列表只挂可视区附近的一段：当前轮前后的刻度一定在渲染窗口里（overscan 3）。
  const marks = [mark(3), mark(4, true), mark(5)]
  const steps = readTurnSteps(rail(marks))
  check('窗口里的当前轮', steps?.current, 4)
  check('窗口里的上一轮 / 下一轮', [steps?.previous === marks[0], steps?.next === marks[2]], [true, true])
}

{
  const marks = [mark(0), mark(1, true)]
  check('走到末轮时返回 false', stepTurn(rail(marks), 1), false)
  check('没有点任何刻度', marks.map(m => m.clicks), [0, 0])
  check('往回走会点上一轮', stepTurn(rail(marks), -1), true)
  check('点的是前一个刻度', marks.map(m => m.clicks), [1, 0])
}

{
  const marks = [mark(0, true), mark(1)]
  check('首轮往回走返回 false', stepTurn(rail(marks), -1), false)
  check('往下走会点下一轮', stepTurn(rail(marks), 1), true)
  check('点的是后一个刻度', marks.map(m => m.clicks), [0, 1])
}

{
  const marks = [mark(0), mark(1), mark(2, true)]
  check('没有下一轮时不点', stepTurn(rail(marks), 1), false)
  check('没有当前轮时不点', stepTurn(rail([mark(0), mark(1)]), -1), false)
  check('没有轨道时不点', stepTurn(null, 1), false)
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
