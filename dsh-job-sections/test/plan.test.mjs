/**
 * `src/plan.ts` 的行为测试：输出块在屏幕上移动多少，就补多少 `scrollTop`。
 *
 * 几何用面板的真实量级（可视 600px、滚动范围 0–600），断言用整数，方便读。
 */
import { planPin } from '../src/plan.ts'
import { check, finish } from './helpers.mjs'

const plan = (lastTop, currentTop, scrollTop = 0, maxScroll = 600) => planPin({
  lastTop,
  currentTop,
  scrollTop,
  maxScroll,
})

check('没动：不写', plan(300, 300), undefined)
check('亚像素抖动：不写', plan(300, 300.4), undefined)
check('输出块往下移 60：滚动位置加 60', plan(300, 360), 60)
check('输出块往上移 40：滚动位置减 40', plan(300, 260, 100), 60)
check('顶到 0 就停在 0', plan(300, 200, 20), 0)
check('到底就停在最大值', plan(300, 400, 590, 600), 600)
check('已经夹在边界写不动：不写', plan(300, 200, 0, 600), undefined)
check('面板不能滚动：不写', plan(300, 360, 0, 0), undefined)
check('解析不出数字：不写', plan(Number.NaN, 360), undefined)

finish()
