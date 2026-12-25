/**
 * 「上一轮 / 下一轮」与轨道的对应关系：只读上游已经渲染出来的刻度，不复制它的状态。
 *
 * 轨道里每个刻度是一个 `button[data-index]`，当前轮带 `aria-current="true"`（上游按滚动
 * 位置维护）。上一轮 / 下一轮就是当前刻度前后相邻的 `data-index`；点它等价于桌面点轨道，
 * 未加载的轮次照常触发翻页加载。
 *
 * 刻度由虚拟列表渲染，只挂可视区附近的一小段——当前刻度被上游自动居中，相邻刻度必然在
 * 渲染窗口内（overscan 3）；找不到相邻刻度就当作到头（这是「轨道没有渲染」与「真的没有
 * 下一轮」的共同表现）。手机档把轨道藏成 `visibility: hidden`，布局还在，虚拟列表照常
 * 渲染，因此这里的读取不受影响。
 */

/** 刻度按钮在手势层里用到的最小形状（测试接缝；生产环境是 `HTMLButtonElement`）。 */
export interface TurnMarkLike {
  getAttribute?(name: string): string | null
  click?(): void
}

/** 轨道元素在手势层里用到的最小形状。 */
export interface TurnRailLike {
  querySelectorAll?(selector: string): ArrayLike<TurnMarkLike>
}

/** 一轮的相邻关系；`current` 是当前轮的轮次号。 */
export interface TurnSteps {
  readonly current: number
  readonly previous: TurnMarkLike | null
  readonly next: TurnMarkLike | null
}

/** 刻度按钮：`data-index` 是轮次列表里的序号，`aria-current` 标出当前轮。 */
const MARK_SELECTOR = 'button[data-index]'

/** 把 `data-index` 读成整数；非法值返回 null。 */
function indexOf(mark: TurnMarkLike): number | null {
  if (typeof mark.getAttribute !== 'function') return null
  const raw = mark.getAttribute('data-index')
  if (raw === null || raw === '') return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * 读当前轮与它的前后相邻刻度。
 * @param rail - 轨道 `<nav>`；不存在或没有刻度时返回 null（调用方据此置灰两个按钮）。
 * @returns 当前轮号与相邻刻度；没有带 `aria-current` 的刻度时返回 null。
 */
export function readTurnSteps(rail: TurnRailLike | null | undefined): TurnSteps | null {
  if (rail === null || rail === undefined) return null
  if (typeof rail.querySelectorAll !== 'function') return null
  const list = rail.querySelectorAll(MARK_SELECTOR)
  if (list === null || list === undefined || list.length === 0) return null
  const marks = new Map<number, TurnMarkLike>()
  for (let index = 0; index < list.length; index += 1) {
    const mark = list[index]
    if (mark === undefined || mark === null) continue
    const turn = indexOf(mark)
    if (turn === null) continue
    marks.set(turn, mark)
  }
  let current: number | null = null
  for (const [turn, mark] of marks) {
    if (mark.getAttribute?.('aria-current') === 'true') current = turn
  }
  if (current === null) return null
  return {
    current,
    previous: marks.get(current - 1) ?? null,
    next: marks.get(current + 1) ?? null,
  }
}

/**
 * 跳到相邻的一轮：点相邻刻度。
 * @param rail - 轨道 `<nav>`。
 * @param direction - -1 上一轮，1 下一轮。
 * @returns 是否真的点了一次（没有轨道 / 没有相邻刻度 / 刻度不可点时 false）。
 */
export function stepTurn(rail: TurnRailLike | null | undefined, direction: -1 | 1): boolean {
  const steps = readTurnSteps(rail)
  if (steps === null) return false
  const target = direction < 0 ? steps.previous : steps.next
  if (target === null || typeof target.click !== 'function') return false
  target.click()
  return true
}
