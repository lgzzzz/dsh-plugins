/**
 * 启动期把上游 `run_code` 程序调用行改成扁平形态的补丁。
 *
 * 上游 `dsh-client-ui-tool` 的 `ToolCallBranch` 用 `ProgramCallBranch` 渲染 `run_code`：
 * 外层 `ProgramCallRow` 显示活动标题、子调用计数与描述，源代码行和子调用缩进挂在下面。
 * 这里在宿主启动期做两处改写：`SourceCodeRow` 对 `run_code` 显示描述，并在失败时不再用
 * 错误首行覆盖它；`ToolCallBranch` 为 `run_code` 插入不带 `.nested` 的扁平分支，并把
 * `ProgramCallBranch` 留给 `cua_run_code`。
 *
 * 补丁带版本标记、写后校验与原文备份；v1 / v2 旧补丁会先还原干净原文再升级到 v3。
 * 卸载时只有文件仍是本插件写下的那份才恢复。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

/** 上游包名，同时也是 `clientModules` 表里的 entry id。 */
export const UPSTREAM_ID = '@deepseek-ai/dsh-client-ui-tool'

/** 补丁标记的可读前缀；日志与备份文件名保持稳定。 */
export const MARKER_BASE = 'dsh-run-code-verbose'

/** 补丁版本。结构或改写范围变化时递增，旧标记按 legacy 处理。 */
export const PATCH_VERSION = 3

/** 当前补丁标记。 */
export const MARKER = `${MARKER_BASE}:v${PATCH_VERSION}`

/** 当前补丁标记注释。 */
export const MARKER_COMMENT = `/*${MARKER}*/`

/** 旧版 v1 补丁标记。 */
export const LEGACY_V1_MARKER = `${MARKER_BASE}:v1`

/** 旧版 v1 补丁标记注释。 */
export const LEGACY_V1_MARKER_COMMENT = `/*${LEGACY_V1_MARKER}*/`

/** 旧版 v2 补丁标记。 */
export const LEGACY_V2_MARKER = `${MARKER_BASE}:v2`

/** 旧版 v2 补丁标记注释。 */
export const LEGACY_V2_MARKER_COMMENT = `/*${LEGACY_V2_MARKER}*/`

/** 原文备份后缀：放在上游产物旁边，卸载时据此恢复。 */
export const BACKUP_SUFFIX = `.${MARKER_BASE}.orig`

/** 上游 `ProgramCallBranch` 的展开/折叠表达式（0.4.1-alpha.1 的唯一写法）。 */
export const ORIGINAL_EXPRESSION = 'expanded:programCallsOpen||opened,collapsible:!programCallsOpen'

/** v1 写下的表达式；升级时据此还原干净原文。 */
export const LEGACY_V1_PATCHED_EXPRESSION = `expanded:programCallsOpen||opened||toolName===\`run_code\`,collapsible:!(programCallsOpen||toolName===\`run_code\`)${LEGACY_V1_MARKER_COMMENT}`

/** 上游 `SourceCodeRow` 的完整属性锚点（0.4.1-alpha.1 的唯一写法）。 */
export const ORIGINAL_SOURCE_ROW_ANCHOR = 'title:t(model.titleKey),summary:``,bodyRaw:model.bodyRaw,output:model.output,errorSummary:model.errorSummary,state:model.state'

/** 改写后：`run_code` 在失败时仍显示描述，不带失败摘要；末尾带当前补丁标记。 */
export const PATCHED_SOURCE_ROW = `title:t(model.titleKey),summary:toolName===\`run_code\`?model.summary:\`\`,bodyRaw:model.bodyRaw,output:model.output,errorSummary:toolName===\`run_code\`?null:model.errorSummary,state:model.state${MARKER_COMMENT}`

/** v2 写下的 `SourceCodeRow` 段；升级时据此还原干净原文。 */
export const LEGACY_V2_PATCHED_SOURCE_ROW = `title:t(model.titleKey),summary:toolName===\`run_code\`?model.summary:\`\`${LEGACY_V2_MARKER_COMMENT},bodyRaw:model.bodyRaw,output:model.output,errorSummary:model.errorSummary,state:model.state`

