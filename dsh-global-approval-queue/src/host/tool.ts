/**
 * `sudo_bash` 工具：需要 root 的命令入口。
 *
 * 流程：解析参数 → 探测目标（root / sudo / 免密）→ 在 Web 卡片上请用户确认或输入密码 →
 * 命令真正执行。只有用户在卡片上提交 / 确认之后才会启动 sudo；取消、超时、工具调用被取消
 * 都不执行命令。密码只进入 sudo 的标准输入，返回前还会从输出里精确擦除一次作为兜底。
 */
import { resolve as resolvePath } from 'node:path'
import type { RootPasswordConfig } from './config.ts'
import type { ToolDefinitionLike, ToolExecutionLike, WorkingDirectoryLike } from './context.ts'
import { passwordCacheKey, type PasswordCache } from './password-cache.ts'
import type { PromptAnswer, PromptRequest, PromptStore } from './prompts.ts'
import { PromptError } from './prompts.ts'
import type { RunResult, SudoExecutor, SudoMode, ProbeResult } from './executor.ts'
import type { PromptRequester } from '../protocol.ts'

/** 工具依赖。 */
export interface SudoToolDependencies {
  readonly config: RootPasswordConfig
  readonly prompts: PromptStore
  readonly executor: SudoExecutor
  readonly getWorkingDirectory: () => WorkingDirectoryLike | undefined
  /** 从 `exec.agent` 读请求会话（用于解析工作区）；不传或读不到时为 null。 */
  readonly describeRequester?: (agent: unknown) => PromptRequester | null
  /** 成功输入后的 sudo 密码短期缓存；不传则关闭缓存。 */
  readonly passwordCache?: PasswordCache
}

/** 解析后的参数。 */
interface SudoArgs {
  readonly description: string
  readonly command: string
  readonly workdir?: string | undefined
  readonly timeoutMs?: number | undefined
}

/** 输出里的单段流。 */
interface StreamValue {
  readonly text: string
  readonly truncated: boolean
  readonly spillPath?: string | undefined
}

/** 交给渲染的规范输出。 */
interface ForegroundValue {
  readonly kind: 'foreground'
  readonly cwd: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly timeoutMs: number
  readonly stdout: StreamValue
  readonly stderr: { readonly text: string; readonly truncated: boolean }
}

const CANCELLED = 'The user cancelled the root permission card; the command was not run.'
const AUTH_FAILURE_PATTERN = /sorry, try again|incorrect password|no password was provided|incorrect password attempt|authentication failure/i
const PASSWORD_REQUIRED_PATTERN = /a password is required|a terminal is required to read the password|no tty present|no askpass program/i

/** 判断普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 解析入参；工具 schema 已做一遍校验，这里再做一次防御。 */
function parseArgs(raw: unknown): SudoArgs {
  if (!isRecord(raw)) throw new Error('invalid arguments: expected an object')
  const command = raw.command
  if (typeof command !== 'string' || command.trim() === '') {
    throw new Error('invalid arguments: command must be a non-empty string')
  }
  const description = raw.description
  if (typeof description !== 'string' || description.trim() === '') {
    throw new Error('invalid arguments: description must be a non-empty string')
  }
  const workdir = raw.workdir
  if (workdir !== undefined && (typeof workdir !== 'string' || workdir.length === 0)) {
    throw new Error('invalid arguments: workdir must be a non-empty string when given')
  }
  const timeoutMs = raw.timeoutMs
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('invalid arguments: timeoutMs must be a positive number when given')
  }
  return {
    description,
    command,
    ...(workdir === undefined ? {} : { workdir }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

/** 调用方取消时抛出的取消原因。 */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('tool call aborted'), { name: 'AbortError' })
}

/** 信号已取消时抛出取消原因。 */
function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal)
}

/** 压缩 sudo 的错误文本用于下一次密码卡片展示。 */
function compactError(text: string, max = 240): string {
  const cleaned = text
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= max) return cleaned
  return `…${cleaned.slice(-max)}`
}

/** 结果失败时给模型看的摘要（可先擦除本次密码）。 */
function detailOf(result: RunResult, password?: string): string {
  const summarized = compactError(redact(result.stderr.text, password))
  if (summarized !== '') return summarized
  if (result.signal !== null) return `killed by signal ${result.signal}`
  return `sudo exited with code ${String(result.exitCode)}`
}

/** 精确擦除输出里偶然出现的密码。 */
function redact(text: string, password: string | undefined): string {
  if (password === undefined || password.length < 4) return text
  return text.split(password).join('[redacted]')
}

/** 判断一次 sudo 密码运行结果是否证明认证成功（可写入密码缓存）。 */
function isAuthSuccess(result: RunResult, password: string): boolean {
  if (result.completed) return true
  if (!result.timedOut && result.signal === null) return false
  const stderr = redact(result.stderr.text, password)
  return !AUTH_FAILURE_PATTERN.test(stderr) && !PASSWORD_REQUIRED_PATTERN.test(stderr)
}

