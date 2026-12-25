/**
 * Cordis 可追踪代理上的原始实例访问。
 *
 * 通过 `ctx.get` / `ctx.inject` 拿到的服务是代理视图：读方法返回再包一层的调用视图，
 * 与写进实例的函数不是同一个引用。补丁要落在原始实例上，而且「是否仍是我们的包装」
 * 必须对着原始实例判断。`Symbol.for` 走全局符号注册表，不依赖运行时导入 cordis，
 * 宿主半部与浏览器半部共用这一份实现。
 */

/** Cordis 暴露原始实例的全局符号。 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** 诊断输出面；默认是 console。 */
export interface Diagnostics {
  warn(message: string): void
}

/**
 * 取服务背后的原始实例；服务本身已是原始实例时原样返回。
 * @param service - 注入得到的服务（可能是代理视图）。
 * @returns 可以安全读写自身属性的实例。
 */
export function rawServiceOf<T extends object>(service: T): T {
  const raw: unknown = Reflect.get(service, CORDIS_ORIGINAL)
  return typeof raw === 'object' && raw !== null ? raw as T : service
}
