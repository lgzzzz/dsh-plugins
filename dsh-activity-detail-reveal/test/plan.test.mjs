/**
 * `src/plan.ts` 的行为测试：标题行定位 `rowScrollTop`（顶到滚动口上沿下方 3px）与展开规划
 * `planReveal`（底边固定对齐滚动口底边上方 3px、内容放不下时限制成内层滚动视口）。
 *
 * 几何按真实面板量级（面板顶 88px、可视高 757px、顶部 3px 与底部 3px 余量）：
 * `bottomLimit = 88 + 757 − 3 = 842`，`rowMinTop = 88 + 3 = 91`，行高 28、行到内容 2px、
 * 内容到下一条任务行 6px、下一条任务行高 28。
 *
 * 每个场景都把输入与结果打一行到 stdout，只看日志也能核对底边、约束与夹逼。
 * 跑全部请用 `node test/run-all.mjs`（或 `pnpm test`）。
 */
import { planReveal, rowScrollTop } from '../src/plan.ts'
import { check, finish } from './helpers.mjs'

// ---- 标题行定位：把行顶到滚动口上沿下方 3px ----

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

// ---- 展开规划：可见底边固定对齐滚动口底边上方 3px ----

/** 面板与行的常用实测值；默认下面还有一条 28px 高的真实任务行。 */
const BASE = {
  panelTop: 88,
  panelBorderTop: 0,
  clientHeight: 757,
  scrollTop: 0,
  rowTop: 300,
  rowHeight: 28,
  contentTop: 330,
  contentNaturalHeight: 300,
  gapAbove: 2,
  gapBelow: 6,
  targetHeight: 28,
}

/** 没有下一条任务行：不设目标块，目标高度与间距都按 0 算。 */
const LAST = { ...BASE, gapBelow: 0, targetHeight: 0 }

/** 跑一次规划并把输入/结果打到 stdout。 */
function plan(label, overrides = {}, base = BASE) {
  const input = { ...base, ...overrides }
  const result = planReveal(input)
  console.log(
    `  plan ${label}: rowTop=${input.rowTop} scrollBefore=${input.scrollTop}`
    + ` natural=${input.contentNaturalHeight} target=${input.targetHeight}/${input.gapBelow}`
    + ` => bottomEdge=${result.bottomEdge} desired=${result.desiredScrollTop}`
    + ` scroll=${result.scrollTop} content=${result.contentHeight}/${result.maxContentHeight}`
    + ` constrained=${result.constrained} rowLimit=${result.rowScrollTopLimit}`,
  )
  return { input, result }
}

// 滚动后内容/目标块会随 scrollTop 反方向移动：先把输入几何的底边换算到滚动后的位置。
const align = (result, input, scrollTop = result.scrollTop) => result.bottomEdge + (input.scrollTop - scrollTop)

// 有下一条任务行、内容放得下、目标块在底边下方：向下滚，行上移，底边正好 842。
{
  const { input, result } = plan('短内容+目标块，向下对齐', {
    rowTop: 700,
    contentTop: 730,
    contentNaturalHeight: 100,
  })
  check('放得下时不约束内容', result.constrained, false)
  check('内容视口高度为 null', result.contentHeight, null)
  check(`对齐后底边落在 842（实得 ${align(result, input)}）`, align(result, input), 842)
  check('scrollTop 是位移 22', result.scrollTop, 22)
}

// 有下一条任务行、内容很短、当前已滚到下方：向上滚，行下移，底边仍 842。
{
  const { input, result } = plan('短内容+目标块，向上对齐', {
    rowTop: 400,
    scrollTop: 500,
    contentTop: 430,
    contentNaturalHeight: 10,
  })
  check('向上滚后行下移（scrollTop 500 → 132）', result.scrollTop, 132)
  check('行顶回到 768', input.rowTop + (input.scrollTop - result.scrollTop), 768)
  check('向上对齐后底边仍是 842', align(result, input), 842)
}

// 内容刚好等于可用高度：不约束，底边仍对齐。
{
  const { input, result } = plan('内容刚好等于可用高度', {
    contentNaturalHeight: 687,
  })
  check('刚好放得下时不约束', result.constrained, false)
  check('内容宽度取自然高度', result.contentHeight, null)
  check('可用内容高度是 687', result.maxContentHeight, 687)
  check('底边对齐到 842', align(result, input), 842)
}

// 0.5px 容差内不折腾：内容略高于可用高度但差距在容差内，不算受限。
{
  const { input, result } = plan('超出量在 0.5px 容差内', {
    contentNaturalHeight: 687.4,
  })
  check('0.5px 以内不约束', result.constrained, false)
  check('不写内容高度', result.contentHeight, null)
}

