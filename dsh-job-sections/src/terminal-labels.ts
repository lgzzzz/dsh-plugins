/**
 * 终端卡片的词条绑定：把本插件字典命名空间里的 `terminal.*` / 输出提示翻成
 * `TerminalBlock` 要的那份 `TerminalBlockLabels`。
 *
 * 纯映射，不碰 React：面板组件与测试都直接调它。
 */

import type { TerminalBlockLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'

/**
 * 组一份终端卡片词条。
 * @param t - 绑定到本插件命名空间的翻译函数。
 * @returns `TerminalBlock` 需要的全部标签。
 */
export function terminalLabels(t: TranslateNS<typeof NS>): TerminalBlockLabels {
  return {
    commandLine: line => t('terminal.commandLine', { n: line }),
    signal: signal => t('terminal.signal', { signal }),
    exitCode: code => t('terminal.exitCode', { code }),
    noExitCode: t('terminal.noExitCode'),
    running: t('terminal.running'),
    failed: t('terminal.failed'),
    done: t('terminal.done'),
    copy: t('terminal.copy'),
    copied: t('terminal.copied'),
    noOutput: t('terminal.noOutput'),
    collapseAria: t('terminal.collapseAria'),
    collapse: t('terminal.collapse'),
    // 面板不设行数上限（靠固定高度滚动），两个展开控件不会被渲染；标签仍要给出以满足契约。
    expandAria: hidden => t('terminal.expandAria', { hidden }),
    expand: hidden => t('terminal.expand', { hidden }),
  }
}
