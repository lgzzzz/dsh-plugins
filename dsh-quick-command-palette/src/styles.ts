/**
 * 本插件注入的样式表文本：浮层与设置页各一段。
 *
 * 只用自己的类名（`.dsh-quick-menu-*`），不依赖上游的类名或 DOM 结构；颜色 / 圆角 /
 * 阴影走主题令牌 `--dsw-*` / `--dsh-*`（多数带回退值，`--dsw-font-family` 没有回退），亮色与
 * 深色主题自动跟随。浮层那一份的结构与 `dsh-workspace-session-switcher` 一致，排查时两边可以对照。
 */

/** 浮层的样式（面板、候选行、空态、错误行、底栏）。 */
export const PALETTE_CSS = `
.dsh-quick-menu-overlay {
  /* 筛选输入框与候选行的字号用同一个来源：输入的字号和被搜索的条目保持一致。 */
  --dsh-quick-menu-item-font-size: 14px;
  pointer-events: none;
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top)) 24px 24px;
  font-family: var(--dsw-font-family);
}
.dsh-quick-menu-backdrop {
  pointer-events: auto;
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  backdrop-filter: var(--dsw-mask-blur);
}
.dsh-quick-menu-panel {
  pointer-events: auto;
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  width: min(560px, 100%);
  /* 固定面板高度，不随候选数量或字体度量变化；视口不足时由 max-height 收住。 */
  height: 594px;
  max-height: 100%;
  overflow: hidden;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
}
.dsh-quick-menu-panel:focus {
  outline: none;
}
.dsh-quick-menu-head {
  flex: none;
  box-sizing: border-box;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 18px;
}
.dsh-quick-menu-query {
  flex: 1 1 auto;
  box-sizing: border-box;
  min-width: 0;
  height: 22px;
  margin: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: var(--dsh-quick-menu-item-font-size);
  font-weight: 400;
  line-height: 21px;
}
.dsh-quick-menu-query:focus {
  outline: none;
}
.dsh-quick-menu-subhead {
  flex: none;
  box-sizing: border-box;
  height: 26px;
  padding: 0 18px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-count {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-list {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0 8px 8px;
  list-style: none;
  overflow-y: auto;
}
.dsh-quick-menu-option {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  box-sizing: border-box;
  /* 每个可选行固定 48px；字体行高只影响字形排布，不能把行撑高或压扁。 */
  height: 48px;
  padding: 5px 10px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh-quick-menu-option[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-quick-menu-option[data-action] .dsh-quick-menu-name {
  font-weight: 500;
}
/* 类型角标按行类型分色：操作蓝、入口琥珀、模型绿；状态角标（目录外 / 当前面板）用角标底色。 */
.dsh-quick-menu-option[data-kind='action'] .dsh-quick-menu-badge-type {
  color: var(--dsw-alias-state-business-primary);
}
.dsh-quick-menu-option[data-kind='panel'] .dsh-quick-menu-badge-type {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-quick-menu-option[data-kind='model'] .dsh-quick-menu-badge-type {
  color: var(--dsw-alias-state-success-primary);
}
.dsh-quick-menu-option:hover:not([data-active='true']) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-quick-menu-option:focus {
  outline: none;
}
.dsh-quick-menu-index {
  flex: none;
  width: 20px;
  font-size: 12px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-texts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.dsh-quick-menu-label {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--dsh-quick-menu-item-font-size);
  line-height: 20px;
}
.dsh-quick-menu-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-quick-menu-current {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  /* 反色实心：底色用主题主文字色、文字用它的反色，浅色主题是深底浅字、深色主题是
     浅底深字，文字与底色始终拉满对比，也与描边风格的类型角标区分开。 */
  background: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-label-primary-inverted);
  font-size: 11px;
  line-height: 18px;
  font-weight: 500;
}
.dsh-quick-menu-badge {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 11px;
  line-height: 17px;
}
.dsh-quick-menu-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-enter {
  flex: none;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-empty {
  flex: 1 1 auto;
  min-height: 0;
  box-sizing: border-box;
  overflow-y: auto;
  padding: 8px 18px 18px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-status {
  position: absolute;
  z-index: 2;
  right: 0;
  bottom: 0;
  left: 0;
  box-sizing: border-box;
  height: 40px;
  overflow-y: auto;
  padding: 4px 18px 0;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  line-height: 18px;
}
.dsh-quick-menu-status:empty {
  display: none;
}
.dsh-quick-menu-error {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-quick-menu-pending {
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-foot {
  flex: none;
  box-sizing: border-box;
  height: 40px;
  display: flex;
  align-items: center;
  gap: 14px;
  overflow: hidden;
  padding: 0 18px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
}
`

/** 设置页的样式。 */
export const SETTINGS_CSS = `
.dsh-quick-menu-settings {
  display: flex;
  flex-direction: column;
  gap: 18px;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
}
.dsh-quick-menu-settings-title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
}
.dsh-quick-menu-settings-intro {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-quick-menu-settings-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.dsh-quick-menu-settings-subtitle {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 22px;
}
.dsh-quick-menu-settings-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-settings-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-quick-menu-settings-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-quick-menu-settings-texts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.dsh-quick-menu-settings-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 14px;
  line-height: 22px;
}
.dsh-quick-menu-settings-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
}
.dsh-quick-menu-settings-id {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-settings-badge {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 11px;
  line-height: 17px;
}
.dsh-quick-menu-settings-current {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 18px;
}
.dsh-quick-menu-settings-button {
  flex: none;
  box-sizing: border-box;
  min-height: 28px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-quick-menu-settings-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-quick-menu-settings-button:disabled {
  cursor: default;
  opacity: 0.5;
}
.dsh-quick-menu-settings-button:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-quick-menu-settings-button-danger {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-quick-menu-settings-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dsh-quick-menu-settings-note,
.dsh-quick-menu-settings-empty {
  margin: 0;
  padding: 12px 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-quick-menu-settings-error {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}
.dsh-quick-menu-settings-catalog {
  display: flex;
  flex-direction: column;
  gap: 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding-top: 14px;
}
.dsh-quick-menu-settings-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-quick-menu-settings-group-title {
  margin: 0 0 4px;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-quick-menu-settings-model {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 0;
}
.dsh-quick-menu-settings-model-texts {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1;
  min-width: 0;
}
.dsh-quick-menu-settings-model-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
}
.dsh-quick-menu-settings-model-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
}
.dsh-quick-menu-settings-model-id {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
`
