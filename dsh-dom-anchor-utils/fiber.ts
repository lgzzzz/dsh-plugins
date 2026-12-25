/**
 * React fiber 上的能力探测：取某个 DOM 元素所属组件的 `onClick`、祖先某份 props，
 * 或从 props 里读一个候选值。
 *
 * fiber 上的 `memoizedProps` / `return` 是 React 内部结构（属性名不会被压缩器改写，
 * `__reactFiber$…` 键在开发 / 生产构建里都有），所以这里只做**能力探测**：找不到就返回
 * null，由调用方降级；不抛错、不缓存跨元素的结果。
 *
 * 上游没有为这些内部状态暴露 store 句柄或配置项，调用方各自决定「读哪份 props」；
 * 本模块只负责按 fiber 向上走，不携带业务语义。
 *
 * 本模块属于共享包 `dsh-dom-anchor-utils`：`dsh-comment-box-shortcuts`、`dsh-change-view-layout-defaults`
 * 与 `dsh-turn-process-display-control` 按子路径引用，构建时内联进各自 bundle，没有独立运行时。
 */

/** React 挂在 DOM 节点上的内部属性前缀（后缀是随机串）。 */
const FIBER_PREFIX = '__reactFiber$'

/** 默认向上看几层：多数目标组件离宿主元素只有一到两层。 */
export const DEFAULT_MAX_DEPTH = 16

/** fiber 对象中用到的字段（React 内部结构，无公开类型，测试接缝）。 */
interface FiberLike {
  readonly memoizedProps?: unknown
  /** 父 fiber；宿主元素的直接上一层就是渲染它的组件 fiber。 */
  readonly return?: unknown
}

/** 一个可被 `Object.keys` 读取的普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 读取元素上的 fiber；没有（非 React 节点 / 假 DOM）时返回 null。 */
export function fiberOf(element: unknown): FiberLike | null {
  if (!isRecord(element)) return null
  for (const key of Object.keys(element)) {
    if (!key.startsWith(FIBER_PREFIX)) continue
    const fiber = element[key]
    if (isRecord(fiber)) return fiber as FiberLike
  }
  return null
}

/**
 * 沿 fiber 父链找第一份能读出候选值的 props。
 * @param element - DOM 元素（或任意 React 宿主节点）。
 * @param read - 从一份 props 取候选值；返回 null 表示不是目标。
 * @param limit - 最多上溯的层数。
 * @returns 候选值，或 null。
 */
export function walkFiberProps<T>(
  element: unknown,
  read: (props: Record<string, unknown>) => T | null,
  limit: number = DEFAULT_MAX_DEPTH,
): T | null {
  let fiber = fiberOf(element)
  for (let depth = 0; fiber !== null && depth < limit; depth += 1) {
    const props = fiber.memoizedProps
    if (isRecord(props)) {
      const found = read(props)
      if (found !== null) return found
    }
    fiber = isRecord(fiber.return) ? (fiber.return as FiberLike) : null
  }
  return null
}

/**
 * 取一个 React 宿主元素上的 `onClick`。
 * @param element - 工具栏按钮（或任意 React 宿主元素）。
 * @returns 可调用的 handler，或 null（不是 React 节点 / 没有 onClick）。
 */
export function findClickHandler(element: unknown): (() => void) | null {
  const fiber = fiberOf(element)
  if (fiber === null) return null
  const props = fiber.memoizedProps
  if (!isRecord(props)) return null
  const handler = props.onClick
  return typeof handler === 'function' ? (handler as () => void) : null
}

/**
 * 从宿主元素向上找第一个满足条件的组件 props。
 *
 * 先看元素自己的 fiber（宿主 fiber 的 props 就是 DOM 属性），再沿 `return` 上溯。
 * @param element - 组件子树里的 React 宿主元素。
 * @param matches - 判定一份 props 是不是目标组件的那份。
 * @param limit - 最多上溯的层数。
 * @returns 命中的 props 对象，或 null（不是 React 节点 / 上溯超限 / 没有命中）。
 */
export function findAncestorProps(
  element: unknown,
  matches: (props: Record<string, unknown>) => boolean,
  limit: number = DEFAULT_MAX_DEPTH,
): Record<string, unknown> | null {
  return walkFiberProps(element, (props) => (matches(props) ? props : null), limit)
}
