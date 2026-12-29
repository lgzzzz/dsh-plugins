/**
 * 卡片样式：类名统一 `dsh-root-password-*` 前缀，颜色只用宿主主题令牌 `--dsw-alias-*` /
 * `--dsw-*`，深浅色自动跟随。卡片内所有文字统一 14px / 22px（标题、说明、标签、命令、输入框、
 * 按钮与底部信息一致），层级只由字重、颜色与等宽字体区分；圆角与焦点环尽量对齐 DSH 自带的
 * Modal / 表单控件；遮罩与卡片通过文档 portal 挂到 body，不再受 `shell.overlay` 所在层
 * stacking context 限制。
 */

/** 样式表文本。 */
export const CARD_CSS = `
.dsh-root-password-overlay {
  pointer-events: none;
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px 24px;
  font-family: var(--dsw-font-family);
}
.dsh-root-password-backdrop {
  pointer-events: auto;
  position: absolute;
  inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  background: var(--dsw-alias-bg-mask-1);
  backdrop-filter: var(--dsw-mask-blur);
}
.dsh-root-password-card {
  pointer-events: auto;
  position: relative;
  z-index: 1;
  box-sizing: border-box;
  width: min(640px, 100%);
  max-height: 100%;
  overflow-y: auto;
  padding: 24px;
  border-radius: var(--dsw-radius-panel, var(--dsw-radius-lg, 12px));
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  box-shadow: var(--dsw-elevation-prominent);
}
.dsh-root-password-card:focus {
  outline: none;
}
.dsh-root-password-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin: 0;
}
.dsh-root-password-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.dsh-root-password-title {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-root-password-attempt {
  flex: none;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-root-password-intro {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-root-password-warning,
.dsh-root-password-insecure,
.dsh-root-password-last-error,
.dsh-root-password-offline {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 14px;
  line-height: 22px;
  overflow-wrap: anywhere;
}
.dsh-root-password-warning,
.dsh-root-password-offline {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.dsh-root-password-insecure,
.dsh-root-password-last-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-root-password-meta {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 4px 10px;
  font-size: 14px;
  line-height: 22px;
}
.dsh-root-password-meta-label {
  color: var(--dsw-alias-label-secondary);
}
.dsh-root-password-meta-value {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  overflow-wrap: anywhere;
}
.dsh-root-password-description {
  font-family: var(--dsw-font-family);
}
.dsh-root-password-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-root-password-label {
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-root-password-params {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-root-password-param-key {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
}
.dsh-root-password-param-value {
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-root-password-param-empty {
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-root-password-approval-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--dsw-alias-state-warn-primary);
  font-size: 14px;
  line-height: 22px;
}
.dsh-root-password-approval-strip-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}
.dsh-root-password-subject {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
}
.dsh-root-password-subject img {
  flex: none;
  width: 40px;
  height: 40px;
  object-fit: contain;
  border-radius: 8px;
}
.dsh-root-password-subject strong {
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dsh-root-password-intent-warning {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
  font-size: 14px;
  line-height: 22px;
}
.dsh-root-password-intent-warning > summary {
  cursor: pointer;
}
.dsh-root-password-intent-warning-title {
  margin-top: 8px;
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dsh-root-password-intent-warning p {
  margin: 8px 0 0;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-root-password-remember {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 14px;
  line-height: 22px;
}
.dsh-root-password-remember input {
  flex: none;
  margin: 4px 0 0;
}
.dsh-root-password-command {
  margin: 0;
  padding: 10px 12px;
  max-height: 220px;
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 14px;
  line-height: 22px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh-root-password-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh-root-password-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 36px;
  box-sizing: border-box;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
}
.dsh-root-password-input:focus {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-root-password-input:disabled {
  opacity: 0.5;
}
.dsh-root-password-eye {
  flex: none;
  height: 36px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 14px;
  cursor: pointer;
}
.dsh-root-password-eye:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-root-password-eye:disabled {
  opacity: 0.5;
  cursor: default;
}
.dsh-root-password-error {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-state-error-primary);
}
.dsh-root-password-foot {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-root-password-expired {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-root-password-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.dsh-root-password-button {
  height: 36px;
  padding: 0 16px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  cursor: pointer;
}
.dsh-root-password-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-root-password-button:disabled {
  opacity: 0.5;
  cursor: default;
}
.dsh-root-password-primary {
  border-color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-label-primary-inverted);
}
.dsh-root-password-primary:hover:not(:disabled) {
  background: var(--dsw-alias-label-primary);
  opacity: 0.88;
}
.dsh-root-password-button:focus-visible,
.dsh-root-password-eye:focus-visible,
.dsh-root-password-command:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
/* 所有卡片（sudo / root、工具审批与 approval-intent question）的文字统一 14px / 22px，
   由卡片基础样式与各元素样式共同保证；层级仍由字重、颜色与等宽字体区分。 */
/* 工具审批卡的说明行用主标签色提高可读性；sudo / root 与 approval-intent question 卡仍用次级标签色。 */
.dsh-root-password-card[data-root-password-source="approval"][data-root-password-kind="tool-approval"] .dsh-root-password-intro {
  color: var(--dsw-alias-label-primary);
}
/* 触屏粗指针也不再给输入框单设 16px：卡片内文字统一 14px / 22px。 */
.dsh-root-password-composer-placeholder {
  box-sizing: border-box;
  margin: 0;
  padding: 12px 14px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 20px;
}
`

/**
 * 把样式表挂到 `<head>`，返回卸载时移除它的清理函数。
 * @returns 清理函数。
 */
export function installStyleTag(): () => void {
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-global-approval-queue'
  tag.textContent = CARD_CSS
  document.head.appendChild(tag)
  return () => tag.remove()
}
