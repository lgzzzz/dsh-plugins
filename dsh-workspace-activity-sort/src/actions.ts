/**
 * 「新建会话」这个动作在浏览器里的落点：导航服务的入口被包一层，动作一发生就记一次上浮请求。
 *
 * DSH 的「新建会话」不是每次都建一个新会话对象：`uiWorkspace.startSession()` 会在这个工作区里
 * 挑一个仍在账下、未归档、还没跑过回合的空白会话复用（上游 `connectWorkspace`）。复用命中时
 * 没有新会话、没有新的 `session/created`、工作区表也一个字都没写——宿主半部因此看不到这次
 * 请求，宿主里的「新会话落位」那条路不会触发。动作本身只存在于浏览器里（按钮、快捷键、别的
 * 插件调用），所以由浏览器在入口上记。
 *
 * 包两个入口：
 *
 *   - `openWorkspace`：「新建会话」在解析出目标工作区之后同步调用它（`startSession` 先算
 *     `target` 再 `openWorkspace(target, …)`），对话区的「选择工作区」也直接走它；参数里就是
 *     解析好的工作区，插件不需要自己复制「无参时指向哪个工作区」的推断；
 *   - `forkSession`：fork 不经过 `openWorkspace`，按源会话所在的工作区记。
 *
 * 记请求发生在调用原方法**之前**：创建失败（预设不合法、目录不可用、Host 拒绝）同样是一次
 * 「触发」，失败与否由上游照常提示，插件不介入。原方法的参数、返回值与异常原样透传。
 *
 * 还原沿用仓库里其它客户端补丁的写法：记下是不是自有属性，卸载时只撤自己这一层——期间被别的
 * 补丁又包了一层就保留外层，不把别人的补丁一起撤掉。
 */
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'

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

/** 一个被包住的入口。 */
interface Patched {
  /** 方法名。 */
  readonly name: ActionName
  /** 包裹前的函数。 */
  readonly original: unknown
  /** 插件装上去的那一层。 */
  readonly patched: unknown
  /** 包裹前这个入口是不是服务实例的自有属性。 */
  readonly own: boolean
}

/** 包一层时只关心「能原样转发」，具体签名由上游接口保证。 */
type AnyFunction = (...args: unknown[]) => unknown

/**
 * 包住导航服务的两个入口，动作一发生就记一次上浮请求。
 * @param navigation - `ctx.uiWorkspace`（或测试替身）。
 * @param sink - 记请求与归属查询。
 * @returns 还原两个入口的清理函数；入口不成形时返回空操作。
 */
export function installActionRequests(navigation: ActionNavigation, sink: ActionSink): () => void {
  const target = navigation as unknown as Record<string, unknown>
  const patched: Patched[] = []

  /** 包一个入口：原型上没有它就什么都不装。 */
  const wrap = (name: ActionName, make: (original: AnyFunction) => AnyFunction): void => {
    const original = target[name]
    if (typeof original !== 'function') return
    const wrapper = make(original as AnyFunction)
    patched.push({ name, original, patched: wrapper, own: Object.prototype.hasOwnProperty.call(target, name) })
    target[name] = wrapper
  }

  // 「新建会话」与「选择工作区」：参数里就是解析好的工作区。
  wrap('openWorkspace', (original) => (...args) => {
    sink.request(String(args[0]))
    return original.apply(navigation, args)
  })

  // fork：没有工作区参数，按源会话的归属记；无归属（Ungrouped、subagent）时不记。
  wrap('forkSession', (original) => (...args) => {
    const workspaceId = sink.workspaceOf(String(args[0]))
    if (workspaceId !== undefined) sink.request(workspaceId)
    return original.apply(navigation, args)
  })

  return () => {
    for (let index = patched.length - 1; index >= 0; index -= 1) {
      const item = patched[index]
      if (item === undefined) continue
      // 期间若被别的补丁又包了一层，保留外层的那一层。
      if (target[item.name] !== item.patched) continue
      if (item.own) target[item.name] = item.original
      else delete target[item.name]
    }
    patched.length = 0
  }
}
