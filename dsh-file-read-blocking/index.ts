/**
 * 文件读取保护：在 `tools/pre-execute` 上拦下所有会读到受保护路径的工具调用。
 *
 * 判定一律在 realpath 上做，所以相对路径、`../`、符号链接、别名写法都落到同一个位置；
 * 通道覆盖 `read` / `read_image` / `apply_patch` / `grep` / `glob`、`bash` / `terminal_send`
 * 里的命令解析（含脚本、管道、命令替换、解释器内联代码）以及 `run_code` 的程序文本。
 * 命中返回 `kind: 'deny'`，不是要求授权 —— 受保护文件不该由模型决定读不读。
 *
 * 这是能力层的检查，不是内核边界：直接写进 `run_code` 程序的动态文件访问、heredoc 正文、
 * 变量拼出来的命令仍可能绕过；需要硬边界时配合系统权限（chmod / ACL / 移出可达目录）。
 * 读保护只看真实存在的目标；写保护（`protectMutations`）连尚不存在的目标一起拦。
 *
 * 工具主体里直接访问 `ctx.fs` 的读写 / 列目录在 `tools/execute` 期间由 `src/fs-guard.ts`
 * 再兜一层；工具执行之外（UI / 宿主 / 其它插件）的 fs 调用不受影响。
 *
 * 插件不声明 `inject`：工作目录服务用 `ctx.get('workingDirectory')` 现取，
 * 缺席时退回进程工作目录；受保护路径只在装配时解析一次。
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolDispatchExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-working-directory'
import { resolveFolderRules, resolveProtectedPaths } from './src/paths.ts'
import { inspectToolCall, type ToolGuardHit } from './src/tools.ts'
import { installFsGuard, runWithToolExecution, type FsGuardOptions } from './src/fs-guard.ts'

/** 插件 id：patch 行与日志前缀都用它。 */
export const name = 'dsh-file-read-blocking'

/**
 * 插件配置 schema：`paths` 是受保护的文件或目录（目录匹配整棵子树），
 * 支持 `~`；相对路径按 dsh 进程的工作目录解析。
 */
export const Config = z.object({
  paths: z.array(z.string()).default([]),
  /**
   * 目录名规则：`root` 下任意层级出现 `names` 里的目录名时，该目录整棵子树受保护；
   * 新出现的同名目录自动生效，不需要改配置。
   */
  folders: z.array(z.object({
    root: z.string().required(),
    names: z.array(z.string()).default(['tmp']),
    /** `allow`：可以列目录、看文件名，只拦文件内容；默认 `deny` 时整棵子树都不可读。 */
    listing: z.union([z.const('allow'), z.const('deny')]).default('deny'),
  })).default([]),
  /** 连写 / 改 / 删也一起拒绝；默认开启。 */
  protectMutations: z.boolean().default(true),
  /** `grep` 的搜索范围包含受保护路径时：`deny` 拒绝整次搜索（默认），`allow` 放行。 */
  grepAncestor: z.union([z.const('deny'), z.const('allow')]).default('deny'),
  /**
   * 显式 `paths` 条目的祖先策略：`deny` 拒绝访问受保护路径的祖先目录，
   * `allow` 放行，`inherit`（默认）继承 `grepAncestor`。`folders` 条目始终用 `grepAncestor`。
   */
  pathsAncestor: z.union([z.const('allow'), z.const('deny'), z.const('inherit')]).default('inherit'),
})

/** 把命中翻译成拒绝决定。 */
function denialOf(hit: ToolGuardHit): PreToolDecision {
  if (hit.viaScope === true) {
    return {
      kind: 'deny',
      reason:
        `搜索被拒绝：「${hit.evidence}」的范围内包含受保护路径「${hit.entry.input}」；`
        + '受 dsh-file-read-blocking 保护。请把搜索范围收窄到不含该路径的目录，'
        + '或先请用户调整插件配置。',
    }
  }
  if (hit.kind === 'write') {
    return {
      kind: 'deny',
      reason:
        `写入被拒绝：「${hit.evidence}」受 dsh-file-read-blocking 保护，当前配置不允许写这个路径。`
        + '如需修改，先请用户调整插件配置。',
    }
  }
  return {
    kind: 'deny',
    reason:
      `读取被拒绝：「${hit.evidence}」受 dsh-file-read-blocking 保护。`
      + '不要换命令或换工具重试；如需读取这个文件，先请用户调整插件配置。',
  }
}

/**
 * 装配插件：解析受保护路径，注册前置门禁。
 * @param ctx - 宿主 Context。
 * @param config - `cordis.patch.yml` 里这一行的 config。
 */
export function apply(ctx: Context, config: unknown): void {
  const options = Config(config ?? {})
  const entries = [...resolveProtectedPaths(options.paths), ...resolveFolderRules(options.folders)]
  if (entries.length === 0) {
    ctx.logger.info('[dsh-file-read-blocking] 未配置受保护路径（config.paths 为空），插件不拦截')
    return
  }
  ctx.logger.info(`[dsh-file-read-blocking] 保护 ${entries.length} 个路径：${entries.map(entry => entry.input).join('、')}`)

  const guardOptions: FsGuardOptions = {
    entries,
    protectMutations: options.protectMutations,
    grepAncestor: options.grepAncestor,
    pathsAncestor: options.pathsAncestor,
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const cwd = sessionCwd(ctx, exec)
    const hit = inspectToolCall(exec.name, exec.arguments, cwd, guardOptions)
    if (hit === undefined) return await next()
    ctx.logger.warn(
      `[dsh-file-read-blocking] 拒绝 ${exec.name}：${hit.kind === 'write' ? '写' : '读'} ${hit.evidence}`
      + `${hit.viaScope === true ? '（搜索范围包含受保护路径）' : ''}`,
    )
    return denialOf(hit)
  })

  // 工具主体执行期间打上 AsyncLocalStorage 标记，fs 守卫只在这段时间生效。
  ctx.on('tools/execute', async (exec, next) => {
    const cwd = sessionCwd(ctx, exec)
    return await runWithToolExecution(cwd, () => next())
  })

  // 包住 ctx.fs 的读写 / 列目录方法；fs 服务就绪或被替换时由 inject 重新执行 effect。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['fs'], (scope) => {
      scope.effect(
        () => installFsGuard((scope as unknown as { readonly fs?: unknown }).fs, guardOptions),
        'dsh-file-read-blocking fs guard',
      )
    })
    ctx.logger.info('[dsh-file-read-blocking] 已注册 ctx.fs 守卫：工具执行期间拦截受保护路径')
  }
}

/** 取一次工具调用对应的会话工作目录；没有会话时退回进程工作目录。 */
function sessionCwd(ctx: Context, exec: Pick<ToolDispatchExecution, 'agent'>): string {
  const session = exec.agent?.session
  if (session === undefined) return process.cwd()
  return ctx.get('workingDirectory')?.get(session) ?? process.cwd()
}

export default { name, apply }
