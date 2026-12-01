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
  'section.stats': '运行状态',
  'section.ports': '端口设置',
  'label.local': '本机',
  'label.lan': '局域网',
  'label.listenPort': '监听端口',
  'label.targetPort': '目标端口',
  'label.uptime': '已运行',
  'label.requests': '请求',
  'label.upgrades': 'WebSocket',
  'label.active': '活动连接',
  'action.open': '打开',
  'action.copy': '复制',
  'action.copied': '已复制',
  'action.retry': '重试',
  'action.savePorts': '保存并重启',
  'action.saving': '保存中…',
  'copy.failed': '复制失败',
  'ports.invalid': '端口必须是 1–65535 的整数。',
  'ports.saveFailed': '保存失败',
  'common.loading': '加载中…',
  'common.error': '无法读取代理状态',
  'empty.addresses': '代理未运行',
  'error.last': '最近错误',
  'uptime.seconds': '{s} 秒',
  'uptime.minutes': '{m} 分 {s} 秒',
  'uptime.hours': '{h} 小时 {m} 分',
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
  'section.stats': 'Status',
  'section.ports': 'Ports',
  'label.local': 'Local',
  'label.lan': 'LAN',
  'label.listenPort': 'Listen port',
  'label.targetPort': 'Target port',
  'label.uptime': 'Uptime',
  'label.requests': 'Requests',
  'label.upgrades': 'WebSocket',
  'label.active': 'Active',
  'action.open': 'Open',
  'action.copy': 'Copy',
  'action.copied': 'Copied',
  'action.retry': 'Retry',
  'action.savePorts': 'Save and restart',
  'action.saving': 'Saving…',
  'copy.failed': 'Copy failed',
  'ports.invalid': 'Ports must be integers from 1 to 65535.',
  'ports.saveFailed': 'Save failed',
  'common.loading': 'Loading…',
  'common.error': 'Could not read the proxy status',
  'empty.addresses': 'Proxy is not running',
  'error.last': 'Last error',
  'uptime.seconds': '{s}s',
  'uptime.minutes': '{m}m {s}s',
  'uptime.hours': '{h}h {m}m',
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
