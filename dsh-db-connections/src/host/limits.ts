/** 本插件的内部上限；对外可见的数字统一放在 `src/protocol.ts` 的 `LIMITS`。 */

/** 单个适配器同时执行的操作数。 */
export const ADAPTER_CONCURRENCY = 8

/** 全局最多同时保持的适配器（连接）数。 */
export const MAX_ADAPTERS = 12

/** 适配器空闲回收时间（毫秒）。 */
export const IDLE_ADAPTER_MS = 5 * 60 * 1000

/** 空闲扫描间隔（毫秒）。 */
export const IDLE_SWEEP_MS = 60 * 1000

/** 单次连接测试 / 连接建立的超时（毫秒）。 */
export const CONNECT_TIMEOUT_MS = 10 * 1000

/** HTTP 普通请求体上限。 */
export const MAX_BODY_BYTES = 256 * 1024

/** HTTP 导入 / 脚本请求体上限。 */
export const MAX_IMPORT_BODY_BYTES = 8 * 1024 * 1024

/** 历史写盘的去抖间隔（毫秒）：多次 add 合并成一次落盘。 */
export const HISTORY_WRITE_DEBOUNCE_MS = 200
