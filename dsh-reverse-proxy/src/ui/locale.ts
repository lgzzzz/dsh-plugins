/**
 * 面板词条：中文表 `ZH` 定义键域，英文表 `EN` 按同一个键域声明，少一个键会类型报错。
 * 模板占位符形如 `{count}`，由 {@link fill} 替换。
 */

const ZH = {
  panel: '反向代理',
  'status.running': '运行中',
  'status.starting': '启动中',
  'status.error': '启动失败',
  'status.stopped': '已停止',
  'label.listen': '监听',
  'label.target': '目标',
  'section.addresses': '访问地址',
  'section.settings': '设置',
  'section.tls': 'HTTPS',
  'label.local': '本机',
  'label.lan': '局域网',
  'label.listenPort': '监听端口',
  'label.targetPort': '目标端口',
  'label.listenTls': '监听协议',
  'label.listenTlsFollow': '跟随 DSH（{protocol}）',
  'label.listenTlsOn': 'HTTPS',
  'label.listenTlsOff': 'HTTP',
  'label.certFile': '证书',
  'label.keyFile': '私钥',
  'label.certFollow': '跟随 DSH 的 --tls-cert',
  'label.targetVerify': '上游证书校验',
  'label.verifyFollow': '跟随 DSH（{mode}）',
  'label.verifyCa': '本地 CA',
  'label.verifyFingerprint': '证书指纹',
  'label.verifyInsecure': '不校验',
  'label.caFile': 'CA 文件',
  'label.fingerprint': 'SHA-256 指纹',
  'hint.tls': 'DSH 用 --tls-cert 启动时，监听与上游都按 HTTPS 走，并复用同一张证书。浏览器只会为 HTTPS 页面保存 DSH 的 Secure 登录 cookie；明文代理能打开页面但不会保持登录。',
  'hint.caFile': 'PEM 证书或证书链；上游证书必须链到它，且主机名 / IP 要匹配。',
  'hint.fingerprint': '叶子证书的 SHA-256，冒号可有可无。',
  'hint.insecure': '不校验证书，只适合本机回环。',
  'action.open': '打开',
  'action.copy': '复制',
  'action.copied': '已复制',
  'action.retry': '重试',
  'action.start': '启动',
  'action.stop': '停止',
  'action.restart': '重启',
  'action.starting': '启动中…',
  'action.restarting': '重启中…',
  'hint.actions': '有未保存的改动时，「启动 / 重启」会先保存设置，代理随后按新配置重新监听。',
  'copy.failed': '复制失败',
  'ports.invalid': '端口必须是 1–65535 的整数。',
  'tls.invalid': '选择 HTTPS 监听时必须填写证书与私钥。',
  'ports.saveFailed': '保存失败',
  'common.loading': '加载中…',
  'common.error': '无法读取代理状态',
  'empty.addresses': '代理未运行',
  'error.last': '最近错误',
} as const

/** 面板词条的键域，由中文表推导。 */
export type LocaleKey = keyof typeof ZH

const EN: Record<LocaleKey, string> = {
  panel: 'Reverse proxy',
  'status.running': 'Running',
  'status.starting': 'Starting',
  'status.error': 'Failed to start',
  'status.stopped': 'Stopped',
  'label.listen': 'Listen',
  'label.target': 'Target',
  'section.addresses': 'Access addresses',
  'section.settings': 'Settings',
  'section.tls': 'HTTPS',
  'label.local': 'Local',
  'label.lan': 'LAN',
  'label.listenPort': 'Listen port',
  'label.targetPort': 'Target port',
  'label.listenTls': 'Listener',
  'label.listenTlsFollow': 'Follow DSH ({protocol})',
  'label.listenTlsOn': 'HTTPS',
  'label.listenTlsOff': 'HTTP',
  'label.certFile': 'Certificate',
  'label.keyFile': 'Private key',
  'label.certFollow': "Follow DSH's --tls-cert",
  'label.targetVerify': 'Upstream verification',
  'label.verifyFollow': 'Follow DSH ({mode})',
  'label.verifyCa': 'Local CA',
  'label.verifyFingerprint': 'Certificate fingerprint',
  'label.verifyInsecure': 'No verification',
  'label.caFile': 'CA file',
  'label.fingerprint': 'SHA-256 fingerprint',
  'hint.tls': 'When DSH starts with --tls-cert, both the listener and the upstream use HTTPS with that same certificate. Browsers store DSH\'s Secure sign-in cookie only on HTTPS pages: a plain-HTTP proxy serves the page but does not stay signed in.',
  'hint.caFile': 'PEM certificate or chain; the upstream certificate must chain to it and match the host name or IP.',
  'hint.fingerprint': "The leaf certificate's SHA-256, colons optional.",
  'hint.insecure': 'No certificate check; suitable for loopback only.',
  'action.open': 'Open',
  'action.copy': 'Copy',
  'action.copied': 'Copied',
  'action.retry': 'Retry',
  'action.start': 'Start',
  'action.stop': 'Stop',
  'action.restart': 'Restart',
  'action.starting': 'Starting…',
  'action.restarting': 'Restarting…',
  'hint.actions': 'With unsaved changes, Start / Restart saves the settings first, then the proxy listens with the new configuration.',
  'copy.failed': 'Copy failed',
  'ports.invalid': 'Ports must be integers from 1 to 65535.',
  'tls.invalid': 'An HTTPS listener needs both the certificate and the private key.',
  'ports.saveFailed': 'Save failed',
  'common.loading': 'Loading…',
  'common.error': 'Could not read the proxy status',
  'empty.addresses': 'Proxy is not running',
  'error.last': 'Last error',
}

/**
 * 两套基线字典，注册时各取一份。
 * @returns 语言 id → 词条表。
 */
export function dictionaries(): { zh: Record<string, string>; en: Record<string, string> } {
  return { zh: { ...ZH }, en: { ...EN } }
}

/**
 * 替换模板里的 `{name}` 占位符；缺值的占位符原样保留。
 * @param template - 含占位符的模板串。
 * @param values - 占位符名 → 替换值。
 * @returns 替换后的文本。
 */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) => values[name] ?? placeholder)
}