/** 上游 `ToolCallBranch` 代码分支的锚点（0.4.1-alpha.1 的唯一写法）。 */
export const ORIGINAL_BRANCH_ANCHOR = 'children:classifyTool(toolName)===\`code\`?'

/** 插入在代码分支前的扁平 `run_code` 分支：源代码行与直接子调用同级，注解仍挂在源代码行。 */
export const FLAT_RUN_CODE_BRANCH = `toolName===\`run_code\`?(0,react_jsx_runtime.jsxs)(\`div\`,{className:ToolCallTree_module_css_default.rows,children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.DisclosureAccessoryProvider,{accessory:annotations,children:view}),subCallRows]}):classifyTool(toolName)===\`code\`?`

/** 改写后的分支锚点。 */
export const PATCHED_BRANCH_ANCHOR = `children:${FLAT_RUN_CODE_BRANCH}`

/** 仍交给 `ProgramCallBranch` 的原代码分支前缀，用于确认 `cua_run_code` 路径未被改动。 */
export const ORIGINAL_CODE_BRANCH = 'classifyTool(toolName)===\`code\`?(0,react_jsx_runtime.jsx)(ProgramCallBranch,{'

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
  /** 从旧版补丁还原出的干净原文；仅 `legacyUpgraded` 时有值。 */
  readonly original?: string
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
  if (text.includes(LEGACY_V1_MARKER_COMMENT)) return '旧版 v1 标记仍然存在'
  if (text.includes(LEGACY_V2_MARKER_COMMENT)) return '旧版 v2 标记仍然存在'
  if (occurrences(text, PATCHED_SOURCE_ROW) !== 1) return '没有 run_code 源代码行改写'
  if (occurrences(text, PATCHED_BRANCH_ANCHOR) !== 1) return '没有 run_code 扁平分支改写'
  if (text.includes(ORIGINAL_SOURCE_ROW_ANCHOR)) return '原 SourceCodeRow 锚点仍然存在'
  if (text.includes(ORIGINAL_BRANCH_ANCHOR)) return '原 ToolCallBranch 代码分支锚点仍然存在'
  if (!text.includes(ORIGINAL_CODE_BRANCH)) return 'ProgramCallBranch 代码分支消失'
  return undefined
}

