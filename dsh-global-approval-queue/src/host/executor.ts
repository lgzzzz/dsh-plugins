/**
 * 本地与远程执行适配：先探测（是否 root、sudo 是否存在、是否免密），再由用户在卡片上
 * 确认 / 输入密码后执行命令。
 *
 * 命令结构：
 * - 本地通过 `ctx.shell`（显式 `danger-full-access`，root 命令不受工作区沙箱限制）执行；
 *   命令字符串以 `exec sudo … -- /usr/bin/env bash -c '<wrapper>'`（或 `sudo -n` / 直接 bash）
 *   开头，密码只经 `ctx.shell` 的 `stdin` 传给 sudo。
 * - 远程通过 `ctx.execHosts.define()` 定义两个自包含函数（探测 + 执行），`host.exec()` 直接
 *   以 argv 运行，不经过 shell 拼接；密码只作为运行参数传递并进入 sudo 的标准输入，
 *   不进入 argv、命令文本或环境变量。
 * - 外层 wrapper 先 `exec </dev/null` 关闭用户命令的 stdin，再以独立的 `bash -c` 运行用户命令；
 *   内层 bash 的退出码由外层打印成随机标记（stderr 末尾），因此即使 sudo 认证失败、命令语法错误、
 *   超时或输出被截断，也能可靠区分「命令真的跑了」与「sudo 没起来」。
 */
import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type {
  ExecHostContextLike,
  ExecHostRunnerLike,
  ExecHostsSurface,
  HostContext,
  ResultSchemaLike,
  ShellExecutorLike,
} from './context.ts'

/** 探测脚本：只读，不修改系统；不输入密码。 */
const PROBE_SCRIPT = `
printf 'uid=%s\\n' "$(id -u 2>/dev/null)"
printf 'user=%s\\n' "$(id -un 2>/dev/null || whoami 2>/dev/null)"
if command -v sudo >/dev/null 2>&1; then printf 'sudo=1\\n'; else printf 'sudo=0\\n'; fi
if sudo -n true >/dev/null 2>&1; then printf 'passwordless=1\\n'; else printf 'passwordless=0\\n'; fi
`.trim()

/** 本地探测超时。 */
const LOCAL_PROBE_TIMEOUT_MS = 15_000
/** 远程探测超时；包含首次连接时 daemon bootstrap 的时间。 */
const REMOTE_PROBE_TIMEOUT_MS = 120_000
/** 本地 shell 服务缺席时的命令默认超时。 */
const FALLBACK_TIMEOUT_MS = 120_000
/** 本地 shell 服务缺席时的命令最大超时。 */
const FALLBACK_MAX_TIMEOUT_MS = 600_000

/** 提升方式。 */
export type SudoMode = 'root' | 'sudo-n' | 'sudo-S'

/** 一次探测的结果。 */
export interface ProbeResult {
  readonly platform: string
  /** 解析后的工作目录（远程可能被 daemon 规范化）。 */
  readonly cwd: string
  readonly directory: boolean
  readonly uid: number | null
  readonly user: string
  readonly sudo: boolean
  readonly passwordless: boolean
  /** 探测失败时的诊断文本；成功为 null。 */
  readonly error: string | null
}

/** 一次命令运行的结果。 */
export interface RunResult {
  /** 用户命令执行完并打印了完成标记。 */
  readonly completed: boolean
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly timeoutMs: number
  readonly stdout: { readonly text: string; readonly truncated: boolean; readonly spillPath?: string | undefined }
  readonly stderr: { readonly text: string; readonly truncated: boolean }
}

/** 运行请求。 */
export interface RunRequest {
  /** 已解析的工作目录。 */
  readonly cwd: string
  /** 用户命令（不含 sudo）。 */
  readonly command: string
  readonly mode: SudoMode
  /** 仅 `sudo-S` 使用；只传给 sudo 的标准输入。 */
  readonly password?: string | undefined
  readonly timeoutMs: number
  readonly signal: AbortSignal
}

