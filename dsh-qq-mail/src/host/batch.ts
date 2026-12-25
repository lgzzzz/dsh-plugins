/**
 * 工具批量调用的公共校验、执行与 schema 辅助（邮件工具与联系人工具共用）。
 *
 * 约定：所有带参数的工具额外接受可选的 `items` 数组（字段与单条调用相同），
 * 与单条参数互斥；逐项顺序执行，每项独立校验、独立捕获错误，单项失败不会丢失
 * 其它项结果，也不会中止后续项（整次调用被取消时除外）。
 */

import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { MAX_BATCH_ITEMS, isRecord } from '../protocol.ts'
import { EmailError } from './errors.ts'

/** 批量结果里单项失败的归一错误信息（不含堆栈）。 */
export interface BatchErrorInfo {
  code: string
  message: string
}

/** 批量结果里的单项结果：成功带 `value`，失败带 `error`。 */
export type BatchItemResult<T> =
  | { index: number; ok: true; value: T }
  | { index: number; ok: false; error: BatchErrorInfo }

/** 批量调用返回形状。 */
export interface BatchResult<T> {
  total: number
  succeeded: number
  failed: number
  results: BatchItemResult<T>[]
}

/** 把一次异常归一成批量结果里的错误对象；EmailError 保留业务错误码。 */
export function batchErrorInfo(error: unknown): BatchErrorInfo {
  if (error instanceof EmailError) return { code: error.code, message: error.message }
  if (error instanceof Error && error.message !== '') {
    return { code: 'INTERNAL', message: error.message.slice(0, 500) }
  }
  if (typeof error === 'string' && error !== '') return { code: 'INTERNAL', message: error.slice(0, 500) }
  return { code: 'INTERNAL', message: '未知错误' }
}

/**
 * 解析批量入参 `items`：
 * - 未提供（或为 undefined）时返回 undefined，走单条模式；
 * - 提供了 `items` 时禁止同时提供该工具的单条参数；
 * - `items` 必须是非空数组且不超过 {@link MAX_BATCH_ITEMS} 项。
 * @param record - 已确认是对象的工具参数。
 * @param toolName - 工具名（用于错误消息）。
 * @param singleKeys - 该工具单条模式的参数名（批量模式下不得出现）。
 * @returns 批量项数组，或 undefined 表示单条模式。
 */
export function parseBatchItems(
  record: Record<string, unknown>,
  toolName: string,
  singleKeys: readonly string[],
): unknown[] | undefined {
  if (!Object.hasOwn(record, 'items') || record['items'] === undefined) return undefined
  const mixed = singleKeys.filter(key => Object.hasOwn(record, key) && record[key] !== undefined)
  if (mixed.length > 0) {
    throw new EmailError(
      'INVALID_INPUT',
      `${toolName} 批量模式（items）不能同时传单条参数：${mixed.join('、')}`,
    )
  }
  const value = record['items']
  if (!Array.isArray(value)) throw new EmailError('INVALID_INPUT', '参数 items 必须是数组（批量项列表）')
  if (value.length === 0) throw new EmailError('INVALID_INPUT', '参数 items 不能是空数组')
  if (value.length > MAX_BATCH_ITEMS) {
    throw new EmailError('INVALID_INPUT', `参数 items 最多 ${MAX_BATCH_ITEMS} 项（当前 ${value.length} 项）`)
  }
  return value
}

/**
 * 逐项执行批量操作：顺序执行、逐项校验与捕获错误，返回含成功/失败计数的批量结果。
 * 取消信号在每项前后检查；一旦整次调用被取消，抛出取消错误而不是把它记为某项失败。
 * @param items - `parseBatchItems` 返回的原始项数组。
 * @param signal - 本次工具调用的取消信号。
 * @param runItem - 单项执行函数；抛出 EmailError 等错误会被记为该项失败。
 */
export async function runBatch<T>(
  items: readonly unknown[],
  signal: AbortSignal,
  runItem: (item: Record<string, unknown>, index: number) => Promise<T>,
): Promise<BatchResult<T>> {
  const results: BatchItemResult<T>[] = []
  let succeeded = 0
  let failed = 0
  for (let index = 0; index < items.length; index++) {
    signal.throwIfAborted()
    const raw = items[index]
    try {
      if (!isRecord(raw)) throw new EmailError('INVALID_INPUT', `items[${index}] 必须是对象`)
      const value = await runItem(raw, index)
      signal.throwIfAborted()
      results.push({ index, ok: true, value })
      succeeded += 1
    } catch (error) {
      if (signal.aborted) throw error
      results.push({ index, ok: false, error: batchErrorInfo(error) })
      failed += 1
    }
  }
  return { total: items.length, succeeded, failed, results }
}

/** 工具参数里批量 `items` 数组的 schema（每项与单条调用参数相同，additionalProperties:false）。 */
export function batchItemsSchema(
  itemProperties: Record<string, JsonSchemaNode>,
  itemRequired: readonly string[] | undefined,
  description: string,
): JsonSchemaNode {
  return {
    type: 'array',
    description,
    items: {
      type: 'object',
      additionalProperties: false,
      properties: itemProperties,
      ...(itemRequired === undefined || itemRequired.length === 0 ? {} : { required: [...itemRequired] }),
    },
  }
}

/** 与单条结果互补的批量结果 schema（根对象与单条结果由 oneOf 区分）。 */
export function batchOutputSchema(valueSchema: JsonSchemaNode): JsonSchemaNode {
  return {
    type: 'object',
    properties: {
      total: { type: 'integer', description: '批量项总数。' },
      succeeded: { type: 'integer', description: '成功项数。' },
      failed: { type: 'integer', description: '失败项数。' },
      results: {
        type: 'array',
        description: '逐项结果，顺序与输入 items 一致。',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer', description: '对应输入 items 的 0 起始下标。' },
            ok: { type: 'boolean', description: '该项是否成功。' },
            value: valueSchema,
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
              },
              required: ['code', 'message'],
              additionalProperties: false,
            },
          },
          required: ['index', 'ok'],
          additionalProperties: false,
        },
      },
    },
    required: ['total', 'succeeded', 'failed', 'results'],
    additionalProperties: false,
  }
}

/** 单条与批量两种返回形状的 oneOf 输出 schema。 */
export function singleOrBatchOutputSchema(
  singleSchema: JsonSchemaNode,
  valueSchema: JsonSchemaNode = singleSchema,
): JsonSchemaNode {
  return { oneOf: [singleSchema, batchOutputSchema(valueSchema)] }
}
