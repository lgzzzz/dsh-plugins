/**
 * 给模型用的 7 个工具：`db_connection_*`。
 *
 * 全部是普通对象（不用 `defineTool`，避免任何 `@deepseek-ai/*` 值导入）：
 *   - `parameters` 是手写 JSON Schema（字段内联、`additionalProperties: false`）；
 *   - `output.schema` 宽松为 object：成功与业务失败都是对象，先校验再交给 `render`；
 *   - 业务失败不抛异常，直接返回 service 的 `{ ok:false, error:{ code, message, field? } }`；
 *   - 只读工具 `isConcurrencySafe: () => true`，写工具 `() => false`。
 *
 * 所有工具只管理 MySQL / Redis / MongoDB 的连接配置：不连接数据库、不测试连通性、不执行命令。
 */

import { isPlainObject } from './model.js'
import { CONNECTION_TYPE_KEYS, SSL_MODES } from './types.js'

/** 7 个工具名（顺序与 ARCHITECTURE 一致）。 */
export const TOOL_NAMES = Object.freeze([
  'db_connection_types',
  'db_connection_list',
  'db_connection_get',
  'db_connection_create',
  'db_connection_update',
  'db_connection_duplicate',
  'db_connection_delete',
])

/** 所有工具共用的输出声明：先按 object 校验，再统一渲染成 JSON 文本。 */
const OUTPUT = {
  schema: { type: 'object' },
  /**
   * 把工具返回值渲染成模型看到的文本内容。
   * @param {unknown} _args 模型参数（未使用）。
   * @param {unknown} value 已按 output.schema 校验的返回值。
   * @returns {Array<{type: 'text', text: string}>} 内容块。
   */
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

/** 连接 id 的通用参数描述。 */
const ID_DESCRIPTION = '连接 id（由 db_connection_list 返回）。'

/** 单条创建 / 更新表单字段的 JSON Schema。 */
function profileProperties(update = false) {
  return {
    name: {
      type: 'string',
      description: '连接名，1–80 个字符；名称不区分大小写且不能与已有连接重名。',
    },
    type: {
      type: 'string',
      enum: [...CONNECTION_TYPE_KEYS],
      description: '连接类型，只支持 mysql / redis / mongodb。',
    },
    host: {
      type: 'string',
      description: '主机名或 IP，最多 255 个字符；与 url 至少填一个。',
    },
    port: {
      type: 'integer',
      description: '端口 1–65535；省略时使用该类型的默认端口（MySQL 3306 / Redis 6379 / MongoDB 27017）。',
    },
    username: {
      type: 'string',
      description: '用户名，最多 128 个字符。',
    },
    password: {
      type: 'string',
      description: update
        ? '密码，最多 4096 个字符；省略表示不修改，传空字符串表示清除。任何返回都不会包含它。'
        : '密码，最多 4096 个字符；只写入，任何返回都不会包含它。',
    },
    database: {
      type: 'string',
      description: 'MySQL=默认数据库；MongoDB=认证数据库；Redis=库编号（0–15 的整数字符串，省略则按服务端默认）。最多 128 个字符。',
    },
    sslMode: {
      type: 'string',
      enum: [...SSL_MODES],
      description: 'TLS 校验方式，默认 prefer；仅记录偏好，本插件不会建立任何 TLS 连接。',
    },
    url: {
      type: 'string',
      description: '可选连接 URL，最多 2048 个字符；scheme 必须与类型匹配（mysql://；redis:// 或 rediss://；mongodb:// 或 mongodb+srv://）。URL 优先于 host / port，返回时会脱敏 userinfo。',
    },
    notes: {
      type: 'string',
      description: '备注，最多 2000 个字符。',
    },
    readOnly: {
      type: 'boolean',
      description: '只读标记，默认 false；仅用于展示，不参与任何权限判断。',
    },
  }
}

/**
 * 只读工具：类型目录。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function typesTool(service) {
  return {
    name: 'db_connection_types',
    description:
      '列出本插件支持的连接类型（MySQL / Redis / MongoDB）：默认端口与允许的 URL scheme。'
      + '只管理连接配置，不连接数据库、不测试连通性、不执行命令。可选 query 按类型 key 或显示名模糊过滤。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '可选过滤串，匹配类型 key 或显示名；省略表示全部。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args) {
      return service.types(isPlainObject(args) ? args : {})
    },
  }
}

/**
 * 只读工具：列表。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function listTool(service) {
  return {
    name: 'db_connection_list',
    description:
      '列出已保存的连接配置（MySQL / Redis / MongoDB），按更新时间倒序。返回脱敏视图：'
      + '密码永不回显，只给 hasPassword；URL 的 userinfo 显示为 ***:***。'
      + '可按 query 模糊匹配名称/主机/数据库/备注，按 type 过滤。只读，不连接数据库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '模糊匹配名称、主机、数据库、备注；省略表示不过滤。' },
        type: {
          type: 'string',
          enum: [...CONNECTION_TYPE_KEYS],
          description: '只看某一种类型；省略表示全部。',
        },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args) {
      return service.list(isPlainObject(args) ? args : {})
    },
  }
}

/**
 * 只读工具：单条详情。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function getTool(service) {
  return {
    name: 'db_connection_get',
    description:
      '取单条连接配置的脱敏详情：密码永不回显，只给 hasPassword。'
      + '找不到时返回 NOT_FOUND。只读，不连接数据库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: ID_DESCRIPTION },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = isPlainObject(args) ? args : {}
      return service.get(input.id)
    },
  }
}

/**
 * 写工具：新建。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function createTool(service) {
  return {
    name: 'db_connection_create',
    description:
      '新建一条 MySQL / Redis / MongoDB 连接配置。只保存配置：不连接数据库、不测试连通性、不执行 SQL。'
      + '密码只写入、永不回显；host 与 url 至少填一个（URL 优先）；名称不区分大小写且唯一。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'type'],
      properties: profileProperties(),
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args) {
      return service.create(isPlainObject(args) ? args : {})
    },
  }
}

/**
 * 写工具：修改。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function updateTool(service) {
  return {
    name: 'db_connection_update',
    description:
      '修改一条已保存的连接配置：只改显式给出的字段，省略的字段保持不变；password 传空字符串表示清除。'
      + '只管理配置，不连接数据库、不测试连通性、不执行 SQL。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: ID_DESCRIPTION },
        ...profileProperties(true),
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args) {
      const input = isPlainObject(args) ? args : {}
      const { id, ...patch } = input
      return service.update(id, patch)
    },
  }
}

/**
 * 写工具：复制。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function duplicateTool(service) {
  return {
    name: 'db_connection_duplicate',
    description:
      '复制一条连接配置（含密码，密码永不回显）。默认新名为「原名 副本」，重名时自动追加 2/3 …；'
      + '只复制配置，不连接数据库、不测试连通性。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '源连接 id。' },
        newName: { type: 'string', description: '可选的新名称，1–80 个字符；省略时用「原名 副本」，重名会自动追加序号。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args) {
      const input = isPlainObject(args) ? args : {}
      return service.duplicate(input.id, input.newName)
    },
  }
}

/**
 * 写工具：删除。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {object} ToolDefinition。
 */
function deleteTool(service) {
  return {
    name: 'db_connection_delete',
    description:
      '删除一条连接配置；confirmName 必须与当前名称完全一致，否则返回 CONFIRM_MISMATCH。'
      + '只删除本机保存的配置，不连接数据库、不执行任何命令。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'confirmName'],
      properties: {
        id: { type: 'string', description: ID_DESCRIPTION },
        confirmName: { type: 'string', description: '当前连接名，必须与保存的名称完全一致。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args) {
      const input = isPlainObject(args) ? args : {}
      return service.remove(input.id, input.confirmName)
    },
  }
}

/**
 * 注册 7 个工具。
 * @param {{tools: {register: (definition: object) => () => void}}} ctx 宿主 Context（需要 `tools` 服务）。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @returns {() => void} 注销全部工具的 disposer。
 */
export function registerTools(ctx, service) {
  const definitions = [
    typesTool(service),
    listTool(service),
    getTool(service),
    createTool(service),
    updateTool(service),
    duplicateTool(service),
    deleteTool(service),
  ]
  const disposers = definitions.map(definition => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
