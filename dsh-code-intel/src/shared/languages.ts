/**
 * 首版支持的语言、扩展名与 LSP 标识映射。
 *
 * 这个模块不依赖 Node 或浏览器环境，Host 与 Client 用同一份映射决定
 * 文件是否归代码页、使用哪个语言服务器、以及 CodeMirror 的语法。
 */

/** 四种语言服务器 profile。 */
export const PROFILE_IDS = ['go', 'rust', 'typescript', 'python'] as const

/** 语言服务器 profile 标识。 */
export type LanguageProfile = typeof PROFILE_IDS[number]

/** LSP textDocument.languageId 的取值集合。 */
export const LANGUAGE_IDS = [
  'go',
  'rust',
  'python',
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
] as const

/** LSP textDocument.languageId。 */
export type LanguageId = typeof LANGUAGE_IDS[number]

/** 文件与服务端/语法之间的映射。 */
export interface LanguageInfo {
  readonly profile: LanguageProfile
  readonly languageId: LanguageId
}

/** 扩展名（小写、含点）到语言信息的静态表。 */
const BY_EXTENSION: Readonly<Record<string, LanguageInfo>> = {
  '.go': { profile: 'go', languageId: 'go' },
  '.rs': { profile: 'rust', languageId: 'rust' },
  '.py': { profile: 'python', languageId: 'python' },
  '.pyi': { profile: 'python', languageId: 'python' },
  '.js': { profile: 'typescript', languageId: 'javascript' },
  '.mjs': { profile: 'typescript', languageId: 'javascript' },
  '.cjs': { profile: 'typescript', languageId: 'javascript' },
  '.jsx': { profile: 'typescript', languageId: 'javascriptreact' },
  '.ts': { profile: 'typescript', languageId: 'typescript' },
  '.mts': { profile: 'typescript', languageId: 'typescript' },
  '.cts': { profile: 'typescript', languageId: 'typescript' },
  '.tsx': { profile: 'typescript', languageId: 'typescriptreact' },
}

/** 代码标签页声明给右栏标签系统的扩展名模式。 */
export const CODE_FILE_PATTERNS = Object.freeze(
  Object.keys(BY_EXTENSION).map(extension => `*${extension}`),
)

/**
 * 取路径的小写扩展名。只按最后一个点切分；没有扩展名返回空串。
 * @param path - 文件路径或仅文件名。
 * @returns 包含点的小写扩展名，或空串。
 */
function extensionOf(path: string): string {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  // 前导点文件（例如 `.ts` 不带其它字符）没有扩展名；`a.d.ts` 取 `.ts`。
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot).toLowerCase()
}

/**
 * 根据路径查找语言信息。
 * @param path - 文件路径或文件名。
 * @returns 已知代码文件的语言信息，否则 undefined。
 */
export function languageForPath(path: string): LanguageInfo | undefined {
  return BY_EXTENSION[extensionOf(path)]
}

/**
 * 该路径是否由代码标签页接管。
 * @param path - 文件路径或文件名。
 * @returns 是否属于首版支持的代码文件。
 */
export function isCodeFile(path: string): boolean {
  return languageForPath(path) !== undefined
}
