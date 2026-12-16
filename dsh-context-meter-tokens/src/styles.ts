/**
 * 插件样式：自己的上下文占用控件（复制上游 `ContextMeter` 的视觉与几何，改用插件前缀
 * 类名）以及隐藏上游 `ContextMeter` 的规则。
 *
 * 隐藏规则只在 `conversation.composer.dock` 里已经出现本插件根节点时生效，并通过
 * `:not([data-dsh-context-meter-tokens])` 排除自身。上游根节点是 dock 的直接子元素
 * `span[class$="_root"]`（CSS Module 哈希类名以 `_root` 结尾），后备选择器按结构识别
 * 带圆环按钮的 dock 子项。任一上游结构改名时，`contract.json` 的静态校验会提前失败。
 */

/** 本插件根节点上的标记属性。 */
export const ROOT_MARKER_ATTR = 'data-dsh-context-meter-tokens'

/** 本插件使用的类名（全部带插件前缀）。 */
export const CLASS = {
  root: 'dsh-context-meter-tokens__root',
  trigger: 'dsh-context-meter-tokens__trigger',
  track: 'dsh-context-meter-tokens__track',
  fill: 'dsh-context-meter-tokens__fill',
  panel: 'dsh-context-meter-tokens__panel',
  header: 'dsh-context-meter-tokens__header',
  figures: 'dsh-context-meter-tokens__figures',
  percent: 'dsh-context-meter-tokens__percent',
  headline: 'dsh-context-meter-tokens__headline',
  bar: 'dsh-context-meter-tokens__bar',
  segment: 'dsh-context-meter-tokens__segment',
  swatch: 'dsh-context-meter-tokens__swatch',
  colorSystem: 'dsh-context-meter-tokens__colorSystem',
  colorTools: 'dsh-context-meter-tokens__colorTools',
  colorMessages: 'dsh-context-meter-tokens__colorMessages',
  rows: 'dsh-context-meter-tokens__rows',
  row: 'dsh-context-meter-tokens__row',
  tip: 'dsh-context-meter-tokens__tip',
} as const

/** 安装到文档里的样式文本。 */
export const CSS = `
/* 隐藏上游 ContextMeter：只在本插件根节点已渲染时生效，且不命中自身。
   槽条目会被渲染器包在 display:contents 的 Anchor 里，所以本插件根节点是 dock 的后代，
   上游 ContextMeter 则由 InputBar 直接渲染为 dock 的直接子元素。 */
[data-composer-dock]:has([${ROOT_MARKER_ATTR}]) > span[class$="_root"]:not([${ROOT_MARKER_ATTR}]),
[data-composer-dock]:has([${ROOT_MARKER_ATTR}]) > span:not([${ROOT_MARKER_ATTR}]):has(button[aria-haspopup="dialog"] svg circle) {
  display: none;
}

.${CLASS.root} {
  display: inline-flex;
  flex: none;
}

.${CLASS.trigger} {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  padding: 1px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: nowrap;
  cursor: pointer;
}

.${CLASS.trigger}[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}

@media (hover: hover) {
  .${CLASS.trigger}:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}

.${CLASS.track} {
  fill: none;
  stroke: var(--dsw-alias-border-l3);
  stroke-width: 2;
}

.${CLASS.fill} {
  fill: none;
  stroke: var(--dsw-alias-label-tertiary);
  stroke-width: 2;
  stroke-linecap: round;
}

.${CLASS.panel} {
  position: fixed;
  z-index: 1100;
  box-sizing: border-box;
  width: min(264px, calc(100vw - 24px));
  padding: 12px;
  border: 0;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-specific-menu);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-prominent);
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  cursor: default;
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px)));
  overflow-x: hidden;
  overflow-y: auto;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: anchor(left);
  right: 12px;
  position-try-fallbacks: --dsh-context-meter-tokens-window, --dsh-context-meter-tokens-opposite, --dsh-context-meter-tokens-wide-opposite, --dsh-context-meter-tokens-tall, --dsh-context-meter-tokens-viewport;
  align-self: end;
  justify-self: start;
  height: fit-content;
  min-height: 0;
  margin: 0;
}

.${CLASS.header} {
  display: flex;
  align-items: center;
  gap: 6px;
}

.${CLASS.figures} {
  margin-left: auto;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.${CLASS.percent} {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.${CLASS.headline} {
  color: var(--dsw-alias-label-tertiary);
}

.${CLASS.headline}:empty {
  display: none;
}

.${CLASS.bar} {
  display: flex;
  gap: 1px;
  margin: 10px 0 12px;
  height: 4px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-interactive-bg-hover);
  overflow: hidden;
}

.${CLASS.segment} {
  flex: none;
  min-width: 2px;
  height: 100%;
  border-radius: 1px;
  background: var(--meter-tint, var(--dsw-alias-label-tertiary));
}

.${CLASS.swatch} {
  display: inline-block;
  margin-right: 6px;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--meter-tint);
  vertical-align: baseline;
}

.${CLASS.colorSystem} {
  --meter-tint: var(--dsw-alias-chart-system);
}

.${CLASS.colorTools} {
  --meter-tint: var(--dsw-alias-chart-tools);
}

.${CLASS.colorMessages} {
  --meter-tint: var(--dsw-alias-chart-messages);
}

.${CLASS.rows} {
  margin: 6px 0 0;
}

.${CLASS.row} {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 0;
}

.${CLASS.row} dt {
  color: var(--dsw-alias-label-secondary);
}

.${CLASS.row} dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.${CLASS.tip} {
  position: fixed;
  z-index: 1100;
  box-sizing: border-box;
  width: max-content;
  max-width: min(50vw, calc(100vw - 24px));
  max-height: calc(100vh - 24px);
  overflow: auto;
  padding: 3px 7px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-tooltip-bg);
  color: var(--dsw-alias-tooltip-label);
  font-size: 13px;
  line-height: 20px;
  white-space: pre-line;
  overflow-wrap: break-word;
  pointer-events: none;
  bottom: calc(anchor(top) + 8px);
  left: anchor(center);
  transform: translateX(-50%);
  animation: dsh-context-meter-tokens-tip-in 150ms var(--ds-ease-in-out);
}

@keyframes dsh-context-meter-tokens-tip-in {
  from { opacity: 0; }
}

@media (prefers-reduced-motion: reduce) {
  .${CLASS.tip} {
    animation: none;
  }
}

@position-try --dsh-context-meter-tokens-window {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: 12px;
  right: 12px;
  margin: 0;
  align-self: safe end;
  justify-self: safe end;
}

@position-try --dsh-context-meter-tokens-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  align-self: start;
}

@position-try --dsh-context-meter-tokens-wide-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  left: 12px;
  right: 12px;
  align-self: start;
  justify-self: safe end;
}

@position-try --dsh-context-meter-tokens-tall {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: 12px;
  left: anchor(left);
  right: 12px;
  margin: 0;
  align-self: safe start;
  justify-self: start;
}

@position-try --dsh-context-meter-tokens-viewport {
  position-area: none;
  inset: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;
  margin: 0;
  align-self: safe start;
  justify-self: safe end;
}
`
