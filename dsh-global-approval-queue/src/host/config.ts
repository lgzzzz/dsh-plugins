/**
 * 插件配置：等待密码的时间、错误重试次数、密码短期缓存、免密时是否确认、是否拦截 bash 里的 sudo。
 */
import z from '@deepseek-ai/schemastery'

/** 解析后的完整配置。 */
export interface RootPasswordConfig {
  /** 等待用户在卡片上输入或确认的最长时间（毫秒）。不计入命令执行超时。 */
  readonly promptTimeoutMs: number
  /** 密码错误时最多允许的尝试次数（含第一次）。 */
  readonly maxPasswordAttempts: number
  /** 成功输入 sudo 密码后，在同一执行目标 + 同一用户上免输入缓存的时间（毫秒）；0 关闭。 */
  readonly passwordCacheTtlMs: number
  /** 当前已是 root 或 sudo 免密时，仍先弹一张无密码的确认卡片。 */
  readonly confirmWithoutPassword: boolean
  /** 拒绝 bash 工具里直接出现的 sudo，并提示改用 sudo_bash。 */
  readonly redirectBashSudo: boolean
}

/** 默认值。 */
export const DEFAULT_CONFIG: RootPasswordConfig = {
  promptTimeoutMs: 180_000,
  maxPasswordAttempts: 3,
  passwordCacheTtlMs: 900_000,
  confirmWithoutPassword: true,
  redirectBashSudo: true,
}

/** 配置 schema：Loader 用它补默认值并校验 `cordis.patch.yml` 里的 config。 */
export const Config = z.object({
  promptTimeoutMs: z.number().step(1).min(1_000).max(3_600_000).default(DEFAULT_CONFIG.promptTimeoutMs),
  maxPasswordAttempts: z.number().step(1).min(1).max(10).default(DEFAULT_CONFIG.maxPasswordAttempts),
  passwordCacheTtlMs: z.number().step(1).min(0).max(3_600_000).default(DEFAULT_CONFIG.passwordCacheTtlMs),
  confirmWithoutPassword: z.boolean().default(DEFAULT_CONFIG.confirmWithoutPassword),
  redirectBashSudo: z.boolean().default(DEFAULT_CONFIG.redirectBashSudo),
})

/**
 * 补齐默认值并归一配置。
 * @param raw - `cordis.patch.yml` 里这一行的 config；省略为 `{}`。
 * @returns 完整配置。
 */
export function resolveConfig(raw: unknown): RootPasswordConfig {
  const parsed = Config(raw ?? {}) as RootPasswordConfig
  return {
    promptTimeoutMs: parsed.promptTimeoutMs,
    maxPasswordAttempts: parsed.maxPasswordAttempts,
    passwordCacheTtlMs: parsed.passwordCacheTtlMs,
    confirmWithoutPassword: parsed.confirmWithoutPassword,
    redirectBashSudo: parsed.redirectBashSudo,
  }
}
