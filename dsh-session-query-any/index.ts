/**
 * 宿主半部：启动期给上游会话查询工具打「跨工作区」补丁。
 *
 * 生效时机：补丁写的是磁盘上的编译产物，而模块可能已经在本进程里导入过，
 * 所以**首次打上补丁后要再启动一次**才会真正运行新代码；之后每次启动
 * 若上游是干净的（升级、重装），本插件会重新打上，同样需要下一次启动生效。
 * 卸载时只在文件仍是本插件写下的那一份时恢复原内容。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { MARKER, UPSTREAM_PACKAGE, patchBundleText } from './src/patch.ts'

/** 插件 id：patch 行与日志前缀都用它。 */
export const name = 'dsh-session-query-any'

/** 诊断输出。 */
export interface Diagnostics {
  info(message: string): void
  warn(message: string): void
}

/** 装好的补丁。 */
export interface InstalledPatch {
  /** 上游编译产物绝对路径。 */
  readonly path: string
  /** 本次是否真的改了文件（否则是已打过或锚点缺失）。 */
  readonly changed: boolean
  /** 卸载：文件仍是补丁后的那份时恢复原文。 */
  readonly dispose: () => void
}

/**
 * 解析上游编译产物路径。
 *
 * 依次尝试 `DSH_INSTALL_DIR`、`process.argv[1]` 所在目录，以及本机全局安装前缀；
 * 任一能解析出包路径即用。全部失败说明安装布局不可识别，返回 undefined。
 * @returns `lib/index.js` 的绝对路径。
 */
export function resolveUpstreamLib(): string | undefined {
  const anchors: string[] = []
  const install = process.env.DSH_INSTALL_DIR
  if (install !== undefined && install !== '') anchors.push(install)
  const bin = process.argv[1]
  if (bin !== undefined && bin !== '') anchors.push(dirname(bin))
  anchors.push('/opt/homebrew/lib/node_modules/@deepseek-ai/dsh')
  for (const anchor of anchors) {
    try {
      const require = createRequire(join(anchor, 'package.json'))
      return require.resolve(UPSTREAM_PACKAGE)
    } catch {
      // 换下一个锚点。
    }
  }
  return undefined
}

/**
 * 读取上游产物、打补丁并写回。
 *
 * 任何一步失败都收敛为「只记一条告警、不动上游」，因此可以在 `apply` 里直接调用。
 * @param diagnostics - 诊断输出。
 * @param libPath - 覆盖自动解析出的产物路径（测试或非标准安装布局用）。
 * @returns 安装结果；找不到或无法写入时 `dispose` 为空操作。
 */
export function installSessionQueryAnyPatch(
  diagnostics: Diagnostics = console,
  libPath?: string,
): InstalledPatch | undefined {
  const path = libPath ?? resolveUpstreamLib()
  if (path === undefined) {
    diagnostics.warn(`[${MARKER}] 找不到 ${UPSTREAM_PACKAGE} 的安装位置，跨工作区会话搜索未启用`)
    return undefined
  }

  let original: string
  try {
    original = readFileSync(path, 'utf8')
  } catch (error) {
    diagnostics.warn(`[${MARKER}] 读取 ${path} 失败：${messageOf(error)}`)
    return undefined
  }

  const result = patchBundleText(original)
  const noop = (): void => {}
  if (result.status === 'missing') {
    diagnostics.warn(`[${MARKER}] ${path} 里找不到 cwd 判定锚点，跨工作区搜索未启用；上游可能已改结构`)
    return { path, changed: false, dispose: noop }
  }
  if (result.status === 'already') {
    diagnostics.info(`[${MARKER}] 跨工作区补丁已在 ${path} 上，跳过`)
    return { path, changed: false, dispose: noop }
  }

  const patched = result.text as string
  try {
    writeFileSync(path, patched)
  } catch (error) {
    diagnostics.warn(`[${MARKER}] 写入 ${path} 失败：${messageOf(error)}；跨工作区搜索未启用`)
    return { path, changed: false, dispose: noop }
  }
  diagnostics.info(
    `[${MARKER}] 已放宽会话搜索的 cwd 限制（${result.applied?.join(', ') ?? ''}）：${path}`
    + '；本进程已加载旧代码，需再启动一次才生效',
  )

  return {
    path,
    changed: true,
    dispose: () => {
      try {
        if (readFileSync(path, 'utf8') !== patched) return
        writeFileSync(path, original)
      } catch {
        // 卸载期恢复失败不改变退出结果；下次启动仍会重新检测。
      }
    },
  }
}

/**
 * 挂载补丁。
 * @param ctx - 宿主上下文。
 */
export function apply(ctx: Context): void {
  const installed = installSessionQueryAnyPatch()
  if (installed !== undefined) ctx.effect(() => installed.dispose)
}

/** 提取错误消息，避免把 `unknown` 直接拼进诊断。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
