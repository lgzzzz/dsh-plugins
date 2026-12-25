/**
 * 退役兼容空壳。
 *
 * 上下文占用 Token 数、首 token 时长与「性能与用量」锁定的功能全部在 `dsh-performance-context-usage`。
 * 本入口不再注册任何槽位、样式或界面元素；保留 `apply` 只是让已挂载的 bundle 继续
 * 加载为一个无副作用的客户端插件。可在插件页停用/卸载本包。
 */
export const name = 'dsh-context-meter-tokens'

/** 无操作入口：不注册槽位、不安装样式、不读任何服务。 */
export function apply(): void {}