// 内容超过可用高度：行顶到 91px，内容被限制到剩余空间，底边仍 842。
{
  const { input, result } = plan('长内容+目标块，受限', {
    contentNaturalHeight: 900,
  })
  check('放不下时约束内容', result.constrained, true)
  check('内容高度限制为 687', result.contentHeight, 687)
  check('行顶到滚动口上沿下方 3px（scrollTop 209）', result.scrollTop, 209)
  check('行顶上限也是 209', result.rowScrollTopLimit, 209)
  check('约束后底边仍对齐 842', align(result, input), 842)
}

// 最后一行长内容：不预留行高，内容可用高度多出 34px（目标行 28 + 间距 6）。
{
  const { input, result } = plan('最后一行长内容', {
    contentNaturalHeight: 900,
  }, LAST)
  check('最后一行同样约束内容', result.constrained, true)
  check('没有目标块时可用内容高度是 721', result.maxContentHeight, 721)
  check('内容高度限制为 721', result.contentHeight, 721)
  check('内容下沿对齐 842（不留空白行）', align(result, input), 842)
  check('scrollTop 仍是 209', result.scrollTop, 209)
}

// 最后一行短内容：不设目标块，也不按最小滚动；内容下沿同样固定对齐 842。
{
  const { input, result } = plan('最后一行短内容', {
    rowTop: 900,
    contentTop: 930,
    contentNaturalHeight: 10,
  }, LAST)
  check('最后一行短内容不约束', result.constrained, false)
  check('不预留空白行，内容视口为 null', result.contentHeight, null)
  check('下移内容使内容下沿对齐 842（scrollTop 98）', result.scrollTop, 98)
  check('内容下沿正好 842', align(result, input), 842)
}

// 行已经在 91px：长内容不再下滚，内容视口正好填满到 842。
{
  const { input, result } = plan('行已在 91px', {
    rowTop: 91,
    contentTop: 121,
    contentNaturalHeight: 900,
  })
  check('行已在 91px 时不再滚动', result.scrollTop, 0)
  check('内容限制到 687', result.contentHeight, 687)
  check('底边 842', align(result, input), 842)
}

// 行当前被滚到 91px 之上（scrollTop 450、行顶 50）：长内容把面板往回滚，行收回 91px。
{
  const { input, result } = plan('行被滚到 91px 之上后收回', {
    rowTop: 50,
    scrollTop: 450,
    contentTop: 80,
    contentNaturalHeight: 900,
  })
  check('往上滚到 409', result.scrollTop, 409)
  check('行顶回到 91px', input.rowTop + (input.scrollTop - result.scrollTop), 91)
  check('底边仍对齐 842', align(result, input), 842)
}

// 对齐需要向上滚、但已经到 scrollTop = 0：期望值为负，实际夹到 0，底边停在最近可达位置。
{
  const { input, result } = plan('已到滚动顶部，无法继续向下对齐', {
    rowTop: 300,
    contentTop: 330,
    contentNaturalHeight: 100,
  })
  check('期望 scrollTop 为负（-378）', result.desiredScrollTop, -378)
  check('实际夹到 0', result.scrollTop, 0)
  check(`底边停在 464，离底边还差 378（实得 ${align(result, input, 0)}）`, align(result, input, 0), 464)
}

// 面板有上边框：两条边都跟着算边框，内容可用高度不变，行上限减少。
{
  const { input, result } = plan('面板有 2px 上边框', {
    panelBorderTop: 2,
    contentNaturalHeight: 900,
  })
  check('行上限按边框算到 207', result.scrollTop, 207)
  check('行顶落在 93px（88 + 2 + 3）', input.rowTop + (input.scrollTop - result.scrollTop), 93)
  check('底边 842 的公式里边框抵消，内容高度仍 687', result.contentHeight, 687)
}

// 面板很矮、可用内容高度算出负数：内容视口取 0，scrollTop 仍被行上限封顶。
{
  const { input, result } = plan('面板很矮，可用内容高度为 0', {
    clientHeight: 50,
    contentNaturalHeight: 100,
  })
  check('可用内容高度夹到 0', result.maxContentHeight, 0)
  check('内容仍按受限处理，视口高度 0', result.contentHeight, 0)
  check('受限标记为 true', result.constrained, true)
  check('scrollTop 被行上限封顶在 209', result.scrollTop, 209)
  check('行上限本身是 209', result.rowScrollTopLimit, 209)
}

finish()
