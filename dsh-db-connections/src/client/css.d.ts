/**
 * 全局样式表的类型声明。
 *
 * `*.css` 由共享 tsdown 预设（`../tsdown.client.mjs`）编译成运行时 <style> 注入模块，
 * TypeScript 侧只需要把它当成一个无导出的副作用模块。
 */
declare module '*.css'
