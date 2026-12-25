/**
 * 浏览器半部：工作区会话只按最近更新排序。
 *
 * 两层一起用，缺一层都能被另一层兜住：
 *
 *   - **数据层**（`src/enforce.ts`）：工作区浏览器的排序方式存在它自己的 root 视图 store 里。
 *     从 slot 表里取到浏览器注册时挂的那个 store handle，`create()` 拿到的就是浏览器正在用的
 *     同一个实例（工作区包里这个 handle 的 `create` 被固定成一个单例）；订阅它并在排序方式
 *     不是 `'updated'` 时写回 `'updated'`。菜单选择、拖动落点、历史持久化状态三条入口都会
 *     被拉回最近更新。
 *   - **页面层**（`src/dom.ts`）：会话行的原生拖动在 document 捕获阶段取消，视图选项菜单里
 *     的「手动」项隐藏并吞掉点击。这样用户看到的是「拖不动、也没有手动这个选项」，而不是
 *     选了之后又被弹回去。
 *
 * 两层都跟随上游生命周期：工作区浏览器的 slot 声明消失/重建时，slot 表变化会触发一次重新
 * 定位 store 实例（HMR 重载工作区包会换成新实例）；插件卸载时移除监听、退订 store、还原菜单。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入：加载 `ctx.slots` 的服务声明（渲染器安装的 slot 注册表）。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// 空类型导入：加载 `ctx.locale` 的服务声明。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { installDomGuards, readOrderLabels, type OrderLabels } from './dom.ts'
import { enforceRecency, type WorkspaceViewInstance } from './enforce.ts'

/** 插件标识（与包名一致）。 */
export const name = 'dsh-workspace-session-recency'

/** 需要的客户端服务：slot 表（定位 store 实例）与 locale（菜单文案）。 */
export const inject = ['slots', 'locale']

/** 工作区浏览器所在的 slot；`entries()` 里带 store 的那条就是它。 */
const BROWSER_SLOT = 'sidebar.workspaces'

/** `StoredEntry.store` 在本插件需要的最小面。 */
interface StoreHandleLike {
  create?: () => WorkspaceViewInstance
}

/**
 * 安装排序守卫。
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  if (typeof document === 'undefined') return
  const doc = document

  // 工作区的 locale 命名空间固定为 'workspace'（工作区包注册字典时用的键）。
  const translate = (ctx.locale.bind as unknown as (
    ns: string,
  ) => (key: 'orderBy.manual' | 'orderBy.updated') => string)('workspace')
  const readLabels = (): OrderLabels => readOrderLabels(translate)

  ctx.effect(() => {
    /** 已接管的工作区视图实例；同一实例不重复订阅。 */
    let attached: WorkspaceViewInstance | undefined
    /** 当前实例的取消订阅函数。 */
    let detachStore: (() => void) | undefined

    /**
     * 在 slot 表里找工作区浏览器那次注册的 store handle，并接管它的实例。
     *
     * `create()` 是工作区包自己覆写过的单例工厂，因此这里拿到的就是组件正在读写的那个实例；
     * 若将来改成独占工厂（函数形态），这里跳过；若只是不再固定单例，接管的会是另一份实例，
     * 写回看不到效果。两种情况页面层仍会挡住拖动与菜单。
     */
    const attach = (): void => {
      try {
        const entries = (ctx.slots.entries as unknown as (key: string) => readonly { store?: unknown }[])(BROWSER_SLOT)
        const handle = entries
          .map(entry => entry.store)
          .find((store): store is StoreHandleLike =>
            store !== undefined && typeof store === 'object' && store !== null && 'create' in store)
        if (handle === undefined || typeof handle.create !== 'function') {
          // 浏览器这次注册已经撤掉（HMR / 槽位折叠）：退订旧实例，等下次重建。
          detachStore?.()
          detachStore = undefined
          attached = undefined
          return
        }
        const instance = handle.create()
        if (instance === attached) return
        detachStore?.()
        attached = instance
        detachStore = enforceRecency(instance)
      } catch (error) {
        // 上游 store 形态变化时不要连带页面层：退掉旧订阅，守卫继续挡入口。
        console.warn('[workspace-recency-order] 接管工作区视图 store 失败：', error)
        detachStore?.()
        detachStore = undefined
        attached = undefined
      }
    }

    // 先装页面层：数据层接管失败时，拖动与菜单仍然被挡住。
    const domGuard = installDomGuards(doc, readLabels)
    // 首次挂载时浏览器可能已经注册好了；之后靠 slot 表的变更（注册 / 卸载 / HMR）重新定位。
    attach()
    const stopEntries = (ctx.slots.subscribe as unknown as (key: string, fn: () => void) => () => void)(
      BROWSER_SLOT,
      attach,
    )
    // 语言切换或字典注册会换掉菜单文案：重新扫一遍已打开的菜单。
    const stopLocale = ctx.locale.subscribe(domGuard.rescan)

    return () => {
      stopEntries()
      stopLocale()
      domGuard.dispose()
      detachStore?.()
      attached = undefined
    }
  }, 'workspace-recency-order')
}