/** 远程探测参数（会随定义发到 daemon）。 */
export interface RemoteProbeArgs {
  readonly base?: string | undefined
  readonly workdir?: string | undefined
}

/** 远程执行参数（会随定义发到 daemon）。 */
export interface RemoteRunArgs {
  readonly cwd: string
  readonly wrapper: string
  readonly mode: SudoMode
  readonly password?: string | undefined
}

/** 远程探测结果。 */
export interface RemoteProbeResult extends ProbeResult {}

/** 远程执行结果。 */
export type RemoteRunResult =
  | {
    readonly kind: 'exited'
    readonly exitCode: number | null
    readonly signal: string | null
    readonly stdout: string
    readonly stderr: string
    readonly stdoutTruncated: boolean
    readonly stderrTruncated: boolean
  }
  | { readonly kind: 'platform'; readonly platform: string }

/** 判断普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 构造一个只支持 `safeParse` 的结果校验器。 */
function resultSchema<T>(check: (value: unknown) => value is T, label: string): ResultSchemaLike<T> {
  return {
    safeParse(value: unknown) {
      return check(value)
        ? { success: true as const, data: value }
        : { success: false as const, error: { message: `invalid ${label}` } }
    },
  }
}

const probeResultSchema = resultSchema<RemoteProbeResult>((value): value is RemoteProbeResult => {
  if (!isRecord(value)) return false
  return typeof value.platform === 'string'
    && typeof value.cwd === 'string'
    && typeof value.directory === 'boolean'
    && (value.uid === null || typeof value.uid === 'number')
    && typeof value.user === 'string'
    && typeof value.sudo === 'boolean'
    && typeof value.passwordless === 'boolean'
    && (value.error === null || typeof value.error === 'string')
}, 'probe result')

const runResultSchema = resultSchema<RemoteRunResult>((value): value is RemoteRunResult => {
  if (!isRecord(value)) return false
  if (value.kind === 'platform') return typeof value.platform === 'string'
  if (value.kind !== 'exited') return false
  return (value.exitCode === null || typeof value.exitCode === 'number')
    && (value.signal === null || typeof value.signal === 'string')
    && typeof value.stdout === 'string'
    && typeof value.stderr === 'string'
    && typeof value.stdoutTruncated === 'boolean'
    && typeof value.stderrTruncated === 'boolean'
}, 'run result')

/**
 * daemon 侧的探测函数。必须自包含：源码会被 `toString()` 后发到远端，在 `node:vm`
 * 中与其他模块隔离运行，只能引用参数、`host` 与 JS 内置全局。
 */
export async function remoteProbe(args: RemoteProbeArgs, host: ExecHostContextLike): Promise<RemoteProbeResult> {
  const base = args.base ?? host.cwd
  const cwd = args.workdir === undefined ? base : host.path.resolve(base, args.workdir)
  if (host.platform === 'win32') {
    return { platform: host.platform, cwd, directory: true, uid: null, user: '', sudo: false, passwordless: false, error: null }
  }
  let directory = false
  try {
    directory = (await host.fs.stat(cwd)).isDirectory()
  } catch {}
  if (!directory) {
    return { platform: host.platform, cwd, directory: false, uid: null, user: '', sudo: false, passwordless: false, error: null }
  }
  const script = `
printf 'uid=%s\\n' "$(id -u 2>/dev/null)"
printf 'user=%s\\n' "$(id -un 2>/dev/null || whoami 2>/dev/null)"
if command -v sudo >/dev/null 2>&1; then printf 'sudo=1\\n'; else printf 'sudo=0\\n'; fi
if sudo -n true >/dev/null 2>&1; then printf 'passwordless=1\\n'; else printf 'passwordless=0\\n'; fi
`.trim()
  const result = await host.exec(['/usr/bin/env', 'bash', '-c', script], { cwd })
  if (result.exitCode !== 0) {
    const detail = (result.stderr || `exit code ${String(result.exitCode)}`).slice(-500)
    return { platform: host.platform, cwd, directory: true, uid: null, user: '', sudo: false, passwordless: false, error: detail }
  }
  const read = (key: string): string => {
    const match = new RegExp(`^${key}=(.*)$`, 'm').exec(result.stdout)
    return match === null ? '' : (match[1] as string).trim()
  }
  const parsedUid = Number.parseInt(read('uid'), 10)
  return {
    platform: host.platform,
    cwd,
    directory: true,
    uid: Number.isFinite(parsedUid) ? parsedUid : null,
    user: read('user'),
    sudo: read('sudo') === '1',
    passwordless: read('passwordless') === '1',
    error: null,
  }
}

