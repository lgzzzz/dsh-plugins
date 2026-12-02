/**
 * 浏览器入口：改动视图的默认呈现。
 *
 * 装上后：指定入口（改动卡片标题、会话面板那行「本地变更」）打开时默认全屏，其余任何打开
 * 右栏的入口默认非全屏；审查标签页按面板呈现方式默认分栏，并默认自动换行。
 *
 * 本插件的存在就是行为开关：从 profile 里移除本包，全部行为立即回到上游默认。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installChangesOpenDefaults } from './install.ts'
import { name } from './runtime.ts'

export { name }

export function apply(ctx: Context): void {
  ctx.inject(['sidebarRight'], (scope) => {
    scope.effect(
      () => installChangesOpenDefaults(scope),
      `${name}: changes open defaults`,
    )
  })
}