/** 在干净产物上应用 v3 的两处改写。 */
function patchCleanBundleText(source: string): PatchResult {
  const sourceRowCount = occurrences(source, ORIGINAL_SOURCE_ROW_ANCHOR)
  if (sourceRowCount === 0) return { status: 'missing', issue: '找不到 SourceCodeRow 属性锚点' }
  if (sourceRowCount > 1) return { status: 'invalid', issue: `SourceCodeRow 属性锚点出现 ${sourceRowCount} 处，应为 1 处` }
  const branchCount = occurrences(source, ORIGINAL_BRANCH_ANCHOR)
  if (branchCount === 0) return { status: 'missing', issue: '找不到 ToolCallBranch 代码分支锚点' }
  if (branchCount > 1) return { status: 'invalid', issue: `ToolCallBranch 代码分支锚点出现 ${branchCount} 处，应为 1 处` }
  const text = source
    .replace(ORIGINAL_SOURCE_ROW_ANCHOR, PATCHED_SOURCE_ROW)
    .replace(ORIGINAL_BRANCH_ANCHOR, PATCHED_BRANCH_ANCHOR)
  const issue = validatePatchedText(text)
  if (issue !== undefined) return { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  return { status: 'patched', text }
}

/**
 * 在 bundle 文本上做纯函数补丁。
 * @param source - `lib/client.js` 的全文。
 * @returns 四态之一；`patched` 时附带新全文（旧版升级还附带干净原文）。
 */
export function patchBundleText(source: string): PatchResult {
  if (source.includes(MARKER_COMMENT)) {
    const issue = validatePatchedText(source)
    return issue === undefined
      ? { status: 'already' }
      : { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  }
  if (source.includes(LEGACY_V2_MARKER_COMMENT)) {
    if (
      occurrences(source, LEGACY_V2_MARKER_COMMENT) !== 1
      || occurrences(source, LEGACY_V2_PATCHED_SOURCE_ROW) !== 1
      || occurrences(source, PATCHED_BRANCH_ANCHOR) !== 1
    ) {
      return { status: 'invalid', issue: '旧版 v2 补丁结构不完整，无法升级' }
    }
    const original = source
      .replace(LEGACY_V2_PATCHED_SOURCE_ROW, ORIGINAL_SOURCE_ROW_ANCHOR)
      .replace(PATCHED_BRANCH_ANCHOR, ORIGINAL_BRANCH_ANCHOR)
    if (original.includes(MARKER_BASE)) {
      return { status: 'invalid', issue: '旧版 v2 补丁还原后仍残留补丁标记' }
    }
    const replay = patchCleanBundleText(original)
    if (replay.status !== 'patched' || replay.text === undefined) {
      return { status: 'invalid', issue: `旧版 v2 补丁无法升级：${replay.issue ?? '补丁未生成'}` }
    }
    return { status: 'patched', text: replay.text, legacyUpgraded: true, original }
  }
  if (source.includes(LEGACY_V1_MARKER_COMMENT)) {
    const legacyMarkers = occurrences(source, LEGACY_V1_MARKER_COMMENT)
    if (legacyMarkers !== 1 || occurrences(source, LEGACY_V1_PATCHED_EXPRESSION) !== 1) {
      return { status: 'invalid', issue: '旧版 v1 补丁结构不完整，无法升级' }
    }
    const original = source.replace(LEGACY_V1_PATCHED_EXPRESSION, ORIGINAL_EXPRESSION)
    if (original.includes(MARKER_BASE)) {
      return { status: 'invalid', issue: '旧版 v1 补丁还原后仍残留补丁标记' }
    }
    const replay = patchCleanBundleText(original)
    if (replay.status !== 'patched' || replay.text === undefined) {
      return { status: 'invalid', issue: `旧版 v1 补丁无法升级：${replay.issue ?? '补丁未生成'}` }
    }
    return { status: 'patched', text: replay.text, legacyUpgraded: true, original }
  }
  if (source.includes(MARKER_BASE)) {
    return { status: 'invalid', issue: '发现无法识别的补丁标记，拒绝重复改写' }
  }
  return patchCleanBundleText(source)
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
 * 后续进程即使只看到「已打过」也能凭备份在卸载时恢复；旧版补丁会先还原干净原文再升级。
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
      diagnostics.warn(`[${MARKER_BASE}] ${UPSTREAM_ID} 没有已登记的客户端产物，跳过 run_code 扁平显示补丁`)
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
      diagnostics.warn(`[${MARKER_BASE}] ${UPSTREAM_ID} 未打补丁：${result.issue ?? '锚点或补丁结构不匹配'}；run_code 行保持上游程序头行与缩进`)
      return
    }
    if (result.status === 'already') {
      diagnostics.info(`[${MARKER_BASE}] run_code 扁平形态补丁已在 ${path} 上，跳过`)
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
    const baseOriginal = result.original ?? original
    const hadBackup = existsSync(backupPath)
    let backupWritten = false
    try {
      writeAtomic(backupPath, baseOriginal)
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
      if (backupWritten && !hadBackup) removeFile(backupPath)
      diagnostics.warn(`[${MARKER_BASE}] 写入 ${path} 失败：${messageOf(error)}；run_code 行保持上游程序头行与缩进`)
      return
    }
    try {
      modules.rebuilt(UPSTREAM_ID)
    } catch (error) {
      diagnostics.warn(`[${MARKER_BASE}] rebuilt(${UPSTREAM_ID}) 失败：${messageOf(error)}；刷新后可能仍是旧产物`)
    }
    if (backupWritten) {
      patchedState = { path, original: baseOriginal, patched }
    } else {
      const backup = readBackup(backupPath, diagnostics)
      if (backup !== undefined && patchBundleText(backup).text === patched) {
        patchedState = { path, original: backup, patched }
      } else {
        diagnostics.warn(
          `[${MARKER_BASE}] 补丁已写入，但没有可用的原文备份（${backupPath}），卸载时无法自动恢复；`
          + '重装上游包并重启可重建备份',
        )
      }
    }
    if (result.legacyUpgraded === true) {
      diagnostics.info(`[${MARKER_BASE}] 已把旧版补丁升级到 ${MARKER}：${path}`)
    } else {
      diagnostics.info(`[${MARKER_BASE}] run_code 行已按扁平形态渲染：${path}`)
    }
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
