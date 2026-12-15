/**
 * `codeIntel` 命名空间的客户端词条。
 *
 * 中文表是键集合的来源，英文表按同一键集合校验；编辑器可见文案（搜索面板、
 * 定义浮层）也在这里统一提供。不可见的技术消息（Host 的 message 字段）不展示，
 * 只按稳定 ErrorCode 映射到本地化文本。
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** 本插件在 Client 词条服务中的命名空间。 */
export const NS = 'codeIntel' as const

/** 简体中文字典，同时是键集合的源。 */
export const zh = {
  'editor.ariaLabel': '代码编辑器（只读）',
  'editor.definitionsTitle': '选择定义',
  'editor.noDefinitions': '没有找到定义',
  'editor.definitionFailed': '无法获取定义',
  'editor.definitionsTruncated': '定义过多，只显示了一部分。',
  'editor.close': '关闭',
  'search.Find': '查找',
  'search.next': '下一处',
  'search.previous': '上一处',
  'search.all': '全选匹配项',
  'search.matchCase': '区分大小写',
  'search.regexp': '正则表达式',
  'search.byWord': '整词匹配',
  'search.close': '关闭',
  'search.currentMatch': '当前匹配项',
  'search.onLine': '行号',

  'action.gotoDefinition': '转到定义',
  'action.references': '查找引用',
  'action.more': '更多操作',
  'action.refresh': '重新加载',
  'action.reload': '重新加载',
  'action.restartServer': '重启语言服务',
  'action.copyPath': '复制路径',
  'action.openPreview': '用普通预览打开',
  'action.showOutline': '显示大纲',
  'action.showProblems': '显示问题',
  'action.retry': '重试',
  'action.retryConnection': '重试连接',
  'action.closePanel': '关闭面板',
  'action.refreshPanel': '刷新',

  'reason.disconnected': '尚未连接到语言服务',
  'reason.notReady': '语言服务尚未就绪',
  'reason.unsupported': '当前语言服务不支持此功能',
  'reason.editorNotReady': '编辑器尚未就绪',
  'reason.noCursor': '编辑器没有可用的光标位置',
  'reason.noDocument': '文件尚未加载',
  'reason.unavailable': '当前不可用',

  loading: '正在加载…',
  'loading.connecting': '正在连接语言服务…',
  'empty.fileGone.title': '文件已不存在',
  'empty.fileGone.description': '文件可能已被移动或删除；重新创建后会自动恢复。',

  'banner.reconnecting': '与语言服务的连接已断开，正在重试…',
  'banner.disconnected': '尚未连接到语言服务，代码仍可只读查看。',
  'banner.serverUnavailable': '语言服务不可用：{message}',

  'status.connecting': '连接中…',
  'status.reconnecting': '重新连接中…（第 {attempt} 次）',
  'status.offline': '未连接',
  'status.server.starting': '语言服务启动中',
  'status.server.initializing': '语言服务初始化中',
  'status.server.ready': '语言服务就绪',
  'status.server.failed': '语言服务不可用',
  'status.server.stopped': '语言服务已停止',
  'status.cursor': '行 {line}，列 {column}',
  'status.cursorEmpty': '行 —，列 —',
  'status.errors': '{count} 个错误',
  'status.warnings': '{count} 个警告',

  'panel.references': '引用',
  'panel.outline': '大纲',
  'panel.problems': '问题',
  'panel.close': '关闭面板',
  'panel.refresh': '刷新',
  'panel.loading': '正在加载…',
  'panel.empty.references': '没有找到引用',
  'panel.empty.outline': '没有可显示的大纲',
  'panel.empty.problems': '没有问题',
  'panel.error': '加载失败：{message}',
  'panel.references.total': '共 {count} 处引用',
  'panel.references.truncated': '只显示了一部分引用。',
  'panel.unsupported': '当前语言服务不支持此功能',

  'severity.error': '错误',
  'severity.warning': '警告',
  'severity.info': '信息',
  'severity.hint': '提示',

  'nav.jumpTo': '跳转到 {path} 第 {line} 行，第 {column} 列',

  'aria.panel': '引用、大纲与问题面板',
  'aria.status': '语言服务状态与光标位置',
  'aria.notifications': '状态通知',
  'aria.menu': '更多操作菜单',

  copied: '已复制路径',
  copyFailed: '复制路径失败',

  'error.bad-request': '请求无效',
  'error.unsupported-language': '不支持的语言',
  'error.not-open': '文件未打开',
  'error.file-not-found': '文件不存在，可能已被移动或删除。',
  'error.file-too-large': '文件过大，无法作为代码打开。',
  'error.file-not-text': '该文件不是可读取的文本。',
  'error.file-not-regular': '该路径不是普通文件。',
  'error.file-outside-workspace': '文件不在当前工作区内。',
  'error.file-read-failed': '读取文件失败。',
  'error.server-not-found': '未安装对应的语言服务。',
  'error.server-start-failed': '语言服务启动失败。',
  'error.server-initialize-failed': '语言服务初始化失败。',
  'error.server-crashed': '语言服务已崩溃。',
  'error.server-stopped': '语言服务已停止。',
  'error.capability-unsupported': '语言服务不支持此功能。',
  'error.request-timeout': '请求超时。',
  'error.request-cancelled': '请求已取消。',
  'error.request-failed': '请求失败。',
  'error.internal': '内部错误。',
} satisfies Record<string, string>

