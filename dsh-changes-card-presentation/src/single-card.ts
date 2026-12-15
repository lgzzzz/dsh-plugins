/**
 * 启动期把上游「单文件紧凑卡」改成汇总形制的补丁逻辑。
 *
 * 上游 `@deepseek-ai/dsh-client-ui-deliverables` 的 `ChangedFiles` 用一行初始化分出两条渲染
 * 路径：`const singleFile = changes.total === 1 ? changes.files[0] : undefined` —— 有值时走紧凑卡
 * （标题 `已编辑 <文件名>`、无文件行），为空时走汇总卡（标题 `已编辑 N 个文件`、一份文件行
 * 列表）。上游没有开关，本插件在宿主启动时把该初始化改成恒为 `void 0`，单文件于是也走汇总形制。
 *
 * 补丁带版本标记并在写回前校验结果；干净首次打补丁时把原文写到产物旁边的备份文件，
 * 进程重启后卸载仍可从备份恢复。必须写在启动期的原因与边界见
 * docs/dsh-changes-card-presentation.md。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

/** 上游包名，同时也是 `clientModules` 表里的 entry id。 */
export const UPSTREAM_ID = '@deepseek-ai/dsh-client-ui-deliverables'

/** 补丁标记的可读前缀；日志与备份文件名保持稳定。 */
export const MARKER_BASE = 'dsh-changes-single-card'

/** 补丁版本。结构或改写范围变化时递增，旧标记按 legacy 处理。 */
export const PATCH_VERSION = 2

/** 当前补丁标记：已有标记且结构完整即视为打过补丁。 */
export const MARKER = `${MARKER_BASE}:v${PATCH_VERSION}`

/** 旧版（无版本后缀）补丁标记。 */
export const LEGACY_MARKER = MARKER_BASE

/** 原文备份的后缀：放在上游产物旁边，卸载时据此恢复。 */
export const BACKUP_SUFFIX = `.${MARKER_BASE}.orig`

/** 补丁后的初始化行；标记放在同一行，便于在产物里一眼认出。 */
export const PATCHED = `const singleFile=void 0;/*${MARKER}*/`

/** 旧版补丁写下的初始化行。 */
const LEGACY_PATCHED = `const singleFile=void 0;/*${LEGACY_MARKER}*/`

/** 上游初始化行的规范写法；旧版补丁据此还原备份。 */
const ORIGINAL_INITIALIZER = 'const singleFile=changes.total===1?changes.files[0]:void 0;'

/**
 * 上游那条初始化的锚点。
 *
 * 容忍打包器的空白差异与 `void 0` / `undefined` 两种擦除结果；只命中第一处
 * （产物里只有这一处），不做全局替换。
 */
const ANCHOR = /const singleFile\s*=\s*changes\.total\s*===\s*1\s*\?\s*changes\.files\[0\]\s*:\s*(?:void 0|undefined)\s*;/

/** 补丁结果：四态，调用方据此决定要不要写文件。 */
export type PatchStatus = 'patched' | 'already' | 'missing' | 'invalid'

/** `patchBundleText` 的返回值。 */
export interface PatchResult {
  readonly status: PatchStatus
  /** 打过补丁的全文；仅 `status === 'patched'` 时有值。 */
  readonly text?: string
  /** 失败原因：锚点缺失或补丁结构校验失败。 */
  readonly issue?: string
  /** `text` 是否来自旧版补丁的升级。 */
  readonly legacyUpgraded?: boolean
  /** 从旧版补丁还原并回放校验过的干净原文；仅旧版升级且校验通过时有值。 */
  readonly original?: string
}

/** 原文备份路径。 */
export function backupPathFor(path: string): string {
  return `${path}${BACKUP_SUFFIX}`
}

/**
 * 在 bundle 文本上做纯函数补丁。
 * @param source - `lib/client.js` 的全文。
 * @returns 四态之一；`patched` 时附带新全文。
 */
