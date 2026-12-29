/**
 * 测试装置：临时工作区（受保护文件 / 目录 / 脚本 / 符号链接）、假 ctx、假 fs 服务与判定入口。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 pnpm test）。
 * 依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */

import { lstatSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import guard from '../index.ts'

/** 建一个临时工作区，里面有一份秘密、一个公开文件、一个秘密目录、一个脚本与一个符号链接。 */
export function createWorkspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-file-read-guard-')))
  const secret = join(root, 'secret.txt')
  const publicFile = join(root, 'public.txt')
  const secretDir = join(root, 'secrets')
  const nested = join(secretDir, 'inner.txt')
  const script = join(root, 'deploy.sh')
  const link = join(root, 'link-to-secret.txt')
  writeFileSync(secret, 'TOP SECRET\n')
  writeFileSync(publicFile, 'hello\n')
  mkdirSync(secretDir)
  writeFileSync(nested, 'NESTED SECRET\n')
  writeFileSync(script, `cat ${secret}\n`)
  symlinkSync(secret, link)

  // 目录名规则用的小仓库：sub/tmp 与 sub/.tmp 是要保护内容的目录，sub/normal.txt 不受影响。
  const repo = join(root, 'repo')
  const repoSub = join(repo, 'sub')
  const repoNormal = join(repoSub, 'normal.txt')
  const repoTmp = join(repoSub, 'tmp')
  const repoTmpNested = join(repoTmp, 'nested')
  const repoTmpFile = join(repoTmp, 'secret.txt')
  const repoTmpDeep = join(repoTmpNested, 'deep.txt')
  const repoDotTmp = join(repoSub, '.tmp')
  const repoDotTmpFile = join(repoDotTmp, 'hidden.txt')
  mkdirSync(repoTmpNested, { recursive: true })
  mkdirSync(repoDotTmp, { recursive: true })
  writeFileSync(repoNormal, 'normal\n')
  writeFileSync(repoTmpFile, 'TMP SECRET\n')
  writeFileSync(repoTmpDeep, 'DEEP TMP SECRET\n')
  writeFileSync(repoDotTmpFile, 'DOT TMP SECRET\n')

  return {
    root, secret, publicFile, secretDir, nested, script, link,
    repo, repoSub, repoNormal, repoTmp, repoTmpNested, repoTmpFile, repoTmpDeep, repoDotTmp, repoDotTmpFile,
  }
}

/**
 * 假 fs 服务：所有方法都挂在原型上，实例自身没有同名属性，
 * 因此还原守卫后可以断言「自有 wrapper 被删掉、露出原型方法」。
 * @param options - `config` 是 `fs.config`（可带 `cwd`）；`processPath` 可覆盖目标路径解析。
 * @returns `{ fs, proto, calls }`：`calls` 记录每次原方法 / processPath 调用。
 */
export function createFakeFs({ config, processPath } = {}) {
  const calls = []
  const proto = {}

  const record = (name, args) => {
    calls.push({ name, args })
  }

  const targetPath = (target) => {
    if (typeof target === 'string') return target
    if (target !== null && typeof target === 'object') {
      for (const key of ['displayPath', 'path', 'pathname']) {
        const value = target[key]
        if (typeof value === 'string') return value
      }
    }
    return String(target)
  }

  proto.processPath = function (target) {
    record('processPath', [target])
    if (typeof processPath === 'function') return processPath.call(this, target)
    return targetPath(target)
  }

  const baseCwd = () => (typeof config?.cwd === 'string' && config.cwd.trim() !== '' ? config.cwd : process.cwd())
  const infoOf = (absolute, follow) => {
    try {
      const info = follow ? statSync(absolute) : lstatSync(absolute)
      return { type: info.isDirectory() ? 'directory' : 'file' }
    } catch {
      return { type: 'missing' }
    }
  }

  proto.stat = async function (target, ...rest) {
    record('stat', [target, ...rest])
    const value = targetPath(target)
    const absolute = isAbsolute(value) ? value : resolve(baseCwd(), value)
    return infoOf(absolute, true)
  }

  proto.lstat = async function (path, opts, ...rest) {
    record('lstat', [path, opts, ...rest])
    if (typeof path !== 'string') return { type: 'missing' }
    const optsCwd = opts !== null && typeof opts === 'object' && typeof opts.cwd === 'string' && opts.cwd.trim() !== ''
      ? opts.cwd
      : undefined
    const absolute = isAbsolute(path) ? path : resolve(optsCwd ?? baseCwd(), path)
    return infoOf(absolute, false)
  }

  const simple = (name, makeResult) => {
    proto[name] = async function (...args) {
      record(name, args)
      return makeResult()
    }
  }
  simple('listDir', () => [])
  simple('watch', () => ({ close() {} }))
  simple('readText', () => 'TEXT')
  simple('streamText', () => ['chunk'])
  simple('readBytes', () => new Uint8Array([1, 2, 3]))
  simple('readByteRange', () => new Uint8Array([4, 5]))
  simple('readRegular', () => 'REGULAR')
  simple('writeText', () => 'ok')
  simple('writeBytes', () => 'ok')
  simple('editText', () => 'ok')
  simple('patchText', () => 'ok')
  simple('deleteFile', () => 'ok')
  simple('moveFile', () => 'ok')

  const fs = Object.create(proto)
  if (config !== undefined) fs.config = config
  return { fs, proto, calls }
}

