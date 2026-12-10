/**
 * dsh-db-connections · 浏览器半部（单文件、无构建）。
 *
 * 只做一件事：管理 MySQL / Redis / MongoDB 三种连接「配置」的增删改查界面。
 * 不连接数据库、不测试连通性、不执行 SQL；密码永不回显。
 *
 * 结构：
 *   - 侧栏入口 `sidebar.panellist`（id `db-connections`，order 45，数据库圆柱 + 连接线图标）
 *   - 主面板 `main`（key `db-connections`，与侧栏 id 一致，点侧栏自动切过去）
 *   - 词条命名空间 `db-connections.page`，注册项带 `locale`，组件直接用框架给的 `props.t`
 *   - 样式是组件内 `<style>`，类名统一 `dbc-` 前缀，颜色只取 `--dsw-*` 主题变量（含兜底色）
 *
 * 数据接口（Host 半部提供）：
 *   GET  /db-connections-api/state  -> { ok, connections, types, stats }
 *   POST /db-connections-api/action -> create / update / delete / duplicate
 */
window.__ModuleLoader__.load({
  id: 'dsh-db-connections',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 侧栏 id 与主面板 key，必须一致。 */
    const PANEL_ID = 'db-connections'
    /** 词条命名空间。 */
    const LOCALE_NS = 'db-connections.page'
    /** 同源 HTTP 前缀。 */
    const API = '/db-connections-api'

    /** 只支持这三种类型（专有名词，中英一致，不做词条）。 */
    const TYPES = ['mysql', 'redis', 'mongodb']
    const TYPE_LABEL = { mysql: 'MySQL', redis: 'Redis', mongodb: 'MongoDB' }
    /** 三种类型的默认端口。 */
    const DEFAULT_PORT = { mysql: 3306, redis: 6379, mongodb: 27017 }
    /** 与 Host 的 typeInfo.urlSchemes 一致的 URL scheme 白名单（用于类型切换时判断旧 URL 是否失效）。 */
    const URL_SCHEMES = {
      mysql: ['mysql://'],
      redis: ['redis://', 'rediss://'],
      mongodb: ['mongodb://', 'mongodb+srv://'],
    }
    /** SSL 模式枚举，与 Host 校验一致。 */
    const SSL_MODES = ['disable', 'prefer', 'require', 'verify-full']
    /** URL 输入框的技术示例（不是文案，不翻译）。 */
    const URL_PLACEHOLDER = {
      mysql: 'mysql://user:password@127.0.0.1:3306/app',
      redis: 'redis://default:password@127.0.0.1:6379/0',
      mongodb: 'mongodb://user:password@127.0.0.1:27017/admin',
    }

    const ZH = {
      panel: '数据库连接',
      title: '数据库连接',
      subtitle: '只管理 MySQL / Redis / MongoDB 的连接配置，不会连接数据库、不测试连通性、不执行 SQL。',
      count: '共 {count} 条连接',
      countFiltered: '筛选后 {count} 条',
      search: '搜索名称、主机、数据库',
      filterType: '类型筛选',
      all: '全部',
      create: '新建连接',
      refresh: '刷新',
      refreshing: '刷新中…',
      retry: '重试',
      loading: '读取连接配置…',
      empty: '还没有连接配置',
      emptyHint: '新建一条 MySQL、Redis 或 MongoDB 配置，只保存字段，不发起连接。',
      noMatch: '没有匹配的连接',
      loadFailed: '读取连接配置失败',
      endpoint: '地址',
      name: '名称',
      type: '类型',
      host: '主机',
      port: '端口',
      username: '用户名',
      password: '密码',
      database: '数据库',
      sslMode: 'SSL 模式',
      url: '连接 URL',
      notes: '备注',
      readOnly: '只读标记',
      'db.mysql': '默认数据库',
      'db.redis': '库编号',
      'db.mongodb': '认证数据库',
      'dbPlaceholder.mysql': '例如 app',
      'dbPlaceholder.redis': '0',
      'dbPlaceholder.mongodb': '例如 admin',
      'dbHint.redis': '0–15 的整数；留空则不写入，按服务端默认（Redis 通常为 0）。',
      'userPlaceholder.mysql': 'root',
      'userPlaceholder.redis': 'default',
      'userPlaceholder.mongodb': '可选，例如 admin',
      hostPlaceholder: '例如 127.0.0.1',
      portPlaceholder: '默认 {port}',
      urlHint: '可选；填写后优先于主机 / 端口（不会解析回填各字段）。',
      urlStored: '已保存的 URL：{url}',
      clearStoredUrl: '清除已保存的 URL',
      undoClearUrl: '撤销清除',
      urlWillClear: '保存后将清除已保存的 URL。',
      notesPlaceholder: '可选，仅保存在本机',
      passwordCreatePlaceholder: '密码',
      passwordKeepPlaceholder: '留空不修改',
      passwordStored: '已保存密码（不显示）；留空则保持不变。',
      clearStoredPassword: '清除已保存的密码',
      undoClearPassword: '撤销清除',
      passwordWillClear: '保存后将清除已保存的密码。',
      'ssl.disable': 'disable（关闭）',
      'ssl.prefer': 'prefer（优先）',
      'ssl.require': 'require（必须）',
      'ssl.verifyFull': 'verify-full（校验证书）',
      createTitle: '新建连接',
      editTitle: '编辑连接',
      cancel: '取消',
      save: '保存',
      saving: '保存中…',
      close: '关闭',
      'notice.saved': '已保存',
      'notice.deleted': '已删除',
      'notice.duplicated': '已复制',
      noticeDismiss: '关闭提示',
      edit: '编辑',
      duplicate: '复制',
      delete: '删除',
      detailTitle: '连接详情',
      openDetails: '查看连接详情：{name}',
      editNamed: '编辑连接：{name}',
      duplicateNamed: '复制连接：{name}',
      deleteNamed: '删除连接：{name}',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      passwordSet: '已设置（不显示）',
      passwordUnset: '未设置',
      yes: '是',
      no: '否',
      readOnlyOn: '只读',
      deleteTitle: '删除连接',
      deleteHint: '删除后不可恢复。请输入连接名称 “{name}” 以确认。',
      deleteInputLabel: '输入连接名称确认',
      deleteInputPlaceholder: '在此输入连接名称',
      deleteMismatch: '名称不一致',
      deleteConfirm: '确认删除',
      deleting: '删除中…',
      duplicateTitle: '复制连接',
      duplicateHint: '复制包含密码在内的全部字段。',
      duplicateNameLabel: '新连接名称',
      duplicateSubmit: '复制',
      duplicating: '复制中…',
      'err.nameRequired': '请填写连接名称。',
      'err.nameTooLong': '连接名称最多 80 个字符。',
      'err.type': '只支持 MySQL、Redis、MongoDB 三种类型。',
      'err.hostRequired': '主机与 URL 至少填写一项。',
      'err.portRange': '端口需为 1–65535 的整数。',
      'err.redisDatabase': 'Redis 库编号需为 0–15 的整数。',
    }

    const EN = {
      panel: 'Database connections',
      title: 'Database connections',
      subtitle: 'Manages saved MySQL, Redis, and MongoDB connection profiles only: it never connects to a database, tests connectivity, or runs SQL.',
      count: 'Connections: {count}',
      countFiltered: 'Matching: {count}',
      search: 'Search name, host, database',
      filterType: 'Filter by type',
      all: 'All',
      create: 'New connection',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      retry: 'Retry',
      loading: 'Loading connection profiles…',
      empty: 'No connection profiles yet',
      emptyHint: 'Create a MySQL, Redis, or MongoDB profile. Only fields are saved; no connection is opened.',
      noMatch: 'No matching connections',
      loadFailed: 'Could not load connection profiles',
      endpoint: 'Endpoint',
      name: 'Name',
      type: 'Type',
      host: 'Host',
      port: 'Port',
      username: 'Username',
      password: 'Password',
      database: 'Database',
      sslMode: 'SSL mode',
      url: 'Connection URL',
      notes: 'Notes',
      readOnly: 'Read-only',
      'db.mysql': 'Default database',
      'db.redis': 'Database index',
      'db.mongodb': 'Auth database',
      'dbPlaceholder.mysql': 'e.g. app',
      'dbPlaceholder.redis': '0',
      'dbPlaceholder.mongodb': 'e.g. admin',
      'dbHint.redis': 'Integer from 0–15; leave empty and it is not stored, so the server default applies (usually 0).',
      'userPlaceholder.mysql': 'root',
      'userPlaceholder.redis': 'default',
      'userPlaceholder.mongodb': 'Optional, e.g. admin',
      hostPlaceholder: 'e.g. 127.0.0.1',
      portPlaceholder: 'Default {port}',
      urlHint: 'Optional; when set it wins over host / port (fields are not back-filled from it).',
      urlStored: 'Saved URL: {url}',
      clearStoredUrl: 'Clear saved URL',
      undoClearUrl: 'Undo clear',
      urlWillClear: 'The saved URL will be removed when you save.',
      notesPlaceholder: 'Optional, stored locally only',
      passwordCreatePlaceholder: 'Password',
      passwordKeepPlaceholder: 'Leave blank to keep',
      passwordStored: 'A password is saved (hidden); leave blank to keep it.',
      clearStoredPassword: 'Clear saved password',
      undoClearPassword: 'Undo clear',
      passwordWillClear: 'The saved password will be removed when you save.',
      'ssl.disable': 'disable',
      'ssl.prefer': 'prefer',
      'ssl.require': 'require',
      'ssl.verifyFull': 'verify-full',
      createTitle: 'New connection',
      editTitle: 'Edit connection',
      cancel: 'Cancel',
      save: 'Save',
      saving: 'Saving…',
      close: 'Close',
      'notice.saved': 'Saved',
      'notice.deleted': 'Deleted',
      'notice.duplicated': 'Duplicated',
      noticeDismiss: 'Dismiss',
      edit: 'Edit',
      duplicate: 'Duplicate',
      delete: 'Delete',
      detailTitle: 'Connection details',
      openDetails: 'View connection details: {name}',
      editNamed: 'Edit connection: {name}',
      duplicateNamed: 'Duplicate connection: {name}',
      deleteNamed: 'Delete connection: {name}',
      createdAt: 'Created',
      updatedAt: 'Updated',
      passwordSet: 'Set (hidden)',
      passwordUnset: 'Not set',
      yes: 'Yes',
      no: 'No',
      readOnlyOn: 'Read-only',
      deleteTitle: 'Delete connection',
      deleteHint: 'This cannot be undone. Type the connection name “{name}” to confirm.',
      deleteInputLabel: 'Type the connection name to confirm',
      deleteInputPlaceholder: 'Connection name',
      deleteMismatch: 'Name does not match',
      deleteConfirm: 'Delete',
      deleting: 'Deleting…',
      duplicateTitle: 'Duplicate connection',
      duplicateHint: 'Copies every field, including the password.',
      duplicateNameLabel: 'New connection name',
      duplicateSubmit: 'Duplicate',
      duplicating: 'Duplicating…',
      'err.nameRequired': 'Enter a connection name.',
      'err.nameTooLong': 'Connection name is limited to 80 characters.',
      'err.type': 'Only MySQL, Redis, and MongoDB are supported.',
      'err.hostRequired': 'Enter a host or a URL.',
      'err.portRange': 'Port must be an integer from 1–65535.',
      'err.redisDatabase': 'Redis database index must be an integer from 0–15.',
    }

    /**
     * 组件内样式：随面板卸载一起移除，不向文档追加节点。
     * 颜色只用 --dsw-* 主题变量（括号里是兜底色）；类名一律 dbc- 前缀；无全局元素选择器。
     */
    const CSS = `
.dbc-root {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 14px;
  height: 100%;
  min-height: 0;
  padding: 20px 24px 32px;
  overflow: auto;
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-bg-base, #ffffff);
  font-size: 13px;
  line-height: 1.5;
}
.dbc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dbc-heading { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dbc-title { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: 0.01em; }
.dbc-subtitle { margin: 0; max-width: 760px; font-size: 12px; color: var(--dsw-alias-label-secondary, #57606a); }
.dbc-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dbc-input, .dbc-select, .dbc-textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 7px 10px;
  border: 1px solid var(--dsw-alias-border-l1, #d9dee5);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, #ffffff);
  color: inherit;
  font: inherit;
}
.dbc-textarea { resize: vertical; min-height: 68px; }
.dbc-search { flex: 1 1 240px; min-width: 160px; width: auto; }
.dbc-select--filter { width: auto; min-width: 132px; }
.dbc-input:focus-visible, .dbc-select:focus-visible, .dbc-textarea:focus-visible,
.dbc-button:focus-visible, .dbc-row:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #1f2328);
  outline-offset: 1px;
}
.dbc-input--invalid { border-color: var(--dsw-alias-state-error-primary, #d92d20); }
.dbc-select--invalid { border-color: var(--dsw-alias-state-error-primary, #d92d20); }
.dbc-button {
  padding: 6px 12px;
  border: 1px solid var(--dsw-alias-border-l1, #d9dee5);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #1f2328);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.dbc-button:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2, #b8c0cc); }
.dbc-button:disabled { color: var(--dsw-alias-state-idle-primary, #8b949e); cursor: not-allowed; }
.dbc-button--primary {
  border-color: transparent;
  background: var(--dsw-alias-brand-primary, #1f2328);
  color: var(--dsw-alias-bg-base, #ffffff);
}
.dbc-button--danger {
  border-color: var(--dsw-alias-state-error-primary, #d92d20);
  background: transparent;
  color: var(--dsw-alias-state-error-primary, #d92d20);
}
.dbc-button--inline { padding: 2px 8px; font-size: 12px; }
.dbc-count { margin-left: auto; color: var(--dsw-alias-label-secondary, #57606a); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dbc-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px solid var(--dsw-alias-state-error-primary, #d92d20);
  border-radius: 8px;
  color: var(--dsw-alias-state-error-primary, #d92d20);
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  font-size: 12px;
}
.dbc-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border: 1px solid var(--dsw-alias-state-success-primary, #067647);
  border-radius: 8px;
  color: var(--dsw-alias-state-success-primary, #067647);
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  font-size: 12px;
}
.dbc-notice-close {
  padding: 0 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.dbc-list { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
.dbc-row {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) minmax(0, 1.1fr) minmax(0, 1fr) minmax(0, 0.9fr);
  gap: 4px 16px;
  align-items: center;
  width: 100%;
  padding: 11px 14px;
  border: 1px solid var(--dsw-alias-border-l1, #d9dee5);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dbc-row:hover { border-color: var(--dsw-alias-border-l2, #b8c0cc); background: var(--dsw-alias-bg-layer-2, #f3f5f8); }
.dbc-row-main { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dbc-row-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.dbc-row-field { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbc-row-label { font-size: 10px; letter-spacing: 0.04em; color: var(--dsw-alias-label-secondary, #57606a); }
.dbc-row-value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-variant-numeric: tabular-nums; }
.dbc-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l2, #b8c0cc);
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary, #57606a);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}
.dbc-badge--mysql { border-color: var(--dsw-alias-brand-primary, #1f2328); color: var(--dsw-alias-label-primary, #1f2328); }
.dbc-badge--redis { border-color: var(--dsw-alias-state-warn-primary, #b54708); color: var(--dsw-alias-state-warn-primary, #b54708); }
.dbc-badge--mongodb { border-color: var(--dsw-alias-state-success-primary, #067647); color: var(--dsw-alias-state-success-primary, #067647); }
.dbc-badge--readonly { border-color: var(--dsw-alias-state-warn-primary, #b54708); color: var(--dsw-alias-state-warn-primary, #b54708); }
.dbc-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 40px 20px;
  border: 1px dashed var(--dsw-alias-border-l1, #d9dee5);
  border-radius: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
  text-align: center;
}
.dbc-state-title { margin: 0; color: var(--dsw-alias-label-primary, #1f2328); font-size: 14px; font-weight: 600; }
.dbc-hint { margin: 0; font-size: 11px; color: var(--dsw-alias-label-secondary, #57606a); }
.dbc-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 48px 16px 24px;
  overflow: auto;
  background: var(--dsw-alias-bg-overlay, #e9ecf2);
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay, #e9ecf2) 72%, transparent);
}
.dbc-dialog {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(480px, 100%);
  padding: 18px 20px;
  border: 1px solid var(--dsw-alias-border-l1, #d9dee5);
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #1f2328);
  font-size: 13px;
}
.dbc-dialog--wide { width: min(640px, 100%); }
.dbc-dialog-title { margin: 0; font-size: 16px; font-weight: 600; }
.dbc-dialog-sub { margin: 0; font-size: 12px; color: var(--dsw-alias-label-secondary, #57606a); }
.dbc-dialog-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dbc-form { display: flex; flex-direction: column; gap: 14px; }
.dbc-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.dbc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dbc-field--wide { grid-column: 1 / -1; }
.dbc-label { font-size: 12px; color: var(--dsw-alias-label-secondary, #57606a); }
.dbc-required { margin-left: 2px; color: var(--dsw-alias-state-error-primary, #d92d20); }
.dbc-check { display: flex; align-items: center; gap: 8px; min-height: 32px; cursor: pointer; }
.dbc-checkbox { width: 15px; height: 15px; margin: 0; accent-color: var(--dsw-alias-brand-primary, #1f2328); }
.dbc-field-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dbc-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dbc-actions--split { justify-content: space-between; }
.dbc-details { display: grid; grid-template-columns: minmax(88px, 132px) minmax(0, 1fr); gap: 8px 14px; margin: 0; }
.dbc-detail-key { color: var(--dsw-alias-label-secondary, #57606a); font-size: 12px; }
.dbc-detail-value { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.dbc-notes { white-space: pre-wrap; }
.dbc-error-text { margin: 0; font-size: 12px; color: var(--dsw-alias-state-error-primary, #d92d20); }
@media (max-width: 719px) {
  .dbc-root { padding: 16px 16px 24px; }
  .dbc-row { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .dbc-count { margin-left: 0; width: 100%; }
  .dbc-form-grid { grid-template-columns: minmax(0, 1fr); }
  .dbc-field--wide { grid-column: auto; }
  .dbc-mask { padding: 16px; }
  .dbc-details { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .dbc-detail-key { margin-top: 8px; }
}
`

    /* ------------------------------------------------------------------ */
    /* 纯函数工具                                                          */
    /* ------------------------------------------------------------------ */

    /** 取错误文案；非 Error 也能显示。 */
    function messageOf(error) {
      if (error && typeof error.message === 'string' && error.message !== '') return error.message
      return String(error)
    }

    /** 把 URL 里的 userinfo 换成 ***:***，再展示。Host 已脱敏时这里是幂等的。 */
    function maskUrl(url) {
      if (typeof url !== 'string' || url === '') return ''
      return url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/, '$1***:***@')
    }

    /** 取 URL 的小写 scheme（含 `://`）；取不到返回空串。 */
    function urlSchemeOf(url) {
      if (typeof url !== 'string') return ''
      const match = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/.exec(url)
      return match === null ? '' : match[1].toLowerCase()
    }

    /** 已保存的 URL 是否仍适配新类型；无法识别的 scheme 一律视为不匹配。 */
    function urlSchemeAllowed(type, url) {
      const allowed = URL_SCHEMES[type]
      const scheme = urlSchemeOf(url)
      if (!allowed || scheme === '') return false
      return allowed.indexOf(scheme) >= 0
    }

    /** 列表里的「地址」：有 url 用脱敏 url，否则 host:port。 */
    function endpointOf(item) {
      if (item && typeof item.url === 'string' && item.url !== '') return maskUrl(item.url)
      const host = item && typeof item.host === 'string' ? item.host : ''
      if (host === '') return ''
      const port = item.effectivePort != null ? item.effectivePort : (item.port != null ? item.port : DEFAULT_PORT[item.type])
      return port != null && port !== '' ? host + ':' + port : host
    }

    /** 数据库字段的文案随类型变化。 */
    function databaseLabel(t, type) {
      if (type === 'mysql') return t('db.mysql')
      if (type === 'mongodb') return t('db.mongodb')
      if (type === 'redis') return t('db.redis')
      // 未知类型（理论上不会出现）回退到通用文案，避免渲染出空字符串。
      return t('database')
    }

    /** 数据库字段的占位随类型变化。 */
    function databasePlaceholder(t, type) {
      if (type === 'mysql') return t('dbPlaceholder.mysql')
      if (type === 'mongodb') return t('dbPlaceholder.mongodb')
      return t('dbPlaceholder.redis')
    }

    /** 用户名字段的占位随类型变化（MySQL 预填 root、Redis 预填 default 只是提示，不写进 state）。 */
    function usernamePlaceholder(t, type) {
      if (type === 'mysql') return t('userPlaceholder.mysql')
      if (type === 'mongodb') return t('userPlaceholder.mongodb')
      return t('userPlaceholder.redis')
    }

    /** SSL 模式枚举的中英文显示。 */
    function sslModeLabel(t, mode) {
      if (mode === 'disable') return t('ssl.disable')
      if (mode === 'require') return t('ssl.require')
      if (mode === 'verify-full') return t('ssl.verifyFull')
      return t('ssl.prefer')
    }

    /** ISO 时间按浏览器语言本地化；拿不到就原样显示。 */
    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      try {
        return date.toLocaleString()
      } catch {
        return value
      }
    }

    /** {placeholder} 词条替换：只替换全部同名占位。 */
    function fill(template, name, value) {
      return template.split('{' + name + '}').join(String(value))
    }

    /* ------------------------------------------------------------------ */
    /* HTTP                                                               */
    /* ------------------------------------------------------------------ */

    /**
     * 同源请求：浏览器自动带会话 cookie；非 2xx 或 ok !== true 时抛出
     * 带 code / field 的 Error，调用方据此高亮字段。
     */
    async function request(path, init) {
      const options = { credentials: 'same-origin', cache: 'no-store' }
      if (init) Object.assign(options, init)
      const response = await fetch(API + path, options)
      const text = await response.text()
      let body = {}
      if (text !== '') {
        try {
          body = JSON.parse(text)
        } catch {
          // 非 JSON（例如网关错误页）当空体处理，走状态码分支，别把面板炸掉。
          body = {}
        }
      }
      if (!response.ok || !body || body.ok !== true) {
        const error = body && body.error && typeof body.error === 'object' ? body.error : {}
        const message = typeof error.message === 'string' && error.message !== ''
          ? error.message
          : `${response.status} ${response.statusText}`
        const failure = new Error(message)
        failure.code = error.code
        failure.field = error.field
        throw failure
      }
      return body
    }

    /** 写操作统一入口。 */
    function runAction(payload) {
      return request('/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    }

    /* ------------------------------------------------------------------ */
    /* 侧栏图标                                                            */
    /* ------------------------------------------------------------------ */

    /** 数据库圆柱 + 一条连接线；ownerProps 是 { size, active }，颜色交给 currentColor。 */
    function PanelIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 20
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2.1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        opacity: props.active === true ? 1 : 0.72,
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('ellipse', { cx: 14, cy: 9.5, rx: 8.5, ry: 3.5 }),
        h('path', { d: 'M5.5 9.5v15c0 1.93 3.81 3.5 8.5 3.5s8.5-1.57 8.5-3.5v-15' }),
        h('path', { d: 'M5.5 17c0 1.93 3.81 3.5 8.5 3.5s8.5-1.57 8.5-3.5' }),
        h('path', { d: 'M23.5 19.5h4' }),
        h('circle', { cx: 31, cy: 19.5, r: 2 }),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 弹层骨架                                                            */
    /* ------------------------------------------------------------------ */

    /**
     * 弹层：Esc 关闭、点遮罩关闭、打开时聚焦第一个控件、关闭后焦点回到触发元素。
     * 优先用宿主标准 prop `useDocumentPortal()` 返回的 Portal（渲染到独立层，
     * 不会被面板祖先的 overflow/transform 裁剪，也不用碰文档根节点）；
     * 宿主没提供时就地渲染 fixed 遮罩。
     */
    function Modal(props) {
      const box = React.useRef(null)
      // 只在挂载/卸载时处理焦点；不依赖 onClose（每次渲染都是新函数）。
      React.useEffect(() => {
        const previous = document.activeElement
        const node = box.current
        if (node) {
          const selector = typeof props.focusSelector === 'string' && props.focusSelector !== ''
            ? props.focusSelector
            : 'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])'
          const focusable = node.querySelector(selector) || node.querySelector('button:not([disabled])')
          if (focusable && typeof focusable.focus === 'function') focusable.focus()
        }
        return () => {
          const target = props.returnTo && typeof props.returnTo.focus === 'function' && props.returnTo.isConnected !== false
            ? props.returnTo
            : previous
          if (target && typeof target.focus === 'function') target.focus()
        }
      }, [])

      const onKeyDown = (event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          if (props.blocked !== true) props.onClose()
        }
      }
      const onMouseDown = (event) => {
        if (event.target === event.currentTarget && props.blocked !== true) props.onClose()
      }

      const className = props.wide === true ? 'dbc-dialog dbc-dialog--wide' : 'dbc-dialog'
      const dialog = h('div', {
        className,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': props.label,
        ref: box,
      }, props.children)

      const Portal = props.Portal
      if (Portal) {
        // React 事件会沿组件树冒泡穿过 Portal，Esc 在 Portal 外层接住即可。
        return h(Portal, { onKeyDown }, h('div', { className: 'dbc-mask', onMouseDown }, dialog))
      }
      return h('div', { className: 'dbc-mask', onMouseDown, onKeyDown }, dialog)
    }

    /* ------------------------------------------------------------------ */
    /* 数据                                                                */
    /* ------------------------------------------------------------------ */

    /** 挂载时读一次 /state；提供手动刷新与「用写操作返回的 connections 覆盖」。 */
    function useConnections() {
      const [view, setView] = React.useState({
        phase: 'loading',
        connections: [],
        types: [],
        error: '',
      })
      const [busy, setBusy] = React.useState(false)
      const alive = React.useRef(false)

      const load = React.useCallback(async () => {
        setBusy(true)
        try {
          const body = await request('/state')
          if (!alive.current) return
          setView({
            phase: 'ready',
            connections: Array.isArray(body.connections) ? body.connections : [],
            types: Array.isArray(body.types) ? body.types : [],
            error: '',
          })
        } catch (error) {
          if (!alive.current) return
          setView(previous => ({ ...previous, phase: 'failed', error: messageOf(error) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [])

      React.useEffect(() => {
        alive.current = true
        void load()
        return () => {
          alive.current = false
        }
      }, [load])

      /** 写操作成功后直接用返回的 connections 刷新列表。 */
      const applyConnections = React.useCallback((connections) => {
        if (!Array.isArray(connections)) return
        setView(previous => ({ ...previous, phase: 'ready', connections, error: '' }))
      }, [])

      return { view, busy, load, applyConnections }
    }

    /* ------------------------------------------------------------------ */
    /* 列表行                                                              */
    /* ------------------------------------------------------------------ */

    function RowButton(props) {
      const { t, item } = props
      const database = typeof item.database === 'string' && item.database !== '' ? item.database : '—'
      const type = TYPES.indexOf(item.type) >= 0 ? item.type : 'unknown'
      return h('button', {
        type: 'button',
        className: 'dbc-row',
        'aria-label': fill(t('openDetails'), 'name', item.name),
        onClick: (event) => props.onOpen(item, event.currentTarget),
      },
        h('span', { className: 'dbc-row-main' },
          h('span', { className: 'dbc-badge dbc-badge--' + type }, TYPE_LABEL[item.type] || item.type),
          h('span', { className: 'dbc-row-name' }, item.name),
          item.readOnly === true ? h('span', { className: 'dbc-badge dbc-badge--readonly' }, t('readOnlyOn')) : null,
        ),
        h('span', { className: 'dbc-row-field' },
          h('span', { className: 'dbc-row-label' }, t('endpoint')),
          h('span', { className: 'dbc-row-value' }, endpointOf(item) || '—'),
        ),
        h('span', { className: 'dbc-row-field' },
          h('span', { className: 'dbc-row-label' }, databaseLabel(t, item.type)),
          h('span', { className: 'dbc-row-value' }, database),
        ),
        h('span', { className: 'dbc-row-field' },
          h('span', { className: 'dbc-row-label' }, t('updatedAt')),
          h('span', { className: 'dbc-row-value' }, formatTime(item.updatedAt)),
        ),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 详情弹层                                                            */
    /* ------------------------------------------------------------------ */

    function DetailDialog(props) {
      const t = props.t
      const item = props.item
      const port = item.effectivePort != null ? item.effectivePort : item.port
      const maskedUrl = item.url ? maskUrl(item.url) : ''

      const rows = [
        h('dt', { className: 'dbc-detail-key', key: 'name-k' }, t('name')),
        h('dd', { className: 'dbc-detail-value', key: 'name-v' }, item.name || '—'),
        h('dt', { className: 'dbc-detail-key', key: 'type-k' }, t('type')),
        h('dd', { className: 'dbc-detail-value', key: 'type-v' }, TYPE_LABEL[item.type] || item.type),
        h('dt', { className: 'dbc-detail-key', key: 'host-k' }, t('host')),
        h('dd', { className: 'dbc-detail-value', key: 'host-v' }, item.host || '—'),
        h('dt', { className: 'dbc-detail-key', key: 'port-k' }, t('port')),
        h('dd', { className: 'dbc-detail-value', key: 'port-v' }, port != null ? String(port) : '—'),
        h('dt', { className: 'dbc-detail-key', key: 'user-k' }, t('username')),
        h('dd', { className: 'dbc-detail-value', key: 'user-v' }, item.username || '—'),
        h('dt', { className: 'dbc-detail-key', key: 'pass-k' }, t('password')),
        h('dd', { className: 'dbc-detail-value', key: 'pass-v' }, item.hasPassword === true ? t('passwordSet') : t('passwordUnset')),
        h('dt', { className: 'dbc-detail-key', key: 'db-k' }, databaseLabel(t, item.type)),
        h('dd', { className: 'dbc-detail-value', key: 'db-v' }, item.database || '—'),
        h('dt', { className: 'dbc-detail-key', key: 'ssl-k' }, t('sslMode')),
        h('dd', { className: 'dbc-detail-value', key: 'ssl-v' }, sslModeLabel(t, item.sslMode)),
      ]
      if (maskedUrl !== '') {
        rows.push(h('dt', { className: 'dbc-detail-key', key: 'url-k' }, t('url')))
        rows.push(h('dd', { className: 'dbc-detail-value', key: 'url-v' }, maskedUrl))
      }
      if (typeof item.notes === 'string' && item.notes !== '') {
        rows.push(h('dt', { className: 'dbc-detail-key', key: 'notes-k' }, t('notes')))
        rows.push(h('dd', { className: 'dbc-detail-value dbc-notes', key: 'notes-v' }, item.notes))
      }
      rows.push(h('dt', { className: 'dbc-detail-key', key: 'ro-k' }, t('readOnly')))
      rows.push(h('dd', { className: 'dbc-detail-value', key: 'ro-v' }, item.readOnly === true ? t('yes') : t('no')))
      rows.push(h('dt', { className: 'dbc-detail-key', key: 'created-k' }, t('createdAt')))
      rows.push(h('dd', { className: 'dbc-detail-value', key: 'created-v' }, formatTime(item.createdAt)))
      rows.push(h('dt', { className: 'dbc-detail-key', key: 'updated-k' }, t('updatedAt')))
      rows.push(h('dd', { className: 'dbc-detail-value', key: 'updated-v' }, formatTime(item.updatedAt)))

      return h(Modal, {
        Portal: props.Portal,
        returnTo: props.returnTo,
        label: t('detailTitle'),
        focusSelector: '.dbc-dialog-close',
        onClose: props.onClose,
      },
        h('h2', { className: 'dbc-dialog-title' }, t('detailTitle')),
        h('dl', { className: 'dbc-details' }, rows),
        h('div', { className: 'dbc-actions dbc-actions--split' },
          h('button', {
            type: 'button',
            className: 'dbc-button dbc-button--danger',
            'aria-label': fill(t('deleteNamed'), 'name', item.name),
            onClick: () => props.onDelete(item),
          }, t('delete')),
          h('div', { className: 'dbc-dialog-actions' },
            h('button', {
              type: 'button',
              className: 'dbc-button',
              'aria-label': fill(t('editNamed'), 'name', item.name),
              onClick: () => props.onEdit(item),
            }, t('edit')),
            h('button', {
              type: 'button',
              className: 'dbc-button',
              'aria-label': fill(t('duplicateNamed'), 'name', item.name),
              onClick: () => props.onDuplicate(item),
            }, t('duplicate')),
            h('button', {
              type: 'button',
              className: 'dbc-button dbc-dialog-close',
              'aria-label': t('close'),
              onClick: props.onClose,
            }, t('close')),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 新建 / 编辑表单                                                     */
    /* ------------------------------------------------------------------ */

    /** 把表单值整理成提交用的规范形态（trim、布尔归位）。 */
    function normalizeForm(form) {
      return {
        name: form.name.trim(),
        type: form.type,
        host: form.host.trim(),
        port: form.port.trim(),
        username: form.username.trim(),
        password: form.password,
        database: form.database.trim(),
        sslMode: form.sslMode,
        url: form.url.trim(),
        notes: form.notes.trim(),
        readOnly: form.readOnly === true,
      }
    }

    /** 前端轻校验：服务端还会再校验一次。 */
    function validateForm(t, form, options) {
      const value = normalizeForm(form)
      if (value.name === '') return { field: 'name', message: t('err.nameRequired') }
      if (value.name.length > 80) return { field: 'name', message: t('err.nameTooLong') }
      if (TYPES.indexOf(value.type) < 0) return { field: 'type', message: t('err.type') }
      const hasStoredUrl = options.hasStoredUrl === true
      if (!hasStoredUrl && value.host === '' && value.url === '') {
        return { field: 'host', message: t('err.hostRequired') }
      }
      if (value.port !== '') {
        if (!/^\d+$/.test(value.port) || Number(value.port) < 1 || Number(value.port) > 65535) {
          return { field: 'port', message: t('err.portRange') }
        }
      }
      if (value.type === 'redis' && value.database !== '') {
        // 与 Host 一致：库编号是 0–15 的规范十进制写法（不接受 00、09 这类）。
        if (!/^(0|[1-9][0-9]?)$/.test(value.database) || Number(value.database) > 15) {
          return { field: 'database', message: t('err.redisDatabase') }
        }
      }
      return null
    }

    /** create 的 profile：只带用户填过的字段，空字符串一律省略。 */
    function buildProfile(value) {
      const profile = { name: value.name, type: value.type, sslMode: value.sslMode, readOnly: value.readOnly }
      if (value.host !== '') profile.host = value.host
      if (value.port !== '') profile.port = Number(value.port)
      if (value.username !== '') profile.username = value.username
      if (value.password !== '') profile.password = value.password
      if (value.database !== '') profile.database = value.database
      if (value.url !== '') profile.url = value.url
      if (value.notes !== '') profile.notes = value.notes
      return profile
    }

    /**
     * update 的 patch：只发改动过的字段。
     * 密码 / URL 留空默认表示「不改」；显式点了「清除」时发空串（Host 用空串表达清除）。
     */
    function buildPatch(initial, value, options) {
      const patch = {}
      if (value.name !== initial.name) patch.name = value.name
      if (value.type !== initial.type) patch.type = value.type
      if (value.host !== initial.host) patch.host = value.host
      // 端口清空时视为「不改」：服务端没有明确的清空语义，避免误报 INVALID_INPUT。
      if (value.port !== initial.port && value.port !== '') patch.port = Number(value.port)
      if (value.username !== initial.username) patch.username = value.username
      if (value.database !== initial.database) patch.database = value.database
      if (value.sslMode !== initial.sslMode) patch.sslMode = value.sslMode
      // 编辑时 URL 不回显（可能含脱敏后的 ***:***）；输入新 URL 就覆盖，否则按「清除」标记处理。
      if (value.url !== '') patch.url = value.url
      else if (options.clearUrl === true) patch.url = ''
      if (value.notes !== initial.notes) patch.notes = value.notes
      if (value.readOnly !== initial.readOnly) patch.readOnly = value.readOnly
      if (value.password !== '') patch.password = value.password
      else if (options.clearPassword === true) patch.password = ''
      return patch
    }

    function FormDialog(props) {
      const t = props.t
      const editing = props.mode === 'edit'
      const source = editing ? props.item : null
      const hasStoredUrl = editing && source && typeof source.url === 'string' && source.url !== ''
      const initialType = editing && source && TYPES.indexOf(source.type) >= 0 ? source.type : 'mysql'

      const makeInitial = () => ({
        name: editing && source ? String(source.name || '') : '',
        type: initialType,
        host: editing && source && typeof source.host === 'string' ? source.host : '',
        // 端口默认填类型默认值；用户手改过（或编辑已有端口）后不再随类型切换覆盖。
        port: editing && source && source.port != null ? String(source.port) : String(DEFAULT_PORT[initialType]),
        username: editing && source && typeof source.username === 'string' ? source.username : '',
        password: '',
        database: editing && source && source.database != null ? String(source.database) : '',
        sslMode: editing && source && SSL_MODES.indexOf(source.sslMode) >= 0 ? source.sslMode : 'prefer',
        url: '',
        notes: editing && source && typeof source.notes === 'string' ? source.notes : '',
        readOnly: editing && source ? source.readOnly === true : false,
      })

      const [initial] = React.useState(makeInitial)
      const [form, setForm] = React.useState(initial)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState({ message: '', field: '' })
      // 显式清除已保存的 URL / 密码：留空默认表示「不改」，只有用户点过清除才发空串。
      const [clearUrl, setClearUrl] = React.useState(false)
      // clearUrl 是否由「切换类型导致 scheme 失配」自动置上的；切回兼容类型时用它自动撤销。
      const [clearUrlAuto, setClearUrlAuto] = React.useState(false)
      const [clearPassword, setClearPassword] = React.useState(false)
      const locked = React.useRef(false)

      const update = (key, value) => {
        setForm(previous => ({ ...previous, [key]: value }))
      }

      const changeType = (event) => {
        const nextType = event.target.value
        // 旧 URL 的 scheme 不再适配新类型时，自动标记清除：否则用户会拿到一个指向空输入框的 url 错误。
        // 已填写新 URL 时不需要标记（新值本身就会覆盖旧 URL）。
        if (hasStoredUrl && form.url.trim() === '' && urlSchemeAllowed(nextType, source.url) !== true) {
          if (clearUrl !== true) {
            setClearUrl(true)
            setClearUrlAuto(true)
          }
        } else if (clearUrl === true && clearUrlAuto === true) {
          // 又切回兼容类型：撤销这次自动清除，避免顺手把保存的 URL 删掉。
          setClearUrl(false)
          setClearUrlAuto(false)
        }
        setForm(previous => {
          const next = { ...previous, type: nextType }
          // 端口为空、或仍是旧类型的默认端口时，跟着类型换默认端口；用户手改过的不覆盖。
          const port = previous.port.trim()
          if (port === '' || Number(port) === DEFAULT_PORT[previous.type]) {
            next.port = String(DEFAULT_PORT[nextType])
          }
          return next
        })
      }

      const fieldId = (key) => 'dbc-field-' + key
      const invalid = (key) => failure.field === key
      const inputProps = (key) => ({
        id: fieldId(key),
        className: invalid(key) ? 'dbc-input dbc-input--invalid' : 'dbc-input',
        value: form[key],
        onChange: (event) => update(key, event.target.value),
        'aria-invalid': invalid(key) ? 'true' : undefined,
        'aria-describedby': failure.message !== '' ? 'dbc-form-error' : undefined,
      })

      const toggleClearUrl = () => {
        setClearUrl(value => value !== true)
        setClearUrlAuto(false)
      }
      const toggleClearPassword = () => setClearPassword(value => value !== true)

      const submit = async (event) => {
        event.preventDefault()
        if (locked.current) return
        // clearUrl 生效时视作没有已保存 URL，这样主机 / URL 至少一个的校验不会漏掉。
        const invalidField = validateForm(t, form, { hasStoredUrl: hasStoredUrl && clearUrl !== true })
        if (invalidField) {
          setFailure({ message: invalidField.message, field: invalidField.field })
          return
        }
        const value = normalizeForm(form)
        const payload = editing
          ? { action: 'update', id: source.id, patch: buildPatch(normalizeForm(initial), value, { clearUrl, clearPassword }) }
          : { action: 'create', profile: buildProfile(value) }
        if (editing && Object.keys(payload.patch).length === 0) {
          // 什么都没改：不必发请求。
          props.onClose()
          return
        }
        locked.current = true
        setBusy(true)
        setFailure({ message: '', field: '' })
        try {
          const body = await runAction(payload)
          props.onSaved(body.connections, 'saved')
        } catch (error) {
          setFailure({ message: messageOf(error), field: typeof error.field === 'string' ? error.field : '' })
          locked.current = false
          setBusy(false)
        }
      }

      const title = editing ? t('editTitle') : t('createTitle')

      return h(Modal, {
        Portal: props.Portal,
        returnTo: props.returnTo,
        label: title,
        wide: true,
        blocked: busy,
        onClose: props.onClose,
      },
        h('h2', { className: 'dbc-dialog-title' }, title),
        h('form', { className: 'dbc-form', onSubmit: submit, noValidate: true },
          h('div', { className: 'dbc-form-grid' },
            h('div', { className: 'dbc-field dbc-field--wide' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('name') }, t('name'), h('span', { className: 'dbc-required' }, '*')),
              h('input', {
                ...inputProps('name'),
                type: 'text',
                maxLength: 80,
                autoComplete: 'off',
                placeholder: t('name'),
              }),
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('type') }, t('type')),
              h('select', {
                id: fieldId('type'),
                className: invalid('type') ? 'dbc-select dbc-select--invalid' : 'dbc-select',
                value: form.type,
                onChange: changeType,
                'aria-invalid': invalid('type') ? 'true' : undefined,
              }, TYPES.map(type => h('option', { key: type, value: type }, TYPE_LABEL[type]))),
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('sslMode') }, t('sslMode')),
              h('select', {
                id: fieldId('sslMode'),
                className: invalid('sslMode') ? 'dbc-select dbc-select--invalid' : 'dbc-select',
                value: form.sslMode,
                onChange: (event) => update('sslMode', event.target.value),
              }, SSL_MODES.map(mode => h('option', { key: mode, value: mode }, sslModeLabel(t, mode)))),
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('host') }, t('host')),
              h('input', {
                ...inputProps('host'),
                type: 'text',
                maxLength: 255,
                autoComplete: 'off',
                spellCheck: false,
                placeholder: t('hostPlaceholder'),
              }),
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('port') }, t('port')),
              h('input', {
                ...inputProps('port'),
                type: 'text',
                inputMode: 'numeric',
                maxLength: 5,
                autoComplete: 'off',
                placeholder: fill(t('portPlaceholder'), 'port', DEFAULT_PORT[form.type]),
                onChange: (event) => {
                  update('port', event.target.value)
                },
              }),
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('username') }, t('username')),
              h('input', {
                ...inputProps('username'),
                type: 'text',
                maxLength: 128,
                autoComplete: 'off',
                spellCheck: false,
                placeholder: usernamePlaceholder(t, form.type),
              }),
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('password') }, t('password')),
              h('input', {
                ...inputProps('password'),
                type: 'password',
                maxLength: 4096,
                autoComplete: 'new-password',
                placeholder: editing ? t('passwordKeepPlaceholder') : t('passwordCreatePlaceholder'),
                onChange: (event) => {
                  const next = event.target.value
                  update('password', next)
                  // 输入新密码即取消「清除」标记。
                  if (next !== '') setClearPassword(false)
                },
              }),
              // 只在密码留空时提供「清除已保存密码」：一旦输入新密码，清除已无意义。
              editing && source.hasPassword === true && form.password === ''
                ? h('div', { className: 'dbc-field-actions' },
                  h('p', { className: 'dbc-hint' }, clearPassword ? t('passwordWillClear') : t('passwordStored')),
                  h('button', {
                    type: 'button',
                    className: 'dbc-button dbc-button--inline',
                    disabled: busy,
                    'aria-label': clearPassword ? t('undoClearPassword') : t('clearStoredPassword'),
                    onClick: toggleClearPassword,
                  }, clearPassword ? t('undoClearPassword') : t('clearStoredPassword')),
                )
                : null,
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('database') }, databaseLabel(t, form.type)),
              h('input', {
                ...inputProps('database'),
                type: 'text',
                inputMode: form.type === 'redis' ? 'numeric' : 'text',
                maxLength: 128,
                autoComplete: 'off',
                spellCheck: false,
                placeholder: databasePlaceholder(t, form.type),
              }),
              form.type === 'redis' ? h('p', { className: 'dbc-hint' }, t('dbHint.redis')) : null,
            ),
            h('div', { className: 'dbc-field' },
              h('label', { className: 'dbc-check', htmlFor: fieldId('readOnly') },
                h('input', {
                  id: fieldId('readOnly'),
                  type: 'checkbox',
                  className: 'dbc-checkbox',
                  checked: form.readOnly,
                  onChange: (event) => update('readOnly', event.target.checked),
                }),
                h('span', null, t('readOnly')),
              ),
            ),
            h('div', { className: 'dbc-field dbc-field--wide' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('url') }, t('url')),
              h('input', {
                ...inputProps('url'),
                type: 'text',
                maxLength: 2048,
                autoComplete: 'off',
                spellCheck: false,
                placeholder: URL_PLACEHOLDER[form.type] || '',
                onChange: (event) => {
                  const next = event.target.value
                  update('url', next)
                  // 输入新 URL 即取消「清除」标记（新值会覆盖已保存的 URL）。
                  if (next.trim() !== '') {
                    setClearUrl(false)
                    setClearUrlAuto(false)
                  }
                },
              }),
              h('p', { className: 'dbc-hint' }, t('urlHint')),
              // 只在 URL 留空时提供「清除已保存 URL」：输入新 URL 会直接覆盖旧值。
              editing && hasStoredUrl && form.url.trim() === ''
                ? h('div', { className: 'dbc-field-actions' },
                  h('p', { className: 'dbc-hint' }, clearUrl ? t('urlWillClear') : fill(t('urlStored'), 'url', maskUrl(source.url))),
                  h('button', {
                    type: 'button',
                    className: 'dbc-button dbc-button--inline',
                    disabled: busy,
                    'aria-label': clearUrl ? t('undoClearUrl') : t('clearStoredUrl'),
                    onClick: toggleClearUrl,
                  }, clearUrl ? t('undoClearUrl') : t('clearStoredUrl')),
                )
                : null,
            ),
            h('div', { className: 'dbc-field dbc-field--wide' },
              h('label', { className: 'dbc-label', htmlFor: fieldId('notes') }, t('notes')),
              h('textarea', {
                ...inputProps('notes'),
                className: 'dbc-textarea' + (invalid('notes') ? ' dbc-input--invalid' : ''),
                rows: 3,
                maxLength: 2000,
                placeholder: t('notesPlaceholder'),
              }),
            ),
          ),
          failure.message !== '' ? h('p', { id: 'dbc-form-error', className: 'dbc-error-text', role: 'alert' }, failure.message) : null,
          h('div', { className: 'dbc-actions' },
            h('button', {
              type: 'button',
              className: 'dbc-button',
              disabled: busy,
              'aria-label': t('cancel'),
              onClick: props.onClose,
            }, t('cancel')),
            h('button', {
              type: 'submit',
              className: 'dbc-button dbc-button--primary',
              disabled: busy,
              'aria-label': t('save'),
            }, busy ? t('saving') : t('save')),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 删除 / 复制弹层                                                     */
    /* ------------------------------------------------------------------ */

    function DeleteDialog(props) {
      const t = props.t
      const item = props.item
      const [typed, setTyped] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState({ message: '', field: '' })
      const locked = React.useRef(false)
      const matched = typed === item.name
      const confirmInvalid = failure.field === 'confirmName'
      const mismatch = typed !== '' && !matched
      const invalidInput = mismatch || confirmInvalid

      const submit = async (event) => {
        event.preventDefault()
        if (!matched || locked.current) return
        locked.current = true
        setBusy(true)
        setFailure({ message: '', field: '' })
        try {
          const body = await runAction({ action: 'delete', id: item.id, confirmName: typed })
          props.onSaved(body.connections, 'deleted')
        } catch (error) {
          setFailure({ message: messageOf(error), field: typeof error.field === 'string' ? error.field : '' })
          locked.current = false
          setBusy(false)
        }
      }

      return h(Modal, {
        Portal: props.Portal,
        returnTo: props.returnTo,
        label: t('deleteTitle'),
        blocked: busy,
        onClose: props.onClose,
      },
        h('h2', { className: 'dbc-dialog-title' }, t('deleteTitle')),
        h('p', { className: 'dbc-dialog-sub' }, fill(t('deleteHint'), 'name', item.name)),
        h('form', { className: 'dbc-form', onSubmit: submit, noValidate: true },
          h('div', { className: 'dbc-field' },
            h('label', { className: 'dbc-label', htmlFor: 'dbc-delete-confirm' }, t('deleteInputLabel')),
            h('input', {
              id: 'dbc-delete-confirm',
              className: invalidInput ? 'dbc-input dbc-input--invalid' : 'dbc-input',
              type: 'text',
              value: typed,
              autoComplete: 'off',
              spellCheck: false,
              placeholder: t('deleteInputPlaceholder'),
              'aria-invalid': invalidInput ? 'true' : undefined,
              onChange: (event) => setTyped(event.target.value),
            }),
            mismatch ? h('p', { className: 'dbc-hint' }, t('deleteMismatch')) : null,
          ),
          failure.message !== '' ? h('p', { className: 'dbc-error-text', role: 'alert' }, failure.message) : null,
          h('div', { className: 'dbc-actions' },
            h('button', {
              type: 'button',
              className: 'dbc-button',
              disabled: busy,
              'aria-label': t('cancel'),
              onClick: props.onClose,
            }, t('cancel')),
            h('button', {
              type: 'submit',
              className: 'dbc-button dbc-button--danger',
              disabled: !matched || busy,
              'aria-label': t('deleteConfirm'),
            }, busy ? t('deleting') : t('deleteConfirm')),
          ),
        ),
      )
    }

    function DuplicateDialog(props) {
      const t = props.t
      const item = props.item
      // 与 Host 的默认命名保持一致：`${name} 副本`。
      const [typed, setTyped] = React.useState(item.name + ' 副本')
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState({ message: '', field: '' })
      const locked = React.useRef(false)

      const submit = async (event) => {
        event.preventDefault()
        if (locked.current) return
        const name = typed.trim()
        if (name === '') {
          setFailure({ message: t('err.nameRequired'), field: 'name' })
          return
        }
        locked.current = true
        setBusy(true)
        setFailure({ message: '', field: '' })
        try {
          const body = await runAction({ action: 'duplicate', id: item.id, newName: name })
          props.onSaved(body.connections, 'duplicated')
        } catch (error) {
          setFailure({ message: messageOf(error), field: typeof error.field === 'string' ? error.field : '' })
          locked.current = false
          setBusy(false)
        }
      }

      const invalid = failure.field === 'name' || failure.field === 'newName' || failure.field === 'new_name'
      return h(Modal, {
        Portal: props.Portal,
        returnTo: props.returnTo,
        label: t('duplicateTitle'),
        blocked: busy,
        onClose: props.onClose,
      },
        h('h2', { className: 'dbc-dialog-title' }, t('duplicateTitle')),
        h('p', { className: 'dbc-dialog-sub' }, t('duplicateHint')),
        h('form', { className: 'dbc-form', onSubmit: submit, noValidate: true },
          h('div', { className: 'dbc-field' },
            h('label', { className: 'dbc-label', htmlFor: 'dbc-duplicate-name' }, t('duplicateNameLabel')),
            h('input', {
              id: 'dbc-duplicate-name',
              className: invalid ? 'dbc-input dbc-input--invalid' : 'dbc-input',
              type: 'text',
              maxLength: 80,
              value: typed,
              autoComplete: 'off',
              spellCheck: false,
              'aria-invalid': invalid ? 'true' : undefined,
              onChange: (event) => setTyped(event.target.value),
            }),
          ),
          failure.message !== '' ? h('p', { className: 'dbc-error-text', role: 'alert' }, failure.message) : null,
          h('div', { className: 'dbc-actions' },
            h('button', {
              type: 'button',
              className: 'dbc-button',
              disabled: busy,
              'aria-label': t('cancel'),
              onClick: props.onClose,
            }, t('cancel')),
            h('button', {
              type: 'submit',
              className: 'dbc-button dbc-button--primary',
              disabled: busy || typed.trim() === '',
              'aria-label': t('duplicateSubmit'),
            }, busy ? t('duplicating') : t('duplicateSubmit')),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 主面板                                                              */
    /* ------------------------------------------------------------------ */

    /**
     * 主面板。注册项带 `locale`，所以框架会传当前语言的 `props.t`；
     * 语言切换时框架负责重渲染，这里不需要自建 locale context。
     */
    function ConnectionsPanel(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null
      const { view, busy, load, applyConnections } = useConnections()
      const [query, setQuery] = React.useState('')
      const [typeFilter, setTypeFilter] = React.useState('')
      const [dialog, setDialog] = React.useState(null)
      /** 写操作成功后的短暂状态：{ kind: 'saved' | 'deleted' | 'duplicated' }；3 秒后自动消失。 */
      const [notice, setNotice] = React.useState(null)

      const visible = React.useMemo(() => {
        const needle = query.trim().toLowerCase()
        return view.connections.filter((item) => {
          if (typeFilter !== '' && item.type !== typeFilter) return false
          if (needle === '') return true
          return [item.name, item.host, item.database, item.notes, item.url]
            .some(value => typeof value === 'string' && value.toLowerCase().indexOf(needle) >= 0)
        })
      }, [view.connections, query, typeFilter])

      const onSaved = (connections, kind) => {
        // 成功响应都会带最新 connections；万一缺了就重新拉一次 /state。
        if (Array.isArray(connections)) applyConnections(connections)
        else void load()
        setDialog(null)
        setNotice({ kind: typeof kind === 'string' ? kind : 'saved' })
      }

      React.useEffect(() => {
        if (notice === null) return undefined
        const timer = setTimeout(() => setNotice(null), 3000)
        return () => clearTimeout(timer)
      }, [notice])

      const openDetails = (item, trigger) => setDialog({ kind: 'detail', item, trigger })
      const openCreate = (trigger) => setDialog({ kind: 'create', trigger })

      const total = view.connections.length
      const filtered = visible.length !== total
      const countText = fill(t('count'), 'count', total)
      const countFilteredText = filtered ? fill(t('countFiltered'), 'count', visible.length) : ''
      const noticeText = notice === null
        ? ''
        : notice.kind === 'deleted' ? t('notice.deleted')
          : notice.kind === 'duplicated' ? t('notice.duplicated')
            : t('notice.saved')

      let body = null
      if (visible.length > 0) {
        body = h('ul', { className: 'dbc-list' }, visible.map(item => h('li', { key: item.id },
          h(RowButton, { t, item, onOpen: openDetails }),
        )))
      } else if (view.phase === 'loading') {
        body = h('div', { className: 'dbc-state', role: 'status' }, h('p', { className: 'dbc-state-title' }, t('loading')))
      } else if (view.phase !== 'failed') {
        const empty = total === 0
        body = h('div', { className: 'dbc-state' },
          h('p', { className: 'dbc-state-title' }, empty ? t('empty') : t('noMatch')),
          empty ? h('p', { className: 'dbc-hint' }, t('emptyHint')) : null,
          empty
            ? h('button', {
              type: 'button',
              className: 'dbc-button dbc-button--primary',
              'aria-label': t('create'),
              onClick: (event) => openCreate(event.currentTarget),
            }, t('create'))
            : null,
        )
      }

      return h(React.Fragment, null,
        // 组件内 <style>：面板卸载时它一起消失，不向文档追加节点。
        h('style', null, CSS),
        h('div', { className: 'dbc-root' },
          notice === null
            ? null
            : h('div', { className: 'dbc-notice', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
              h('span', null, noticeText),
              h('button', {
                type: 'button',
                className: 'dbc-notice-close',
                'aria-label': t('noticeDismiss'),
                onClick: () => setNotice(null),
              }, '×'),
            ),
          h('header', { className: 'dbc-head' },
            h('div', { className: 'dbc-heading' },
              h('h1', { className: 'dbc-title' }, t('title')),
              h('p', { className: 'dbc-subtitle' }, t('subtitle')),
            ),
            h('div', { className: 'dbc-toolbar' },
              h('button', {
                type: 'button',
                className: 'dbc-button',
                disabled: busy,
                'aria-label': t('refresh'),
                onClick: () => { void load() },
              }, busy ? t('refreshing') : t('refresh')),
              h('button', {
                type: 'button',
                className: 'dbc-button dbc-button--primary',
                'aria-label': t('create'),
                onClick: (event) => openCreate(event.currentTarget),
              }, t('create')),
            ),
          ),
          h('div', { className: 'dbc-toolbar' },
            h('input', {
              type: 'search',
              className: 'dbc-input dbc-search',
              value: query,
              placeholder: t('search'),
              'aria-label': t('search'),
              onChange: (event) => setQuery(event.target.value),
            }),
            h('select', {
              className: 'dbc-select dbc-select--filter',
              value: typeFilter,
              'aria-label': t('filterType'),
              onChange: (event) => setTypeFilter(event.target.value),
            },
              h('option', { value: '' }, t('all')),
              TYPES.map(type => h('option', { key: type, value: type }, TYPE_LABEL[type])),
            ),
            h('span', { className: 'dbc-count', 'aria-live': 'polite' }, filtered ? countFilteredText + ' / ' + countText : countText),
          ),
          view.phase === 'failed'
            ? h('div', { className: 'dbc-banner', role: 'alert' },
              h('span', null, t('loadFailed') + ' · ' + view.error),
              h('button', {
                type: 'button',
                className: 'dbc-button',
                disabled: busy,
                'aria-label': t('retry'),
                onClick: () => { void load() },
              }, busy ? t('refreshing') : t('retry')),
            )
            : null,
          body,
        ),
        dialog && dialog.kind === 'detail'
          ? h(DetailDialog, {
            t,
            Portal,
            item: dialog.item,
            returnTo: dialog.trigger,
            onClose: () => setDialog(null),
            onEdit: (item) => setDialog({ kind: 'edit', item, trigger: dialog.trigger }),
            onDuplicate: (item) => setDialog({ kind: 'duplicate', item, trigger: dialog.trigger }),
            onDelete: (item) => setDialog({ kind: 'delete', item, trigger: dialog.trigger }),
          })
          : null,
        dialog && dialog.kind === 'create'
          ? h(FormDialog, {
            t,
            Portal,
            mode: 'create',
            returnTo: dialog.trigger,
            onClose: () => setDialog(null),
            onSaved,
          })
          : null,
        dialog && dialog.kind === 'edit'
          ? h(FormDialog, {
            t,
            Portal,
            mode: 'edit',
            item: dialog.item,
            returnTo: dialog.trigger,
            onClose: () => setDialog(null),
            onSaved,
          })
          : null,
        dialog && dialog.kind === 'delete'
          ? h(DeleteDialog, {
            t,
            Portal,
            item: dialog.item,
            returnTo: dialog.trigger,
            onClose: () => setDialog(null),
            onSaved,
          })
          : null,
        dialog && dialog.kind === 'duplicate'
          ? h(DuplicateDialog, {
            t,
            Portal,
            item: dialog.item,
            returnTo: dialog.trigger,
            onClose: () => setDialog(null),
            onSaved,
          })
          : null,
      )
    }

    /* ------------------------------------------------------------------ */
    /* 插件注册                                                            */
    /* ------------------------------------------------------------------ */

    return {
      // 客户端 Cordis 服务依赖；缺 slots 或 locale 时本插件不激活。
      inject: ['slots', 'locale'],
      apply(ctx) {
        // bind 一次即可：返回的函数在调用时读当前语言，侧栏 label 切语言后自动跟随。
        const t = ctx.locale.bind(LOCALE_NS)
        ctx.effect(() => ctx.locale.register(LOCALE_NS, 'zh', ZH), 'dsh-db-connections: zh dictionary')
        ctx.effect(() => ctx.locale.register(LOCALE_NS, 'en', EN), 'dsh-db-connections: en dictionary')

        // 侧栏入口：order 45 排在内置面板与 proxy/reverse-proxy 之后。
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 45,
          label: () => t('panel'),
          locale: LOCALE_NS,
        }, PanelIcon)), 'dsh-db-connections: sidebar entry')

        // 主面板：keyed 槽按 key 分派；key 与侧栏 id 相同即自动联动。
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: LOCALE_NS,
        }, ConnectionsPanel)), 'dsh-db-connections: main panel')
      },
    }
  },
})
