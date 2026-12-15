/**
 * Host 配置 schema 与归一。
 *
 * `servers.*` 的 command/args/env/initializationOptions 都是覆盖项：省略表示
 * 使用 profile 默认启动方式（go/rust 走 PATH 与常见目录，typescript/python 用
 * 随包脚本），给出时只替换对应部分。数值项在 schema 层校验范围并补默认值。
 */
import z from '@deepseek-ai/schemastery'
import type { LanguageProfile } from '../shared/languages.ts'

/** 单个语言服务的覆盖配置。 */
export interface ServerOverrideConfig {
  /** 自定义可执行文件；省略时使用 profile 默认命令。 */
  readonly command?: string
  /**
   * 完整参数。给出即整体替换默认参数：typescript/python 默认 `['--stdio']`，
   * go/rust 默认 `[]`；省略时退回各自默认参数。
   */
  readonly args?: readonly string[]
  /** 合并到子进程环境的显式条目。 */
  readonly env?: Readonly<Record<string, string>>
  /** 传给 LSP `initialize` 的 initializationOptions，并用于回答 workspace/configuration。 */
  readonly initializationOptions?: unknown
}

/** 四个 profile 各自的覆盖配置。 */
export interface ServersConfig {
  readonly go: ServerOverrideConfig
  readonly rust: ServerOverrideConfig
  readonly typescript: ServerOverrideConfig
  readonly python: ServerOverrideConfig
}

/** 归一后的完整 Host 配置。 */
export interface ResolvedConfig {
  readonly servers: ServersConfig
  readonly maxFileBytes: number
  readonly maxFileLines: number
  readonly requestTimeoutMs: number
  readonly serverIdleMs: number
}

/** 数值默认值。 */
export const DEFAULT_LIMITS = {
  maxFileBytes: 2_097_152,
  maxFileLines: 20_000,
  requestTimeoutMs: 30_000,
  serverIdleMs: 600_000,
} as const

const serverOverrideSchema = z.object({
  command: z.string().min(1),
  // 省略时保持 undefined，便于区分「未给 args」与显式空数组。
  args: z.array(z.string()).default(undefined as never),
  env: z.dict(z.string()),
  initializationOptions: z.any(),
})

/** 配置 schema：Loader 用它补默认值并校验 patch 里的 config。 */
export const Config = z.object({
  servers: z.object({
    go: serverOverrideSchema,
    rust: serverOverrideSchema,
    typescript: serverOverrideSchema,
    python: serverOverrideSchema,
  }),
  maxFileBytes: z.number().step(1).min(1).max(33_554_432).default(DEFAULT_LIMITS.maxFileBytes),
  maxFileLines: z.number().step(1).min(1).max(1_000_000).default(DEFAULT_LIMITS.maxFileLines),
  requestTimeoutMs: z.number().step(1).min(100).max(600_000).default(DEFAULT_LIMITS.requestTimeoutMs),
  serverIdleMs: z.number().step(1).min(100).max(86_400_000).default(DEFAULT_LIMITS.serverIdleMs),
})

/** 归一单个覆盖项，去掉 schema 产生的空 env/缺失字段。 */
function normalizeOverride(raw: unknown): ServerOverrideConfig {
  if (typeof raw !== 'object' || raw === null) return {}
  const value = raw as {
    command?: unknown
    args?: unknown
    env?: unknown
    initializationOptions?: unknown
  }
  const result: {
    command?: string
    args?: readonly string[]
    env?: Readonly<Record<string, string>>
    initializationOptions?: unknown
  } = {}
  if (typeof value.command === 'string' && value.command.trim().length > 0) result.command = value.command.trim()
  if (Array.isArray(value.args) && value.args.every(entry => typeof entry === 'string')) result.args = [...value.args]
  if (typeof value.env === 'object' && value.env !== null && !Array.isArray(value.env)) {
    const env: Record<string, string> = {}
    for (const [key, entry] of Object.entries(value.env)) {
      if (typeof entry === 'string' && key.length > 0) env[key] = entry
    }
    if (Object.keys(env).length > 0) result.env = env
  }
  if (value.initializationOptions !== undefined) result.initializationOptions = value.initializationOptions
  return result
}

/**
 * 解析并归一配置。
 * @param raw - `cordis.patch.yml` 里这一行的 config；省略为 `{}`。
 * @returns 补齐默认值后的配置。
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  const parsed = Config(raw ?? {}) as {
    servers?: Record<string, unknown>
    maxFileBytes?: unknown
    maxFileLines?: unknown
    requestTimeoutMs?: unknown
    serverIdleMs?: unknown
  }
  const servers = parsed.servers ?? {}
  const profiles: readonly LanguageProfile[] = ['go', 'rust', 'typescript', 'python']
  const normalizedServers = {} as Record<LanguageProfile, ServerOverrideConfig>
  for (const profile of profiles) normalizedServers[profile] = normalizeOverride(servers[profile])
  const numberOr = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return {
    servers: normalizedServers,
    maxFileBytes: numberOr(parsed.maxFileBytes, DEFAULT_LIMITS.maxFileBytes),
    maxFileLines: numberOr(parsed.maxFileLines, DEFAULT_LIMITS.maxFileLines),
    requestTimeoutMs: numberOr(parsed.requestTimeoutMs, DEFAULT_LIMITS.requestTimeoutMs),
    serverIdleMs: numberOr(parsed.serverIdleMs, DEFAULT_LIMITS.serverIdleMs),
  }
}
