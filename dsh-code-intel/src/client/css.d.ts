/** 共享构建预设把 CSS 模块编译成运行时样式注入模块；TypeScript 只需类名表类型。 */
declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}

/** 副作用导入的全局样式表。 */
declare module '*.css'