export function patchBundleText(source: string): PatchResult {
  if (source.includes(`/*${MARKER}*/`)) {
    const issue = validatePatchedText(source)
    return issue === undefined
      ? { status: 'already' }
      : { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  }
  if (source.includes(`/*${LEGACY_MARKER}*/`)) {
    if (source.split(`/*${LEGACY_MARKER}*/`).length - 1 !== 1 || !source.includes(LEGACY_PATCHED)) {
      return { status: 'invalid', issue: '旧版补丁结构不完整，无法升级' }
    }
    const text = source.replace(`/*${LEGACY_MARKER}*/`, `/*${MARKER}*/`)
    const issue = validatePatchedText(text)
    if (issue !== undefined) return { status: 'invalid', issue: `旧版补丁升级校验失败：${issue}` }
    const original = source.replace(LEGACY_PATCHED, ORIGINAL_INITIALIZER)
    const replay = patchBundleText(original)
    if (replay.status !== 'patched' || replay.text !== text) {
      return { status: 'invalid', issue: '旧版补丁无法还原出可校验的干净原文' }
    }
    return { status: 'patched', text, legacyUpgraded: true, original }
  }
  if (!ANCHOR.test(source)) return { status: 'missing', issue: '找不到 singleFile 初始化锚点' }
  return { status: 'patched', text: source.replace(ANCHOR, PATCHED) }
}

/** 校验一段文本是否已经是完整、当前版本的补丁。 */
export function validatePatchedText(text: string): string | undefined {
  const markerCount = text.split(`/*${MARKER}*/`).length - 1
  if (markerCount !== 1) return `最新标记 ${markerCount} 处，应为 1 处`
  if (!text.includes(PATCHED)) return '没有单文件初始化改写'
  if (ANCHOR.test(text)) return '原单文件初始化仍然存在'
  return undefined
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
 * `clientModules` 服务刚注册时表可能还没填完（`clientPath` 返回 undefined），
 * 传 `retryMs` 后会在超时前轮询，等 entry 登记好再打补丁。干净首次打补丁会写原文备份，
 * 后续进程即使只看到「已打过」也能凭备份在卸载时恢复。
 * @param modules - 宿主 `clientModules` 服务。
 * @param diagnostics - 诊断输出。
 * @param options - 轮询参数；省略时只尝试一次。
 * @returns 卸载函数：文件仍是本插件写下的那份时从备份恢复原内容。
 */
export function installSingleCardPatch(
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
      diagnostics.warn(`[${MARKER_BASE}] ${UPSTREAM_ID} 没有已登记的客户端产物，跳过单文件卡片补丁`)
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
        + '单文件卡片保持上游形制',
      )
      return
    }
    if (result.status === 'already') {
      diagnostics.info(`[${MARKER_BASE}] 单文件卡片补丁已在 ${path} 上，跳过`)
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
        diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；单文件卡片保持上游形制`)
        return
      }
      try {
        modules.rebuilt(UPSTREAM_ID)
      } catch (error) {
        diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}；刷新后可能仍是旧产物`)
      }
      diagnostics.info(`[${MARKER_BASE}] 已把旧版补丁升级到 ${MARKER}：${path}`)
      if (backupWritten && result.original !== undefined) {
        patchedState = { path, original: result.original, patched }
        return
      }
      const backup = readBackup(backupPath, diagnostics)
      if (backup !== undefined && patchBundleText(backup).text === patched) {
        patchedState = { path, original: backup, patched }
      } else {
        diagnostics.warn(
          `[${MARKER_BASE}] 旧版补丁无法还原出可校验的干净原文，卸载时无法自动恢复；`
          + '重装上游包并重启可重建备份',
        )
      }
      return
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
      diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；单文件卡片保持上游形制`)
      return
    }
    try {
      modules.rebuilt(UPSTREAM_ID)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}；刷新后可能仍是旧产物`)
    }
    if (backupWritten) patchedState = { path, original, patched }
    diagnostics.info(`[${MARKER_BASE}] 单文件卡片已改为汇总形制：${path}`)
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
