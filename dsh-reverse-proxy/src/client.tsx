/**
 * 浏览器半部：左侧栏图标（`sidebar.panellist`，id `reverse-proxy`）与主面板（`main`，同名 key）。
 * 面板同源轮询 `/reverse-proxy-api/state`，状态每 2 秒刷新一次，页面隐藏时暂停。
 */

import type { Context } from '@deepseek-ai/cordis'
// 仅类型：把 ctx.slots / ctx.locale 与 sidebar.panellist / main 的槽契约带进程序。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { PanelIcon } from './ui/PanelIcon.tsx'
import { ReverseProxyPanel } from './ui/Panel.tsx'
import { createLocaleFace, LocaleProvider } from './ui/locale-context.tsx'
import { dictionaries } from './ui/locale.ts'

/** 侧栏 id 与主面板 key，两者必须一致：侧栏按钮按该 id 选中主栏面板。 */
const PANEL_ID = 'reverse-proxy'

/** 面板词条的命名空间。 */
const LOCALE_NS = 'reverse-proxy.panel'

/** 侧栏位置：排在已使用的 0 / 10 / 20 / 30 之后。 */
const PANEL_ORDER = 40

export const inject = ['slots', 'locale']

/**
 * 客户端半部：注册词条、侧栏入口与主面板。
 * @param ctx - 客户端 Context，携带 `slots` 与 `locale`。
 */
export function apply(ctx: Context): void {
  const face = createLocaleFace(ctx, LOCALE_NS)
  const dicts = dictionaries()

  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'zh', dicts.zh), 'dsh-reverse-proxy: zh dictionary')
  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'en', dicts.en), 'dsh-reverse-proxy: en dictionary')

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: PANEL_ORDER,
            label: () => face.translate('panel'),
          },
          PanelIcon,
        ),
      ),
    'dsh-reverse-proxy: sidebar entry',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
          },
          () => (
            <LocaleProvider face={face}>
              <ReverseProxyPanel />
            </LocaleProvider>
          ),
        ),
      ),
    'dsh-reverse-proxy: main panel',
  )
}
