/**
 * 启动期把上游「会话搜索 / 读取只认同 cwd」改成跨工作区可用。
 *
 * 上游 `@deepseek-ai/dsh-tool-session-query` 在多处写死「调用方会话的 cwd」：
 *   - 跨会话搜索在 `executeSessionSearch()` 里无条件追加 `sessionFilters.push({ kind: 'cwd', ... })`；
 *   - 按 id 读取时 `authorizeTarget()` / `authorizeSessionIds()` 给 `filterSessions()` 加了同一个 cwd 子句，
 *     取不到记录就抛未授权；`headerAuthorized()` 还要 header.cwd 与调用方完全相等；
 *   - 三处 `cwd === void 0` 守卫会在调用方没有工作区时直接拒绝。
 * 这些都没有配置开关，本插件在宿主启动时改写编译产物里的这几处，让搜索与读取覆盖全部会话。
 *
 * 只改范围判定，不动 schema、超时、分页与错误码：调用方仍会看到原来的工具名与参数。
 * 补丁带版本标记；必选锚点必须命中预期次数，写回前再校验结果结构，任何一步不符都整份放弃，
 * 避免留下只改了一半、却被标记为已完成的补丁。
 */

/** 上游包名，也是诊断前缀的来源。 */
export const UPSTREAM_PACKAGE = '@deepseek-ai/dsh-tool-session-query'

/** 补丁标记的可读前缀；日志与备份文件名保持稳定。 */
export const MARKER_BASE = 'dsh-session-query-any'

/** 补丁版本。结构或改写范围变化时递增，旧标记按 legacy 处理。 */
export const PATCH_VERSION = 2

/** 当前补丁标记：出现即视为打过本版补丁。 */
export const MARKER = `${MARKER_BASE}:v${PATCH_VERSION}`

/** 旧版（无版本后缀）补丁标记。 */
export const LEGACY_MARKER = MARKER_BASE

/** 原文备份的后缀：放在上游产物旁边，卸载时据此恢复。 */
export const BACKUP_SUFFIX = `.${MARKER_BASE}.orig`

/** 补丁结果：四态，调用方据此决定是否写文件。 */
export type PatchStatus = 'patched' | 'already' | 'missing' | 'invalid'

/** `patchBundleText()` 的返回值。 */
export interface PatchResult {
  readonly status: PatchStatus
  /** 打过补丁的全文；仅 `status === 'patched'` 时有值。 */
  readonly text?: string
  /** 命中的锚点说明，用于诊断与测试断言。 */
  readonly applied?: readonly string[]
  /** 失败原因：缺失 / 次数不符 / 结构校验失败。 */
  readonly issue?: string
  /** `text` 是否来自旧版补丁的升级。 */
  readonly legacyUpgraded?: boolean
  /** 从旧版补丁还原并回放校验过的干净原文；仅旧版升级且校验通过时有值。 */
  readonly original?: string
}

interface Anchor {
  /** 诊断里显示的锚点名。 */
  readonly name: string
  /** 是否缺了就必须整体放弃。 */
  readonly required: boolean
  /** 期望出现次数；必选锚点次数不符即失败。 */
  readonly expected: number
  readonly pattern: RegExp
  readonly replacement: string
}

/** 搜索侧那条无条件的 cwd 过滤；删掉即不再按工作区收窄。 */
const SEARCH_FILTER: Anchor = {
  name: 'search-cwd-filter',
  required: true,
  expected: 1,
  pattern: /\tsessionFilters\.push\(\{\s*kind: "cwd",\s*values: \[cwd\]\s*\}\);/gu,
  replacement: `\tvoid 0;/*${MARKER}*/`,
}

/** `filterSessions()` 里的 cwd 子句：授权与父子会话解析各一处。 */
const FILTER_CLAUSE: Anchor = {
  name: 'authorize-cwd-clause',
  required: true,
  expected: 2,
  pattern: /\}, \{\s*kind: "cwd",\s*values: \[cwd\]\s*\}\]/gu,
  replacement: '}]',
}

