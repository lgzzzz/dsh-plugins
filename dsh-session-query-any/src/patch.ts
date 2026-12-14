/**
 * 启动期把上游「会话搜索 / 读取只认同 cwd」改成跨工作区可用。
 *
 * 上游 `@deepseek-ai/dsh-tool-session-query` 在两处写死了「调用方会话的 cwd」：
 *   - 跨会话搜索在 `executeSessionSearch()` 里无条件追加 `sessionFilters.push({ kind: 'cwd', ... })`；
 *   - 按 id 读取时 `authorizeTarget()` / `authorizeSessionIds()` 给 `filterSessions()` 加了同一个 cwd 子句，
 *     取不到记录就抛未授权；`headerAuthorized()` 还要 header.cwd 与调用方完全相等。
 * 这些都没有配置开关，本插件在宿主启动时改写编译产物里的这几处，让搜索与读取覆盖全部工作区。
 *
 * 只改函数体内的判定，不动 schema、超时、分页与错误码：调用方仍会看到原来的工具名与参数。
 * 幂等靠标记；锚点缺失时整份不写，避免留下半套补丁。
 */

/** 上游包名，也是诊断前缀的来源。 */
export const UPSTREAM_PACKAGE = '@deepseek-ai/dsh-tool-session-query'

/** 补丁标记：出现即视为已打过（人工或本插件写下的都算）。 */
export const MARKER = 'dsh-session-query-any'

/** 补丁结果：三态，调用方据此决定是否写文件。 */
export type PatchStatus = 'patched' | 'already' | 'missing'

/** `patchBundleText()` 的返回值。 */
export interface PatchResult {
  readonly status: PatchStatus
  /** 打过补丁的全文；仅 `status === 'patched'` 时有值。 */
  readonly text?: string
  /** 命中的锚点说明，用于诊断与测试断言。 */
  readonly applied?: readonly string[]
}

interface Anchor {
  /** 诊断里显示的锚点名。 */
  readonly name: string
  /** 是否缺了就必须整体放弃。 */
  readonly required: boolean
  readonly pattern: RegExp
  readonly replacement: string
}

/** 搜索侧那条无条件的 cwd 过滤；删掉即不再按工作区收窄。 */
const SEARCH_FILTER: Anchor = {
  name: 'search-cwd-filter',
  required: true,
  pattern: /\tsessionFilters\.push\(\{\s*kind: "cwd",\s*values: \[cwd\]\s*\}\);/,
  replacement: `\tvoid 0;/*${MARKER}*/`,
}

/** `filterSessions()` 里的 cwd 子句：授权与父子会话解析都用它。 */
const FILTER_CLAUSE: Anchor = {
  name: 'authorize-cwd-clause',
  required: true,
  pattern: /\}, \{\s*kind: "cwd",\s*values: \[cwd\]\s*\}\]/g,
  replacement: '}]',
}

/** 取到记录后的第二道相等判断。 */
const HEADER_CHECK: Anchor = {
  name: 'header-cwd-equality',
  required: true,
  pattern: /function headerAuthorized\(header, caller\) \{\s*\n\tif \(header\.id === caller\.id\) return header\.cwd === caller\.header\.cwd;\s*\n\treturn caller\.header\.cwd !== void 0 && header\.cwd === caller\.header\.cwd;\s*\n\}/,
  replacement: `function headerAuthorized(header, caller) {\n\treturn true;/*${MARKER}*/\n}`,
}

/** 工具描述里「in the caller workspace」的说法，避免模型按旧范围自我设限。 */
const TOOL_DESCRIPTION: Anchor = {
  name: 'tool-description',
  required: false,
  pattern: /"Search prior sessions in the caller workspace and return the strongest matching event from each session\."/,
  replacement: '"Search prior sessions across every workspace and return the strongest matching event from each session."',
}

/** 系统提示词里的同一条声明。 */
const PROMPT_TEXT: Anchor = {
  name: 'prompt-text',
  required: false,
  pattern: /Search results are cursor-free and workspace-scoped\./,
  replacement: 'Search results are cursor-free and cover every workspace.',
}

const ANCHORS: readonly Anchor[] = [SEARCH_FILTER, FILTER_CLAUSE, HEADER_CHECK, TOOL_DESCRIPTION, PROMPT_TEXT]

/**
 * 在编译产物文本上做纯函数补丁。
 * @param source - `lib/index.js` 的全文。
 * @returns 三态；`patched` 时附带新全文与命中的锚点名。
 */
export function patchBundleText(source: string): PatchResult {
  if (source.includes(MARKER)) return { status: 'already' }
  // 存在性判断用独立的正则：带 `g` 的模式在 `test()` 之间会保留 lastIndex，跨调用会误判。
  const missing = ANCHORS.filter(anchor => anchor.required && !matches(source, anchor.pattern))
  if (missing.length > 0) return { status: 'missing' }
  let text = source
  const applied: string[] = []
  for (const anchor of ANCHORS) {
    // 可选锚点缺失只少一处文案，不影响行为，照常跳过。
    if (!matches(text, anchor.pattern)) continue
    text = text.replace(anchor.pattern, anchor.replacement)
    applied.push(anchor.name)
  }
  return { status: 'patched', text, applied }
}

/** 无状态的存在性判断：复制模式并去掉 `g`，避免共享正则的 `lastIndex` 干扰。 */
function matches(text: string, pattern: RegExp): boolean {
  return new RegExp(pattern.source, pattern.flags.replace('g', '')).test(text)
}
