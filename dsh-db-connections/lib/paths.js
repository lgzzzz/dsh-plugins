/**
 * 本插件的落盘位置：`$DSH_HOME/state/db-connections/connections.json`。
 *
 * 解析规则与 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome()` 一致：`$DSH_HOME`
 * （去空白后非空）优先，否则 `~/.dsh`；`~` / `~/` / `~\` 会展开，结果规范化为绝对路径。
 * 空白的 `$DSH_HOME` 按未设置处理，否则 home 会被解析成当前工作目录。
 *
 * 本插件不为此引入运行时依赖：宿主半部只用到这一个路径。
 * 目录分类用 `state`：这里存的是「跨运行保留、丢了只丢配置」的记录，不是用户工作数据。
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** DSH home 的环境变量名（与 DSH 自身一致）。 */
export const DSH_HOME_ENV = 'DSH_HOME'

/** 本插件在 `$DSH_HOME/state/` 下的目录名：包名去掉 `dsh-` 前缀。 */
export const STATE_OWNER = 'db-connections'

/** 状态文件名。 */
export const CONNECTIONS_FILE = 'connections.json'

/**
 * 展开 `~`、`~/`、`~\` 三种写法；其他值原样返回。
 * @param {string} path 原始路径。
 * @returns {string} 展开后的路径。
 */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * 解析 DSH home：`$DSH_HOME` 优先，否则 `~/.dsh`；结果规范化为绝对路径。
 * @param {Record<string, string | undefined>} [env] 环境变量表（测试可注入）。
 * @returns {string} 绝对路径。
 */
export function resolveDshHome(env = process.env) {
  const raw = env[DSH_HOME_ENV]
  const selected = raw !== undefined && raw.trim() !== '' ? raw : join(homedir(), '.dsh')
  return resolve(expandHome(selected))
}

/**
 * 本插件的状态目录：`<DSH home>/state/db-connections`。
 * @param {string} [dshHome] 显式 home（测试用）；省略时按 {@link resolveDshHome} 解析。
 * @returns {string} 绝对目录路径（不创建）。
 */
export function stateDirectory(dshHome = resolveDshHome()) {
  return join(resolve(dshHome), 'state', STATE_OWNER)
}

/**
 * 状态文件路径：`<状态目录>/connections.json`。
 * @param {string} [dshHome] 显式 home（测试用）。
 * @returns {string} 绝对文件路径（不创建）。
 */
export function connectionsFile(dshHome = resolveDshHome()) {
  return join(stateDirectory(dshHome), CONNECTIONS_FILE)
}
