/**
 * 解析本机安装的 DSH 包根（`@deepseek-ai/dsh` 的安装目录）。`scripts/check-css.mjs` 与
 * `dsh-ui-layout-pins/test/cascade.test.mjs` 共用，
 * 保证静态契约校验与级联测试找到的是同一份上游产物。
 *
 * 顺序:显式参数 > `$DSH_ROOT` > `npm root -g` > 纯路径回退（`$APPDATA/npm/node_modules`、
 * node 可执行文件旁的 `../lib/node_modules` 与 `node_modules`、`$PNPM_HOME/global/5/node_modules`）。
 * 前两者直接 resolve、不检查存在;候选路径只有含 `@deepseek-ai/dsh` 才算命中。
 * 都不命中时返回 null,由调用方决定是告警跳过还是失败。
 */
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { execSync } from 'node:child_process'

/**
 * @param {string} [opt] 显式传入的 DSH 包路径(优先于环境变量),直接采用、不校验存在。
 * @returns {string | null} 显式参数 / 环境变量给值时为它的绝对路径(不校验存在);否则为命中候选的
 *   绝对路径,所有候选都未命中时为 null。
 */
export function resolveDshRoot(opt) {
  if (opt) return resolve(opt)
  if (process.env.DSH_ROOT) return resolve(process.env.DSH_ROOT)

  const candidates = []
  try {
    const g = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (g) candidates.push(g)
  } catch { /* spawn 被拒(受限环境下为 EPERM)时,继续走下面的纯路径回退 */ }

  // 纯路径回退:不 spawn 任何子进程。
  if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'npm', 'node_modules'))
  const execDir = dirname(process.execPath) // <prefix>/bin/node
  candidates.push(join(execDir, '..', 'lib', 'node_modules'))
  candidates.push(join(execDir, 'node_modules'))
  if (process.env.PNPM_HOME) candidates.push(join(process.env.PNPM_HOME, 'global', '5', 'node_modules'))

  for (const root of candidates) {
    const p = join(root, '@deepseek-ai', 'dsh')
    if (existsSync(p)) return p
  }
  return null
}