/**
 * 装一套假 ctx 并调用插件 apply，返回判定入口。
 * @param options - `config` 是插件配置；`cwd` 存在时给每条调用挂上带工作目录的会话；
 *   `fs` 存在时作为 `ctx.fs` 服务注入；`inject: false` 时 ctx 不带 `inject` 方法；
 *   `workingDirectory` 可替换工作目录服务。
 */
export function createHarness({
  config,
  cwd,
  fs,
  inject = true,
  workingDirectory,
} = {}) {
  const listeners = new Map()
  const warnings = []
  const infos = []
  const effects = []
  const injectCallbacks = []
  let fsEffects = []
  let fsService = fs

  const get = (service) => {
    if (service === 'workingDirectory') {
      if (workingDirectory !== undefined) return workingDirectory
      return cwd === undefined ? undefined : { get: () => cwd }
    }
    if (service === 'fs') return fsService
    return undefined
  }

  const makeScope = () => ({
    get,
    get fs() {
      return fsService
    },
    effect(fn, label) {
      const cleanup = fn()
      const entry = {
        label: label ?? '',
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        active: true,
      }
      effects.push(entry)
      fsEffects.push(entry)
      return cleanup
    },
  })

  const invokeInject = (callback) => {
    callback(makeScope())
  }

  const teardownFsEffects = () => {
    for (const entry of [...fsEffects].reverse()) {
      if (!entry.active) continue
      entry.active = false
      try {
        entry.cleanup?.()
      } catch {
        // 清理失败不影响测试继续观察其它清理。
      }
    }
    fsEffects = []
  }

  const ctx = {
    on(event, listener) {
      listeners.set(event, listener)
      return () => {
        if (listeners.get(event) === listener) listeners.delete(event)
      }
    },
    get,
    effect(fn, label) {
      const cleanup = fn()
      const entry = {
        label: label ?? '',
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        active: true,
      }
      effects.push(entry)
      return cleanup
    },
    logger: {
      info(message) {
        infos.push(message)
      },
      warn(message) {
        warnings.push(message)
      },
      error() {},
    },
  }
  if (inject) {
    ctx.inject = (deps, callback) => {
      if (!Array.isArray(deps) || !deps.includes('fs')) return () => {}
      injectCallbacks.push(callback)
      // 与 Cordis 一致：服务已就绪时立即执行回调；否则等 replaceFs 后补执行。
      if (fsService !== undefined) invokeInject(callback)
      return () => {
        const index = injectCallbacks.indexOf(callback)
        if (index !== -1) injectCallbacks.splice(index, 1)
      }
    }
  }

  guard.apply(ctx, config ?? {})
  const hook = listeners.get('tools/pre-execute')

  /**
   * 跑一次前置门禁。
   * @returns `{ decision, allowed }`：`allowed` 表示原样交给了 `next()`。
   */
  const decide = async (name, args) => {
    const agent = cwd === undefined ? undefined : { session: { id: 'test-session' } }
    let allowed = false
    // 空配置时插件不注册监听：等同于全部放行。
    if (hook === undefined) return { decision: undefined, allowed: true }
    const decision = await hook(
      { name, arguments: args, agent },
      async () => {
        allowed = true
        return { kind: 'allow' }
      },
    )
    return { decision, allowed }
  }

  /**
   * 在 `tools/execute` 监听内（带工具执行标记）运行回调。
   * @param fn - 回调；可以用 `assert.rejects` 外层捕获守卫抛出的错误。
   * @param options - 可覆盖 `agent` / `name` / `arguments`。
   */
  const runInTool = async (fn, options = {}) => {
    const executeHook = listeners.get('tools/execute')
    if (executeHook === undefined) return await fn()
    const agent = Object.hasOwn(options, 'agent')
      ? options.agent
      : (cwd === undefined ? undefined : { session: { id: 'test-session' } })
    return await executeHook(
      { name: options.name ?? 'test-tool', arguments: options.arguments ?? {}, agent },
      async () => await fn(),
    )
  }

  /** 在工具执行之外运行回调（没有 `tools/execute` 标记）。 */
  const outsideTool = async (fn) => await fn()

  /** 替换 `ctx.fs` 服务并重新执行 `inject` 回调（旧守卫先还原）。 */
  const replaceFs = (nextFs) => {
    teardownFsEffects()
    fsService = nextFs
    if (fsService !== undefined) {
      for (const callback of [...injectCallbacks]) invokeInject(callback)
    }
    return nextFs
  }

  /** 卸载插件：跑清理函数（还原 fs 守卫）并清掉监听。 */
  const dispose = () => {
    teardownFsEffects()
    for (const entry of [...effects].reverse()) {
      if (!entry.active) continue
      entry.active = false
      try {
        entry.cleanup?.()
      } catch {
        // 同上。
      }
    }
    listeners.clear()
  }

  return {
    ctx,
    decide,
    warnings,
    infos,
    effects,
    runInTool,
    outsideTool,
    dispose,
    replaceFs,
    getFs: () => fsService,
    getCleanupCount: () => effects.filter(entry => entry.active).length,
  }
}
