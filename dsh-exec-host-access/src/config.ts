/**
 * 插件配置：要追加给本机工作区顶层会话的远程执行主机列表。
 *
 * 默认授予官方 SSH 配置发现的 `ssh-lgz`（目录 `/home/lgz`）；本模块不注册主机、
 * 不改官方 exec-host-policy 行，只负责校验 `config.hosts`。
 */
import { posix, win32 } from 'node:path'
import z from '@deepseek-ai/schemastery'

/** 一台要追加到会话 allowed hosts 的远程执行主机。 */
export interface HostTarget {
  /** 官方执行主机注册表里的 handle（例如 `ssh-lgz`），不是 displayName。 */
  id: string
  /** 该主机上的目录，相对路径在远端按它解析；必须是绝对路径。 */
  cwd: string
}

/** `cordis.patch.yml` 里这一行的 config；`hosts` 省略时使用默认值。 */
export interface Config {
  hosts: HostTarget[]
}

/** 默认授予的主机：官方 ssh-config 对 `Host lgz` 注册的 `ssh-lgz`。 */
export const DEFAULT_HOSTS: readonly HostTarget[] = [
  { id: 'ssh-lgz', cwd: '/home/lgz' },
]

/** 插件配置 schema：Loader 与配置编辑器用它校验并补默认值。 */
export const Config = z.object({
  hosts: z.array(z.object({
    id: z.string().min(1).required(),
    cwd: z.string().min(1).required(),
  })).default([...DEFAULT_HOSTS]),
})

/** 校验后的配置。 */
export interface ResolvedConfig {
  hosts: HostTarget[]
}

/**
 * cwd 是否为目标主机的绝对路径：POSIX 以 `/` 开头，Windows 接受盘符或 UNC 路径。
 * 不展开 `~`，也不根据本机工作目录解析。
 * @param value - 配置里的远端目录。
 * @returns 是绝对路径时为 true。
 */
function isAbsoluteRemotePath(value: string): boolean {
  return posix.isAbsolute(value) || win32.isAbsolute(value)
}

/**
 * 校验并规范化配置。主机 id 不能重复，也不能等于官方 exec-host-policy 的本地主机别名
 * （负责模型侧名称解析的 `ExecHostAliases` 在两者同名时会拒绝整次切换）。
 * @param raw - 行 config；省略时使用默认主机。
 * @param localAlias - 官方 exec-host-policy 的本地主机别名（默认 `local`）。
 * @returns 规范化后的主机列表；顺序即写入 allowed hosts 的顺序。
 * @throws 配置形状、主机 id 或 cwd 不合法时。
 */
export function resolveConfig(raw: unknown, localAlias: string): ResolvedConfig {
  const parsed = Config(raw ?? {})
  const hosts: HostTarget[] = []
  const seen = new Set<string>()
  for (const host of parsed.hosts) {
    if (host.id === localAlias) {
      throw new Error(`dsh-exec-host-access: 主机 id "${host.id}" 与 exec-host-policy 的本地主机别名 "${localAlias}" 冲突`)
    }
    if (seen.has(host.id)) {
      throw new Error(`dsh-exec-host-access: 主机 id "${host.id}" 在 hosts 中重复`)
    }
    seen.add(host.id)
    if (!isAbsoluteRemotePath(host.cwd)) {
      throw new Error(`dsh-exec-host-access: 主机 "${host.id}" 的 cwd "${host.cwd}" 不是绝对路径`)
    }
    hosts.push({ id: host.id, cwd: host.cwd })
  }
  return { hosts }
}
