/**
 * `src/plan.ts` 的行为测试：让目标块（命令输出 + 一个任务行）整块落进面板可视范围所需的 `scrollTop`。
 *
 * 几何都按真实面板的量级取（面板顶 88px、可视高 757px、上/下内边距各 6px → 内容区可视范围
 * 是视口的 94–839px），断言用整数，方便读。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { revealScrollTop } from '../src/plan.ts'
import { check, finish } from './helpers.mjs'

/** 面板与详情的常用实测值。 */
const PANEL = {
  panelTop: 88,
  panelBorderTop: 0,
  paddingTop: 6,
  paddingBottom: 6,
  clientHeight: 757,
  scrollTop: 0,
}

/** 在 {@link PANEL} 上补一段目标块几何。 */
const reveal = (targetTop, targetHeight, scrollTop = 0) => revealScrollTop({
  ...PANEL,
  scrollTop,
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
  '详情在可视区上方被盖住：往回滚，把顶边放到上沿（当前已滚 400）',
  reveal(0, 340, 400),
  400 - 94,
)

check(
  '详情比可视区还高（745px）：没得选，只把顶边对齐上沿',
  reveal(300, 900),
  300 - 94,
)

check(
  '详情本来就顶在上沿：不滚',
  reveal(94, 340),
  0,
)

check(
  '详情顶在上沿之上、但下沿还在可视区里：滚回到顶边对齐（当前已滚 100）',
  reveal(0, 200, 100),
  100 - 94,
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
  revealScrollTop({ ...PANEL, panelBorderTop: 2, targetTop: 530, targetBottom: 870 }),
  870 - 841,
)

finish()
