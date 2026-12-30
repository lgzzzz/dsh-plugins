/**
 * 启动期把上游 `run_code` 程序调用行改成完全展开形态的补丁。
 *
 * 上游 `dsh-client-ui-tool` 的 `ProgramCallBranch` 以
 * `expanded:programCallsOpen||opened,collapsible:!programCallsOpen` 渲染
 * `ProgramCallRow`；完全展开（Verbose）模式把 `programCallsOpen` 设为 true，于是
 * `run_code` 行的头行常开且不可折叠。这里在宿主启动期把该表达式改成对 `run_code`
 * 恒为 true，其它工具仍沿用原值。上游没有可单独覆盖这一项的公开槽位或服务。
 *
 * 补丁带版本标记、写后校验与原文备份；卸载时只有文件仍是本插件写下的那份才恢复。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

/** 上游包名，同时也是 `clientModules` 表里的 entry id。 */
export const UPSTREAM_ID = '@deepseek-ai/dsh-client-ui-tool'

/** 补丁标记的可读前缀；日志与备份文件名保持稳定。 */
export const MARKER_BASE = 'dsh-run-code-verbose'

/** 补丁版本。结构或改写范围变化时递增。 */
export const PATCH_VERSION = 1

/** 当前补丁标记。 */
export const MARKER = `${MARKER_BASE}:v${PATCH_VERSION}`

/** 原文备份后缀：放在上游产物旁边，卸载时据此恢复。 */
export const BACKUP_SUFFIX = `.${MARKER_BASE}.orig`

/** 上游 `ProgramCallBranch` 的展开/折叠表达式（0.4.1-alpha.1 的唯一写法）。 */
export const ORIGINAL_EXPRESSION = 'expanded:programCallsOpen||opened,collapsible:!programCallsOpen'

/** 打补丁后的表达式：只让 `run_code` 行恒展开且不可折叠。 */
export const PATCHED_EXPRESSION = `expanded:programCallsOpen||opened||toolName===\`run_code\`,collapsible:!(programCallsOpen||toolName===\`run_code\`)/*${MARKER}*/`

/** 补丁标记注释。 */
export const MARKER_COMMENT = `/*${MARKER}*/`

/** 补丁结果：四态，调用方据此决定要不要写文件。 */
export type PatchStatus = 'patched' | 'already' | 'missing' | 'invalid'

/** `patchBundleText` 的返回值。 */
export interface PatchResult {
  readonly status: PatchStatus
  /** 打过补丁的全文；仅 `status === 'patched'` 时有值。 */
  readonly text?: string
  /** 失败原因：锚点缺失或补丁结构校验失败。 */
  readonly issue?: string
}

/** 原文备份路径。 */
export function backupPathFor(path: string): string {
  return `${path}${BACKUP_SUFFIX}`
}

/** 统计一段文本里的出现次数。 */
function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

/**
 * 校验一段文本是否已经是完整、当前版本的补丁。
 * @param text - 产物全文。
 * @returns 失败原因；合法返回 undefined。
 */
export function validatePatchedText(text: string): string | undefined {
  const markerCount = occurrences(text, MARKER_COMMENT)
  if (markerCount !== 1) return `最新标记 ${markerCount} 处，应为 1 处`
  if (!text.includes(PATCHED_EXPRESSION)) return '没有 run_code 展开补丁表达式'
  if (text.includes(ORIGINAL_EXPRESSION)) return '原 ProgramCallBranch 表达式仍然存在'
  return undefined
}

/**
 * 在 bundle 文本上做纯函数补丁。
 * @param source - `lib/client.js` 的全文。
 * @returns 四态之一；`patched` 时附带新全文。
 */
