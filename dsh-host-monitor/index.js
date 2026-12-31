/**
 * dsh-host-monitor 宿主入口：解析配置、启动 SSH 轮询、注册 /host-monitor-api。
 *
 * 接口：GET /state、POST /refresh、POST /power（Wake-on-LAN 唤醒 / SSH 关机）。
 * 浏览器半部在 client.js（左侧栏入口与主面板）。宿主侧零第三方运行时依赖：
 * 只用 Node 内置模块与 DSH 注入的 webServer 服务。
 */

import { resolveConfig } from './src/host/config.js'
import { createSshProber } from './src/host/ssh-prober.js'
import { HostMonitor } from './src/host/monitor.js'
import { registerHostMonitorApi } from './src/host/api.js'
import { createWakeSender } from './src/host/wol.js'
import { createPowerController } from './src/host/power.js'

/** 插件 id：patch 行、路由与日志前缀一致。 */
export const name = 'dsh-host-monitor'

/** 需要 WebServer 提供的同源 HTTP 路由服务；缺失时不半加载。 */
export const inject = ['webServer']

function createLogger(ctx) {
  return {
    info(message) {
      try {
        ctx.logger?.info?.('[' + name + '] ' + message)
      } catch {
        // 日志服务不可用不影响插件运行。
      }
    },
    warn(message) {
      try {
        ctx.logger?.warn?.('[' + name + '] ' + message)
      } catch {
        // 日志服务不可用不影响插件运行。
      }
    },
  }
}

/**
 * 装配插件。
 * @param {object} ctx - 宿主 Context（含 webServer、effect、logger）。
 * @param {unknown} [rawConfig] - cordis.patch.yml 里该行的 config。
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const logger = createLogger(ctx)
  const prober = createSshProber({ timeoutMs: config.timeoutMs })
  const monitor = new HostMonitor({
    hosts: config.hosts,
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    prober,
    logger,
  })
  const wakeSender = createWakeSender({
    broadcastAddress: config.broadcastAddress,
    wolPort: config.wolPort,
  })
  const power = createPowerController({
    hosts: config.hosts,
    wakeSender,
    shutdown: (host, options) => prober.shutdown(host, options),
    logger,
  })

  ctx.effect(
    () => registerHostMonitorApi(ctx.webServer, monitor, {
      power,
      onError: (message, error) => {
        const detail = error === undefined ? '' : '：' + (error instanceof Error ? error.message : String(error))
        logger.warn(message + detail)
      },
    }),
    'dsh-host-monitor: api',
  )
  ctx.effect(
    () => {
      monitor.start().catch((error) => {
        logger.warn('首轮采集失败：' + (error instanceof Error ? error.message : String(error)))
      })
      return () => {
        try {
          power.dispose()
        } finally {
          monitor.dispose()
        }
      }
    },
    'dsh-host-monitor: monitor',
  )
  logger.info('已加载：监控 ' + config.hosts.length + ' 台主机，每 ' + config.intervalMs + ' ms 采集一次')
}
