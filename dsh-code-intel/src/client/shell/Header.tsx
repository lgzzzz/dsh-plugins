/** 右栏代码页头：路径、转到定义、引用、更多菜单、刷新与文件树 toggle 座位。 */
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CodeIntelKey } from '../locale.ts'
import type { CommandAvailability, CommandState, MenuCommandId, MenuEntryModel } from './commands.ts'
import { splitPath } from './logic.ts'
import { MoreMenu, type MoreMenuItem } from './MoreMenu.tsx'
import { DefinitionIcon, FileCodeIcon, MoreIcon, ReferencesIcon, RefreshIcon } from './Icons.tsx'
import css from './CodeIntel.module.css'

/** 页头 props。 */
export interface HeaderProps {
  readonly path: string
  readonly availability: CommandAvailability
  readonly menu: readonly MenuEntryModel[]
  readonly onGotoDefinition: () => void
  readonly onReferences: () => void
  readonly onOutline: () => void
  readonly onProblems: () => void
  readonly onReload: () => void
  readonly onRestart: () => void
  readonly onCopyPath: () => void
  readonly onOpenPreview: () => void
  readonly navigatorToggle: ReactNode
  readonly t: TranslateNS<'codeIntel'>
}

function ToolButton({
  action, label, reason, enabled, onClick, children, shortcut,
}: {
  readonly action: string
  readonly label: string
  readonly reason: string | undefined
  readonly enabled: boolean
  readonly onClick: () => void
  readonly children: ReactNode
  readonly shortcut?: string
}): ReactNode {
  return (
    <button
      type="button"
      className={css.tool}
      aria-label={label}
      title={reason ?? label}
      aria-description={reason}
      aria-keyshortcuts={shortcut}
      disabled={!enabled}
      onClick={onClick}
      data-code-intel-action={action}
    >
      {children}
    </button>
  )
}

/** 页头组件。 */
export function Header({
  path, availability, menu, onGotoDefinition, onReferences, onOutline, onProblems,
  onReload, onRestart, onCopyPath, onOpenPreview, navigatorToggle, t,
}: HeaderProps): ReactNode {
  const { directory, name } = splitPath(path)
  const reasonOf = (state: CommandState): string | undefined => (state.reason === undefined ? undefined : t(state.reason))
  const labelOf = (key: CodeIntelKey): string => t(key)
  const handlers: Readonly<Record<MenuCommandId, () => void>> = {
    outline: onOutline,
    problems: onProblems,
    reload: onReload,
    restart: onRestart,
    copyPath: onCopyPath,
    preview: onOpenPreview,
  }
  const menuItems: readonly MoreMenuItem[] = menu.map((entry) => {
    const reason = entry.reason === undefined ? undefined : t(entry.reason)
    return {
      id: entry.id,
      label: labelOf(entry.labelKey),
      disabled: !entry.enabled,
      ...(reason === undefined ? {} : { reason }),
      onSelect: handlers[entry.id],
    }
  })
  return (
    <header className={css.header} data-code-intel-header>
      <span className={css.path} title={path} data-code-intel-path>
        <span className={css.pathIcon}><FileCodeIcon /></span>
        {directory !== '' && <span className={css.pathDir}>{directory}</span>}
        <span className={css.pathName}>{name}</span>
      </span>
      <div className={css.tools}>
        <ToolButton
          action="definition"
          label={t('action.gotoDefinition')}
          reason={reasonOf(availability.gotoDefinition)}
          enabled={availability.gotoDefinition.enabled}
          onClick={onGotoDefinition}
        >
          <DefinitionIcon />
        </ToolButton>
        <ToolButton
          action="references"
          label={t('action.references')}
          reason={reasonOf(availability.references)}
          enabled={availability.references.enabled}
          onClick={onReferences}
          shortcut="Shift+F12"
        >
          <ReferencesIcon />
        </ToolButton>
        <MoreMenu
          label={t('action.more')}
          menuAriaLabel={t('aria.menu')}
          items={menuItems}
          icon={<MoreIcon />}
        />
        <ToolButton
          action="reload"
          label={t('action.refresh')}
          reason={reasonOf(availability.reload)}
          enabled={availability.reload.enabled}
          onClick={onReload}
        >
          <RefreshIcon />
        </ToolButton>
      </div>
      {navigatorToggle}
    </header>
  )
}
