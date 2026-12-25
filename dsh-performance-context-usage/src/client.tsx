/**
 * 浏览器半部：一个插件同时提供输入框下方的三项行为。
 *
 * 1. 性能统计按钮追加会话平均首 token 时长（TTFT）：在 `conversation.composer.dock`
 *    槽的账本里按 id 遮蔽上游 `activity` 条目，用 `withTTFTDuration` 包住上游
 *    `ActivityPill` 并只替换它收到的 `t`——只在 `stats.counts` 后追加纯时长
 *    （`12 轮 34 步 · 2.3秒 · 45.0 tok/s`），不新增标签、不改气泡、不拦截点击。
 * 2. 上下文占用读数改为 Token 数（`300K/500K`）：同槽注册 `dsh-context-meter-tokens`
 *    条目（order 10）渲染同款圆环控件，并用插件样式隐藏上游 `ContextMeter`。
 * 3. 锁定「设置 → 通用设置 → 性能与用量」为详细且不可更改：禁用 `performance-usage`
 *    设置行的选项菜单按钮；宿主半部的持续回写见 `index.ts` / `settings-lock.ts`。
 *
 * 上游锚点、已知边界与验证方式见 docs/dsh-performance-context-usage.md。
 */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { STATS_ID, STATS_SLOT, createShadowState, reconcileShadow, withdrawShadow } from './shadow.ts'
import { averageTTFT, formatDuration, withDuration } from './ttft.ts'
import type {
  SessionStatsProjection,
  ShadowSlots,
  Translate,
  UseProjection,
} from './types.ts'
import { installStyleTag } from './style-tag.ts'
import type { StyleDocumentLike } from './style-tag.ts'
import { ContextMeter } from './context-meter.tsx'
import { DOCK_ID, DOCK_ORDER, DOCK_SLOT, LOCALE_NS } from './registration.ts'
import { CSS } from './styles.ts'
import { installSettingsLockUi } from './settings-lock-ui.ts'
import { name } from './runtime.ts'

export { name }

/** 需要的 cordis 服务：槽位注册表。 */
export const inject = ['slots']

/** `slots` 服务在本插件里的服务名。 */
const SLOTS_SERVICE = 'slots'

/**
 * 自检窗口里两次探测之间的间隔（毫秒）；窗口总长约 1 秒，覆盖 roster 启动期。
 */
export const MISSING_PROBE_MS = 50

/**
 * 自检窗口的探测次数：窗口 ≈ `MISSING_PROBE_MS × MISSING_PROBE_ATTEMPTS` ≈ 1 秒。
 * 覆盖客户端 roster 的启动期；一旦遮蔽成功过就不再探测。
 */
export const MISSING_PROBE_ATTEMPTS = 20

/** 标准 props 缺席时的空 projection 座位（仍按 hook 调用，保持 hook 顺序稳定）。 */
function useNoProjection(): unknown {
  return undefined
}

/**
 * 把源组件包进「按钮读数带 TTFT 时长」的包装层。
 *
 * 包装层不读业务面之外的东西，把 props 原样透传给源组件；只覆盖 `t`。TTFT 只读
 * `sessionStats` projection（上游按钮本身也只在它存在且 `steps > 0` 时渲染）；投影缺席
 * 或没有样本时 `t` 原样透传，按钮读数与上游完全一致。
 *
 * @param Inner - 上游那个统计按钮组件（`ActivityPill`）。
 * @returns 包装组件；把它交给 `slots.register()` 即可。
 */
export function withTTFTDuration(Inner: unknown): unknown {
  function ActivityWithTTFTDuration(props: Record<string, unknown>): React.ReactElement {
    const t = props.t as Translate | undefined
    const useProjection = (
      typeof props.useProjection === 'function' ? props.useProjection : useNoProjection
    ) as UseProjection

    const projection: SessionStatsProjection | undefined = useProjection('sessionStats')
    const average = averageTTFT(projection)
    const segment = average === null || typeof t !== 'function'
      ? null
      : formatDuration(average, t) || null
    const merged = React.useMemo(
      () => (typeof t === 'function' ? withDuration(t, segment) : t),
      [t, segment],
    )

    const InnerComponent = Inner as React.ComponentType<Record<string, unknown>>
    return <InnerComponent {...props} t={merged} />
  }
  return ActivityWithTTFTDuration
}

