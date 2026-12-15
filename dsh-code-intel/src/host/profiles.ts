/**
 * 四种语言服务的启动方式。
 *
 * go/rust 先经 `ctx.subprocess.resolveExecutable` 在 PATH 上找，再探测常见安装
 * 目录；typescript/python 默认由 `process.execPath` 直接运行随包脚本，不依赖
 * 全局 node 命令或 shell。所有 argv 都直接交给 subprocess.spawn。
 */
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LanguageProfile } from '../shared/languages.ts'
import type { ServerOverrideConfig } from './config.ts'
import { CodeIntelError, messageOf } from './errors.ts'

/** 默认命令（仅 go/rust 会从 PATH/常见目录解析）。 */
export const DEFAULT_COMMANDS: Readonly<Record<'go' | 'rust', string>> = {
  go: 'gopls',
  rust: 'rust-analyzer',
}

/** 随包脚本的模块说明符。 */
export const BUNDLED_MODULES = {
  typescriptLanguageServer: 'typescript-language-server/lib/cli.mjs',
  typescriptServer: 'typescript/lib/tsserver.js',
  pyrightLanguageServer: 'pyright/langserver.index.js',
} as const

/** 解析启动方式所需的外部事实，测试可替换。 */
export interface ProfileLaunchRuntime {
  readonly execPath: string
  readonly homeDir: string
  readonly resolveExecutable: (
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) => Promise<string>
  readonly resolveModule?: (specifier: string) => string
  readonly platform?: NodeJS.Platform
}

/** 解析后的启动规格。 */
export interface ProfileLaunch {
  readonly profile: LanguageProfile
  /** 直接传给 subprocess.spawn 的 argv。 */
  readonly argv: readonly string[]
  /** 显式合并的子进程环境。 */
  readonly env?: Readonly<Record<string, string>>
  /** 传给 initialize 与 workspace/configuration 的选项。 */
  readonly initializationOptions?: unknown
}

const defaultRequire = createRequire(import.meta.url)

/** 默认的模块解析：只接受已安装的可读路径。 */
function defaultResolveModule(specifier: string): string {
  return defaultRequire.resolve(specifier)
}

/** 取默认运行环境。 */
export function defaultLaunchRuntime(
  resolveExecutable: ProfileLaunchRuntime['resolveExecutable'],
): ProfileLaunchRuntime {
  return {
    execPath: process.execPath,
    homeDir: homedir(),
    resolveExecutable,
    resolveModule: defaultResolveModule,
    platform: process.platform,
  }
}

/** 各 profile 在 PATH 失败后额外探测的绝对路径。 */
export function profileExecutableCandidates(profile: 'go' | 'rust', homeDir: string, platform = process.platform): string[] {
  const windows = platform === 'win32'
  const exe = (name: string): string => windows ? `${name}.exe` : name
  if (profile === 'go') {
    return [
      join(homeDir, 'go', 'bin', exe('gopls')),
      `/opt/homebrew/bin/${exe('gopls')}`,
      `/usr/local/bin/${exe('gopls')}`,
      `/usr/bin/${exe('gopls')}`,
    ]
  }
  return [
    join(homeDir, '.cargo', 'bin', exe('rust-analyzer')),
    `/opt/homebrew/bin/${exe('rust-analyzer')}`,
    `/usr/local/bin/${exe('rust-analyzer')}`,
    `/usr/bin/${exe('rust-analyzer')}`,
  ]
}

/** 是否普通对象（用于 initializationOptions 深合并）。 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

/** 简单深合并：普通对象递归合并，其余值后者覆盖前者；过滤危险键。 */
function deepMerge(base: unknown, extra: unknown): unknown {
  if (!isPlainRecord(base) || !isPlainRecord(extra)) return extra === undefined ? base : extra
  const output: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (value === undefined) continue
    output[key] = isPlainRecord(output[key]) && isPlainRecord(value) ? deepMerge(output[key], value) : value
  }
  return output
}

/** 展开 `~/` 开头的路径。 */
function expandHome(command: string, homeDir: string): string {
  if (command === '~') return homeDir
  if (command.startsWith('~/') || command.startsWith('~\\')) return join(homeDir, command.slice(2))
  return command
}

/** 尝试解析模块，缺失时返回 undefined。 */
function tryResolveModule(runtime: ProfileLaunchRuntime, specifier: string): string | undefined {
  const resolve = runtime.resolveModule ?? defaultResolveModule
  try {
    const resolved = resolve(specifier)
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : undefined
  } catch {
    return undefined
  }
}

