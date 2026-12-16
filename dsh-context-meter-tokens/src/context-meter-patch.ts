/**
 * 启动期把上游「上下文占用」读数从百分比改成 Token 数（形如 300K/500K）。
 *
 * 上游 `@deepseek-ai/dsh-client-ui-conversation` 的 `ContextMeter` 用
 * `const reading=`${percent}%`;` 算出按钮文字、悬停提示与 aria-label 共用的读数；
 * 点开的面板标题复用同一个读数，右侧另有 `~300K / 500K` 的精确数字。本插件在已构建的
 * 客户端产物里改两处：
 *   1. `reading` 改为 `formatTokens(usedTokens)/formatTokens(contextWindow)`，于是按钮、
 *      悬停提示与 aria-label 都变成 Token 数；
 *   2. 面板标题里的百分比槽仍写 `${percent}%`，避免与右侧的精确数字重复。
 *
 * 上游没有开关；宿主在插件启动时改写产物并调用 `clientModules.rebuilt()`，让已打开的页面
 * 经 HMR 换上新模块；卸载时用干净首次打补丁前写下的原文备份恢复。补丁逻辑与边界见
 * docs/dsh-context-meter-tokens.md。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

/** 上游包名，同时也是 `clientModules` 表里的 entry id。 */
export const UPSTREAM_ID = '@deepseek-ai/dsh-client-ui-conversation'

/** 补丁标记的可读前缀；日志与备份文件名保持稳定。 */
export const MARKER_BASE = 'dsh-context-meter-tokens'

/** 补丁版本；改写范围变化时递增。 */
export const PATCH_VERSION = 1

/** 当前补丁标记。 */
export const MARKER = `${MARKER_BASE}:v${PATCH_VERSION}`

/** 原文备份的后缀：放在上游产物旁边，卸载时据此恢复。 */
export const BACKUP_SUFFIX = `.${MARKER_BASE}.orig`

/** 上游读数表达式的锚点（压缩产物里的规范写法）。 */
const READING_ANCHOR = /const reading\s*=\s*`\$\{percent\}%`;/

