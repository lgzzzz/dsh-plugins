/**
 * 「新建会话」在浏览器里的落点：给导航服务的两个入口包一层，动作一发生就记一次上浮请求。
 *
 * 为什么在这里记：DSH 的「新建会话」会复用工作区里已有的空白会话（上游 `connectWorkspace`），
 * 复用命中时没有新会话、没有 `session/created`、工作区表也不写一笔——宿主半部看不到这次请求。
 * 动作只存在于浏览器侧（按钮、快捷键、别的插件调用），所以只能在入口上记。
 *
 * 包哪两个入口：
 *
 *   - `openWorkspace`：「新建会话」在解析出目标工作区之后同步调用它，对话区的「选择工作区」也
 *     直接走它；参数里就是解析好的工作区，插件不必自己推断「无参时指向哪个工作区」；
 *   - `forkSession`：fork 不经过 `openWorkspace`，按源会话所在的工作区记。
 *
 * 记请求发生在调用原方法**之前**：创建失败（预设不合法、目录不可用、Host 拒绝）同样算一次触发，
 * 失败提示仍由上游给出。参数、`this`、返回值与异常原样透传。
 *
 * 补丁能长期留在调用链上的三条前提：
 *
 *   - **不叠层**：一个服务实例上的一个入口只包一层，记录按实例分组。重装（插件重载、依赖重注入）
 *     发现链顶还是自己那一层就复用它，只换 sink；
 *   - **失活即哑**：卸载时无论自己是否还在链顶都摘掉 sink。被压住而修剪不掉的那一层（重载时新的
 *     先包上去、旧的才卸载）只原样转发：不记请求，也不碰上一代已失效的上下文——那会同步抛错，
 *     把整次点击打断；
 *   - **失败不改结果**：记请求抛错只记一条告警，`original` 照常执行。
 */
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { warn } from './runtime.ts'

/** 本插件要包的导航面：`ctx.uiWorkspace` 里与「新建会话 / fork」有关的两个动词。 */
export type ActionNavigation = Pick<UiWorkspace, 'openWorkspace' | 'forkSession'>

/** 动作发生时插件要做的事。 */
export interface ActionSink {
  /**
   * 记一次上浮请求。
   * @param workspaceId - 本次动作落在哪个工作区（字符串形态）。
   */
  readonly request: (workspaceId: string) => void
  /**
   * 这个会话属于哪个工作区。
   * @param sessionId - 会话 id 的字符串形态。
   * @returns 工作区 id；不属于任何工作区（含 subagent）时为 undefined。
   */
  readonly workspaceOf: (sessionId: string) => string | undefined
}

/** 会被包住的入口名。 */
type ActionName = keyof ActionNavigation

/** 包一层时只关心「能原样转发」，具体签名由上游接口保证。 */
type AnyFunction = (...args: unknown[]) => unknown

/** 一个服务实例上某个入口的那一层包装。 */
interface Layer {
  /** 入口名。 */
  readonly name: ActionName
  /** 包上去的那一层。 */
  wrapper: AnyFunction
  /** 包裹前的函数。 */
  readonly original: unknown
  /** 包裹前这个入口是不是服务实例的自有属性。 */
  readonly own: boolean
  /**
   * 这次安装的归属票据，卸载时比对：先装的那一代不能拆掉后装的这一代。
   * `undefined` 表示这一层已无人认领（已卸载，或被新的一层取代）。
   */
  owner: object | undefined
  /** 记给谁；`undefined` 表示这一层已失活：只转发，不记请求。 */
  sink: ActionSink | undefined
}

/**
 * 被包过的服务实例 → 入口 → 那一层。
 *
 * 放在模块级：重装时才能认出链顶上那一层还是自己。`WeakMap` 让服务实例被替换后这份记录跟着回收。
 */
const layers = new WeakMap<object, Map<ActionName, Layer>>()

/** 取这个服务实例的层表，没有就建一份。 */
function layerTable(target: object): Map<ActionName, Layer> {
  const existing = layers.get(target)
  if (existing !== undefined) return existing
  const created = new Map<ActionName, Layer>()
  layers.set(target, created)
  return created
}

/** 记一次请求：sink 抛错只告警，绝不打断被包的入口。 */
function record(layer: Layer, run: (sink: ActionSink) => void): void {
  const sink = layer.sink
  if (sink === undefined) return
  try {
    run(sink)
  } catch (error: unknown) {
    warn(`记上浮请求失败（${layer.name}），已忽略`, error)
  }
}

/** 每个入口包上之后怎么记请求并转发。`Record<ActionName, …>` 保证不漏掉要包的入口。 */
const WRAPPERS: Record<ActionName, (original: AnyFunction, layer: Layer, navigation: ActionNavigation) => AnyFunction> = {
  // 「新建会话」与「选择工作区」：参数里就是解析好的工作区。
  openWorkspace: (original, layer, navigation) => (...args) => {
    record(layer, (sink) => { sink.request(String(args[0])) })
    return original.apply(navigation, args)
  },
  // fork：没有工作区参数，按源会话的归属记；无归属（Ungrouped、subagent）时不记。
  forkSession: (original, layer, navigation) => (...args) => {
    record(layer, (sink) => {
      const workspaceId = sink.workspaceOf(String(args[0]))
      if (workspaceId !== undefined) sink.request(workspaceId)
    })
    return original.apply(navigation, args)
  },
}

/** 会被包的入口名，顺序稳定（卸载按相反顺序）。 */
const NAMES = Object.keys(WRAPPERS) as ActionName[]

/**
 * 包住导航服务的两个入口，动作一发生就记一次上浮请求。
 * @param navigation - `ctx.uiWorkspace`（或测试替身）。
 * @param sink - 记请求与归属查询。
 * @returns 还原自己这一层的清理函数；入口不成形时返回空操作。
 */
export function installActionRequests(navigation: ActionNavigation, sink: ActionSink): () => void {
  const target = navigation as unknown as Record<string, unknown>
  const table = layerTable(target)
  const token = {}
  const mine: Layer[] = []

  for (const name of NAMES) {
    const existing = table.get(name)
    if (existing !== undefined && existing.owner !== undefined) {
      if (target[name] === existing.wrapper) {
        // 链顶还是自己那一层：复用它，只换这次要记给谁。
        existing.owner = token
        existing.sink = sink
        mine.push(existing)
        continue
      }
      // 被外部补丁压住就再也取不回来：让它变哑，由新的一层接替，避免同一次动作记两遍。
      existing.owner = undefined
      existing.sink = undefined
    }

    const original = target[name]
    if (typeof original !== 'function') continue
    const layer: Layer = {
      name,
      original,
      own: Object.prototype.hasOwnProperty.call(target, name),
      owner: token,
      sink,
      // 先建这一层，再建包上去的那一层：包装的闭包要读这一层的 `sink`，靠它失活。
      wrapper: undefined as unknown as AnyFunction,
    }
    layer.wrapper = WRAPPERS[name](original as AnyFunction, layer, navigation)
    table.set(name, layer)
    target[name] = layer.wrapper
    mine.push(layer)
  }

  return () => {
    for (const layer of [...mine].reverse()) {
      // 已交给后一次安装：那一层还活着，不动它。
      if (layer.owner !== token) continue
      if (table.get(layer.name) === layer) table.delete(layer.name)
      layer.owner = undefined
      // 不在链顶也要变哑：被外部补丁压住而留在链里的这一层只转发、不动作。
      layer.sink = undefined
      if (target[layer.name] !== layer.wrapper) continue
      if (layer.own) target[layer.name] = layer.original
      else delete target[layer.name]
    }
    mine.length = 0
  }
}
