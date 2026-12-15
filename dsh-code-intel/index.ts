/**
 * 宿主半部装配由 `src/host/index.ts` 提供；本文件只负责把插件入口导出给 DSH。
 * 插件名直接写在这里，仓库的插件形状检查从这个文件读取 `name`。
 */
export const name = 'dsh-code-intel'

export { inject, Config, apply } from './src/host/index.ts'