/** 上游 Token 格式化函数；补丁后的读数与面板右侧共用它，保证两处口径一致。 */
const FORMAT_TOKENS_ANCHOR = /function formatTokens\(/

/** 面板标题百分比槽的锚点。 */
const PANEL_PERCENT_ANCHOR = /className:ContextMeter_module_css_default\.percent,children:reading/

/** 悬停提示与 aria-label 读取共享读数的锚点（上游出现两次）。 */
const ARIA_READING_ANCHOR = /t\(`context\.aria`,{percent:reading}\)/

/** 面板右侧精确 Token 数字的两个字段；补丁后的读数与它们同源。 */
const USED_FIELD = 'formatTokens(context.usedTokens,t)'
const WINDOW_FIELD = 'formatTokens(context.contextWindow,t)'

/** 补丁后的读数表达式；标记放在同一行，便于在产物里一眼认出。 */
export const PATCHED_READING = 'const reading=`${formatTokens(context.usedTokens,t)}/${formatTokens(context.contextWindow,t)}`;/*' + MARKER + '*/'

/** 补丁后的面板百分比槽。 */
export const PATCHED_PANEL_PERCENT = 'className:ContextMeter_module_css_default.percent,children:`${percent}%`'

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

/** 统计一个正则在一段文本里的命中次数（非全局正则自动补 `g`）。 */
function occurrences(source: string, pattern: RegExp): number {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return source.match(new RegExp(pattern.source, flags))?.length ?? 0
}

/**
 * 在 bundle 文本上做纯函数补丁。
 * @param source - 上游 `lib/client.js` 的全文。
 * @returns 四态之一；`patched` 时附带新全文。
 */
export function patchBundleText(source: string): PatchResult {
  if (source.includes(`/*${MARKER}*/`)) {
    const issue = validatePatchedText(source)
    return issue === undefined
      ? { status: 'already' }
      : { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  }
  if (occurrences(source, FORMAT_TOKENS_ANCHOR) !== 1) {
    return { status: 'missing', issue: '找不到 formatTokens 函数' }
  }
  if (occurrences(source, READING_ANCHOR) !== 1) {
    return { status: 'missing', issue: '找不到上下文占用读数表达式' }
  }
  if (occurrences(source, PANEL_PERCENT_ANCHOR) !== 1) {
    return { status: 'missing', issue: '找不到上下文面板百分比读数' }
  }
  if (occurrences(source, ARIA_READING_ANCHOR) < 2) {
    return { status: 'missing', issue: '悬停提示或 aria-label 不再读取同一个读数' }
  }
  if (!source.includes(USED_FIELD) || !source.includes(WINDOW_FIELD)) {
    return { status: 'missing', issue: '找不到上下文面板的精确 Token 数字' }
  }
  const text = source
    .replace(READING_ANCHOR, PATCHED_READING)
    .replace(PANEL_PERCENT_ANCHOR, PATCHED_PANEL_PERCENT)
  const issue = validatePatchedText(text)
  if (issue !== undefined) return { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  return { status: 'patched', text }
}

/** 校验一段文本是否已经是完整、当前版本的补丁。 */
export function validatePatchedText(text: string): string | undefined {
  const markerCount = text.split(`/*${MARKER}*/`).length - 1
  if (markerCount !== 1) return `最新标记 ${markerCount} 处，应为 1 处`
  if (!text.includes(PATCHED_READING)) return '没有 Token 读数改写'
  if (!text.includes(PATCHED_PANEL_PERCENT)) return '没有保留面板百分比读数'
  if (occurrences(text, READING_ANCHOR) !== 0) return '原百分比读数仍然存在'
  if (occurrences(text, PANEL_PERCENT_ANCHOR) !== 0) return '面板百分比读数仍引用共享读数'
  if (occurrences(text, FORMAT_TOKENS_ANCHOR) !== 1) return 'formatTokens 函数缺失或重复'
  if (!text.includes(USED_FIELD) || !text.includes(WINDOW_FIELD)) return '精确 Token 数字字段缺失'
  return undefined
}

/** 原文备份路径。 */
export function backupPathFor(path: string): string {
  return `${path}${BACKUP_SUFFIX}`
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

/**
 * 安装启动期补丁并返回卸载函数。
 *
 * 任何一步失败都收敛为「只记一条告警、不动上游」，因此可以在 `apply` 里直接调用：
 * 插件挂载不应因为上游产物不可写而失败。
 *
 * @param modules - 宿主 `clientModules` 服务。
 * @param diagnostics - 诊断输出。
 * @param options - 轮询参数；省略时只尝试一次。
 * @returns 卸载函数：文件仍是本插件写下的那份时从备份恢复原内容。
 */
export function installContextMeterPatch(
  modules: ClientModulesFace,
  diagnostics: Diagnostics = console,
  options: RetryOptions = {},
): () => void {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = options.retryMs === undefined ? 0 : Date.now() + (options.timeoutMs ?? 15_000)
  /** 打完补丁后的原文（备份内容）与补丁文，供卸载恢复。 */
  let patchedState: { path: string, original: string, patched: string } | undefined

  const attempt = (): void => {
    timer = undefined
    if (disposed) return
    let path: string | undefined
    try {
      path = modules.clientPath(UPSTREAM_ID)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] clientPath(${UPSTREAM_ID}) failed: ${messageOf(error)}`)
      return
    }
    if (path === undefined) {
      if (options.retryMs !== undefined && Date.now() < deadline) {
        timer = setTimeout(attempt, options.retryMs)
        return
      }
      diagnostics.warn(`[${MARKER_BASE}] ${UPSTREAM_ID} 没有已登记的客户端产物，跳过上下文读数补丁`)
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
      diagnostics.warn(
        `[${MARKER_BASE}] ${UPSTREAM_ID} 未打补丁：${result.issue ?? '锚点或补丁结构不匹配'}；`
        + '上下文占用保持上游百分比读数',
      )
      return
    }
    if (result.status === 'already') {
      diagnostics.info(`[${MARKER_BASE}] 上下文读数补丁已在 ${path} 上，跳过`)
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
        `[${MARKER_BASE}] 写入原文备份 ${backupPath} 失败：${messageOf(error)}；`
        + '补丁仍会尝试应用，但卸载时无法自动恢复',
      )
    }
    try {
      writeAtomic(path, patched)
    } catch (error) {
      if (backupWritten) removeFile(backupPath)
      diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；上下文占用保持上游百分比读数`)
      return
    }
    try {
      modules.rebuilt(UPSTREAM_ID)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}；刷新后可能仍是旧产物`)
    }
    if (backupWritten) {
      patchedState = { path, original, patched }
    } else {
      const backup = readBackup(backupPath, diagnostics)
      if (backup !== undefined && patchBundleText(backup).text === patched) {
        patchedState = { path, original: backup, patched }
      } else {
        diagnostics.warn(`[${MARKER_BASE}] 原文备份不可用，卸载时无法自动恢复：${backupPath}`)
      }
    }
    diagnostics.info(`[${MARKER_BASE}] 上下文占用读数已改为 Token 数：${path}`)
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
        diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}`)
      }
    } catch (error) {
      // 卸载期恢复失败不改变退出结果；下次启动仍会重新检测。
      diagnostics.warn(`[${MARKER_BASE}] 恢复 ${state.path} 失败：${messageOf(error)}`)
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