/** 规范化输出值。 */
function canonicalResult(result: RunResult, password: string | undefined, cwd: string): ForegroundValue {
  const stdoutText = redact(result.stdout.text, password)
  const stderrText = redact(result.stderr.text, password)
  const leaked = stdoutText !== result.stdout.text || stderrText !== result.stderr.text
  return {
    kind: 'foreground',
    cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    timeoutMs: result.timeoutMs,
    stdout: {
      text: stdoutText,
      truncated: result.stdout.truncated,
      // 若输出含有密码，就不再指向可能保留原始内容的 spill 文件。
      ...(leaked || result.stdout.spillPath === undefined ? {} : { spillPath: result.stdout.spillPath }),
    },
    stderr: { text: stderrText, truncated: result.stderr.truncated },
  }
}

/** 渲染一段流及截断提示。 */
function streamText(output: StreamValue): string {
  if (!output.truncated) return output.text
  const notice = `[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
  return output.text.length === 0 ? notice : `${output.text}\n${notice}`
}

/** 判断是否为规范输出。 */
function isForegroundValue(value: unknown): value is ForegroundValue {
  if (!isRecord(value) || value.kind !== 'foreground') return false
  return isRecord(value.stdout) && isRecord(value.stderr)
}

/** 渲染工具结果：stdout、[stderr] 段与退出 / 超时 / 信号标记。 */
function renderOutput(value: unknown): string {
  if (!isForegroundValue(value)) return '(no output)'
  const stdout: StreamValue = {
    text: typeof value.stdout.text === 'string' ? value.stdout.text : '',
    truncated: value.stdout.truncated === true,
    ...(typeof value.stdout.spillPath === 'string' ? { spillPath: value.stdout.spillPath } : {}),
  }
  const stderr: StreamValue = {
    text: typeof value.stderr.text === 'string' ? value.stderr.text : '',
    truncated: value.stderr.truncated === true,
  }
  let body = streamText(stdout)
  const err = streamText(stderr)
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers: string[] = []
  if (value.timedOut) markers.push(`[timed out after ${value.timeoutMs}ms]`)
  if (value.signal !== null) {
    markers.push(`[killed by signal: ${value.signal}]`)
  } else if (value.exitCode !== 0) {
    markers.push(`[exit code: ${String(value.exitCode)}]`)
  }
  if (markers.length === 0) return body
  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

/** 解析本地起始目录：会话当前目录优先，其次进程工作目录。 */
async function resolveLocalCwd(
  deps: SudoToolDependencies,
  workdir: string | undefined,
  agent: unknown,
  signal: AbortSignal,
): Promise<string> {
  let base: string | undefined
  if (agent !== undefined) {
    const workingDirectory = deps.getWorkingDirectory()
    if (workingDirectory !== undefined) base = await workingDirectory.ensure(agent, signal)
  }
  const baseDir = base ?? process.cwd()
  return workdir === undefined ? baseDir : resolvePath(baseDir, workdir)
}

/** 计算本次调用的请求者；缺 agent、缺读取器或读取抛错都退回 null。 */
function requesterOf(deps: SudoToolDependencies, exec: ToolExecutionLike): PromptRequester | null {
  if (deps.describeRequester === undefined) return null
  try {
    if (exec.agent === undefined) return null
    return deps.describeRequester(exec.agent) ?? null
  } catch {
    return null
  }
}

/** 等待一张提示；把内部错误翻译成模型可读的失败。 */
async function askPrompt(
  deps: SudoToolDependencies,
  request: PromptRequest,
  signal: AbortSignal,
): Promise<PromptAnswer> {
  try {
    return await deps.prompts.ask(request, signal)
  } catch (error) {
    if (signal.aborted) throw abortReason(signal)
    if (error instanceof PromptError) {
      if (error.code === 'PROMPT_TIMEOUT') {
        const seconds = Math.max(1, Math.ceil(deps.config.promptTimeoutMs / 1000))
        throw new Error(`Timed out after ${seconds}s waiting for the user to answer the root permission card; the command was not run.`)
      }
      if (error.code === 'PROMPT_UNAVAILABLE') {
        throw new Error('The root permission card is no longer available; the command was not run.')
      }
      if (error.code === 'PROMPT_ABORTED') throw abortReason(signal)
    }
    throw error
  }
}

const TOOL_DESCRIPTION = [
  'Run a bash command as root (administrator) on the current machine — locally, or on the selected remote execution host.',
  'DSH shows the user a Web card containing the complete command and asks them to confirm or enter the sudo password;',
  'nothing runs until the user approves it.',
  'Use this tool instead of `bash` whenever a command needs sudo or root privileges. Pass the command without `sudo`;',
  'the tool performs the privilege elevation itself. Do not ask for the password in chat and never put a password in a command,',
  'script, or environment variable; the user enters it in the card.',
  'After the user successfully enters a sudo password, later calls on the same execution host and user may run directly with that cached password for a short time without showing the card again.',
  'The cached password is kept only in host memory and is discarded after a failed authentication, on expiry, or when the plugin unloads.',
  'The command runs in a fresh bash shell with stdin closed, and output is reported like the bash tool (stdout, [stderr],',
  'exit / timeout / signal markers). Interactive commands are not supported.',
].join(' ')

const SECTION_TEXT = [
  'Root access: use `sudo_bash` whenever a command needs root or sudo privileges, including a script or installer that invokes sudo internally.',
  'Do not call `sudo` inside `bash`; DSH asks the user to confirm the exact command and enter the sudo password in a Web card before it runs.',
  'Never ask for the sudo password in chat and never place a password in a command, file, or environment variable.',
  'After the user approves or enters the sudo password, later calls on the same target and user may execute directly without another card for a short time.',
  'If the user cancels the card or the tool reports a wrong password, stop and ask the user before trying again.',
].join(' ')

/**
 * 创建 `sudo_bash` 工具定义。
 * @param deps - 配置、提示表、执行器与工作目录服务读取器。
 * @returns 工具定义。
 */
export function createSudoTool(deps: SudoToolDependencies): ToolDefinitionLike {
  return {
    name: 'sudo_bash',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description', 'command'],
      properties: {
        description: {
          type: 'string',
          description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI); must be a non-empty string.',
        },
        command: {
          type: 'string',
          description: 'The bash command to run as root; must be a non-empty string. Do not include sudo; the tool elevates the command itself. A script that calls sudo internally should be passed as a whole.',
        },
        workdir: {
          type: 'string',
          description: 'Working directory for this command; when given it must be a non-empty string. Defaults to the session workspace; on a selected execution host, relative paths resolve against the host directory chosen for the Session.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Positive timeout in milliseconds for the command, counted after the user confirms or enters the password. The executor applies its configured default and cap, and kills the command on expiry.',
        },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: renderOutput(value) }],
    },
    isConcurrencySafe: () => false,
    host: 'bound',
    async execute(rawArgs: unknown, exec: ToolExecutionLike): Promise<unknown> {
      const args = parseArgs(rawArgs)
      const signal = exec.signal
      throwIfAborted(signal)
      const requester = requesterOf(deps, exec)

      const target = exec.host
      const hostLabel = target === undefined ? null : deps.executor.hostLabel(target.id)
      const describeTarget = hostLabel === null ? 'the local machine' : `execution host "${hostLabel}"`

      let probe: ProbeResult
      if (target === undefined) {
        const cwd = await resolveLocalCwd(deps, args.workdir, exec.agent, signal)
        throwIfAborted(signal)
        probe = await deps.executor.probeLocal(cwd, signal)
      } else {
        probe = await deps.executor.probeRemote(target.id, target.cwd, args.workdir, signal)
      }
      throwIfAborted(signal)

      if (probe.platform === 'win32') {
        throw new Error(`sudo_bash is not supported on Windows hosts (${describeTarget}); the command was not run.`)
      }
      if (!probe.directory) {
        throw new Error(`workdir "${probe.cwd}" is not a directory on ${describeTarget}; the command was not run.`)
      }
      if (probe.error !== null) {
        throw new Error(`Could not check root access on ${describeTarget}: ${probe.error}`)
      }
      if (probe.uid === 0) {
        if (deps.config.confirmWithoutPassword) {
          const answer = await askPrompt(deps, {
            kind: 'confirm',
            description: args.description,
            command: args.command,
            cwd: probe.cwd,
            hostLabel,
            user: probe.user || 'root',
            attempt: 1,
            maxAttempts: 1,
            reason: 'root',
            requester,
          }, signal)
          if (answer.action !== 'confirm') throw new Error(CANCELLED)
        }
        throwIfAborted(signal)
        const result = await deps.executor.run(target, {
          cwd: probe.cwd,
          command: args.command,
          mode: 'root',
          timeoutMs: deps.executor.resolveTimeout(args.timeoutMs),
          signal,
        })
        throwIfAborted(signal)
        if (result.completed || result.timedOut || result.signal !== null) {
          return canonicalResult(result, undefined, probe.cwd)
        }
        throw new Error(`The root command failed before it could run on ${describeTarget}: ${detailOf(result)}`)
      }

      if (!probe.sudo) {
        throw new Error(`sudo is not available on ${describeTarget}; cannot run a command as root.`)
      }

      const timeoutMs = deps.executor.resolveTimeout(args.timeoutMs)
      const run = (mode: SudoMode, password?: string): Promise<RunResult> => deps.executor.run(target, {
        cwd: probe.cwd,
        command: args.command,
        mode,
        ...(password === undefined ? {} : { password }),
        timeoutMs,
        signal,
      })
      const user = probe.user || 'unknown'
      const cacheKey = passwordCacheKey(target === undefined ? undefined : target.id, user)
      let lastError: string | undefined
      let skipPasswordless = false

      // 命中缓存：跳过密码卡与确认卡，直接以 sudo -S + 缓存密码执行；不刷新 TTL。
      const cachedPassword = deps.passwordCache?.get(cacheKey)
      if (cachedPassword !== undefined) {
        const result = await run('sudo-S', cachedPassword)
        throwIfAborted(signal)
        if (isAuthSuccess(result, cachedPassword)) {
          return canonicalResult(result, cachedPassword, probe.cwd)
        }
        // 缓存密码不可用（例如认证失败）立即删除，避免继续使用旧凭据。
        deps.passwordCache?.delete(cacheKey)
        const safeStderr = redact(result.stderr.text, cachedPassword)
        if (AUTH_FAILURE_PATTERN.test(safeStderr)) {
          lastError = compactError(safeStderr) || undefined
          skipPasswordless = true
        } else if (PASSWORD_REQUIRED_PATTERN.test(safeStderr)) {
          throw new Error(`sudo on ${describeTarget} requires an interactive terminal or another authentication method; sudo_bash cannot complete this. ${detailOf(result, cachedPassword)}`)
        } else {
          throw new Error(`sudo failed on ${describeTarget}: ${detailOf(result, cachedPassword)}`)
        }
      }

      if (!skipPasswordless && probe.passwordless) {
        if (deps.config.confirmWithoutPassword) {
          const answer = await askPrompt(deps, {
            kind: 'confirm',
            description: args.description,
            command: args.command,
            cwd: probe.cwd,
            hostLabel,
            user,
            attempt: 1,
            maxAttempts: 1,
            reason: 'passwordless',
            requester,
          }, signal)
          if (answer.action !== 'confirm') throw new Error(CANCELLED)
        }
        throwIfAborted(signal)
        const result = await run('sudo-n')
        throwIfAborted(signal)
        if (result.completed || result.timedOut || result.signal !== null) {
          return canonicalResult(result, undefined, probe.cwd)
        }
        if (!PASSWORD_REQUIRED_PATTERN.test(result.stderr.text) && !AUTH_FAILURE_PATTERN.test(result.stderr.text)) {
          throw new Error(`sudo failed on ${describeTarget}: ${detailOf(result)}`)
        }
        // 免密缓存可能刚好过期；退回到输入密码的流程。
        lastError = compactError(result.stderr.text) || undefined
      }

      for (let attempt = 1; attempt <= deps.config.maxPasswordAttempts; attempt += 1) {
        const answer = await askPrompt(deps, {
          kind: 'password',
          description: args.description,
          command: args.command,
          cwd: probe.cwd,
          hostLabel,
          user,
          attempt,
          maxAttempts: deps.config.maxPasswordAttempts,
          reason: null,
          requester,
          ...(lastError === undefined ? {} : { lastError }),
        }, signal)
        if (answer.action !== 'submit') throw new Error(CANCELLED)
        throwIfAborted(signal)
        const result = await run('sudo-S', answer.password)
        throwIfAborted(signal)
        if (isAuthSuccess(result, answer.password)) {
          deps.passwordCache?.set(cacheKey, answer.password)
          return canonicalResult(result, answer.password, probe.cwd)
        }
        const safeStderr = redact(result.stderr.text, answer.password)
        if (AUTH_FAILURE_PATTERN.test(safeStderr)) {
          lastError = compactError(safeStderr) || undefined
          if (attempt < deps.config.maxPasswordAttempts) continue
          throw new Error(`sudo authentication failed after ${attempt} attempt${attempt === 1 ? '' : 's'} on ${describeTarget}; the command was not run.`)
        }
        if (PASSWORD_REQUIRED_PATTERN.test(safeStderr)) {
          throw new Error(`sudo on ${describeTarget} requires an interactive terminal or another authentication method; sudo_bash cannot complete this. ${detailOf(result, answer.password)}`)
        }
        throw new Error(`sudo failed on ${describeTarget}: ${detailOf(result, answer.password)}`)
      }
      throw new Error(`sudo authentication did not complete on ${describeTarget}; the command was not run.`)
    },
  }
}

/** 工具系统提示的区段名。 */
export const TOOL_SECTION_NAME = 'tool:sudo_bash'
/** 工具系统提示的区段文本。 */
export const TOOL_SECTION_TEXT = SECTION_TEXT
