/**
 * 浏览器半部入口：注册词条、左侧栏入口（`sidebar.panellist`）、主面板（`main`）与
 * 全局新邮件通知（`shell.overlay`）。
 *
 * 侧栏 id 与主面板 key 都是 `email`：点左侧栏信封图标即切到邮箱面板。面板数据全部走
 * 同源 `/email-api/*`，视觉只消费 `--dsw-alias-*` 令牌；样式经 CSS Modules 由共享构建
 * 预设注入，本文件不手工创建 `<style>` 标签。
 */

import type { Context } from '@deepseek-ai/cordis'
// 仅类型：把 `ctx.slots` / `ctx.locale` 与 `main` / `sidebar.panellist` 的槽契约带进程序。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { dictionaries } from './locale.ts'
import { LocaleProvider, createLocaleFace } from './locale-context.tsx'
import { MailIcon } from './MailIcon.tsx'
import { MailNotifier } from './MailNotifier.tsx'
import { MailPanel } from './Panel.tsx'

/** 侧栏 id 与主面板 key，两者必须一致：侧栏按钮按该 id 选中主栏面板。 */
const PANEL_ID = 'email'

/** 面板词条的命名空间。 */
const LOCALE_NS = 'email.page'

/** 侧栏位置：排在已有插件之后。 */
const PANEL_ORDER = 50

export const inject = ['slots', 'locale', 'layout']

/**
 * 客户端半部：注册词条、侧栏入口与主面板。
 * @param ctx - 客户端 Context，携带 `slots` 与 `locale`。
 */
export function apply(ctx: Context): void {
  const face = createLocaleFace(ctx, LOCALE_NS)
  const dicts = dictionaries()

  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'zh', dicts.zh), 'dsh-qq-mail: zh dictionary')
  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'en', dicts.en), 'dsh-qq-mail: en dictionary')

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
          MailIcon,
        ),
      ),
    'dsh-qq-mail: sidebar entry',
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
              <MailPanel />
            </LocaleProvider>
          ),
        ),
    ),
    'dsh-qq-mail: main panel',
  )

  // 全局新邮件通知：始终建立 SSE 订阅，只在 reason='new' 时提示（不被邮箱面板是否打开影响）。
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'email.notifier',
            order: PANEL_ORDER,
          },
          () => (
            <LocaleProvider face={face}>
              <MailNotifier onOpenMailbox={() => { ctx.layout.selectPanel(PANEL_ID as MainPanelId) }} />
            </LocaleProvider>
          ),
        ),
      ),
    'dsh-qq-mail: mail notifier',
  )
}
