/**
 * 浏览器半部：挂一条样式表（`css-reading.ts`），并在手机档装上轮次按钮（`turn-controls.ts`）。
 *
 * 样式表里的规则是纯呈现调整：轮次导航轨道常显、提问卡片整条标题栏可点、
 * 编辑 / 写入 / apply_patch 工具行的体量后缀隐藏；另一条只在手机档（粗指针且 ≤1023px）把
 * 轨道整条藏起来、把三枚按钮交给轮次控件；手机竖屏再把这些按钮通过 `conversation.input.left`
 * 槽位放进输入栏工具行的左侧。
 *
 * 轮次控件只在手机档安装：桌面（细指针或 ≥1024 触屏）既不挂按钮也不挂观察器。折叠能力来自
 * `dsh-turn-process-display-control` 的客户端服务，插件被关掉时服务消失、中间按钮置灰。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import type { TurnProcessCollapseFace } from './collapse.ts'
import { CSS } from './css-reading.ts'
import { en, NS, zh } from './locales.ts'
import { PHONE_PORTRAIT_QUERY, TOUCH_QUERY } from './rail.ts'
import { name } from './runtime.ts'
import { installTurnControls } from './turn-controls.ts'
import type { TurnControlDocumentLike, TurnControls } from './turn-controls.ts'
import { TurnControlsSeat } from './turn-controls-seat.ts'

export { name }

/** 客户端插件主体：装样式表；手机档再装轮次按钮，卸载时一起摘掉。 */
export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as StyleDocumentLike & TurnControlDocumentLike
  if (typeof ctx?.effect !== 'function') {
    installStyleTag(doc, name, CSS)
    return
  }
  ctx.effect(() => installStyleTag(doc, name, CSS), `${name}: styles`)

  // InputBar 工具行的官方扩展点：conversation.input.left（list / session）渲染在 .tools 内、
  // 权限 / 计划（.modes）之后、.trailing（模型）之前。这里只挂一个零布局宿主 span；按钮由
  // turn-controls.ts 在手机竖屏挂进宿主。order -10 让本项排在同样注册在 input.left 的
  // agent-preset 芯片（默认 order 0）之前；桌面与其它粗指针档宿主保持为空，不影响输入栏布局。
  ctx.inject(['slots'], (scope) => {
    scope.slots.inject('conversation.input.left', () => scope.slots.register({
      name: 'conversation.input.left',
      id: 'turn-controls',
      order: -10,
    }, TurnControlsSeat))
  })

  let collapse: TurnProcessCollapseFace | null = null
  let controls: TurnControls | null = null
  const resync = (): void => { controls?.sync() }

  // 折叠能力来自 dsh-turn-process-display-control 的客户端服务；那个插件没启用时服务永远不就绪，
  // 中间按钮保持置灰。
  ctx.inject(['turnProcessDisplayControl'], (scope) => {
    scope.effect(() => {
      collapse = (scope.get('turnProcessDisplayControl') as TurnProcessCollapseFace | undefined) ?? null
      resync()
      return () => {
        collapse = null
        resync()
      }
    }, `${name}: collapse service`)
  })

  // 文案：字典注册后按当前语言取按钮名；语言切换时页面会重排，按钮文案在下次同步里跟上。
  ctx.inject(['locale'], (scope) => {
    scope.effect(() => scope.locale.register(NS, { zh, en }), `${name}: dictionaries`)
    const t = scope.locale.bind(NS)
    scope.effect(() => {
      const media = typeof matchMedia === 'function' ? matchMedia(TOUCH_QUERY) : null
      const portrait = typeof matchMedia === 'function' ? matchMedia(PHONE_PORTRAIT_QUERY) : null
      if (media === null) return () => {}
      let installed: TurnControls | null = null
      const update = (): void => {
        if (media.matches && installed === null) {
          installed = installTurnControls({
            doc,
            t,
            collapse: () => collapse,
            isPhonePortrait: () => portrait?.matches === true,
          })
          controls = installed
        } else if (!media.matches && installed !== null) {
          installed.dispose()
          installed = null
          controls = null
        }
      }
      const onPortraitChange = (): void => { installed?.sync() }
      if (typeof media.addEventListener === 'function') media.addEventListener('change', update)
      if (typeof portrait?.addEventListener === 'function') portrait.addEventListener('change', onPortraitChange)
      update()
      return () => {
        if (typeof media.removeEventListener === 'function') media.removeEventListener('change', update)
        if (typeof portrait?.removeEventListener === 'function') portrait.removeEventListener('change', onPortraitChange)
        installed?.dispose()
        installed = null
        controls = null
      }
    }, `${name}: turn controls`)
  })
}