/** 必须解析到的模块，否则报 server-not-found。 */
function requireModule(runtime: ProfileLaunchRuntime, specifier: string): string {
  const resolved = tryResolveModule(runtime, specifier)
  if (resolved === undefined) {
    throw new CodeIntelError('server-not-found', `随包依赖不可用：无法解析 ${specifier}`)
  }
  return resolved
}

/** 解析 PATH 或候选路径上的命令。 */
async function resolveCommand(
  profile: 'go' | 'rust',
  override: ServerOverrideConfig,
  runtime: ProfileLaunchRuntime,
  env: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (override.command !== undefined) {
    const command = expandHome(override.command, runtime.homeDir)
    try {
      return await runtime.resolveExecutable(command, env, signal)
    } catch (error) {
      throw new CodeIntelError('server-not-found', `找不到语言服务可执行文件 ${command}：${messageOf(error)}`)
    }
  }
  const defaultCommand = DEFAULT_COMMANDS[profile]
  const tried: string[] = []
  try {
    const resolved = await runtime.resolveExecutable(defaultCommand, env, signal)
    return resolved
  } catch {
    tried.push(defaultCommand)
  }
  for (const candidate of profileExecutableCandidates(profile, runtime.homeDir, runtime.platform)) {
    tried.push(candidate)
    try {
      const resolved = await runtime.resolveExecutable(candidate, env, signal)
      return resolved
    } catch {
      // 继续探测下一个常见位置。
    }
  }
  const hint = profile === 'rust'
    ? '（若使用 rustup，请先运行 rustup component add rust-analyzer）'
    : '（请安装 gopls 或在配置中设置 servers.go.command）'
  throw new CodeIntelError('server-not-found', `找不到语言服务 ${defaultCommand}${hint}；已尝试：${tried.join(', ')}`)
}

/**
 * 解析一个 profile 的启动参数。
 * @param profile - 语言 profile。
 * @param override - 该 profile 的配置覆盖。
 * @param runtime - 可执行文件/模块解析环境。
 * @param signal - 可选的取消信号。
 * @returns 启动规格；失败时抛 server-not-found。
 */
export async function resolveProfileLaunch(
  profile: LanguageProfile,
  override: ServerOverrideConfig,
  runtime: ProfileLaunchRuntime,
  signal?: AbortSignal,
): Promise<ProfileLaunch> {
  const env = override.env === undefined || Object.keys(override.env).length === 0 ? undefined : { ...override.env }
  const extraArgs = override.args === undefined ? undefined : [...override.args]
  const isNodeProfile = profile === 'typescript' || profile === 'python'

  let argv: string[]
  let tsserverPath: string | undefined

  if (isNodeProfile) {
    const moduleSpecifier = profile === 'typescript'
      ? BUNDLED_MODULES.typescriptLanguageServer
      : BUNDLED_MODULES.pyrightLanguageServer
    if (override.command !== undefined) {
      const command = expandHome(override.command, runtime.homeDir)
      let resolved: string
      try {
        resolved = await runtime.resolveExecutable(command, env, signal)
      } catch (error) {
        throw new CodeIntelError('server-not-found', `找不到语言服务可执行文件 ${command}：${messageOf(error)}`)
      }
      argv = [resolved, ...(extraArgs ?? ['--stdio'])]
      if (profile === 'typescript') tsserverPath = tryResolveModule(runtime, BUNDLED_MODULES.typescriptServer)
    } else {
      const script = requireModule(runtime, moduleSpecifier)
      if (profile === 'typescript') {
        tsserverPath = requireModule(runtime, BUNDLED_MODULES.typescriptServer)
      }
      // args 给出即整体替换默认参数；省略时才使用默认的 --stdio。
      argv = [runtime.execPath, script, ...(extraArgs ?? ['--stdio'])]
    }
  } else {
    const resolved = await resolveCommand(profile, override, runtime, env, signal)
    argv = [resolved, ...(extraArgs ?? [])]
  }

  let initializationOptions: unknown
  if (profile === 'typescript') {
    const base = tsserverPath === undefined ? {} : { tsserver: { path: tsserverPath } }
    initializationOptions = override.initializationOptions === undefined
      ? (Object.keys(base).length === 0 ? undefined : base)
      : deepMerge(base, override.initializationOptions)
  } else if (override.initializationOptions !== undefined) {
    initializationOptions = override.initializationOptions
  }

  return {
    profile,
    argv,
    ...(env === undefined ? {} : { env }),
    ...(initializationOptions === undefined ? {} : { initializationOptions }),
  }
}
