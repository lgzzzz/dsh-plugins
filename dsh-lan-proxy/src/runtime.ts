/**
 * 宿主运行时的实测值：DSH 自己的监听协议 / 地址，以及启动参数里给出的 TLS 材料。
 *
 * 反向代理的上游默认就是「本进程的 DSH Web UI」，所以这些值比写死的 127.0.0.1:3080 准：
 * `dsh web --port …` / `--tls-cert …` 改了监听，代理会跟着走。
 */

/** 宿主进程里读到的默认值。 */
export interface RuntimeDefaults {
  /** DSH 的监听地址（`ctx.webServer.host`）。 */
  host: string
  /** DSH 的监听端口（`ctx.webServer.port`，未绑定前退回 3080）。 */
  port: number
  /** DSH 的监听协议。 */
  protocol: 'http' | 'https'
  /** 启动参数里的证书文件；只在 DSH 用 HTTPS 监听时存在。 */
  certFile?: string
  /** 启动参数里的私钥文件。 */
  keyFile?: string
}

/** 没有 webServer 服务时的保守默认值。 */
export const FALLBACK_DEFAULTS: RuntimeDefaults = {
  host: '127.0.0.1',
  port: 3080,
  protocol: 'http',
}

/** 取一个可选的参数值：`--flag value` 与 `--flag=value` 都认。 */
function optionValue(argv: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === flag) {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-')) return next
      continue
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1)
      if (value !== '') return value
    }
  }
  return undefined
}

/**
 * 从 DSH 的启动参数里读 TLS 材料。
 *
 * `dsh web` 把 `--tls-cert` / `--tls-key` 交给 webServer；代理复用同一份证书，
 * 局域网浏览器就无需再额外信任一张新证书。两个参数必须成对出现，宿主已保证这一点。
 * @param argv - 进程参数（默认 `process.argv`）。
 * @returns 两个路径；未用 HTTPS 启动时都是 undefined。
 */
export function tlsFilesFromArgv(argv: readonly string[] = process.argv): {
  certFile?: string
  keyFile?: string
} {
  const certFile = optionValue(argv, '--tls-cert')
  const keyFile = optionValue(argv, '--tls-key')
  if (certFile === undefined || keyFile === undefined) return {}
  return { certFile, keyFile }
}
