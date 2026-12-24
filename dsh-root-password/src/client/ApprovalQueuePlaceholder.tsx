/**
 * `conversation.composer` 链上的审批占位。
 *
 * 统一等待队列把审批画在 `shell.overlay` 的全局模态卡片里，所以这里只放一条无按钮的短占位，
 * 以 priority 0 压过 dsh-client-ui-approval 的 composer 卡片（priority 1），避免同一审批出现两次。
 * 只匹配 `kind === 'approval'`，question / plan-review 仍由原插件处理。
 */
import type { ReactElement } from 'react'
import type { Translate } from './locale.ts'

/** 占位只需要翻译函数。 */
export interface ApprovalQueuePlaceholderProps {
  readonly t: Translate
}

/**
 * 审批已在全局等待队列中处理的占位。
 * @param props - 翻译函数。
 * @returns 无按钮的短占位。
 */
export function ApprovalQueuePlaceholder({ t }: ApprovalQueuePlaceholderProps): ReactElement {
  return (
    <div
      className="dsh-root-password-composer-placeholder"
      role="status"
      data-root-password-approval-placeholder=""
    >
      {t('approvalQueuePlaceholder')}
    </div>
  )
}
