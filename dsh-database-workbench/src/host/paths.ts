/**
 * 本插件的落盘位置：`$DSH_HOME/state/db-connections/`。
 *
 * 解析规则与 DSH 自身一致：`$DSH_HOME`（去空白后非空）优先，否则 `~/.dsh`；
 * `~` / `~/` / `~\` 会展开，结果规范化为绝对路径。
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** DSH home 的环境变量名。 */
export const DSH_HOME_ENV = 'DSH_HOME'

/** 本插件在 `$DSH_HOME/state/` 下的目录名。 */
export const STATE_OWNER = 'db-connections'

/** 连接配置文件名。 */
export const CONNECTIONS_FILE = 'connections.json'

/** 查询历史文件名。 */
export const HISTORY_FILE = 'history.json'

/** 展开 `~`、`~/`、`~\` 三种写法；其他值原样返回。 */
function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/** 解析 DSH home：`$DSH_HOME` 优先，否则 `~/.dsh`。 */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const raw = env[DSH_HOME_ENV]
  const selected = raw !== undefined && raw.trim() !== '' ? raw : join(homedir(), '.dsh')
  return resolve(expandHome(selected))
}

/** 本插件的状态目录（不创建）。 */
export function stateDirectory(dshHome: string = resolveDshHome()): string {
  return join(resolve(dshHome), 'state', STATE_OWNER)
}

/** 连接配置文件路径。 */
export function connectionsFile(dshHome: string = resolveDshHome()): string {
  return join(stateDirectory(dshHome), CONNECTIONS_FILE)
}

/** 查询历史文件路径。 */
export function historyFile(dshHome: string = resolveDshHome()): string {
  return join(stateDirectory(dshHome), HISTORY_FILE)
}