export function patchBundleText(source: string): PatchResult {
  if (source.includes(MARKER_COMMENT)) {
    const issue = validatePatchedText(source)
    return issue === undefined
      ? { status: 'already' }
      : { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  }
  const anchorCount = occurrences(source, ORIGINAL_EXPRESSION)
  if (anchorCount === 0) return { status: 'missing', issue: '找不到 ProgramCallBranch 展开/折叠表达式锚点' }
  if (anchorCount > 1) return { status: 'invalid', issue: `ProgramCallBranch 锚点出现 ${anchorCount} 处，应为 1 处` }
  const text = source.replace(ORIGINAL_EXPRESSION, PATCHED_EXPRESSION)
  const issue = validatePatchedText(text)
  if (issue !== undefined) return { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  return { status: 'patched', text }
}

/** 宿主 `clientModules` 服务里本插件用到的两个方法。 */
export interface ClientModulesFace {
  /** 客户端 entry 的产物绝对路径。 */
  clientPath(id: string): string | undefined
  /** 重读产物、发布新的 rev 并通知订阅者。 */
  rebuilt(id: string): string | undefined
}

/** 诊断输出（默认 `console`；测试可替换）。 */
export interface Diagnostics {
  info(message: string): void
  warn(message: string): void
}

/** 重试参数：产物还没登记进 `clientModules` 时轮询，直到登记或超时。 */
export interface RetryOptions {
  /** 轮询间隔（毫秒）。省略时只尝试一次。 */
  readonly retryMs?: number
  /** 总超时（毫秒），默认 15 秒。 */
  readonly timeoutMs?: number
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

/** 提取错误消息，避免把 unknown 直接拼进诊断。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 安装启动期补丁并返回卸载函数。
 *
 * 任何一步失败都收敛为「只记一条告警、不动上游」，因此可以在 `apply` 里直接调用：
 * 插件挂载不应因为上游产物不可写而失败。
 *
 * `clientModules` 服务刚注册时表可能还没填完（`clientPath` 返回 undefined），
 * 传 `retryMs` 后会在超时前轮询，等 entry 登记好再打补丁。干净首次打补丁会写原文备份，
 * 后续进程即使只看到「已打过」也能凭备份在卸载时恢复。
 * @param modules - 宿主 `clientModules` 服务。
 * @param diagnostics - 诊断输出。
 * @param options - 轮询参数；省略时只尝试一次。
 * @returns 卸载函数：文件仍是本插件写下的那份时从备份恢复原内容。
 */
export function installRunCodeVerbosePatch(
  modules: ClientModulesFace,
  diagnostics: Diagnostics = console,
  options: RetryOptions = {},
): () => void {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = options.retryMs === undefined ? 0 : Date.now() + (options.timeoutMs ?? 15_000)
  let patchedState: { path: string; original: string; patched: string } | undefined

  const attempt = (): void => {
    timer = undefined
    if (disposed) return
    let path: string | undefined
    try {
      path = modules.clientPath(UPSTREAM_ID)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] clientPath(${UPSTREAM_ID}) 失败：${messageOf(error)}`)
      return
    }
    if (path === undefined) {
      if (options.retryMs !== undefined && Date.now() < deadline) {
        timer = setTimeout(attempt, options.retryMs)
        return
      }
      diagnostics.warn(`[${MARKER_BASE}] ${UPSTREAM_ID} 没有已登记的客户端产物，跳过 run_code 展开补丁`)
      return
    }

    let original: string
    try {
      original = readFileSync(path, 'utf8')
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] 读取 ${path} 失败：${messageOf(error)}`)
      return
    }

    const backupPath = backupPathFor(path)
    const result = patchBundleText(original)
    if (result.status === 'missing' || result.status === 'invalid') {
      diagnostics.warn(`[${MARKER_BASE}] ${UPSTREAM_ID} 未打补丁：${result.issue ?? '锚点或补丁结构不匹配'}；run_code 行保持上游折叠形态`)
      return
    }
    if (result.status === 'already') {
      diagnostics.info(`[${MARKER_BASE}] run_code 展开补丁已在 ${path} 上，跳过`)
      const backup = readBackup(backupPath, diagnostics)
      if (backup !== undefined && patchBundleText(backup).text === original) {
        patchedState = { path, original: backup, patched: original }
      } else if (backup !== undefined) {
        diagnostics.warn(`[${MARKER_BASE}] 原文备份与当前产物不一致，卸载时不会自动恢复：${backupPath}`)
      } else {
        diagnostics.warn(
          `[${MARKER_BASE}] 补丁已生效，但原文备份不存在（${backupPath}），卸载时无法自动恢复；`
          + '重装上游包并重启可重建备份',
        )
      }
      return
    }

    const patched = result.text as string
    let backupWritten = false
    try {
      writeAtomic(backupPath, original)
      backupWritten = true
    } catch (error) {
      diagnostics.warn(
        `[${MARKER_BASE}] 写入还原原文备份 ${backupPath} 失败：${messageOf(error)}；`
        + '补丁仍会尝试应用，但卸载时无法自动恢复',
      )
    }
    try {
      writeAtomic(path, patched)
    } catch (error) {
      if (backupWritten) removeFile(backupPath)
      diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；run_code 行保持上游折叠形态`)
      return
    }
    try {
      modules.rebuilt(UPSTREAM_ID)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}；刷新后可能仍是旧产物`)
    }
    if (backupWritten) patchedState = { path, original, patched }
    diagnostics.info(`[${MARKER_BASE}] run_code 行已按完全展开（Verbose）形态渲染：${path}`)
  }

  attempt()

  return () => {
    disposed = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    const state = patchedState
    if (state === undefined) return
    try {
      if (readFileSync(state.path, 'utf8') !== state.patched) return
      writeAtomic(state.path, state.original)
      removeFile(backupPathFor(state.path))
      try {
        modules.rebuilt(UPSTREAM_ID)
      } catch (error) {
        diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}；刷新后可能仍是旧产物`)
      }
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] 恢复 ${state.path} 失败：${messageOf(error)}`)
    }
  }
}