/** 取到记录后的第二道相等判断。 */
const HEADER_CHECK: Anchor = {
  name: 'header-cwd-equality',
  required: true,
  expected: 1,
  pattern: /function headerAuthorized\(header, caller\) \{\s*\n\tif \(header\.id === caller\.id\) return header\.cwd === caller\.header\.cwd;\s*\n\treturn caller\.header\.cwd !== void 0 && header\.cwd === caller\.header\.cwd;\s*\n\}/u,
  replacement: `function headerAuthorized(header, caller) {\n\treturn true;/*${MARKER}*/\n}`,
}

/** `authorizeTarget()` 开头「调用方没有 cwd 就拒绝」的守卫。 */
const TARGET_GUARD: Anchor = {
  name: 'target-cwd-guard',
  required: true,
  expected: 1,
  pattern: /\tconst cwd = caller\.header\.cwd;\n\tif \(cwd === void 0\) throw serviceBoundary\.unauthorizedTarget\(\);/u,
  replacement: `\t/*${MARKER}*/`,
}

/** `authorizeSessionIds()` 开头「调用方没有 cwd 就跳过」的守卫。 */
const IDS_GUARD: Anchor = {
  name: 'ids-cwd-guard',
  required: true,
  expected: 1,
  pattern: /\tconst cwd = caller\.header\.cwd;\n\tconst other = unique\.filter\(\(id\) => id !== caller\.id\);\n\tif \(cwd === void 0 \|\| other\.length === 0\) return authorized;/u,
  replacement: `\tconst other = unique.filter((id) => id !== caller.id);/*${MARKER}*/\n\tif (other.length === 0) return authorized;`,
}

/** `executeSessionSearch()` 开头「调用方没有工作区就拒绝」的守卫。 */
const SEARCH_GUARD: Anchor = {
  name: 'search-cwd-guard',
  required: true,
  expected: 1,
  pattern: /\tconst cwd = caller\.header\.cwd;\n\tif \(cwd === void 0\) throw new HarnessError\("cross-session search is unavailable because the caller session has no workspace", "SESSION_QUERY_TOOL_UNAUTHORIZED"\);/u,
  replacement: `\t/*${MARKER}*/`,
}

/** 工具描述里「in the caller workspace」的说法，避免模型按旧范围自我设限。 */
const TOOL_DESCRIPTION: Anchor = {
  name: 'tool-description',
  required: false,
  expected: 1,
  pattern: /"Search prior sessions in the caller workspace and return the strongest matching event from each session\."/gu,
  replacement: '"Search prior sessions across every workspace and return the strongest matching event from each session."',
}

/** 系统提示词里的同一条声明。 */
const PROMPT_TEXT: Anchor = {
  name: 'prompt-text',
  required: false,
  expected: 1,
  pattern: /Search results are cursor-free and workspace-scoped\./gu,
  replacement: 'Search results are cursor-free and cover every workspace.',
}

/** 全部锚点：先做代码改写，再补文案。 */
const ANCHORS: readonly Anchor[] = [
  SEARCH_FILTER,
  FILTER_CLAUSE,
  HEADER_CHECK,
  TARGET_GUARD,
  IDS_GUARD,
  SEARCH_GUARD,
  TOOL_DESCRIPTION,
  PROMPT_TEXT,
]

/** 旧版补丁升级时需要补上的 cwd 守卫。 */
const LEGACY_GUARDS: readonly Anchor[] = [TARGET_GUARD, IDS_GUARD, SEARCH_GUARD]

/** 打完后必须出现的标记数：五个代码锚点各一处。 */
const EXPECTED_MARKERS = 5

/** 旧版补丁改写前的 headerAuthorized。 */
const HEADER_ORIGINAL = 'function headerAuthorized(header, caller) {\n'
  + '\tif (header.id === caller.id) return header.cwd === caller.header.cwd;\n'
  + '\treturn caller.header.cwd !== void 0 && header.cwd === caller.header.cwd;\n'
  + '}'

