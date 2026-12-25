/**
 * 往文档里装一条插件 `<style>`，并返回卸载函数。
 *
 * 本模块属于共享包 `dsh-dom-anchor-utils`：`dsh-disable-ui-animations` / `dsh-unified-font-sizes` /
 * `dsh-lock-layout` / `dsh-conversation-reading-aids` / `dsh-turn-process-display-control`
 * 五个浏览器半部按子路径引用，
 * 构建时内联进各自的 bundle；包本身没有独立运行时，模块级也没有可变状态，每次调用
 * 各自安装、各自卸载。
 */

/** 样式元素的最小形状（生产环境是 `HTMLStyleElement`，测试接缝）。 */
export interface StyleTagLike {
  readonly dataset?: Record<string, string>
  textContent: string
  remove?(): void
}

/** 安装样式需要的文档能力。 */
export interface StyleDocumentLike {
  readonly head?: {
    appendChild(node: StyleTagLike): void
    removeChild?(node: StyleTagLike): void
  } | null
  createElement?(tag: string): StyleTagLike
}

/**
 * 装上一条 `<style data-plugin="<plugin>">`。
 * @param doc - 目标文档；没有 `head` / `createElement` 时整体跳过。
 * @param plugin - 写进 `data-plugin` 的插件名，便于排查与去重。
 * @param css - 样式文本。
 * @returns 卸载函数：移除这条样式。
 */
export function installStyleTag(
  doc: StyleDocumentLike | undefined,
  plugin: string,
  css: string,
): () => void {
  if (doc === undefined || doc.head === undefined || doc.head === null) return () => {}
  if (typeof doc.createElement !== 'function') return () => {}
  let tag: StyleTagLike
  try {
    tag = doc.createElement('style')
    if (tag.dataset !== undefined) tag.dataset.plugin = plugin
    tag.textContent = css
    doc.head.appendChild(tag)
  } catch {
    // 受限文档：样式装不上也不阻止插件其余部分。
    return () => {}
  }
  return () => {
    try {
      if (tag.remove !== undefined) tag.remove()
      else doc.head?.removeChild?.(tag)
    } catch {
      // 样式已被页面卸载带走：忽略。
    }
  }
}