/**
 * daemon 侧的执行函数。同样必须自包含。wrapper 已在宿主侧构造好（含用户命令的转义与
 * 随机完成标记），这里只按模式拼 argv 并调用 `host.exec()`。
 */
export async function remoteRun(args: RemoteRunArgs, host: ExecHostContextLike): Promise<RemoteRunResult> {
  if (host.platform === 'win32') return { kind: 'platform', platform: host.platform }
  const bash = ['/usr/bin/env', 'bash', '-c', args.wrapper]
  // 用 /usr/bin/env 解析 PATH，与本地 shell 下的 sudo 查找方式一致。
  const argv = args.mode === 'root'
    ? bash
    : args.mode === 'sudo-n'
      ? ['/usr/bin/env', 'sudo', '-n', '--', ...bash]
      : ['/usr/bin/env', 'sudo', '-S', '-p', '', '--', ...bash]
  const result = await host.exec(
    argv,
    args.password === undefined
      ? { cwd: args.cwd }
      : { cwd: args.cwd, input: `${args.password}\n` },
  )
  return {
    kind: 'exited',
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
  }
}

/** 单引号 shell 引用。 */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`
}

/** 构造 wrapper 文本；token 只由十六进制字符组成。 */
export function buildWrapper(command: string, token: string): string {
  return [
    'exec </dev/null',
    `/usr/bin/env bash -c ${shellQuote(command)}`,
    '__dsh_rc=$?',
    `printf '\\n__DSH_ROOT_DONE__${token} %s\\n' "$__dsh_rc" >&2`,
    'exit "$__dsh_rc"',
    '',
  ].join('\n')
}

/** 从 stderr 末尾取出完成标记；返回清理后的 stderr。 */
export function extractCompletion(stderr: string, token: string): { found: boolean; exitCode: number | null; clean: string } {
  const marker = `\n__DSH_ROOT_DONE__${token} `
  const index = stderr.lastIndexOf(marker)
  if (index === -1) return { found: false, exitCode: null, clean: stderr }
  const match = /^(-?\d+)\n$/.exec(stderr.slice(index + marker.length))
  if (match === null) return { found: false, exitCode: null, clean: stderr }
  return { found: true, exitCode: Number(match[1]), clean: stderr.slice(0, index) }
}

/** 本地命令字符串：显式 `exec` 让 sudo / bash 成为直接子进程。 */
export function localCommand(mode: SudoMode, wrapper: string): string {
  const bash = `/usr/bin/env bash -c ${shellQuote(wrapper)}`
  if (mode === 'root') return bash
  if (mode === 'sudo-n') return `exec sudo -n -- ${bash}`
  return `exec sudo -S -p '' -- ${bash}`
}

/** 解析探测脚本的标准输出。 */
export function parseProbeOutput(platform: string, cwd: string, text: string): Pick<ProbeResult, 'uid' | 'user' | 'sudo' | 'passwordless'> {
  const read = (key: string): string => {
    const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
    return match === null ? '' : (match[1] as string).trim()
  }
  const parsedUid = Number.parseInt(read('uid'), 10)
  return {
    uid: Number.isFinite(parsedUid) ? parsedUid : null,
    user: read('user'),
    sudo: read('sudo') === '1',
    passwordless: read('passwordless') === '1',
  }
}

/** 取错误的字符串 code（exec host 错误带 `code`）。 */
function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

/** 取错误消息。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 调用方取消时抛出的 reason；交给工具管线的取消分类。 */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('tool call aborted'), { name: 'AbortError' })
}

/** 等待远程运行器；超时由这里计时并在触发时 abort。 */
async function callRemote<R>(
  invoke: (signal: AbortSignal) => Promise<R>,
  options: { signal: AbortSignal; timeoutMs: number; label: string },
): Promise<{ readonly result: R } | { readonly timedOut: true; readonly error: unknown }> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`timed out after ${options.timeoutMs}ms`))
  }, options.timeoutMs)
  timer.unref?.()
  const signal = AbortSignal.any([options.signal, controller.signal])
  try {
    return { result: await invoke(signal) }
  } catch (error) {
    if (options.signal.aborted) throw abortReason(options.signal)
    if (timedOut) return { timedOut: true, error }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** 执行目标。 */
export interface ExecTargetLike {
  readonly id: string
  readonly cwd?: string | undefined
}

/** 执行器：工具只通过它接触 shell 与 exec host。 */
export interface SudoExecutor {
  /** 远程主机的显示名；未知时退回 handle。 */
  hostLabel(handle: string): string
  /** 解析命令超时（复用 shell 的默认值与上限）。 */
  resolveTimeout(requested: number | undefined): number
  /** 本地探测。 */
  probeLocal(cwd: string, signal: AbortSignal): Promise<ProbeResult>
  /** 远程探测。 */
  probeRemote(handle: string, base: string | undefined, workdir: string | undefined, signal: AbortSignal): Promise<ProbeResult>
  /** 按目标选择本地或远程执行。 */
  run(target: ExecTargetLike | undefined, request: RunRequest): Promise<RunResult>
  /** 本地执行。 */
  runLocal(request: RunRequest): Promise<RunResult>
  /** 远程执行。 */
  runRemote(handle: string, request: RunRequest): Promise<RunResult>
}

/**
 * 创建执行器，并在 `execHosts` 服务可用时定义远程函数。
 * @param ctx - 宿主 Context。
 * @returns 执行器。
 */
export function createExecutor(ctx: HostContext): SudoExecutor {
  let remote: {
    readonly registry: ExecHostsSurface
    readonly probe: ExecHostRunnerLike<RemoteProbeArgs, RemoteProbeResult>
    readonly run: ExecHostRunnerLike<RemoteRunArgs, RemoteRunResult>
  } | undefined

  ctx.inject(['execHosts'], (scope) => {
    const registry = scope.get('execHosts') as ExecHostsSurface | undefined
    if (registry === undefined) return
    const probe = registry.define(remoteProbe, { result: probeResultSchema })
    const run = registry.define(remoteRun, { result: runResultSchema })
    const bound = { registry, probe, run }
    remote = bound
    scope.effect(() => () => {
      if (remote === bound) remote = undefined
    }, 'dsh-global-approval-queue: exec-host definitions')
  })

  const shell = (): ShellExecutorLike | undefined => ctx.get('shell') as ShellExecutorLike | undefined

  const requireRemote = (): NonNullable<typeof remote> => {
    if (remote === undefined) {
      throw new Error('The execution-host registry is unavailable, so remote root commands cannot run.')
    }
    return remote
  }

  const hostLabel = (handle: string): string => {
    if (remote === undefined) return handle
    try {
      return remote.registry.get(handle).displayName || handle
    } catch {
      return handle
    }
  }

  const resolveTimeout = (requested: number | undefined): number => {
    const local = ctx.get('shell') as ShellExecutorLike | undefined
    if (local !== undefined) {
      try {
        const spec = local.resolve({
          command: 'true',
          ...(requested === undefined ? {} : { timeoutMs: requested }),
        })
        if (typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0) {
          return spec.timeoutMs
        }
      } catch {
        // 退回到内置默认值；真正执行时 shell 会再给出自己的解析结果。
      }
    }
    const value = requested ?? FALLBACK_TIMEOUT_MS
    return Math.max(1_000, Math.min(FALLBACK_MAX_TIMEOUT_MS, Math.floor(value)))
  }

  const probeLocal = async (cwd: string, signal: AbortSignal): Promise<ProbeResult> => {
    if (process.platform === 'win32') {
      return { platform: process.platform, cwd, directory: true, uid: null, user: '', sudo: false, passwordless: false, error: null }
    }
    let directory = false
    try {
      directory = (await stat(cwd)).isDirectory()
    } catch {
      directory = false
    }
    if (!directory) {
      return { platform: process.platform, cwd, directory: false, uid: null, user: '', sudo: false, passwordless: false, error: null }
    }
    const local = shell()
    if (local === undefined) {
      throw new Error('The local shell service is unavailable, so sudo_bash cannot run local commands.')
    }
    if (signal.aborted) throw abortReason(signal)
    let spec: ReturnType<ShellExecutorLike['resolve']>
    try {
      spec = local.resolve({
        command: PROBE_SCRIPT,
        workdir: cwd,
        timeoutMs: LOCAL_PROBE_TIMEOUT_MS,
        signal,
        sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: cwd },
      })
    } catch (error) {
      throw new Error(`Could not check root access on the local machine: ${errorMessage(error)}`)
    }
    let result
    try {
      result = await (await local.execute(spec)).result()
    } catch (error) {
      if (signal.aborted) throw abortReason(signal)
      throw new Error(`Could not check root access on the local machine: ${errorMessage(error)}`)
    }
    if (signal.aborted) throw abortReason(signal)
    if (result.aborted) {
      throw signal.aborted
        ? abortReason(signal)
        : Object.assign(new Error('The probe was aborted.'), { name: 'AbortError' })
    }
    if (result.timedOut) {
      throw new Error('Timed out while checking root access on the local machine; the command was not run.')
    }
    if (result.exitCode !== 0) {
      const detail = (result.stderr.text || `exit code ${String(result.exitCode)}`).trim().slice(-500)
      return { platform: process.platform, cwd, directory: true, uid: null, user: '', sudo: false, passwordless: false, error: detail }
    }
    const parsed = parseProbeOutput(process.platform, cwd, result.stdout.text)
    return { platform: process.platform, cwd, directory: true, ...parsed, error: null }
  }

  const probeRemote = async (
    handle: string, base: string | undefined, workdir: string | undefined, signal: AbortSignal,
  ): Promise<ProbeResult> => {
    const binding = requireRemote()
    const label = hostLabel(handle)
    let call
    try {
      call = await callRemote(
        combined => binding.probe(handle, { base, workdir }, { signal: combined, awaitStop: true }),
        { signal, timeoutMs: REMOTE_PROBE_TIMEOUT_MS, label },
      )
    } catch (error) {
      if (signal.aborted) throw error
      throw new Error(`Could not check root access on execution host "${label}": ${errorMessage(error)}`)
    }
    if ('timedOut' in call) {
      const code = errorCode(call.error)
      if (code === 'EXEC_HOST_OUTCOME_UNKNOWN') {
        throw new Error(`Timed out while checking root access on execution host "${label}"; the connection ended before the remote command was confirmed stopped.`)
      }
      if (code === 'EXEC_HOST_RUN_STOPPED') {
        throw new Error(`Timed out after ${REMOTE_PROBE_TIMEOUT_MS}ms while checking root access on execution host "${label}"; the command was not run.`)
      }
      throw new Error(`Could not check root access on execution host "${label}": ${errorMessage(call.error)}`)
    }
    return call.result
  }

  const runLocal = async (request: RunRequest): Promise<RunResult> => {
    const local = shell()
    if (local === undefined) {
      throw new Error('The local shell service is unavailable, so sudo_bash cannot run local commands.')
    }
    if (request.signal.aborted) throw abortReason(request.signal)
    const token = randomBytes(12).toString('hex')
    const wrapper = buildWrapper(request.command, token)
    let spec
    try {
      spec = local.resolve({
        command: localCommand(request.mode, wrapper),
        workdir: request.cwd,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        ...(request.password === undefined ? {} : { stdin: `${request.password}\n` }),
        sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: request.cwd },
      })
    } catch (error) {
      throw new Error(`Could not start the root command: ${errorMessage(error)}`)
    }
    let result
    try {
      result = await (await local.execute(spec)).result()
    } catch (error) {
      if (request.signal.aborted) throw abortReason(request.signal)
      throw new Error(`Could not start the root command: ${errorMessage(error)}`)
    }
    if (request.signal.aborted) throw abortReason(request.signal)
    if (result.aborted) {
      throw Object.assign(new Error('The command was aborted.'), { name: 'AbortError' })
    }
    const completion = extractCompletion(result.stderr.text, token)
    return {
      completed: completion.found,
      exitCode: completion.found ? completion.exitCode : result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      timeoutMs: result.timeoutMs,
      stdout: {
        text: result.stdout.text,
        truncated: result.stdout.truncated,
        ...(result.stdout.spillPath === undefined ? {} : { spillPath: result.stdout.spillPath }),
      },
      stderr: {
        text: completion.clean,
        truncated: result.stderr.truncated,
      },
    }
  }

  const runRemote = async (handle: string, request: RunRequest): Promise<RunResult> => {
    const binding = requireRemote()
    const label = hostLabel(handle)
    if (request.signal.aborted) throw abortReason(request.signal)
    const token = randomBytes(12).toString('hex')
    const wrapper = buildWrapper(request.command, token)
    let call
    try {
      call = await callRemote(
        combined => binding.run(
          handle,
          {
            cwd: request.cwd,
            wrapper,
            mode: request.mode,
            ...(request.password === undefined ? {} : { password: request.password }),
          },
          { signal: combined, awaitStop: true },
        ),
        { signal: request.signal, timeoutMs: request.timeoutMs, label },
      )
    } catch (error) {
      if (request.signal.aborted) throw error
      throw new Error(`The command on execution host "${label}" failed: ${errorMessage(error)}`)
    }
    if ('timedOut' in call) {
      const code = errorCode(call.error)
      if (code === 'EXEC_HOST_RUN_STOPPED') {
        return {
          completed: false,
          exitCode: null,
          signal: null,
          timedOut: true,
          timeoutMs: request.timeoutMs,
          stdout: { text: '', truncated: false },
          stderr: { text: '', truncated: false },
        }
      }
      if (code === 'EXEC_HOST_OUTCOME_UNKNOWN') {
        throw new Error(`Timed out after ${request.timeoutMs}ms on execution host "${label}", and the connection ended before it confirmed the command stopped; whether the command still runs there is unknown.`)
      }
      throw new Error(`The command on execution host "${label}" failed: ${errorMessage(call.error)}`)
    }
    const outcome = call.result
    if (outcome.kind === 'platform') {
      throw new Error(`sudo_bash is not supported on Windows execution hosts (host "${label}").`)
    }
    const completion = extractCompletion(outcome.stderr, token)
    return {
      completed: completion.found,
      exitCode: completion.found ? completion.exitCode : outcome.exitCode,
      signal: outcome.signal,
      timedOut: false,
      timeoutMs: request.timeoutMs,
      stdout: { text: outcome.stdout, truncated: outcome.stdoutTruncated },
      stderr: { text: completion.clean, truncated: outcome.stderrTruncated },
    }
  }

  const run = (target: ExecTargetLike | undefined, request: RunRequest): Promise<RunResult> =>
    target === undefined ? runLocal(request) : runRemote(target.id, request)

  return {
    hostLabel,
    resolveTimeout,
    probeLocal,
    probeRemote,
    run,
    runLocal,
    runRemote,
  }
}
