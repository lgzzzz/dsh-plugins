/**
 * `src/plan.ts` 的行为测试：标题行定位 `rowScrollTop`（顶到滚动口上沿下方 3px）与详情滚动 `revealScrollTop`。
 *
 * 几何都按真实面板的量级取（面板顶 88px、可视高 757px、上内边距 6px、底部余量 3px → 可视范围
 * 是视口的 94–842px），断言用整数，方便读。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { revealScrollTop, rowScrollTop } from '../src/plan.ts'
import { check, finish } from './helpers.mjs'

// ---- 标题行定位（从 cab2907 提取；现顶到滚动口上沿下方 3px） ----

/** 旧版测试里的面板量级。 */
const OLD_PANEL_TOP = 12

check(
  '行在下方：目标 scrollTop = 行位置 − 面板顶 − 3px 余量',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, scrollTop: 0, rowTop: 500 }),
  485,
)

check(
   '已滚动过：换算回内容坐标后仍是同一个目标',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, scrollTop: 100, rowTop: 400 }),
  485,
)

check(
  '行本来就在滚动口上沿下方 3px：不滚（目标为 0）',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, scrollTop: 0, rowTop: OLD_PANEL_TOP + 3 }),
  0,
)

check(
  '行在目标位置之上：夹到 0，不写出负的 scrollTop',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 0, scrollTop: 0, rowTop: 4 }),
  0,
)

check(
  '面板有上边框：边框宽度算进滚动口上沿，仍再留 3px',
  rowScrollTop({ panelTop: OLD_PANEL_TOP, panelBorderTop: 2, scrollTop: 0, rowTop: 500 }),
  483,
)

// ---- 详情滚动 + 标题行保护 ---------------------------------------------------

/** 面板与详情的常用实测值。 */
const PANEL = {
  panelTop: 88,
  panelBorderTop: 0,
  paddingTop: 6,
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
  '目标块下沿正好停在滚动口底边上方 3px：不滚',
  reveal(400, 442),
  0,
)

check(
  '目标块下沿越过 3px 余量 1px：只滚 1px',
  reveal(400, 443),
  1,
)

check(
  '详情下沿露不出来：只滚露不出来的那一段（870 越过下沿 842）',
  reveal(530, 340),
  870 - 842,
)

check(
  '详情在可视区上方被盖住：标题行收回 91px（当前已滚 400）',
  reveal(0, 340, 400),
  400 + (-30 - 91),
)

check(
  '详情比可视区还高（900px）：标题行顶到滚动口上沿下方 3px（91px）',
  reveal(300, 900),
  270 - 91,
)

check(
  '详情本来就顶在上沿：不滚',
  reveal(94, 340),
  0,
)

check(
  '标题行在内容区上沿（94）时仍可多推 3px，到滚动口上沿下方 3px（91）',
  reveal(124, 900, 406, 94),
  409,
)

check(
  '标题行已经在滚动口上沿下方 3px：高详情不再继续下滚',
  reveal(121, 900, 209, 91),
  209,
)

check(
  '详情顶在上沿之上：收回标题行上沿，已经到顶时取 0',
  reveal(0, 200, 100),
  0,
)

check(
  '标题行原本在可视区上沿之上：展开时收回 91px',
  revealScrollTop({ ...PANEL, scrollTop: 450, rowTop: 50, targetTop: 80, targetBottom: 980 }),
  409,
)

check(
  '详情装得下，但下沿露不出来时最多把标题行推到 91px',
  revealScrollTop({ ...PANEL, scrollTop: 0, rowTop: 94, targetTop: 124, targetBottom: 860 }),
  3,
)

check(
  '已经滚过一段时，目标是在当前位置上加偏移',
  reveal(600, 340, 50),
  50 + (940 - 842),
)

check(
  '滚不回负值：详情在视口顶端、上面已经没有内容时取 0',
  reveal(20, 100),
  0,
)

check(
  '面板有上边框：边框宽度算进可视区上沿（下沿随之到 844）',
  revealScrollTop({ ...PANEL, panelBorderTop: 2, rowTop: 500, targetTop: 530, targetBottom: 870 }),
  870 - 844,
)

finish()
