/**
 * 宿主半部：启动期给上游会话查询工具打「跨工作区」补丁。
 *
 * 生效时机：补丁写的是磁盘上的编译产物，而模块可能已经在本进程里导入过，
 * 所以**首次打上补丁后要再启动一次**才会真正运行新代码；之后每次启动
 * 若上游是干净的（升级、重装），本插件会重新打上，同样需要下一次启动生效。
 *
 * 打补丁前把干净原文写到上游产物旁边的备份文件。之后即使进程重启、内存里没有原文，
 * 卸载时也能按备份恢复；旧版补丁升级没有干净原文，会在诊断里说明无法自动恢复。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  BACKUP_SUFFIX,
  MARKER,
  MARKER_BASE,
  UPSTREAM_PACKAGE,
  patchBundleText,
} from './src/patch.ts'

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
  /** 本次是否真的改了文件（否则是已打过、升级失败或锚点缺失）。 */
  readonly changed: boolean
  /** 卸载：文件仍与本次写入一致时从备份恢复原文。 */
  readonly dispose: () => void
}

/** 原文备份路径。与上游产物同目录，npm 重装上游包时会随包目录一起消失。 */
export function backupPathFor(path: string): string {
  return `${path}${BACKUP_SUFFIX}`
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
 * 读取上游产物、打补丁并写回；干净首次打补丁时额外写一份原文备份。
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
    diagnostics.warn(`[${MARKER_BASE}] 找不到 ${UPSTREAM_PACKAGE} 的安装位置，跨工作区会话搜索未启用`)
    return undefined
  }

  let original: string
  try {
    original = readFileSync(path, 'utf8')
  } catch (error) {
    diagnostics.warn(`[${MARKER_BASE}] 读取 ${path} 失败：${messageOf(error)}`)
    return undefined
  }

  const backupPath = backupPathFor(path)
  const result = patchBundleText(original)
  const noop = (): void => {}

  if (result.status === 'missing' || result.status === 'invalid') {
    diagnostics.warn(`[${MARKER_BASE}] ${path} 未打补丁：${result.issue ?? '锚点不匹配'}`)
    return { path, changed: false, dispose: noop }
  }

  if (result.status === 'already') {
    diagnostics.info(`[${MARKER_BASE}] 跨工作区补丁已在 ${path} 上，跳过`)
    const backup = readBackup(backupPath, diagnostics)
    if (backup !== undefined) {
      const replay = patchBundleText(backup)
      if (replay.status === 'patched' && replay.text === original) {
        return {
          path,
          changed: false,
          dispose: makeRestore(path, backupPath, original, backup, diagnostics),
        }
      }
      diagnostics.warn(
        `[${MARKER_BASE}] 原文备份与当前产物不一致，卸载时不会自动恢复：${backupPath}`,
      )
      return { path, changed: false, dispose: noop }
    }
    diagnostics.warn(
      `[${MARKER_BASE}] 补丁已生效，但原文备份不存在（${backupPath}），卸载时无法自动恢复；`
      + '重装上游包并重启可重建备份',
    )
    return { path, changed: false, dispose: noop }
  }

  const patched = result.text as string
  if (result.legacyUpgraded === true) {
    let backupWritten = false
    if (result.original !== undefined) {
      try {
        writeAtomic(backupPath, result.original)
        backupWritten = true
      } catch (error) {
        diagnostics.warn(
          `[${MARKER_BASE}] 写入还原原文备份 ${backupPath} 失败：${messageOf(error)}；`
          + '卸载时无法自动恢复',
        )
      }
    }
    try {
      writeAtomic(path, patched)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；跨工作区搜索未启用`)
      return { path, changed: false, dispose: noop }
    }
    diagnostics.info(
      `[${MARKER_BASE}] 已把旧版补丁升级到 ${MARKER}（${result.applied?.join(', ') ?? ''}）：${path}`
      + '；本进程已加载旧代码，需再启动一次才生效',
    )
    if (backupWritten && result.original !== undefined) {
      return {
        path,
        changed: true,
        dispose: makeRestore(path, backupPath, patched, result.original, diagnostics),
      }
    }
    const backup = readBackup(backupPath, diagnostics)
    if (backup !== undefined && patchBundleText(backup).text === patched) {
      return {
        path,
        changed: true,
        dispose: makeRestore(path, backupPath, patched, backup, diagnostics),
      }
    }
    diagnostics.warn(
      `[${MARKER_BASE}] 旧版补丁无法还原出可校验的干净原文，卸载时无法自动恢复；`
      + '重装上游包并重启可重建备份',
    )
    return { path, changed: true, dispose: noop }
  }

  let backupWritten = false
  try {
    writeAtomic(backupPath, original)
    backupWritten = true
  } catch (error) {
    diagnostics.warn(
      `[${MARKER_BASE}] 写入原文备份 ${backupPath} 失败：${messageOf(error)}；`
      + '补丁仍会尝试应用，但卸载时无法自动恢复',
    )
  }

  try {
    writeAtomic(path, patched)
  } catch (error) {
    if (backupWritten) removeFile(backupPath)
    diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；跨工作区搜索未启用`)
    return { path, changed: false, dispose: noop }
  }

  diagnostics.info(
    `[${MARKER_BASE}] 已放宽会话搜索的 cwd 限制（${result.applied?.join(', ') ?? ''}）：${path}`
    + '；本进程已加载旧代码，需再启动一次才生效',
  )

  return {
    path,
    changed: true,
    dispose: backupWritten
      ? makeRestore(path, backupPath, patched, original, diagnostics)
      : noop,
  }
}

/** 挂载补丁。 */
export function apply(ctx: Context): void {
  const installed = installSessionQueryAnyPatch()
  if (installed !== undefined) ctx.effect(() => installed.dispose)
}

/** 卸载时只恢复仍与本次写入一致的产物，避免覆盖别人改过的文件。 */
function makeRestore(
  path: string,
  backupPath: string,
  patched: string,
  original: string,
  diagnostics: Diagnostics,
): () => void {
  return () => {
    try {
      if (readFileSync(path, 'utf8') !== patched) return
      writeAtomic(path, original)
      removeFile(backupPath)
      diagnostics.info(`[${MARKER_BASE}] 已从备份恢复上游产物：${path}`)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] 恢复 ${path} 失败：${messageOf(error)}`)
    }
  }
}

/** 读备份；不存在返回 undefined，其余读取错误只告警。 */
function readBackup(path: string, diagnostics: Diagnostics): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    diagnostics.warn(`[${MARKER_BASE}] 读取原文备份 ${path} 失败：${messageOf(error)}`)
    return undefined
  }
}

/** 原子上写：先写同目录临时文件，再 rename 覆盖目标。 */
function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    writeFileSync(temp, text)
    renameSync(temp, path)
  } catch (error) {
    removeFile(temp)
    throw error
  }
}

/** 尽力删除临时文件；失败不影响主流程。 */
function removeFile(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {
    // 清理失败不改变主流程结果。
  }
}

/** 提取错误消息，避免把 `unknown` 直接拼进诊断。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
