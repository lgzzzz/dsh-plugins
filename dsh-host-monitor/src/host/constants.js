/** 主机监控 API 的同源前缀与路由约定。 */
export const API_PREFIX = '/host-monitor-api'

/** 支持的端点与方法。 */
export const API_ROUTES = Object.freeze({
  '/state': Object.freeze(['GET']),
  '/refresh': Object.freeze(['POST']),
  '/power': Object.freeze(['POST']),
})
