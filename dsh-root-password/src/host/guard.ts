/**
 * `tools/pre-execute` 守卫：拒绝在 `bash` 工具里直接写 `sudo`，把模型引到 `sudo_bash`。
 *
 * 这是一条单调的拒绝决定；它只认 `bash` 工具（以及 `bash` 的同类持久 shell 名称）的命令文本。
 * 使用者可以通过插件配置 `redirectBashSudo: false` 关闭。
 */
import type { HostContext, PreToolDecisionLike } from './context.ts'
import { scanCommandForSudo } from './shell-scan.ts'

/** 守卫拒绝时给模型看的说明。 */
export const SUDO_REDIRECT_REASON = [
  'Command blocked: `bash` must not invoke `sudo` directly. DSH needs to show the user the exact command',
  'and ask for the sudo password in its permission card before anything runs as root.',
  'Call `sudo_bash` instead with the complete command and a short description; do not include `sudo` in that command',
  '(for example `sudo_bash({ command: "apt-get update", description: "Update package lists" })`).',
  'If a script calls sudo internally, pass the whole script invocation to `sudo_bash`.',
  'Do not ask the user for the password in chat and never put a password in a command, script, or environment variable.',
].join(' ')

/** 被拦截的工具名（`bash` 的持久 shell 变体也一起拦）。 */
const GUARDED_TOOLS = new Set(['bash', 'bash_persistent'])

/**
 * 安装 bash 的 sudo 拦截守卫。
 * @param ctx - 宿主 Context。
 * @returns 移除守卫的清理函数。
 */
export function installBashGuard(ctx: HostContext): () => void {
  return ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecisionLike> => {
    if (!GUARDED_TOOLS.has(exec.name)) return await next()
    const args = exec.arguments
    if (typeof args !== 'object' || args === null) return await next()
    const command = (args as { command?: unknown }).command
    if (typeof command !== 'string' || !scanCommandForSudo(command)) return await next()
    return { kind: 'deny', reason: SUDO_REDIRECT_REASON }
  })
}
