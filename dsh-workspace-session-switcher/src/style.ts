/**
 * 浮层自己的样式表与类名。
 *
 * 高度预算、指针与滚轮的处理见 `overlay.tsx`；颜色只取 `--dsw-alias-*` 主题令牌，
 * 亮/暗主题随宿主切换。类名全部带本插件前缀，节点随插件 fiber 卸载一起移除。
 */

import { name } from './runtime.ts'

/** 本插件使用的类名（全部带插件前缀）。 */
export const CLASS = {
  overlay: 'dsh-workspace-quick-switch-overlay',
  backdrop: 'dsh-workspace-quick-switch-backdrop',
  panel: 'dsh-workspace-quick-switch-panel',
  head: 'dsh-workspace-quick-switch-head',
  title: 'dsh-workspace-quick-switch-title',
  count: 'dsh-workspace-quick-switch-count',
  list: 'dsh-workspace-quick-switch-list',
  option: 'dsh-workspace-quick-switch-option',
  index: 'dsh-workspace-quick-switch-index',
  texts: 'dsh-workspace-quick-switch-texts',
  label: 'dsh-workspace-quick-switch-label',
  name: 'dsh-workspace-quick-switch-name',
  current: 'dsh-workspace-quick-switch-current',
  badge: 'dsh-workspace-quick-switch-badge',
  path: 'dsh-workspace-quick-switch-path',
  enter: 'dsh-workspace-quick-switch-enter',
  empty: 'dsh-workspace-quick-switch-empty',
  foot: 'dsh-workspace-quick-switch-foot',
} as const

export const PALETTE_CSS = `
.dsh-workspace-quick-switch-overlay {
  pointer-events: none;
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px 24px;
  font-family: var(--dsw-font-family);
}
.dsh-workspace-quick-switch-backdrop {
  pointer-events: auto;
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  backdrop-filter: var(--dsw-mask-blur, none);
}
.dsh-workspace-quick-switch-panel {
  pointer-events: auto;
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  width: min(520px, 100%);
  /* 固定面板高度，不随候选数量或字体度量变化；视口不足时由 max-height 收住。 */
  height: 594px;
  max-height: 100%;
  overflow: hidden;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
}
.dsh-workspace-quick-switch-panel:focus {
  outline: none;
}
.dsh-workspace-quick-switch-head {
  flex: none;
  box-sizing: border-box;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 18px;
}
.dsh-workspace-quick-switch-title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-workspace-quick-switch-count {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-workspace-quick-switch-list {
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
.dsh-workspace-quick-switch-option {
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
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh-workspace-quick-switch-option[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-workspace-quick-switch-option:hover:not([data-active='true']) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-workspace-quick-switch-option:focus {
  outline: none;
}
.dsh-workspace-quick-switch-index {
  flex: none;
  width: 20px;
  font-size: 12px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-workspace-quick-switch-texts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.dsh-workspace-quick-switch-label {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 14px;
  line-height: 20px;
}
.dsh-workspace-quick-switch-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-workspace-quick-switch-current {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 18px;
}
.dsh-workspace-quick-switch-badge {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 17px;
}
.dsh-workspace-quick-switch-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-workspace-quick-switch-enter {
  flex: none;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-workspace-quick-switch-empty {
  flex: 1 1 auto;
  min-height: 0;
  box-sizing: border-box;
  overflow-y: auto;
  padding: 8px 18px 18px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-workspace-quick-switch-foot {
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

/** 往 `<head>` 挂一张样式表，并返回移除它的函数。 */
export function installStyleTag(): () => void {
  const tag = document.createElement('style')
  tag.dataset.plugin = name
  tag.textContent = PALETTE_CSS
  document.head.appendChild(tag)
  return () => tag.remove()
}
