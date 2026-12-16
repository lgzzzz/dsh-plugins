/**
 * dsh-context-meter-tokens 测试装置：断言、假 slots、假 document 与产物加载器。
 *
 * 运行：`node test/run-all.mjs`（或 `pnpm test`）。依赖 Node 22+ 的 Type Stripping
 * 直接 import `.ts` 源文件。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** 本插件的包根目录。 */
export const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 产物 factory 的 `require`：平台模块表在本仓库的替身就是根 node_modules。 */
export const platformRequire = createRequire(import.meta.url)

let failures = 0

export function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e}，实得 ${a}`}`)
}

export function checkTrue(label, actual) {
  const ok = actual === true
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 true，实得 ${JSON.stringify(actual)}`}`)
}

export function checkFalse(label, actual) {
  const ok = actual === false
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 false，实得 ${JSON.stringify(actual)}`}`)
}

export function checkIncludes(label, actual, expected) {
  const ok = typeof actual === 'string' && actual.includes(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望包含 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`}`)
}

export function checkNotIncludes(label, actual, rejected) {
  const ok = typeof actual === 'string' && !actual.includes(rejected)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望不含 ${JSON.stringify(rejected)}`}`)
}

/** 打印本文件的结论并设置退出码。 */
export function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

/** 假 slots 注册表：只实现本插件用到的 inject / register 语义。 */
export class FakeSlots {
  constructor() {
    this.injections = []
    this.registrations = []
    this.removed = []
  }

  inject(key, callback) {
    this.injections.push({ key, callback })
  }

  register(options, component) {
    const registration = { options, component, disposed: false }
    this.registrations.push(registration)
    return () => {
      if (registration.disposed) return
      registration.disposed = true
      this.removed.push(registration)
    }
  }

  /** 模拟槽声明落地：运行 inject 回调并收集清理函数。 */
  declare() {
    const disposers = []
    for (const injection of this.injections) {
      const disposer = injection.callback()
      if (typeof disposer === 'function') disposers.push(disposer)
    }
    return () => {
      for (const disposer of disposers) disposer()
    }
  }
}

/** 假文档：记录 `<style>` 的安装与移除。 */
export function fakeDocument() {
  const tags = []
  const head = {
    appendChild(node) { tags.push(node) },
    removeChild(node) {
      const index = tags.indexOf(node)
      if (index >= 0) tags.splice(index, 1)
    },
  }
  const doc = {
    head,
    createElement(tagName) {
      const node = {
        tagName,
        dataset: {},
        textContent: '',
        remove() { head.removeChild(node) },
      }
      return node
    },
  }
  return { doc, tags }
}

/** 以假 `window.__ModuleLoader__` 载入构建产物，返回注册对象。 */
export function loadClientArtifact() {
  let registration = null
  const previous = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => {
        registration = value
      },
    },
  }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
  return registration
}