/** 旧版补丁删掉的搜索侧 cwd 过滤。 */
const SEARCH_FILTER_ORIGINAL = '\tsessionFilters.push({\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t});'

/** 旧版补丁删掉的两条 cwd 子句所在的 filterSessions 片段。 */
const TARGET_FILTER_PATCHED = 'filterSessions([{\n\t\tkind: "id",\n\t\tvalues: [target]\n\t}], signal)'
const TARGET_FILTER_ORIGINAL = 'filterSessions([{\n\t\tkind: "id",\n\t\tvalues: [target]\n\t}, {\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t}], signal)'
const IDS_FILTER_PATCHED = 'filterSessions([{\n\t\tkind: "id",\n\t\tvalues: other\n\t}], signal)'
const IDS_FILTER_ORIGINAL = 'filterSessions([{\n\t\tkind: "id",\n\t\tvalues: other\n\t}, {\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t}], signal)'

/** 旧版补丁改写前的两处文案。 */
const TOOL_DESCRIPTION_ORIGINAL = '"Search prior sessions in the caller workspace and return the strongest matching event from each session."'
const PROMPT_TEXT_ORIGINAL = 'Search results are cursor-free and workspace-scoped.'

/**
 * 在编译产物文本上做纯函数补丁。
 * @param source - `lib/index.js` 的全文。
 * @returns 四态；`patched` 时附带新全文与命中的锚点名。
 */
export function patchBundleText(source: string): PatchResult {
  const currentMarker = `/*${MARKER}*/`
  if (source.includes(currentMarker)) {
    const issue = validatePatchedText(source)
    return issue === undefined
      ? { status: 'already' }
      : { status: 'invalid', issue: `补丁结构校验失败：${issue}` }
  }

  if (source.includes(`/*${LEGACY_MARKER}*/`)) {
    const upgraded = upgradeLegacy(source)
    return upgraded.issue === undefined
      ? {
          status: 'patched',
          text: upgraded.text,
          applied: upgraded.applied,
          legacyUpgraded: true,
          original: upgraded.original,
        }
      : { status: 'invalid', issue: `旧版补丁无法升级：${upgraded.issue}` }
  }

  const counts = new Map<string, number>()
  for (const anchor of ANCHORS) {
    const count = countMatches(source, anchor.pattern)
    counts.set(anchor.name, count)
    if (anchor.required && count !== anchor.expected) {
      return {
        status: 'missing',
        issue: `锚点 ${anchor.name} 命中 ${count} 处，应为 ${anchor.expected} 处`,
      }
    }
  }

  let text = source
  const applied: string[] = []
  for (const anchor of ANCHORS) {
    const count = counts.get(anchor.name) ?? 0
    if (count === 0) continue
    if (!anchor.required && count !== anchor.expected) {
      // 可选文案只影响描述，不因重复或缺失阻断代码补丁。
      continue
    }
    text = replaceMatches(text, anchor.pattern, anchor.replacement)
    applied.push(anchor.name)
  }

  const issue = validatePatchedText(text)
  if (issue !== undefined) return { status: 'missing', issue: `补丁结果校验失败：${issue}` }
  return { status: 'patched', text, applied }
}

/**
 * 校验一段文本是否已经是完整、当前版本的补丁。
 * @param text - 待校验全文。
 * @returns 失败原因；完整时为 undefined。
 */
