/**
 * `src/plan.ts` 的行为测试：滚动目标的计算。
 *
 * 几何都按真实面板的量级取（面板顶边 12px、内边距 6px），断言用整数，方便读。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { rowScrollTop } from '../src/plan.ts'
import { check, finish } from './helpers.mjs'

/** 面板与行的常用实测值。 */
const PANEL_TOP = 12
const PADDING = 6

check(
  '行在下方：目标 scrollTop = 行位置 − 上内边距',
  rowScrollTop({ panelTop: PANEL_TOP, panelBorderTop: 0, paddingTop: PADDING, scrollTop: 0, rowTop: 500 }),
  482,
)

check(
  '已滚动过：换算回内容坐标后仍是同一个目标',
  rowScrollTop({ panelTop: PANEL_TOP, panelBorderTop: 0, paddingTop: PADDING, scrollTop: 100, rowTop: 400 }),
  482,
)

check(
  '行本来就在顶部：不滚（行顶在内容区起点时目标为 0）',
  rowScrollTop({ panelTop: PANEL_TOP, panelBorderTop: 0, paddingTop: PADDING, scrollTop: 0, rowTop: PANEL_TOP + PADDING }),
  0,
)

check(
  '行在内容区起点之上：夹到 0，不写出负的 scrollTop',
  rowScrollTop({ panelTop: PANEL_TOP, panelBorderTop: 0, paddingTop: PADDING, scrollTop: 0, rowTop: 4 }),
  0,
)

check(
  '面板有上边框：边框宽度不计入内容区起点',
  rowScrollTop({ panelTop: PANEL_TOP, panelBorderTop: 2, paddingTop: PADDING, scrollTop: 0, rowTop: 500 }),
  480,
)

finish()
