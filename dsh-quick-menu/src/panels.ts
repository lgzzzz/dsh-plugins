/**
 * 左侧栏入口的纯投影层：把 `sidebar.panellist` 的注册项投影成快捷菜单里的可确认行。
 *
 * 左侧栏的每一枚面板按钮都来自槽位 `sidebar.panellist` 的一个注册项（`id` 与 `main` 槽的
 * key 同名、`order` 是行序、`label` 可能是按当前语言现算的 thunk）。快捷菜单把这些入口排成
 * 普通的 {@link PaletteRow}：`key` 用 `panel:` 前缀，和快捷操作行（`action:`）与模型行
 * （JSON 数组）不会撞车；确认一行就是把中央栏切到那个面板（`layout.selectPanel`），与点
 * 左侧栏那枚按钮等价。
 *
 * 本文件不 import React、不碰 DOM，也不读任何上游服务：入口列表由 `client.ts` 从槽位表读
 * 出来交进来，测试可以直接驱动这些规则。
 */
import { ZH_PANEL_TEXTS } from './locales.ts'
import type { PaletteRow } from './palette.ts'

/** 入口行的稳定 key 前缀（后面接面板 id）。 */
export const PANEL_ROW_PREFIX = 'panel:'

/** 入口行的可见文案。 */
export interface PanelTexts {
  /** 行上常驻的角标。 */
  readonly panelBadge: string
  /** 当前正在查看这个面板时追加的角标。 */
  readonly panelCurrent: string
}

/** 左侧栏的一个入口（由 `sidebar.panellist` 的一个注册项收窄而来）。 */
export interface PanelEntry {
  /** 面板 id，同时也是 `main` 槽的 key。 */
  readonly id: string
  /** 左侧栏与菜单里显示的名字。 */
  readonly label: string
  /** 左侧栏里的行序。 */
  readonly order: number
}

/**
 * 入口行对应的面板 id；不是入口行时返回 null。
 * @param key - 浮层行的稳定 key。
 * @returns 面板 id，或 null。
 */
export function panelOfKey(key: string): string | null {
  return key.startsWith(PANEL_ROW_PREFIX) ? key.slice(PANEL_ROW_PREFIX.length) : null
}

/**
 * 一行是不是左侧栏入口。
 * @param row - 浮层行。
 * @returns 是入口行时为 true。
 */
export function isPanelRow(row: PaletteRow): boolean {
  return panelOfKey(row.key) !== null
}

/**
 * 候选里入口行的个数（标题右侧的计数用它把入口与模型、操作分开报）。
 * @param rows - 全部候选。
 * @returns 入口行的个数。
 */
export function panelRowCount(rows: readonly PaletteRow[]): number {
  return rows.reduce((count, row) => count + (isPanelRow(row) ? 1 : 0), 0)
}

/**
 * 把左侧栏入口投影成菜单行。
 *
 * 顺序照抄调用方给的顺序（`client.ts` 已按 `order` 排过）；副标题是面板 id —— 与模型行用
 * id 做副标题同一个约定。当前正在查看的面板多一枚「当前面板」角标，但**不用**模型的
 * `current` 标记：那个标记在菜单里表示「会话当前使用的模型」，两者含义不同。
 * @param entries - 左侧栏入口，已排序。
 * @param activeId - 中央栏当前显示的面板 id；停在对话主视图（null）时没有行命中。
 * @param texts - 可见文案；默认简体中文。
 * @returns 菜单行。
 */
export function panelRows(
  entries: readonly PanelEntry[],
  activeId: string | null,
  texts: PanelTexts = ZH_PANEL_TEXTS,
): PaletteRow[] {
  return entries.map((entry) => ({
    key: `${PANEL_ROW_PREFIX}${entry.id}`,
    title: entry.label,
    subtitle: entry.id,
    kind: 'panel',
    badges: entry.id === activeId ? [texts.panelBadge, texts.panelCurrent] : [texts.panelBadge],
  }))
}
