/**
 * `src/plan.ts` 的行为测试：旧版标题行定位 `rowScrollTop` 与详情滚动 `revealScrollTop`。
 *
 * 几何都按真实面板的量级取（面板顶 88px、可视高 757px、上/下内边距各 6px → 内容区可视范围
 * 是视口的 94–839px），断言用整数，方便读。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { revealScrollTop, rowScrollTop } from '../src/plan.ts'
import { check, finish } from './helpers.mjs'

// ---- 旧版标题行定位（从 cab2907 提取） -------------------------------------

/** 旧版测试里的面板量级。 */
const OLD_PANEL_TOP = 12
const OLD_PADDING = 6

check(
  '行在下方：目标 scrollTop = 行位置 − 上内边距',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, paddingTop: OLD_PADDING, scrollTop: 0, rowTop: 500 }),
  482,
)

check(
  '已滚动过：换算回内容坐标后仍是同一个目标',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, paddingTop: OLD_PADDING, scrollTop: 100, rowTop: 400 }),
  482,
)

check(
  '行本来就在顶部：不滚（行顶在内容区起点时目标为 0）',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, paddingTop: OLD_PADDING, scrollTop: 0, rowTop: OLD_PANEL_TOP + OLD_PADDING }),
  0,
)

check(
  '行在内容区起点之上：夹到 0，不写出负的 scrollTop',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, paddingTop: OLD_PADDING, scrollTop: 0, rowTop: 4 }),
  0,
)

check(
  '面板有上边框：边框宽度不计入内容区起点',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 2, paddingTop: OLD_PADDING, scrollTop: 0, rowTop: 500 }),
  480,
)

// ---- 详情滚动 + 标题行保护 ---------------------------------------------------

/** 面板与详情的常用实测值。 */
const PANEL = {
  panelTop: 88,
  panelBorderTop: 0,
  paddingTop: 6,
  paddingBottom: 6,
  clientHeight: 757,
  scrollTop: 0,
}

/** 在 {@link PANEL} 上补一段目标块几何；标题行默认在详情上方 30px。 */
const reveal = (targetTop, targetHeight, scrollTop = 0, rowTop = targetTop - 30) => revealScrollTop({
  ...PANEL,
  scrollTop,
  rowTop,
  targetTop,
  targetBottom: targetTop + targetHeight,
})

check(
  '目标块整块已经在可视范围里：不动',
  reveal(400, 340),
  0,
)

check(
  '详情下沿露不出来：只滚露不出来的那一段（870 越过下沿 839）',
  reveal(530, 340),
  870 - 839,
)

check(
  '详情在可视区上方被盖住：标题行收回可视区上沿（当前已滚 400）',
  reveal(0, 340, 400),
  400 + (-30 - 94),
)

check(
  '详情比可视区还高（900px）：标题行顶到可视区上沿',
  reveal(300, 900),
  270 - 94,
)

check(
  '详情本来就顶在上沿：不滚',
  reveal(94, 340),
  0,
)

check(
  '标题行已经在上沿：高详情不再继续下滚',
  reveal(124, 900, 406, 94),
  406,
)

check(
  '详情顶在上沿之上：收回标题行上沿，已经到顶时取 0',
  reveal(0, 200, 100),
  0,
)

check(
  '标题行原本在可视区上沿之上：展开时收回上沿',
  revealScrollTop({ ...PANEL, scrollTop: 450, rowTop: 50, targetTop: 80, targetBottom: 980 }),
  406,
)

check(
  '详情装得下，但下沿露不出来时也不把标题行顶出上沿',
  revealScrollTop({ ...PANEL, scrollTop: 0, rowTop: 94, targetTop: 124, targetBottom: 860 }),
  0,
)

check(
  '已经滚过一段时，目标是在当前位置上加偏移',
  reveal(600, 340, 50),
  50 + (940 - 839),
)

check(
  '滚不回负值：详情在视口顶端、上面已经没有内容时取 0',
  reveal(20, 100),
  0,
)

check(
  '面板有上边框：边框宽度算进可视区上沿（下沿随之到 841）',
  revealScrollTop({ ...PANEL, panelBorderTop: 2, rowTop: 500, targetTop: 530, targetBottom: 870 }),
  870 - 841,
)

finish()