/** 读取 `slots` 服务；服务缺席或形状不符时返回 undefined。 */
function getSlots(ctx: Context): ShadowSlots | undefined {
  if (typeof ctx.get !== 'function') return undefined
  const value = ctx.get(SLOTS_SERVICE)
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as Partial<ShadowSlots>
  if (typeof candidate.entries !== 'function' || typeof candidate.register !== 'function') return undefined
  return value as ShadowSlots
}

/** 输出一条带插件名前缀的告警。 */
function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[${name}] ${message}`)
  else console.warn(`[${name}] ${message}`, detail)
}

/** 一次延迟自检；没有定时器的环境里直接同步跑。 */
function whenLater(ms: number, run: () => void): void {
  if (typeof setTimeout === 'function') setTimeout(run, ms)
  else run()
}

/** 注册上下文占用条目与隐藏上游 `ContextMeter` 的样式；槽撤下时一起撤销。 */
function installContextMeter(slots: ShadowSlots): void {
  slots.inject(DOCK_SLOT, () => {
    const disposeStyle = typeof document === 'undefined'
      ? () => {}
      : installStyleTag(document as unknown as StyleDocumentLike, name, CSS)
    const disposeEntry = slots.register({
      name: DOCK_SLOT,
      id: DOCK_ID,
      order: DOCK_ORDER,
      locale: LOCALE_NS,
    }, ContextMeter)
    return () => {
      disposeEntry()
      disposeStyle()
    }
  })
}

/** 在一个客户端上下文上安装遮蔽。 */
export function apply(ctx: Context): void {
  const slots = getSlots(ctx)
  if (slots === undefined) return

  ctx.effect(() => installSettingsLockUi(), `${name}: settings lock ui`)

  const state = createShadowState()
  let attemptsLeft = MISSING_PROBE_ATTEMPTS
  let probeScheduled = false
  let missingReported = false
  let installedOnce = false
  let disposed = false

  /**
   * 扫一遍账本并把遮蔽项对到当前状态；账本上还没有 `activity` 时在有界窗口内继续探测，
   * 窗口走完仍没有才算 ui-chat 缺席，告警一次。
   *
   * 自检只针对「从来没找到过源项」：一旦遮蔽成功过，源项此后消失（ui-chat 被卸载，
   * 或它的条目因崩溃退位）是账本变化的正常结果，撤回即可，再报「未找到」会把一次
   * 成功的接管说成失效。
   */
  const reapply = (): void => {
    if (disposed) return
    let outcome
    try {
      outcome = reconcileShadow(slots, state, withTTFTDuration)
    } catch (error) {
      warn('遮蔽 activity 失败:', error)
      return
    }
    if (outcome === 'install' || outcome === 'replace') installedOnce = true
    // 其余结果都表示源项已就位（或刚被撤回），没有任何要等的条目。
    if (outcome !== 'absent' || installedOnce || missingReported || probeScheduled) return
    probeScheduled = true
    whenLater(MISSING_PROBE_MS, () => {
      probeScheduled = false
      if (disposed || missingReported) return
      attemptsLeft -= 1
      if (attemptsLeft > 0) {
        reapply()
        return
      }
      missingReported = true
      warn(`未找到 ${STATS_SLOT}#${STATS_ID}；统计按钮保持上游原样`)
    })
  }

  if (typeof slots.inject !== 'function') {
    reapply()
    return
  }

  slots.inject(STATS_SLOT, () => {
    reapply()
    const unsubscribe = typeof slots.subscribe === 'function' ? slots.subscribe(STATS_SLOT, reapply) : undefined
    return () => {
      // 卸载后不再对账，也不再推进自检窗口：待触发的那一拍会自行返回。
      disposed = true
      if (typeof unsubscribe === 'function') unsubscribe()
      withdrawShadow(state)
    }
  })

  installContextMeter(slots)
}