/** 本插件词条键的并集。 */
export type CodeIntelKey = keyof typeof zh

/** 英文字典，按中文键集合校验。 */
export const en = {
  'editor.ariaLabel': 'Code editor (read-only)',
  'editor.definitionsTitle': 'Select definition',
  'editor.noDefinitions': 'No definition found',
  'editor.definitionFailed': 'Could not get the definition',
  'editor.definitionsTruncated': 'Too many definitions; only some are shown.',
  'editor.close': 'Close',
  'search.Find': 'Find',
  'search.next': 'Next',
  'search.previous': 'Previous',
  'search.all': 'Select all',
  'search.matchCase': 'Match case',
  'search.regexp': 'Regular expression',
  'search.byWord': 'Whole word',
  'search.close': 'Close',
  'search.currentMatch': 'Current match',
  'search.onLine': 'On line',

  'action.gotoDefinition': 'Go to Definition',
  'action.references': 'Find References',
  'action.more': 'More actions',
  'action.refresh': 'Reload',
  'action.reload': 'Reload',
  'action.restartServer': 'Restart language server',
  'action.copyPath': 'Copy path',
  'action.openPreview': 'Open in standard preview',
  'action.showOutline': 'Show outline',
  'action.showProblems': 'Show problems',
  'action.retry': 'Retry',
  'action.retryConnection': 'Retry connection',
  'action.closePanel': 'Close panel',
  'action.refreshPanel': 'Refresh',

  'reason.disconnected': 'Not connected to the language server',
  'reason.notReady': 'The language server is not ready yet',
  'reason.unsupported': 'The language server does not support this feature',
  'reason.editorNotReady': 'The editor is not ready yet',
  'reason.noCursor': 'The editor has no cursor position',
  'reason.noDocument': 'The file has not loaded yet',
  'reason.unavailable': 'Unavailable right now',

  loading: 'Loading…',
  'loading.connecting': 'Connecting to the language server…',
  'empty.fileGone.title': 'File no longer exists',
  'empty.fileGone.description': 'The file may have been moved or deleted. It will recover when recreated.',

  'banner.reconnecting': 'Disconnected from the language server. Retrying…',
  'banner.disconnected': 'Not connected to the language server. The code remains readable.',
  'banner.serverUnavailable': 'Language server unavailable: {message}',

  'status.connecting': 'Connecting…',
  'status.reconnecting': 'Reconnecting… (attempt {attempt})',
  'status.offline': 'Disconnected',
  'status.server.starting': 'Starting language server',
  'status.server.initializing': 'Initializing language server',
  'status.server.ready': 'Language server ready',
  'status.server.failed': 'Language server unavailable',
  'status.server.stopped': 'Language server stopped',
  'status.cursor': 'Ln {line}, Col {column}',
  'status.cursorEmpty': 'Ln —, Col —',
  'status.errors': '{count} errors',
  'status.warnings': '{count} warnings',

  'panel.references': 'References',
  'panel.outline': 'Outline',
  'panel.problems': 'Problems',
  'panel.close': 'Close panel',
  'panel.refresh': 'Refresh',
  'panel.loading': 'Loading…',
  'panel.empty.references': 'No references found',
  'panel.empty.outline': 'No outline available',
  'panel.empty.problems': 'No problems',
  'panel.error': 'Failed to load: {message}',
  'panel.references.total': '{count} references',
  'panel.references.truncated': 'Only some references are shown.',
  'panel.unsupported': 'The language server does not support this feature',

  'severity.error': 'Error',
  'severity.warning': 'Warning',
  'severity.info': 'Information',
  'severity.hint': 'Hint',

  'nav.jumpTo': 'Jump to {path}, line {line}, column {column}',

  'aria.panel': 'References, outline, and problems',
  'aria.status': 'Language server status and cursor position',
  'aria.notifications': 'Status notifications',
  'aria.menu': 'More actions menu',

  copied: 'Path copied',
  copyFailed: 'Failed to copy path',

  'error.bad-request': 'Invalid request.',
  'error.unsupported-language': 'Unsupported language.',
  'error.not-open': 'The file is not open.',
  'error.file-not-found': 'File not found. It may have been moved or deleted.',
  'error.file-too-large': 'The file is too large to open as code.',
  'error.file-not-text': 'This file is not readable text.',
  'error.file-not-regular': 'This path is not a regular file.',
  'error.file-outside-workspace': 'The file is outside the workspace.',
  'error.file-read-failed': 'Failed to read the file.',
  'error.server-not-found': 'No language server is installed for this language.',
  'error.server-start-failed': 'The language server failed to start.',
  'error.server-initialize-failed': 'The language server failed to initialize.',
  'error.server-crashed': 'The language server crashed.',
  'error.server-stopped': 'The language server stopped.',
  'error.capability-unsupported': 'The language server does not support this feature.',
  'error.request-timeout': 'The request timed out.',
  'error.request-cancelled': 'The request was cancelled.',
  'error.request-failed': 'The request failed.',
  'error.internal': 'Internal error.',
} satisfies Record<CodeIntelKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Code-intel tab chrome, editor labels, panels, status, and failure lines. */
    codeIntel: CodeIntelKey
  }
}