export function validatePatchedText(text: string): string | undefined {
  const markerCount = text.split(`/*${MARKER}*/`).length - 1
  if (markerCount !== EXPECTED_MARKERS) {
    return `最新标记 ${markerCount} 处，应为 ${EXPECTED_MARKERS} 处`
  }
  if (countMatches(text, /kind:\s*["']cwd["']/gu) !== 0) return '仍残留 cwd 过滤子句'
  if (countMatches(text, /\bcwd\s*===\s*void 0\b/gu) !== 0) return '仍残留 cwd 守卫'
  if (!/function headerAuthorized\(header, caller\) \{\s*return true;\/\*/u.test(text)) {
    return 'headerAuthorized 没有被改写成恒真'
  }
  return undefined
}

/** 从旧版（两颗无版本标记）补丁升级到当前版本：补上三处守卫改写并换标记。 */
function upgradeLegacy(source: string): {
  readonly text?: string
  readonly applied?: readonly string[]
  readonly issue?: string
  readonly original?: string
} {
  const legacyMarker = `/*${LEGACY_MARKER}*/`
  const legacyCount = source.split(legacyMarker).length - 1
  if (legacyCount !== 2) return { issue: `旧版标记 ${legacyCount} 处，应为 2 处` }

  let text = source.replaceAll(legacyMarker, `/*${MARKER}*/`)
  const applied = ['legacy-marker']
  for (const anchor of LEGACY_GUARDS) {
    if (countMatches(text, anchor.pattern) !== anchor.expected) {
      return { issue: `缺少可升级的 ${anchor.name}` }
    }
    text = replaceMatches(text, anchor.pattern, anchor.replacement)
    applied.push(anchor.name)
  }

  for (const anchor of [TOOL_DESCRIPTION, PROMPT_TEXT]) {
    if (countMatches(text, anchor.pattern) !== anchor.expected) continue
    text = replaceMatches(text, anchor.pattern, anchor.replacement)
    applied.push(anchor.name)
  }

  const issue = validatePatchedText(text)
  if (issue !== undefined) return { issue }

  const original = reconstructLegacyOriginal(source)
  if (original === undefined) return { text, applied }
  const replay = patchBundleText(original)
  if (replay.status !== 'patched' || replay.text !== text) return { text, applied }
  return { text, applied, original }
}

/**
 * 从旧版补丁内容反向还原干净原文，供备份使用。
 *
 * 只做能确定的原位替换；还原结果必须能重新打出与升级结果完全相同的新补丁，
 * 否则调用方不会把它当备份。
 */
function reconstructLegacyOriginal(source: string): string | undefined {
  let text = source
  const legacyHeader = `function headerAuthorized(header, caller) {\n\treturn true;/*${LEGACY_MARKER}*/\n}`
  if (!text.includes(legacyHeader)) return undefined
  text = text.replace(legacyHeader, HEADER_ORIGINAL)

  const legacySearch = `\tvoid 0;/*${LEGACY_MARKER}*/`
  if (text.split(legacySearch).length - 1 !== 1) return undefined
  text = text.replace(legacySearch, SEARCH_FILTER_ORIGINAL)

  if (!text.includes(TARGET_FILTER_PATCHED) || !text.includes(IDS_FILTER_PATCHED)) return undefined
  text = text
    .replace(TARGET_FILTER_PATCHED, TARGET_FILTER_ORIGINAL)
    .replace(IDS_FILTER_PATCHED, IDS_FILTER_ORIGINAL)

  text = text
    .replaceAll(TOOL_DESCRIPTION.replacement, TOOL_DESCRIPTION_ORIGINAL)
    .replaceAll(PROMPT_TEXT.replacement, PROMPT_TEXT_ORIGINAL)

  return text.includes(`/*${LEGACY_MARKER}*/`) ? undefined : text
}

/** 无状态地统计匹配次数：每次复制模式并去掉 `g` 的副作用。 */
function countMatches(text: string, pattern: RegExp): number {
  return [...text.matchAll(globalPattern(pattern))].length
}

/** 用函数式替换，避免 replacement 里的 `$` 被当成捕获组引用。 */
function replaceMatches(text: string, pattern: RegExp, replacement: string): string {
  return text.replace(globalPattern(pattern), () => replacement)
}

/** 复制出一个带 `g` 的正则，避免共享 `lastIndex`。 */
function globalPattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
}
