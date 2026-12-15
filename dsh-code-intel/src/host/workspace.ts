/**
 * 工作区地址、路径与文件读取。
 *
 * 地址沿用 DSH 的 `dsh-resource://file/session/<sessionId>/<path>` 语法；
 * 文件内容通过 `workspaceFiles.read` 分页读取，不在 Host 侧直接碰 cow/
 * 文件系统 API。`read` 返回的行文本不含行终止符，因此这里用最终页的
 * `bytes` 还原因换行结尾而被切掉的那一个 `\n`。
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { WorkspaceFilesLike } from './contracts.ts'
import { CodeIntelError, mapWorkspaceError } from './errors.ts'

const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

/** 解析后的同会话文件地址。 */
export interface ParsedSessionAddress {
  readonly sessionId: string
  /** 解码后的路径，可能是工作区相对路径或绝对路径。 */
  readonly path: string
}

/** 组件编码：保留 `:` 以匹配 DSH 的地址语法。 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * 解析 `dsh-resource://file/session/<id>/<path>`。
 * @param address - 资源地址。
 * @returns 解析结果；非 session 作用域、缺路径或编码损坏时返回 undefined。
 */
export function parseSessionFileAddress(address: string): ParsedSessionAddress | undefined {
  if (typeof address !== 'string' || !address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
  if (address.length > 8192) return undefined
  const end = address.search(/[?#]/)
  const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end)
  const parts = body.split('/')
  const scope = parts[0]
  if (scope !== 'session') return undefined
  const id = parts[1]
  const segments = parts.slice(2)
  if (id === undefined || id === '' || segments.length === 0) return undefined
  try {
    const sessionId = decodeURIComponent(id)
    const decoded = segments.map(segment => decodeURIComponent(segment))
    if (sessionId.length === 0 || decoded.some(segment => segment.includes('\0'))) return undefined
    const joined = decoded.join('/')
    if (joined.length === 0) return undefined
    return { sessionId, path: joined }
  } catch {
    return undefined
  }
}

/**
 * 构造同会话文件地址，与 DSH `sessionFileAddress` 的编码保持一致。
 * @param sessionId - 会话 id。
 * @param path - 工作区相对或绝对路径。
 * @returns `dsh-resource://file/session/<id>/<path>` 地址。
 */
export function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encoded = normalized.split('/').map(encodeSegment).join('/')
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encoded}`
}

/**
 * 计算 target 相对 root 的 `/` 分隔路径；不在 root 内时返回 undefined。
 * @param root - 工作区根。
 * @param target - 目标路径。
 * @returns 相对路径（root 本身为空串），或 undefined。
 */
export function relativePathUnder(root: string, target: string): string | undefined {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return ''
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

/** 绝对路径是否位于 root 内（含 root 本身）。 */
export function isPathInside(root: string, target: string): boolean {
  return relativePathUnder(root, target) !== undefined
}

/** 把会话地址里的路径解析成绝对目标，并给出词法上的包含关系。 */
export function resolveSessionTarget(workspaceRoot: string, sessionPath: string): {
  readonly target: string
  readonly relativePath: string | undefined
} {
  const root = resolve(workspaceRoot)
  const target = isAbsolute(sessionPath) ? resolve(sessionPath) : resolve(root, sessionPath)
  return { target, relativePath: relativePathUnder(root, target) }
}

/** 绝对路径转 `file://` URI。 */
export function pathToFileUri(absPath: string): string {
  return pathToFileURL(absPath).href
}

/**
 * 把 LSP 的 `file://` URI 转成本地绝对路径；非 file URI 或损坏 URI 返回 undefined。
 * @param uri - LSP URI。
 * @returns 归一化的绝对路径或 undefined。
 */
export function filePathFromUri(uri: string): string | undefined {
  if (typeof uri !== 'string' || !uri.toLowerCase().startsWith('file:')) return undefined
  try {
    return resolve(fileURLToPath(uri))
  } catch {
    return undefined
  }
}

/** 分页读出的完整文件。 */
export interface ReadFileResult {
  readonly text: string
  /** workspaceFiles 的不透明版本标记（最后一次 stat）。 */
  readonly version: string
  readonly absolutePath: string
  readonly lines: number
  readonly bytes?: number
}

/** 文件读取上限。 */
export interface ReadFileLimits {
  readonly maxFileBytes: number
  readonly maxFileLines: number
}

/**
 * 用 `workspaceFiles.read` 分页读出完整文件文本。
 *
 * 省略 `limit` 让服务使用它自己的 maxLines 默认值，避免超过服务上限；按页
 * 累加行数并在超过 maxFileLines / maxFileBytes 时抛 file-too-large。页间若
 * 版本变化会重读一次，仍不一致则报 file-read-failed。
 * @param files - workspaceFiles 服务。
 * @param scope - 会话文件作用域。
 * @param path - 绝对路径或工作区相对路径。
 * @param limits - 字节与行数上限。
 * @param signal - 取消信号。
 * @returns 完整文本与版本。
 */
export async function readFilePaged(
  files: WorkspaceFilesLike,
  scope: WorkspaceFileScope,
  path: string,
  limits: ReadFileLimits,
  signal: AbortSignal,
): Promise<ReadFileResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal.aborted) throw new CodeIntelError('request-cancelled', '读取已取消')
    const parts: string[] = []
    let offset = 1
    let totalLines = 0
    let pageVersion: string | undefined
    let absolutePath: string | undefined
    let bytes: number | undefined
    let eof = false
    let changed = false

    while (!eof) {
      if (signal.aborted) throw new CodeIntelError('request-cancelled', '读取已取消')
      let page
      try {
        page = await files.read(scope, path, { offset }, signal)
      } catch (error) {
        if (signal.aborted) throw error
        throw mapWorkspaceError(error)
      }
      if (page.bytes !== undefined && page.bytes > limits.maxFileBytes) {
        throw new CodeIntelError('file-too-large', `文件超过 ${limits.maxFileBytes} 字节上限`)
      }
      if (pageVersion !== undefined && page.version !== pageVersion) {
        changed = true
        break
      }
      pageVersion = page.version
      absolutePath = page.absolutePath
      if (page.bytes !== undefined) bytes = page.bytes
      if (page.text.includes('\0')) throw new CodeIntelError('file-not-text', '文件包含 NUL 字节')
      if (page.lines > 0) {
        parts.push(page.text)
        totalLines += page.lines
        if (totalLines > limits.maxFileLines) {
          throw new CodeIntelError('file-too-large', `文件超过 ${limits.maxFileLines} 行上限`)
        }
      } else if (page.text.length > 0) {
        parts.push(page.text)
      }
      eof = page.eof || page.lines === 0
      if (!eof) offset += page.lines
    }

    if (changed) continue
    let text = parts.join('\n')
    if (bytes !== undefined) {
      const encodedBytes = Buffer.byteLength(text, 'utf8')
      // read 的页文本省略行终止符：若整个文件以 \n 结尾，最终页会少掉那一个。
      if (encodedBytes + 1 === bytes) text += '\n'
    }
    if (Buffer.byteLength(text, 'utf8') > limits.maxFileBytes) {
      throw new CodeIntelError('file-too-large', `文件超过 ${limits.maxFileBytes} 字节上限`)
    }
    if (absolutePath === undefined || pageVersion === undefined) {
      throw new CodeIntelError('file-read-failed', '文件读取没有返回有效元数据')
    }
    return {
      text,
      version: pageVersion,
      absolutePath,
      lines: totalLines,
      ...(bytes === undefined ? {} : { bytes }),
    }
  }
  throw new CodeIntelError('file-read-failed', '文件在读取过程中持续变化')
}

/**
 * 读取目标位置所在的一行作为片段；失败或空行返回 undefined。
 * @param files - workspaceFiles 服务。
 * @param scope - 会话文件作用域。
 * @param absPath - 目标文件绝对路径。
 * @param line - 0 基行号。
 * @param signal - 取消信号。
 * @param maxChars - 返回片段的最大字符数。
 * @returns 去首尾空白后的短文本或 undefined。
 */
export async function readSnippet(
  files: WorkspaceFilesLike,
  scope: WorkspaceFileScope,
  absPath: string,
  line: number,
  signal: AbortSignal,
  maxChars = 160,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(line) || line < 0) return undefined
  try {
    const page = await files.read(scope, absPath, { offset: line + 1, limit: 1 }, signal)
    if (page.lines === 0) return undefined
    const text = page.text.replace(/\r$/, '').trim()
    if (text.length === 0) return undefined
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
  } catch {
    return undefined
  }
}
