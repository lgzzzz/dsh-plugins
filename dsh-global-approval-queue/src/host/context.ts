/**
 * 宿主 Context 与服务的最小结构契约。
 *
 * 本插件在运行时只依赖 Node 内置模块与 `@deepseek-ai/schemastery`（配置 schema），
 * 不 import 任何宿主包的值或类型；这里按实际用到的成员声明最小形状，避免把 DSH
 * 内部类型拖进构建。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** 一次已准入请求的 Peer；只关心调用方是否本机 owner。 */
export interface WebPeer {
  readonly principal: { readonly kind: string }
}

/** 注册给 `ctx.webServer.register()` 的路由。 */
export interface WebRouteLike {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly auth?: 'anonymous' | 'required' | 'deny'
  readonly handler: (req: IncomingMessage, res: ServerResponse, peer?: WebPeer) => void | Promise<void>
}

/** `ctx.webServer` 里本插件用到的方法。 */
export interface WebServerSurface {
  register(route: WebRouteLike): () => void
}

/** shell 输出的一段。 */
export interface ShellOutputLike {
  readonly text: string
  readonly truncated: boolean
  readonly spillPath?: string | undefined
}

/** `ctx.shell` 一次前台执行的结果。 */
export interface ShellRunResultLike {
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly timeoutMs: number
  readonly stdout: ShellOutputLike
  readonly stderr: ShellOutputLike
}

/** `ctx.shell.execute()` 的返回值。 */
export interface ShellExecutionLike {
  result(): Promise<ShellRunResultLike>
}

/** 交给 `ctx.shell.resolve()` 的请求；只列本插件用到的字段。 */
export interface ShellRequestLike {
  readonly command: string
  readonly workdir?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly onExpiry?: 'kill' | 'none' | undefined
  readonly stdoutMaxBytes?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly stdin?: string | undefined
  readonly env?: Record<string, string> | undefined
  readonly sandboxPolicy?: SandboxPolicyLike | undefined
}

/** 显式选择的沙箱策略：root 命令不受工作区沙箱限制。 */
export interface SandboxPolicyLike {
  readonly mode: 'danger-full-access'
  readonly workspaceRoot: string
}

/** `ctx.shell.resolve()` 的返回；原样交回 `execute()`。 */
export interface ShellSpecLike {
  readonly timeoutMs: number
  readonly [key: string]: unknown
}

/** 本地命令执行服务的最小形状。 */
export interface ShellExecutorLike {
  resolve(request: ShellRequestLike): ShellSpecLike
  execute(spec: ShellSpecLike): Promise<ShellExecutionLike>
}

/** 工作目录服务的最小形状。 */
export interface WorkingDirectoryLike {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

/** 系统提示区段。 */
export interface PromptSectionLike {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly retirement?: string
}

/** 系统提示服务的最小形状。 */
export interface SystemPromptSurface {
  section(section: PromptSectionLike): () => void
  getSectionOrder(name: string): number
}

/** 远程 `host.exec` 的结果（只需本插件用到的字段）。 */
export interface ExecHostExecResultLike {
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}

/** 远程函数在 daemon 进程里可用的最小能力面。 */
export interface ExecHostContextLike {
  readonly platform: string
  readonly cwd: string
  /** daemon 所在机器的 `node:path`。 */
  readonly path: { resolve(base: string, relative: string): string }
  /** 受运行策略约束的 `node:fs/promises`（只用到只读的 stat）。 */
  readonly fs: { stat(path: string): Promise<{ isDirectory(): boolean }> }
  exec(argv: readonly string[], options?: { readonly cwd?: string; readonly input?: string }): Promise<ExecHostExecResultLike>
}

/** 与 zod `safeParse` 兼容的结果校验器（避免引入 zod 依赖）。 */
export interface ResultSchemaLike<T> {
  safeParse(value: unknown): { readonly success: true; readonly data: T } | { readonly success: false; readonly error: { readonly message: string } }
}

/** `execHosts.define()` 返回的运行器。 */
export interface ExecHostRunnerLike<Args, Result> {
  (handle: string, args: Args, options: { readonly signal: AbortSignal; readonly awaitStop?: boolean }): Promise<Result>
}

/** `execHosts` 服务里本插件用到的方法。 */
export interface ExecHostsSurface {
  define<Args, Result>(
    fn: (args: Args, host: ExecHostContextLike) => unknown,
    options: { readonly result: ResultSchemaLike<Result> },
  ): ExecHostRunnerLike<Args, Result>
  get(handle: string): { readonly displayName: string }
}

/** 工具定义（与宿主 tools 服务兼容的最小子集）。 */
export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => { type: 'text'; text: string }[]
  }
  isConcurrencySafe: () => boolean
  host: 'bound'
  execute: (args: unknown, exec: ToolExecutionLike) => Promise<unknown>
}

/** 工具执行上下文（只取本插件用到的字段）。 */
export interface ToolExecutionLike {
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
  readonly agent?: unknown
  readonly host?: { readonly id: string; readonly cwd?: string }
}

/** `tools/pre-execute` 的决策。 */
export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: { readonly en: string; readonly [locale: string]: string } }

/** `tools/pre-execute` 的监听签名。 */
export type PreToolListener = (
  exec: ToolExecutionLike,
  next: () => Promise<PreToolDecisionLike>,
) => Promise<PreToolDecisionLike>

/** 日志服务的最小形状。 */
export interface LoggerLike {
  info?(message: string): void
  warn?(message: string): void
}

/** 宿主 Context 的最小契约。 */
export interface HostContext {
  effect(callback: () => (() => void) | void, label?: string): void
  inject(names: string[], callback: (scope: HostContext) => void): unknown
  get(name: string): unknown
  on(event: 'tools/pre-execute', listener: PreToolListener): () => void
  readonly tools: { register(definition: ToolDefinitionLike): () => void }
  readonly webServer: WebServerSurface
  readonly logger?: LoggerLike
}
