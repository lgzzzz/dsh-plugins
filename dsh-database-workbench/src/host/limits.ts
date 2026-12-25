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

/**
 * 脚本 / 单语句写操作的「影响行数」上限，以及需要宿主侧枚举的其它数量上限。
 *
 * 与 `src/protocol.ts` 的 `LIMITS`（对客户端可见的行数 / 字节上限）分开：
 * 这里是**执行语义**相关、由宿主侧裁决的常量。`multiRowAffected` 是三条路径共用的唯一来源：
 *
 * - 驱动侧 `runStatements` 收到 `maxAffectedRows` 后在事务内拦截（MySQL 已实现，PG / SQLite 陆续补齐）；
 * - 宿主侧在每次含写语句的 `runStatements` 调用都传它（不限 dialect、不限 script/execute 入口）；
 * - `useTransaction:false` 的写语句在执行前按它估算 / 拒绝（事后报错是假安全）。
 *
 * 错误码沿用 `MULTI_ROW_AFFECTED`（语义见 `errors.ts`）：hint 必须区分
 * 「影响行数超过上限」与「主键定位不唯一命中多行」，不要只报错误码。
 */
export const LIMITS = {
  /** 单次执行累计影响行数上限。 */
  multiRowAffected: 500,
  /** 导入结果里最多返回的逐行错误条数（其余只给 `errorCount` / `errorsTruncated`）。 */
  importErrorPreview: 100,
  /** 一次删除最多接受的 key 条数（与影响行数上限分开：请求规模 vs 真实影响）。 */
  maxDeleteKeys: 500,
} as const
