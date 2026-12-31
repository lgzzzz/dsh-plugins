window.__ModuleLoader__.load({
  id: 'dsh-host-monitor',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React;

    const PANEL_ID = 'host-monitor';
    const PANEL_ORDER = 51;
    const LOCALE_NS = 'host-monitor.page';

    const STATE_URL = '/host-monitor-api/state';
    const REFRESH_URL = '/host-monitor-api/refresh';
    const STATE_TIMEOUT_MS = 12000;
    const REFRESH_TIMEOUT_MS = 60000;
    const DEFAULT_INTERVAL_MS = 5000;
    const MIN_INTERVAL_MS = 2000;
    const MAX_INTERVAL_MS = 10000;

    const POWER_URL = '/host-monitor-api/power';
    const POWER_WAKE_TIMEOUT_MS = 10000;
    const POWER_SHUTDOWN_TIMEOUT_MS = 20000;
    const POWER_REFRESH_DELAY_MS = 1500;
    const POWER_FEEDBACK_TTL_MS = 60000;

    const POWER_ERROR_KEYS = {
      HOST_NOT_FOUND: 'power.errorHostNotFound',
      WAKE_UNAVAILABLE: 'power.errorWakeUnavailable',
      WAKE_FAILED: 'power.errorWakeFailed',
      SHUTDOWN_FAILED: 'power.errorShutdownFailed',
      INVALID_REQUEST: 'power.errorInvalidRequest',
      FORBIDDEN: 'power.errorForbidden',
      METHOD_NOT_ALLOWED: 'power.errorMethodNotAllowed',
      PAYLOAD_TOO_LARGE: 'power.errorPayloadTooLarge',
      REQUEST_TIMEOUT: 'power.errorRequestTimeout',
      INTERNAL: 'power.errorInternal',
    };

    const WARN_PERCENT = 75;
    const ERROR_PERCENT = 90;
    const WARN_TEMP = 75;
    const ERROR_TEMP = 85;

    const ZH = {
      'sidebar.label': '主机监控',
      'title': '主机监控',
      'summary.online': '在线 {count}',
      'summary.offline': '离线 {count}',
      'summary.checking': '检测中 {count}',
      'refresh.action': '立即刷新',
      'refresh.pending': '刷新中…',
      'refresh.last': '最近刷新：{time}',
      'refresh.never': '最近刷新：尚未刷新',
      'loading.title': '正在读取主机状态…',
      'loading.hint': '首次加载可能需要几秒，请稍候。',
      'hosts.empty': '还没有可监控的主机。',
      'host.listAria': '主机列表',
      'host.checked': '最后检查：{time}',
      'host.lastOnline': '最后在线：{time}',
      'host.latency': '延迟 {ms} ms',
      'host.errorLabel': '错误原因',
      'host.errorUnknown': '未知错误',
      'host.uptime': '运行时间：{value}',
      'host.os': '系统：{value}',
      'host.kernel': '内核：{value}',
      'host.detecting': '检测中…',
      'status.online': '在线',
      'status.offline': '离线',
      'status.checking': '检测中',
      'section.cpu': 'CPU',
      'section.memory': '内存',
      'section.disk': '磁盘',
      'section.temp': '温度',
      'section.empty': '暂无数据',
      'cpu.aria': 'CPU 使用率',
      'cpu.cores': '{count} 核',
      'cpu.load': '负载 {one} / {five} / {fifteen}',
      'cpu.loadTitle': '1 / 5 / 15 分钟平均负载',
      'memory.aria': '内存使用率',
      'swap.label': '交换空间',
      'swap.aria': '交换空间使用率',
      'disk.aria': '{mount} 使用率',
      'usage.usedOfTotal': '已用 {used} / {total}',
      'temp.kind.cpu': 'CPU',
      'temp.kind.disk': '磁盘',
      'temp.kind.other': '其他',
      'error.loadTitle': '无法获取主机状态',
      'error.refreshTitle': '手动刷新失败',
      'error.retry': '重试',
      'error.hint': '请确认插件已启用、当前以 owner 身份登录，并且本机 SSH 可连接各主机后重试。',
      'error.timeout': '请求超时，请稍后重试。',
      'error.network': '无法连接监控接口，请检查插件是否正在运行。',
      'error.http': '接口返回错误（HTTP {status}）。',
      'error.json': '接口返回的内容不是有效的 JSON。',
      'error.invalid': '接口返回的数据格式不符合预期。',
      'power.wake': '开机',
      'power.shutdown': '关机',
      'power.pending': '处理中…',
      'power.pendingAria': '处理中…：{name} 电源操作',
      'power.wakeAria': '开机 {name}（网络唤醒）',
      'power.shutdownAria': '关机 {name}（关闭主机）',
      'power.checkingAria': '检测中：暂不可执行电源操作',
      'power.dialogTitle': '确认关闭 {name}（{address}）？',
      'power.dialogBody': '将通过 SSH 立即关闭该主机（sudo -n shutdown -h now）。正在运行的服务与任务会中断，未保存的数据可能丢失；主机断电后需在本面板点击「开机」（网络唤醒）或手动重新开机。',
      'power.dialogOffline': '该主机当前不在线，无法发送关机指令。',
      'power.dialogCancel': '取消',
      'power.dialogConfirm': '确认关机',
      'power.wakeSuccess': '已发送唤醒包，等待主机上线…',
      'power.shutdownSuccess': '关机指令已发送，等待主机离线…',
      'power.errorGeneric': '操作失败，请稍后重试。',
      'power.errorTimeout': '操作请求超时，请稍后重试。',
      'power.errorNetwork': '无法连接监控接口，请检查插件是否正在运行。',
      'power.errorHttp': '接口返回错误（HTTP {status}）。',
      'power.errorInvalid': '接口返回的数据不符合预期。',
      'power.errorHostNotFound': '找不到该主机，可能已被移出监控列表。',
      'power.errorWakeUnavailable': '该主机未配置 MAC 地址，无法进行网络唤醒。',
      'power.errorWakeFailed': '发送唤醒包失败，请检查广播地址与主机网卡设置。',
      'power.errorShutdownFailed': '关机指令发送失败：请检查 SSH 连接与权限，并确认目标主机已允许该用户以 NOPASSWD 方式执行 /usr/sbin/shutdown。',
      'power.errorInvalidRequest': '电源请求无效。',
      'power.errorForbidden': '没有权限执行该操作。',
      'power.errorMethodNotAllowed': '电源请求方法不被允许。',
      'power.errorPayloadTooLarge': '电源请求内容过大。',
      'power.errorRequestTimeout': '电源请求读取超时，请稍后重试。',
      'power.errorInternal': '服务端发生内部错误，请稍后重试。',
      'unit.b': 'B',
      'unit.kib': 'KiB',
      'unit.mib': 'MiB',
      'unit.gib': 'GiB',
      'unit.tib': 'TiB',
      'unit.celsius': '°C',
      'unit.day': '天',
      'unit.hour': '小时',
      'unit.minute': '分',
      'value.na': '—',
      'level.warn': '偏高',
      'level.error': '严重',
      'level.withValue': '{value}，{level}',
      'summary.total': '共 {count} 台',
      'error.http401': '登录状态缺失或已过期，或当前不是主机所有者（owner）。请重新登录后重试。',
      'error.http403': '没有权限执行该请求（需要主机所有者身份，且请求须同源）。',
      'overview.aria': '主机总览',
      'overview.cpu': 'CPU {value}',
      'overview.memory': '内存 {value}',
      'overview.maxTemp': '最高 {value}',
      'overview.offlineHint': '离线，点击查看原因',
      'overview.checkingHint': '检测中，点击查看详情',
      'server.reason.connectTimeout': '连接超时',
      'server.reason.connectionRefused': '连接被拒绝',
      'server.reason.networkUnreachable': '网络不可达',
      'server.reason.resolveHostname': '无法解析主机名',
      'server.reason.authFailed': 'SSH 认证失败',
      'server.reason.hostKeyFailed': '主机密钥校验失败',
      'server.reason.connectionLost': '连接中断',
      'server.reason.collectorCommandUnavailable': '远端采集命令不可用',
      'server.reason.sshExit': 'SSH 连接失败（退出码 {code}）',
      'server.reason.collectorParseFailed': '采集输出解析失败',
      'server.reason.collectorOutputTooLarge': '采集输出过大',
      'server.reason.collectorCancelled': '采集已取消',
      'server.reason.collectorFailed': '采集失败',
      'server.reason.collectorConnectionLost': '采集连接中断',
      'server.reason.sshClientNotFound': '本机未找到 SSH 客户端',
      'server.reason.sshClientStartFailed': '无法启动 SSH 客户端',
      'server.reason.passwordlessSudoUnavailable': '免密 sudo 不可用',
      'server.reason.noSudoPermission': '没有 sudo 权限',
      'server.reason.shutdownFailed': 'SSH 关机失败',
      'server.reason.shutdownCancelled': '关机操作已取消',
      'server.reason.shutdownConnectionLost': '关机连接中断',
      'server.reason.shutdownCommandUnavailable': '远端关机命令不可用',
      'server.reason.shutdownExit': '关机命令失败（退出码 {code}）',
      'server.reason.ownerRequired': '需要主机所有者权限',
      'server.reason.crossSiteRejected': '拒绝跨站请求',
      'server.reason.unknownHost': '未知主机',
      'server.reason.endpointNotFound': '没有这个端点',
      'server.reason.internalError': '主机监控内部错误',
      'server.reason.payloadTooLarge': '请求体过大',
      'server.reason.wolSendFailed': '发送网络唤醒包失败',
      'server.reason.wolSendTimeout': '发送网络唤醒包超时',
      'server.reason.requestBodyTimeout': '读取请求体超时',
      'server.reason.requestBodyIncomplete': '请求体未完整读取',
      'server.reason.requestBodyReadFailed': '读取请求体失败',
      'server.reason.hostMonitorStopped': '主机监控已停止',
      'server.reason.powerStopped': '电源控制已停止',
      'server.reason.invalidJsonBody': '请求体不是合法 JSON',
      'server.reason.emptyBody': '请求体不能为空',
      'server.reason.jsonObjectRequired': '请求体必须是 JSON 对象',
      'server.reason.requestAborted': '请求已中止',
    };

    const EN = {
      'sidebar.label': 'Host monitor',
      'title': 'Host monitor',
      'summary.online': '{count} online',
      'summary.offline': '{count} offline',
      'summary.checking': '{count} checking',
      'refresh.action': 'Refresh now',
      'refresh.pending': 'Refreshing…',
      'refresh.last': 'Last refresh: {time}',
      'refresh.never': 'Last refresh: not yet',
      'loading.title': 'Loading host status…',
      'loading.hint': 'The first load may take a few seconds.',
      'hosts.empty': 'No hosts to monitor yet.',
      'host.listAria': 'Hosts',
      'host.checked': 'Last check: {time}',
      'host.lastOnline': 'Last online: {time}',
      'host.latency': 'Latency {ms} ms',
      'host.errorLabel': 'Error',
      'host.errorUnknown': 'Unknown error',
      'host.uptime': 'Uptime: {value}',
      'host.os': 'OS: {value}',
      'host.kernel': 'Kernel: {value}',
      'host.detecting': 'Checking…',
      'status.online': 'Online',
      'status.offline': 'Offline',
      'status.checking': 'Checking',
      'section.cpu': 'CPU',
      'section.memory': 'Memory',
      'section.disk': 'Disks',
      'section.temp': 'Temperatures',
      'section.empty': 'No data',
      'cpu.aria': 'CPU usage',
      'cpu.cores': '{count} cores',
      'cpu.load': 'Load {one} / {five} / {fifteen}',
      'cpu.loadTitle': '1 / 5 / 15 minute load average',
      'memory.aria': 'Memory usage',
      'swap.label': 'Swap',
      'swap.aria': 'Swap usage',
      'disk.aria': '{mount} usage',
      'usage.usedOfTotal': 'Used {used} / {total}',
      'temp.kind.cpu': 'CPU',
      'temp.kind.disk': 'Disk',
      'temp.kind.other': 'Other',
      'error.loadTitle': 'Unable to load host status',
      'error.refreshTitle': 'Refresh failed',
      'error.retry': 'Retry',
      'error.hint': 'Make sure the plugin is enabled, you are signed in as the owner, and SSH can reach the hosts, then try again.',
      'error.timeout': 'The request timed out. Try again.',
      'error.network': 'Cannot reach the monitoring endpoint. Check that the plugin is running.',
      'error.http': 'The endpoint returned an error (HTTP {status}).',
      'error.json': 'The endpoint returned invalid JSON.',
      'error.invalid': 'The endpoint returned unexpected data.',
      'power.wake': 'Wake',
      'power.shutdown': 'Shut down',
      'power.pending': 'Working…',
      'power.pendingAria': 'Working…: {name} power operation',
      'power.wakeAria': 'Wake {name} over the network',
      'power.shutdownAria': 'Shut down {name}',
      'power.checkingAria': 'Checking host status; power actions are unavailable',
      'power.dialogTitle': 'Shut down {name} ({address})?',
      'power.dialogBody': 'This immediately shuts down the host by sending sudo -n shutdown -h now over SSH. Running services and tasks will stop and unsaved data may be lost. To power it back on, use Wake in this panel or press the physical power button.',
      'power.dialogOffline': 'This host is currently offline, so the shutdown command cannot be sent.',
      'power.dialogCancel': 'Cancel',
      'power.dialogConfirm': 'Shut down',
      'power.wakeSuccess': 'Wake-on-LAN packet sent. Waiting for the host to come online…',
      'power.shutdownSuccess': 'Shutdown command sent. Waiting for the host to go offline…',
      'power.errorGeneric': 'The operation failed. Try again.',
      'power.errorTimeout': 'The operation request timed out. Try again.',
      'power.errorNetwork': 'Cannot reach the monitoring endpoint. Check that the plugin is running.',
      'power.errorHttp': 'The endpoint returned an error (HTTP {status}).',
      'power.errorInvalid': 'The endpoint returned unexpected data.',
      'power.errorHostNotFound': 'Host not found; it may have been removed from the monitor list.',
      'power.errorWakeUnavailable': 'Wake-on-LAN is unavailable for this host because no MAC address is configured.',
      'power.errorWakeFailed': 'Failed to send the wake-on-LAN packet. Check the broadcast address and the host network adapter.',
      'power.errorShutdownFailed': 'Failed to send the shutdown command. Check SSH connectivity and permissions, and make sure the host allows this user to run /usr/sbin/shutdown with NOPASSWD.',
      'power.errorInvalidRequest': 'Invalid power request.',
      'power.errorForbidden': 'You are not allowed to perform this operation.',
      'power.errorMethodNotAllowed': 'The HTTP method is not allowed for power requests.',
      'power.errorPayloadTooLarge': 'The power request body is too large.',
      'power.errorRequestTimeout': 'The power request timed out. Try again.',
      'power.errorInternal': 'The server encountered an internal error. Try again.',
      'unit.b': 'B',
      'unit.kib': 'KiB',
      'unit.mib': 'MiB',
      'unit.gib': 'GiB',
      'unit.tib': 'TiB',
      'unit.celsius': '°C',
      'unit.day': 'd',
      'unit.hour': 'h',
      'unit.minute': 'm',
      'value.na': '—',
      'level.warn': 'High',
      'level.error': 'Critical',
      'level.withValue': '{value}, {level}',
      'summary.total': '{count} hosts',
      'error.http401': 'Your session is missing or expired, or you are not signed in as the host owner. Sign in again and retry.',
      'error.http403': 'You do not have permission for this request (host owner access and a same-origin request are required).',
      'overview.aria': 'Host overview',
      'overview.cpu': 'CPU {value}',
      'overview.memory': 'Memory {value}',
      'overview.maxTemp': 'Max {value}',
      'overview.offlineHint': 'Offline — view details',
      'overview.checkingHint': 'Checking — view details',
      'server.reason.connectTimeout': 'Connection timed out',
      'server.reason.connectionRefused': 'Connection refused',
      'server.reason.networkUnreachable': 'Network is unreachable',
      'server.reason.resolveHostname': 'Could not resolve hostname',
      'server.reason.authFailed': 'SSH authentication failed',
      'server.reason.hostKeyFailed': 'Host key verification failed',
      'server.reason.connectionLost': 'Connection interrupted',
      'server.reason.collectorCommandUnavailable': 'Remote collector command is unavailable',
      'server.reason.sshExit': 'SSH connection failed (exit code {code})',
      'server.reason.collectorParseFailed': 'Failed to parse collector output',
      'server.reason.collectorOutputTooLarge': 'Collector output is too large',
      'server.reason.collectorCancelled': 'Collection was cancelled',
      'server.reason.collectorFailed': 'Collection failed',
      'server.reason.collectorConnectionLost': 'Collector connection interrupted',
      'server.reason.sshClientNotFound': 'SSH client not found on this machine',
      'server.reason.sshClientStartFailed': 'Failed to start the SSH client',
      'server.reason.passwordlessSudoUnavailable': 'Passwordless sudo is unavailable',
      'server.reason.noSudoPermission': 'No sudo permission',
      'server.reason.shutdownFailed': 'SSH shutdown failed',
      'server.reason.shutdownCancelled': 'Shutdown operation was cancelled',
      'server.reason.shutdownConnectionLost': 'Shutdown connection interrupted',
      'server.reason.shutdownCommandUnavailable': 'Remote shutdown command is unavailable',
      'server.reason.shutdownExit': 'Shutdown command failed (exit code {code})',
      'server.reason.ownerRequired': 'Host owner permission is required',
      'server.reason.crossSiteRejected': 'Cross-site request rejected',
      'server.reason.unknownHost': 'Unknown host',
      'server.reason.endpointNotFound': 'Endpoint not found',
      'server.reason.internalError': 'Host monitor internal error',
      'server.reason.payloadTooLarge': 'Request body is too large',
      'server.reason.wolSendFailed': 'Failed to send the wake-on-LAN packet',
      'server.reason.wolSendTimeout': 'Timed out sending the wake-on-LAN packet',
      'server.reason.requestBodyTimeout': 'Timed out reading the request body',
      'server.reason.requestBodyIncomplete': 'The request body was not fully received',
      'server.reason.requestBodyReadFailed': 'Failed to read the request body',
      'server.reason.hostMonitorStopped': 'Host monitor stopped',
      'server.reason.powerStopped': 'Power control stopped',
      'server.reason.invalidJsonBody': 'Request body is not valid JSON',
      'server.reason.emptyBody': 'Request body must not be empty',
      'server.reason.jsonObjectRequired': 'Request body must be a JSON object',
      'server.reason.requestAborted': 'Request was aborted',
    };

    function isFiniteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value);
    }

    function nonEmptyString(value) {
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
    }

    function clampInterval(value) {
      if (!isFiniteNumber(value)) return DEFAULT_INTERVAL_MS;
      return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.round(value)));
    }

    function resolvePercent(percent, used, total) {
      if (isFiniteNumber(percent)) return percent;
      if (isFiniteNumber(used) && isFiniteNumber(total) && total > 0) return (used / total) * 100;
      return null;
    }

    function percentLevel(value) {
      if (!isFiniteNumber(value)) return 'normal';
      if (value >= ERROR_PERCENT) return 'error';
      if (value >= WARN_PERCENT) return 'warn';
      return 'normal';
    }

    function temperatureLevel(value) {
      if (!isFiniteNumber(value)) return 'normal';
      if (value >= ERROR_TEMP) return 'error';
      if (value >= WARN_TEMP) return 'warn';
      return 'normal';
    }

    function levelText(level, t) {
      if (level === 'error') return t('level.error');
      if (level === 'warn') return t('level.warn');
      return '';
    }

    function levelAriaValue(valueText, level, t) {
      if (level !== 'warn' && level !== 'error') return valueText;
      return t('level.withValue', { value: valueText, level: levelText(level, t) });
    }

    function maxTemperatureCelsius(sensors) {
      if (!Array.isArray(sensors)) return null;
      let max = null;
      for (let i = 0; i < sensors.length; i += 1) {
        const sensor = sensors[i];
        if (sensor && isFiniteNumber(sensor.celsius) && (max === null || sensor.celsius > max)) max = sensor.celsius;
      }
      return max;
    }

    function hostCardId(index) {
      return 'hm-host-card-' + String(index);
    }

    function formatPercent(value, t) {
      if (!isFiniteNumber(value)) return t('value.na');
      return value.toFixed(1) + '%';
    }

    function formatNumber(value, digits, t) {
      if (!isFiniteNumber(value)) return t('value.na');
      return value.toFixed(digits);
    }

    function formatTemperature(value, t) {
      if (!isFiniteNumber(value)) return t('value.na');
      return value.toFixed(1) + ' ' + t('unit.celsius');
    }

    const BYTE_UNITS = [
      ['unit.tib', 1099511627776, 2],
      ['unit.gib', 1073741824, 1],
      ['unit.mib', 1048576, 1],
      ['unit.kib', 1024, 1],
      ['unit.b', 1, 0],
    ];

    function formatBytes(value, t) {
      if (!isFiniteNumber(value) || value < 0) return t('value.na');
      if (value === 0) return '0 ' + t('unit.b');
      for (let i = 0; i < BYTE_UNITS.length; i += 1) {
        const unit = BYTE_UNITS[i];
        if (value >= unit[1]) return (value / unit[1]).toFixed(unit[2]) + ' ' + t(unit[0]);
      }
      return '0 ' + t('unit.b');
    }

    function formatUptime(value, t) {
      if (!isFiniteNumber(value) || value < 0) return t('value.na');
      const total = Math.floor(value);
      const days = Math.floor(total / 86400);
      const hours = Math.floor((total % 86400) / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const parts = [];
      if (days > 0) parts.push(days + ' ' + t('unit.day'));
      if (days > 0 || hours > 0) parts.push(hours + ' ' + t('unit.hour'));
      parts.push(minutes + ' ' + t('unit.minute'));
      return parts.join(' ');
    }

    function formatTime(value, locale, withDate, t) {
      if (!isFiniteNumber(value) || value <= 0) return t('value.na');
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return t('value.na');
      const options = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
      if (withDate) {
        options.year = 'numeric';
        options.month = '2-digit';
        options.day = '2-digit';
      }
      try {
        return new Intl.DateTimeFormat(locale || undefined, options).format(date);
      } catch (err) {
        try {
          return date.toLocaleString();
        } catch (err2) {
          return t('value.na');
        }
      }
    }

    function statusOf(host) {
      if (host.online === true) return 'online';
      if (host.online === false) return 'offline';
      return 'checking';
    }

    function hostKey(host, index) {
      const id = nonEmptyString(host.id);
      return String(id || 'host') + ':' + String(index);
    }

    function tempKind(kind) {
      if (kind === 'cpu' || kind === 'disk') return kind;
      return 'other';
    }

    const TEMP_KIND_RANK = { cpu: 0, disk: 1, other: 2 };

    function sortTemperatures(sensors) {
      return sensors.slice().sort(function compare(a, b) {
        const rankA = TEMP_KIND_RANK[tempKind(a.kind)];
        const rankB = TEMP_KIND_RANK[tempKind(b.kind)];
        if (rankA !== rankB) return rankA - rankB;
        const labelA = nonEmptyString(a.label) || nonEmptyString(a.chip) || '';
        const labelB = nonEmptyString(b.label) || nonEmptyString(b.chip) || '';
        return labelA.localeCompare(labelB);
      });
    }

    // sensor display names (localized) begin
    function isChineseLocale(locale) {
      return typeof locale === 'string' && locale.toLowerCase().split('-')[0] === 'zh';
    }

    function chipFamily(chip) {
      const name = typeof chip === 'string' ? chip.trim().toLowerCase() : '';
      if (name === '') return null;
      if (name.indexOf('k10temp') === 0 || name.indexOf('zenpower') === 0) return 'k10temp';
      if (name.indexOf('coretemp') === 0) return 'coretemp';
      if (name.indexOf('nvme') === 0) return 'nvme';
      if (name.indexOf('amdgpu') === 0) return 'amdgpu';
      if (name.indexOf('radeon') === 0) return 'radeon';
      if (name.indexOf('acpitz') === 0) return 'acpitz';
      if (name.indexOf('drivetemp') === 0) return 'drivetemp';
      if (name.indexOf('iwlwifi') === 0) return 'iwlwifi';
      if (name.indexOf('pch') === 0) return 'pch';
      return null;
    }

    function sensorRawTitle(sensor) {
      const chip = nonEmptyString(sensor.chip);
      const label = nonEmptyString(sensor.label);
      if (chip && label) return chip === label ? chip : chip + ' · ' + label;
      return chip || label || undefined;
    }

    function localizedSensorLabel(label, family) {
      if (family === 'acpitz') return '主板温度';
      if (family === 'drivetemp') return '硬盘温度';
      if (family === 'iwlwifi') return '无线网卡温度';
      if (family === 'pch') return '主板芯片组温度';
      if (label !== '') {
        if (family === 'k10temp') {
          if (/^tctl$/i.test(label)) return 'CPU 控制温度';
          if (/^tdie$/i.test(label)) return 'CPU 核心温度';
          const ccd = /^tccd(\d+)$/i.exec(label);
          if (ccd) return 'CPU 核心 ' + ccd[1] + ' 温度';
        }
        if (family === 'coretemp') {
          if (/^package id \d+$/i.test(label)) return 'CPU 封装温度';
          const core = /^core (\d+)$/i.exec(label);
          if (core) return 'CPU 核心 ' + core[1] + ' 温度';
        }
        if (family === 'nvme') {
          if (/^composite$/i.test(label)) return 'NVMe 综合温度';
          const nvmeSensor = /^sensor (\d+)$/i.exec(label);
          if (nvmeSensor) return 'NVMe 传感器 ' + nvmeSensor[1];
        }
        if (family === 'amdgpu' || family === 'radeon') {
          if (/^edge$/i.test(label)) return '显卡核心温度';
          if (/^(junction|hotspot)$/i.test(label)) return '显卡热点温度';
          if (/^mem$/i.test(label)) return '显卡显存温度';
        }
        if (/^composite$/i.test(label)) return '综合温度';
        const sensorNo = /^sensor (\d+)$/i.exec(label);
        if (sensorNo) return '传感器 ' + sensorNo[1];
        if (/^edge$/i.test(label)) return '核心温度';
        if (/^(junction|hotspot)$/i.test(label)) return '热点温度';
        if (/^mem$/i.test(label)) return '显存温度';
        const tempNo = /^temp(\d+)$/i.exec(label);
        if (tempNo) return '温度 ' + tempNo[1];
      }
      return null;
    }

    function sensorDisplayName(sensor, locale, t) {
      const rawLabel = nonEmptyString(sensor.label);
      const rawChip = nonEmptyString(sensor.chip);
      if (!isChineseLocale(locale)) {
        return rawLabel || rawChip || t('temp.kind.' + tempKind(sensor.kind));
      }
      const family = chipFamily(rawChip);
      const mapped = localizedSensorLabel(rawLabel || '', family);
      if (mapped) return mapped;
      if (rawLabel) return rawLabel;
      if (rawChip) return rawChip;
      return t('temp.kind.' + tempKind(sensor.kind));
    }
    // sensor display names end
    function requestError(kind, extra) {
      const error = new Error(kind);
      error.kind = kind;
      if (extra) {
        if (isFiniteNumber(extra.status)) error.status = extra.status;
        if (typeof extra.detail === 'string' && extra.detail.trim() !== '') error.detail = extra.detail.trim();
      }
      return error;
    }

    function normalizeRequestError(error) {
      if (error && typeof error === 'object' && typeof error.kind === 'string') {
        const result = { kind: error.kind };
        if (isFiniteNumber(error.status)) result.status = error.status;
        if (typeof error.detail === 'string' && error.detail !== '') result.detail = error.detail;
        return result;
      }
      return { kind: 'network' };
    }

    async function readErrorDetail(response) {
      try {
        const body = await response.json();
        if (body && typeof body === 'object') {
          if (body.error && typeof body.error === 'object' && typeof body.error.message === 'string') return body.error.message;
          if (typeof body.error === 'string') return body.error;
          if (typeof body.message === 'string') return body.message;
        }
      } catch (err) {
        return null;
      }
      return null;
    }

    // server reason localization begin
    const SERVER_REASON_KEYS = {
      '连接超时': 'server.reason.connectTimeout',
      '连接被拒绝': 'server.reason.connectionRefused',
      '网络不可达': 'server.reason.networkUnreachable',
      '无法解析主机名': 'server.reason.resolveHostname',
      'SSH 认证失败': 'server.reason.authFailed',
      '主机密钥校验失败': 'server.reason.hostKeyFailed',
      '连接中断': 'server.reason.connectionLost',
      '远端采集命令不可用': 'server.reason.collectorCommandUnavailable',
      '采集输出解析失败': 'server.reason.collectorParseFailed',
      '采集输出过大': 'server.reason.collectorOutputTooLarge',
      '采集已取消': 'server.reason.collectorCancelled',
      '采集失败': 'server.reason.collectorFailed',
      '采集连接中断': 'server.reason.collectorConnectionLost',
      '本机未找到 SSH 客户端': 'server.reason.sshClientNotFound',
      '无法启动 SSH 客户端': 'server.reason.sshClientStartFailed',
      '免密 sudo 不可用': 'server.reason.passwordlessSudoUnavailable',
      '没有 sudo 权限': 'server.reason.noSudoPermission',
      'SSH 关机失败': 'server.reason.shutdownFailed',
      '关机操作已取消': 'server.reason.shutdownCancelled',
      '关机连接中断': 'server.reason.shutdownConnectionLost',
      '远端关机命令不可用': 'server.reason.shutdownCommandUnavailable',
      '需要主机所有者权限': 'server.reason.ownerRequired',
      '拒绝跨站请求': 'server.reason.crossSiteRejected',
      '未知主机': 'server.reason.unknownHost',
      '没有这个端点': 'server.reason.endpointNotFound',
      '主机监控内部错误': 'server.reason.internalError',
      '请求体过大': 'server.reason.payloadTooLarge',
      '发送网络唤醒包失败': 'server.reason.wolSendFailed',
      '发送网络唤醒包超时': 'server.reason.wolSendTimeout',
      '读取请求体超时': 'server.reason.requestBodyTimeout',
      '请求体未完整读取': 'server.reason.requestBodyIncomplete',
      '读取请求体失败': 'server.reason.requestBodyReadFailed',
      '主机监控已停止': 'server.reason.hostMonitorStopped',
      '电源控制已停止': 'server.reason.powerStopped',
      '请求体不是合法 JSON': 'server.reason.invalidJsonBody',
      '请求体不能为空': 'server.reason.emptyBody',
      '请求体必须是 JSON 对象': 'server.reason.jsonObjectRequired',
      '请求已中止': 'server.reason.requestAborted',
    };

    function serverReasonText(text, t) {
      const original = nonEmptyString(text);
      if (!original) return '';
      let candidate = original;
      let key = SERVER_REASON_KEYS[candidate];
      if (!key && /。$/.test(candidate)) {
        candidate = candidate.slice(0, candidate.length - 1);
        key = SERVER_REASON_KEYS[candidate];
      }
      if (key) return t(key);
      const sshExit = /^SSH 连接失败[（(]退出码 (\d+)[）)]$/.exec(candidate);
      if (sshExit) return t('server.reason.sshExit', { code: sshExit[1] });
      const shutdownExit = /^关机命令失败[（(]退出码 (\d+)[）)]$/.exec(candidate);
      if (shutdownExit) return t('server.reason.shutdownExit', { code: shutdownExit[1] });
      return original;
    }
    // server reason localization end

    function errorTitleText(error, t) {
      return error.source === 'refresh' ? t('error.refreshTitle') : t('error.loadTitle');
    }

    function errorMessageText(error, t) {
      if (error.kind === 'timeout') return t('error.timeout');
      if (error.kind === 'http') {
        if (error.status === 401) return t('error.http401');
        if (error.status === 403) return t('error.http403');
        return t('error.http', { status: isFiniteNumber(error.status) ? error.status : '?' });
      }
      if (error.kind === 'json') return t('error.json');
      if (error.kind === 'invalid') return t('error.invalid');
      return t('error.network');
    }

    async function requestState(url, options) {
      const controller = new AbortController();
      let timedOut = false;
      const external = options.signal;
      const onExternalAbort = function () { controller.abort(); };
      const timer = setTimeout(function () {
        timedOut = true;
        controller.abort();
      }, options.timeoutMs);
      if (external) {
        if (external.aborted) {
          clearTimeout(timer);
          throw requestError('aborted');
        }
        external.addEventListener('abort', onExternalAbort, { once: true });
      }
      try {
        let response;
        try {
          const fetchOptions = {
            method: options.method,
            credentials: 'same-origin',
            cache: 'no-store',
            signal: controller.signal,
          };
          if (options.method === 'POST') {
            fetchOptions.headers = { 'content-type': 'application/json' };
            fetchOptions.body = '{}';
          }
          response = await fetch(url, fetchOptions);
        } catch (err) {
          if (timedOut) throw requestError('timeout');
          if (external && external.aborted) throw requestError('aborted');
          throw requestError('network');
        }
        if (!response.ok) {
          const detail = await readErrorDetail(response);
          if (timedOut) throw requestError('timeout');
          if (external && external.aborted) throw requestError('aborted');
          throw requestError('http', { status: response.status, detail: detail || undefined });
        }
        let payload;
        try {
          payload = await response.json();
        } catch (err) {
          if (timedOut) throw requestError('timeout');
          if (external && external.aborted) throw requestError('aborted');
          throw requestError('json');
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw requestError('invalid');
        }
        if (payload.ok !== true) {
          let detail = null;
          if (payload.error && typeof payload.error === 'object' && typeof payload.error.message === 'string') detail = payload.error.message;
          else if (typeof payload.error === 'string') detail = payload.error;
          else if (typeof payload.message === 'string') detail = payload.message;
          throw requestError('invalid', { detail: detail || undefined });
        }
        if (!Array.isArray(payload.hosts)) throw requestError('invalid');
        return {
          ok: true,
          generatedAt: payload.generatedAt,
          refreshedAt: payload.refreshedAt,
          intervalMs: payload.intervalMs,
          hosts: payload.hosts.filter(function (host) { return host && typeof host === 'object'; }),
        };
      } finally {
        clearTimeout(timer);
        if (external) external.removeEventListener('abort', onExternalAbort);
      }
    }

    function powerErrorDetails(errorInfo, t) {
      const info = errorInfo && typeof errorInfo === 'object' ? errorInfo : {};
      const message = nonEmptyString(info.message);
      if (typeof info.code === 'string' && info.code !== '') {
        const key = POWER_ERROR_KEYS[info.code];
        if (key) {
          const text = t(key);
          let detail = null;
          if (info.code === 'SHUTDOWN_FAILED' && message) {
            const localized = serverReasonText(message, t);
            if (localized && localized !== text) detail = localized;
          }
          return { text: text, detail: detail };
        }
        if (message) return { text: serverReasonText(message, t), detail: null };
        return { text: t('power.errorGeneric'), detail: null };
      }
      if (info.kind === 'timeout') return { text: t('power.errorTimeout'), detail: null };
      if (info.kind === 'network') return { text: t('power.errorNetwork'), detail: null };
      if (info.kind === 'http') {
        if (info.status === 401) return { text: t('error.http401'), detail: null };
        if (info.status === 403) return { text: t('error.http403'), detail: null };
        return { text: t('power.errorHttp', { status: isFiniteNumber(info.status) ? info.status : '?' }), detail: null };
      }
      if (info.kind === 'json' || info.kind === 'invalid') {
        return { text: message ? serverReasonText(message, t) : t('power.errorInvalid'), detail: null };
      }
      return { text: message ? serverReasonText(message, t) : t('power.errorGeneric'), detail: null };
    }

    async function requestPower(hostId, action) {
      const controller = new AbortController();
      const timeoutMs = action === 'shutdown' ? POWER_SHUTDOWN_TIMEOUT_MS : POWER_WAKE_TIMEOUT_MS;
      let timedOut = false;
      const timer = setTimeout(function () {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        let response;
        try {
          response = await fetch(POWER_URL, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ hostId: hostId, action: action }),
            signal: controller.signal,
          });
        } catch (err) {
          if (timedOut) return { ok: false, error: { kind: 'timeout' } };
          return { ok: false, error: { kind: 'network' } };
        }
        let payload = null;
        let parseFailed = false;
        try {
          payload = await response.json();
        } catch (err) {
          parseFailed = true;
        }
        if (timedOut) return { ok: false, error: { kind: 'timeout' } };
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          if (response.ok && payload.ok === true) return { ok: true };
          if (payload.ok === false && payload.error && typeof payload.error === 'object') {
            return {
              ok: false,
              error: {
                code: nonEmptyString(payload.error.code),
                message: nonEmptyString(payload.error.message),
              },
            };
          }
        }
        if (!response.ok) return { ok: false, error: { kind: 'http', status: response.status } };
        if (parseFailed) return { ok: false, error: { kind: 'json' } };
        return { ok: false, error: { kind: 'invalid' } };
      } finally {
        clearTimeout(timer);
      }
    }

    function useHostMonitor() {
      const [state, setState] = useState({ data: null, error: null, loaded: false, refreshing: false });
      const intervalRef = useRef(DEFAULT_INTERVAL_MS);
      const engineRef = useRef(null);

      useEffect(function () {
        let disposed = false;
        let timer = null;
        let active = null;

        function clearTimer() {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        }

        function schedule(delay) {
          clearTimer();
          if (disposed) return;
          if (typeof document !== 'undefined' && document.hidden) return;
          timer = setTimeout(function () {
            timer = null;
            void run('poll');
          }, delay);
        }

        function finishSuccess(next) {
          intervalRef.current = clampInterval(next.intervalMs);
          setState({ data: next, error: null, loaded: true, refreshing: false });
        }

        function finishFailure(errorInfo) {
          setState(function (prev) {
            return { data: prev.data, error: errorInfo, loaded: true, refreshing: false };
          });
        }

        async function run(kind) {
          if (disposed) return;
          if (typeof document !== 'undefined' && document.hidden) return;
          const busy = kind !== 'poll';
          if (active) {
            if (!busy) return;
            const previous = active;
            active = null;
            previous.cancelled = true;
            previous.controller.abort();
          }
          clearTimer();
          const request = { controller: new AbortController(), kind: kind, cancelled: false };
          active = request;
          if (busy) {
            setState(function (prev) {
              return { data: prev.data, error: prev.error, loaded: prev.loaded, refreshing: true };
            });
          }
          let next = null;
          let failure = null;
          try {
            next = await requestState(kind === 'refresh' ? REFRESH_URL : STATE_URL, {
              method: kind === 'refresh' ? 'POST' : 'GET',
              signal: request.controller.signal,
              timeoutMs: kind === 'refresh' ? REFRESH_TIMEOUT_MS : STATE_TIMEOUT_MS,
            });
          } catch (err) {
            if (!request.cancelled) failure = normalizeRequestError(err);
          }
          if (disposed || request.cancelled) return;
          if (active === request) active = null;
          if (next !== null) {
            finishSuccess(next);
          } else {
            const errorInfo = failure || { kind: 'network' };
            errorInfo.source = kind === 'refresh' ? 'refresh' : 'poll';
            finishFailure(errorInfo);
          }
          schedule(intervalRef.current);
        }

        function onVisibilityChange() {
          if (disposed) return;
          if (typeof document !== 'undefined' && document.hidden) {
            clearTimer();
            if (active) {
              const previous = active;
              active = null;
              previous.cancelled = true;
              previous.controller.abort();
              if (previous.kind !== 'poll') {
                setState(function (prev) {
                  return { data: prev.data, error: prev.error, loaded: prev.loaded, refreshing: false };
                });
              }
            }
            return;
          }
          void run('poll');
        }

        engineRef.current = {
          run: function (kind) { void run(kind); },
        };
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange);
        }
        void run('poll');

        return function cleanup() {
          disposed = true;
          clearTimer();
          if (active) {
            active.cancelled = true;
            active.controller.abort();
            active = null;
          }
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
          }
          engineRef.current = null;
        };
      }, []);

      const refresh = useCallback(function () {
        const engine = engineRef.current;
        if (engine) engine.run('refresh');
      }, []);

      const retry = useCallback(function () {
        const engine = engineRef.current;
        if (!engine) return;
        const kind = state.error && state.error.source === 'refresh' ? 'refresh' : 'retry';
        engine.run(kind);
      }, [state.error]);

      return {
        data: state.data,
        error: state.error,
        loaded: state.loaded,
        refreshing: state.refreshing,
        refresh: refresh,
        retry: retry,
      };
    }

    function SidebarIcon(props) {
      const size = isFiniteNumber(props.size) && props.size > 0 ? props.size : 20;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('rect', { x: 4.5, y: 6.5, width: 27, height: 18, rx: 3, stroke: 'currentColor', strokeWidth: 2.2 }),
        h('path', { d: 'M13 29.5h10', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
        h('path', { d: 'M18 24.5v5', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
        h('path', { d: 'M8.5 15.6h4l2.2-4.1 3.3 8 2.4-5 1.8 1.1h5.3', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' })
      );
    }

    function LevelTag(props) {
      const level = props.level;
      if (level !== 'warn' && level !== 'error') return null;
      return h('span', { className: 'hm-level-tag', 'data-level': level }, levelText(level, props.t));
    }

    function ProgressBar(props) {
      const value = props.value;
      const hasValue = isFiniteNumber(value);
      const clamped = hasValue ? Math.max(0, Math.min(100, value)) : 0;
      const ariaNow = hasValue ? Math.round(clamped * 10) / 10 : undefined;
      return h('div', {
        className: 'hm-bar',
        role: 'progressbar',
        'aria-label': props.ariaLabel,
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': ariaNow,
        'aria-valuetext': props.valueText,
      }, h('span', { className: 'hm-bar-fill', style: { width: clamped + '%' } }));
    }

    function EmptySection(props) {
      return h('div', { className: 'hm-metric' },
        h('div', { className: 'hm-metric-head' },
          h('h3', { className: 'hm-metric-title' }, props.title)
        ),
        h('span', { className: 'hm-empty' }, props.t('section.empty'))
      );
    }

    function buildMetrics(host, t, locale) {
      const cpu = host.cpu && typeof host.cpu === 'object' ? host.cpu : null;
      const memory = host.memory && typeof host.memory === 'object' ? host.memory : null;
      const disks = Array.isArray(host.disks) ? host.disks.filter(function (disk) { return disk && typeof disk === 'object'; }) : [];
      const sensors = Array.isArray(host.temperatures) ? host.temperatures.filter(function (sensor) { return sensor && typeof sensor === 'object'; }) : [];

      let cpuSection = null;
      if (cpu) {
        const usage = isFiniteNumber(cpu.usagePercent) ? cpu.usagePercent : null;
        const level = percentLevel(usage);
        const usageText = formatPercent(usage, t);
        const model = nonEmptyString(cpu.model);
        const coresText = isFiniteNumber(cpu.cores) ? t('cpu.cores', { count: cpu.cores }) : t('value.na');
        const loadText = t('cpu.load', {
          one: formatNumber(cpu.load1, 2, t),
          five: formatNumber(cpu.load5, 2, t),
          fifteen: formatNumber(cpu.load15, 2, t),
        });
        cpuSection = h('div', { className: 'hm-metric', title: model || undefined },
          h('div', { className: 'hm-metric-head' },
            h('h3', { className: 'hm-metric-title' }, t('section.cpu')),
            h('span', { className: 'hm-metric-state' },
              h(LevelTag, { level: level, t: t }),
              h('span', { className: 'hm-metric-value' }, usageText)
            )
          ),
          h(ProgressBar, { value: usage, ariaLabel: t('cpu.aria'), valueText: levelAriaValue(usageText, level, t) }),
          h('div', { className: 'hm-metric-sub' },
            h('span', null, coresText),
            h('span', { title: t('cpu.loadTitle') }, loadText)
          )
        );
      } else {
        cpuSection = h(EmptySection, { title: t('section.cpu'), t: t });
      }

      let memorySection = null;
      if (memory) {
        const memPercent = resolvePercent(memory.usagePercent, memory.usedBytes, memory.totalBytes);
        const memLevel = percentLevel(memPercent);
        const memText = formatPercent(memPercent, t);
        const swapVisible = (isFiniteNumber(memory.swapTotalBytes) && memory.swapTotalBytes > 0) || (isFiniteNumber(memory.swapUsedBytes) && memory.swapUsedBytes > 0);
        let swapBlock = null;
        if (swapVisible) {
          const swapPercent = resolvePercent(memory.swapUsagePercent, memory.swapUsedBytes, memory.swapTotalBytes);
          const swapLevel = percentLevel(swapPercent);
          const swapText = formatPercent(swapPercent, t);
          swapBlock = h('div', { className: 'hm-submetric' },
            h('div', { className: 'hm-metric-head' },
              h('h3', { className: 'hm-metric-title' }, t('swap.label')),
              h('span', { className: 'hm-metric-state' },
                h(LevelTag, { level: swapLevel, t: t }),
                h('span', { className: 'hm-metric-value' }, swapText)
              )
            ),
            h(ProgressBar, { value: swapPercent, ariaLabel: t('swap.aria'), valueText: levelAriaValue(swapText, swapLevel, t) }),
            h('div', { className: 'hm-metric-sub' },
              h('span', null, t('usage.usedOfTotal', { used: formatBytes(memory.swapUsedBytes, t), total: formatBytes(memory.swapTotalBytes, t) }))
            )
          );
        }
        memorySection = h('div', { className: 'hm-metric' },
          h('div', { className: 'hm-metric-head' },
            h('h3', { className: 'hm-metric-title' }, t('section.memory')),
            h('span', { className: 'hm-metric-state' },
              h(LevelTag, { level: memLevel, t: t }),
              h('span', { className: 'hm-metric-value' }, memText)
            )
          ),
          h(ProgressBar, { value: memPercent, ariaLabel: t('memory.aria'), valueText: levelAriaValue(memText, memLevel, t) }),
          h('div', { className: 'hm-metric-sub' },
            h('span', null, t('usage.usedOfTotal', { used: formatBytes(memory.usedBytes, t), total: formatBytes(memory.totalBytes, t) }))
          ),
          swapBlock
        );
      } else {
        memorySection = h(EmptySection, { title: t('section.memory'), t: t });
      }

      let diskSection = null;
      if (disks.length > 0) {
        const rows = disks.map(function (disk, index) {
          const mount = nonEmptyString(disk.mount) || t('value.na');
          const percent = resolvePercent(disk.usagePercent, disk.usedBytes, disk.totalBytes);
          const level = percentLevel(percent);
          const percentText = formatPercent(percent, t);
          const extras = [];
          if (nonEmptyString(disk.device)) extras.push(disk.device);
          if (nonEmptyString(disk.fsType)) extras.push(disk.fsType);
          const diskTitle = extras.length > 0 ? extras.join(' · ') : undefined;
          return h('li', { key: mount + ':' + String(index), className: 'hm-disk' },
            h('div', { className: 'hm-disk-head' },
              h('span', { className: 'hm-mount', title: diskTitle }, mount),
              h('span', { className: 'hm-metric-state' },
                h(LevelTag, { level: level, t: t }),
                h('span', { className: 'hm-metric-value hm-disk-pct' }, percentText)
              )
            ),
            h(ProgressBar, { value: percent, ariaLabel: t('disk.aria', { mount: mount }), valueText: levelAriaValue(percentText, level, t) }),
            h('div', { className: 'hm-disk-sub' },
              t('usage.usedOfTotal', { used: formatBytes(disk.usedBytes, t), total: formatBytes(disk.totalBytes, t) })
            )
          );
        });
        diskSection = h('div', { className: 'hm-metric' },
          h('div', { className: 'hm-metric-head' },
            h('h3', { className: 'hm-metric-title' }, t('section.disk'))
          ),
          h('ul', { className: 'hm-disks', 'aria-label': t('section.disk') }, rows)
        );
      } else {
        diskSection = h(EmptySection, { title: t('section.disk'), t: t });
      }

      let tempSection = null;
      const sortedTemps = sortTemperatures(sensors);
      if (sortedTemps.length > 0) {
        const rows = sortedTemps.map(function (sensor, index) {
          const kind = tempKind(sensor.kind);
          const label = sensorDisplayName(sensor, locale, t);
          const level = temperatureLevel(sensor.celsius);
          const rawTitle = sensorRawTitle(sensor);
          return h('div', {
            key: kind + ':' + label + ':' + String(index),
            className: 'hm-temp',
            'data-level': level,
            title: rawTitle,
          },
            h('span', { className: 'hm-temp-label' }, label),
            h('span', { className: 'hm-temp-state' },
              h(LevelTag, { level: level, t: t }),
              h('span', { className: 'hm-temp-value' }, formatTemperature(sensor.celsius, t))
            )
          );
        });
        tempSection = h('div', { className: 'hm-metric' },
          h('div', { className: 'hm-metric-head' },
            h('h3', { className: 'hm-metric-title' }, t('section.temp'))
          ),
          h('div', { className: 'hm-temps' }, rows)
        );
      } else {
        tempSection = h(EmptySection, { title: t('section.temp'), t: t });
      }

      return h('div', { className: 'hm-metrics' }, cpuSection, memorySection, diskSection, tempSection);
    }

    function buildFooter(host, t) {
      const uptimeText = formatUptime(host.uptimeSec, t);
      const osText = nonEmptyString(host.os) || t('value.na');
      const kernelText = nonEmptyString(host.kernel) || t('value.na');
      return h('div', { className: 'hm-card-footer' },
        h('div', { className: 'hm-foot-uptime' }, t('host.uptime', { value: uptimeText })),
        h('div', { className: 'hm-foot-row' },
          h('span', null, t('host.os', { value: osText })),
          h('span', null, t('host.kernel', { value: kernelText }))
        )
      );
    }

    function ShutdownDialog(props) {
      const t = props.t;
      const pending = Boolean(props.pending);
      const offline = Boolean(props.offline);
      const dialogRef = useRef(null);
      const cancelRef = useRef(null);
      const liveRef = useRef({ pending: pending, onCancel: props.onCancel });
      liveRef.current.pending = pending;
      liveRef.current.onCancel = props.onCancel;

      useEffect(function () {
        const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
        if (cancelRef.current && typeof cancelRef.current.focus === 'function') cancelRef.current.focus();
        function onKeyDown(event) {
          if (event.defaultPrevented || event.isComposing) return;
          if (event.ctrlKey || event.altKey || event.metaKey) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            if (!liveRef.current.pending && typeof liveRef.current.onCancel === 'function') liveRef.current.onCancel();
            return;
          }
          if (event.key !== 'Tab') return;
          const container = dialogRef.current;
          if (!container) return;
          const focusables = Array.prototype.slice.call(container.querySelectorAll('button:not([disabled])'));
          if (focusables.length === 0) {
            event.preventDefault();
            if (typeof container.focus === 'function') container.focus();
            return;
          }
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = document.activeElement;
          if (!container.contains(active)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
            return;
          }
          if (event.shiftKey) {
            if (active === first || active === container) {
              event.preventDefault();
              last.focus();
            }
          } else if (active === last || active === container) {
            event.preventDefault();
            first.focus();
          }
        }
        document.addEventListener('keydown', onKeyDown);
        return function cleanup() {
          document.removeEventListener('keydown', onKeyDown);
          if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
            try {
              previousFocus.focus({ preventScroll: true });
            } catch (err) {
              try { previousFocus.focus(); } catch (err2) { /* ignore */ }
            }
          }
        };
      }, []);

      useEffect(function () {
        if (pending && dialogRef.current && typeof dialogRef.current.focus === 'function') {
          dialogRef.current.focus();
        }
      }, [pending]);

      function handleOverlayClick(event) {
        if (pending) return;
        if (event.target === event.currentTarget && typeof props.onCancel === 'function') props.onCancel();
      }

      const host = props.host || {};
      const name = nonEmptyString(host.name) || nonEmptyString(host.id) || t('value.na');
      const address = nonEmptyString(host.address) || nonEmptyString(host.host) || t('value.na');
      return h('div', { className: 'hm-overlay', role: 'presentation', onClick: handleOverlayClick },
        h('div', {
          className: 'hm-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'hm-shutdown-dialog-title',
          'aria-describedby': 'hm-shutdown-dialog-desc',
          'aria-busy': pending ? 'true' : undefined,
          tabIndex: -1,
          ref: dialogRef,
        },
          h('h2', { className: 'hm-dialog-title', id: 'hm-shutdown-dialog-title' },
            t('power.dialogTitle', { name: name, address: address })
          ),
          h('p', { className: 'hm-dialog-body', id: 'hm-shutdown-dialog-desc' }, t('power.dialogBody')),
          offline && !pending ? h('p', { className: 'hm-dialog-warning', role: 'status' }, t('power.dialogOffline')) : null,
          h('div', { className: 'hm-dialog-actions' },
            h('button', {
              type: 'button',
              className: 'hm-btn',
              ref: cancelRef,
              onClick: props.onCancel,
              disabled: pending,
            }, t('power.dialogCancel')),
            h('button', {
              type: 'button',
              className: 'hm-btn hm-btn-danger',
              onClick: props.onConfirm,
              disabled: pending || offline,
              'aria-busy': pending ? 'true' : undefined,
            }, pending ? t('power.pending') : t('power.dialogConfirm'))
          )
        )
      );
    }

    function HostCard(props) {
      const host = props.host;
      const t = props.t;
      const locale = props.locale;
      const status = statusOf(host);
      const isOnline = status === 'online';
      const isOffline = status === 'offline';

      const idText = nonEmptyString(host.id) || t('value.na');
      const nameText = nonEmptyString(host.name) || idText;
      const hostname = nonEmptyString(host.hostname);
      const hostTarget = nonEmptyString(host.host);
      const address = nonEmptyString(host.address);
      const displayHost = hostname || hostTarget || address || t('value.na');
      let showAddress = null;
      if (address && address !== displayHost) showAddress = address;
      else if (hostTarget && hostTarget !== displayHost) showAddress = hostTarget;
      const titleHost = hostTarget && hostTarget !== displayHost ? hostTarget : undefined;

      const checkedText = formatTime(host.checkedAt, locale, true, t);
      const lastOnlineAt = isFiniteNumber(host.lastOnlineAt) ? host.lastOnlineAt : host.sampledAt;
      const lastOnlineText = formatTime(lastOnlineAt, locale, true, t);
      const latencyText = isFiniteNumber(host.latencyMs) ? t('host.latency', { ms: Math.round(host.latencyMs) }) : null;

      const entry = props.power && typeof props.power === 'object' ? props.power : null;
      const pendingAction = entry && (entry.pending === 'wake' || entry.pending === 'shutdown') ? entry.pending : null;
      const feedback = entry && entry.feedback && typeof entry.feedback === 'object' ? entry.feedback : null;

      const wakeAria = t('power.wakeAria', { name: nameText });
      const shutdownAria = t('power.shutdownAria', { name: nameText });
      let actionButton = null;
      if (pendingAction !== null) {
        const pendingIsShutdown = pendingAction === 'shutdown';
        actionButton = h('button', {
          type: 'button',
          className: pendingIsShutdown ? 'hm-btn hm-power-btn hm-btn-danger' : 'hm-btn hm-power-btn hm-btn-wake',
          disabled: true,
          'aria-busy': 'true',
          'aria-label': t('power.pendingAria', { name: nameText }),
          title: pendingIsShutdown ? shutdownAria : wakeAria,
        }, t('power.pending'));
      } else if (isOnline) {
        actionButton = h('button', {
          type: 'button',
          className: 'hm-btn hm-power-btn hm-btn-danger',
          onClick: function () { props.onShutdown(host); },
          'aria-label': shutdownAria,
          title: shutdownAria,
        }, t('power.shutdown'));
      } else if (isOffline) {
        actionButton = h('button', {
          type: 'button',
          className: 'hm-btn hm-power-btn hm-btn-wake',
          onClick: function () { props.onWake(host); },
          'aria-label': wakeAria,
          title: wakeAria,
        }, t('power.wake'));
      } else {
        actionButton = h('button', {
          type: 'button',
          className: 'hm-btn hm-power-btn',
          disabled: true,
          'aria-label': t('power.checkingAria'),
          title: t('power.checkingAria'),
        }, t('status.checking'));
      }

      let feedbackNode = null;
      if (feedback) {
        const isError = feedback.kind === 'error';
        let feedbackText = '';
        let feedbackDetail = null;
        if (isError) {
          const details = powerErrorDetails(feedback.error, t);
          feedbackText = details.text;
          feedbackDetail = details.detail;
        } else {
          feedbackText = t(feedback.action === 'shutdown' ? 'power.shutdownSuccess' : 'power.wakeSuccess');
        }
        feedbackNode = h('div', {
          className: 'hm-power-feedback',
          'data-kind': isError ? 'error' : 'success',
          role: isError ? 'alert' : 'status',
        },
          h('span', null, feedbackText),
          feedbackDetail ? h('span', { className: 'hm-power-feedback-detail' }, feedbackDetail) : null
        );
      }

      const times = h('div', { className: 'hm-times' },
        h('span', null, t('host.checked', { time: checkedText })),
        isOnline && latencyText ? h('span', null, latencyText) : null,
        isOffline ? h('span', null, t('host.lastOnline', { time: lastOnlineText })) : null
      );

      let body = null;
      let metrics = null;
      let footer = null;
      if (isOffline) {
        const rawError = nonEmptyString(host.error);
        const errorText = rawError ? serverReasonText(rawError, t) : t('host.errorUnknown');
        body = h('div', { className: 'hm-host-error' },
          h('span', { className: 'hm-error-label' }, t('host.errorLabel')),
          errorText
        );
      } else if (!isOnline) {
        body = h('div', { className: 'hm-checking' },
          h('span', { className: 'hm-dot hm-pulse', 'aria-hidden': 'true' }),
          h('span', null, t('host.detecting'))
        );
      } else {
        metrics = buildMetrics(host, t, locale);
        footer = buildFooter(host, t);
      }

      return h('li', { id: props.cardId, className: 'hm-card', 'data-status': status },
        h('div', { className: 'hm-card-head' },
          h('div', { className: 'hm-node' },
            h('span', { className: 'hm-node-id' }, idText),
            h('h2', { className: 'hm-node-name' }, nameText)
          ),
          h('div', { className: 'hm-card-actions' },
            h('span', { className: 'hm-badge', 'data-status': status },
              h('span', { className: 'hm-dot', 'aria-hidden': 'true' }),
              t('status.' + status)
            ),
            actionButton
          )
        ),
        h('div', { className: 'hm-host-meta' },
          h('span', { className: 'hm-hostname', title: titleHost }, displayHost),
          showAddress ? h('code', { className: 'hm-ip', title: hostTarget || undefined }, showAddress) : null
        ),
        times,
        feedbackNode,
        body,
        metrics,
        footer
      );
    }

    function HostMonitorPanel(props) {
      const face = props.face;
      const snapshot = useSyncExternalStore(face.subscribe, face.getSnapshot, face.getSnapshot);
      const t = face.t;
      const locale = snapshot && typeof snapshot.active === 'string' ? snapshot.active : undefined;
      const monitor = useHostMonitor();
      const data = monitor.data;
      const error = monitor.error;
      const loaded = monitor.loaded;
      const refreshing = monitor.refreshing;
      const hosts = data && Array.isArray(data.hosts) ? data.hosts : [];
      const initialLoading = !loaded || (!data && refreshing);

      const [powerState, setPowerState] = useState({});
      const [dialogHost, setDialogHost] = useState(null);
      const mountedRef = useRef(true);
      const pendingPowerRef = useRef({});
      const confirmingRef = useRef(false);
      const timersRef = useRef(null);
      if (timersRef.current === null) timersRef.current = new Set();

      useEffect(function () {
        mountedRef.current = true;
        const timers = timersRef.current;
        return function () {
          mountedRef.current = false;
          timers.forEach(function (timer) { clearTimeout(timer); });
          timers.clear();
        };
      }, []);

      useEffect(function () {
        if (!data) return;
        const statusById = {};
        for (let i = 0; i < hosts.length; i += 1) statusById[hosts[i].id] = statusOf(hosts[i]);
        const now = Date.now();
        setPowerState(function (prev) {
          let changed = false;
          const next = {};
          const keys = Object.keys(prev);
          for (let i = 0; i < keys.length; i += 1) {
            const hostId = keys[i];
            const entry = prev[hostId];
            const status = statusById[hostId];
            if (status === undefined) {
              changed = true;
              continue;
            }
            if (entry && entry.pending) {
              next[hostId] = entry;
              continue;
            }
            const feedback = entry ? entry.feedback : null;
            if (!feedback) {
              changed = true;
              continue;
            }
            if (feedback.statusAt !== status || now - feedback.at > POWER_FEEDBACK_TTL_MS) {
              changed = true;
              continue;
            }
            next[hostId] = entry;
          }
          return changed ? next : prev;
        });
      }, [data]);

      let onlineCount = 0;
      let offlineCount = 0;
      let checkingCount = 0;
      for (let i = 0; i < hosts.length; i += 1) {
        const status = statusOf(hosts[i]);
        if (status === 'online') onlineCount += 1;
        else if (status === 'offline') offlineCount += 1;
        else checkingCount += 1;
      }

      const hasRefreshTime = data && isFiniteNumber(data.refreshedAt) && data.refreshedAt > 0;
      const refreshTimeText = hasRefreshTime ? formatTime(data.refreshedAt, locale, false, t) : null;
      const refreshTimeTitle = hasRefreshTime ? formatTime(data.refreshedAt, locale, true, t) : undefined;
      const refreshLabel = refreshing ? t('refresh.pending') : t('refresh.action');

      const summaryChildren = [
        h('span', { key: 'online', className: 'hm-summary-item', 'data-status': 'online' },
          h('span', { className: 'hm-dot', 'aria-hidden': 'true' }),
          t('summary.online', { count: onlineCount })
        ),
        h('span', { key: 'offline', className: 'hm-summary-item', 'data-status': 'offline' },
          h('span', { className: 'hm-dot', 'aria-hidden': 'true' }),
          t('summary.offline', { count: offlineCount })
        ),
      ];
      if (checkingCount > 0) {
        summaryChildren.push(h('span', { key: 'checking', className: 'hm-summary-item', 'data-status': 'checking' },
          h('span', { className: 'hm-dot', 'aria-hidden': 'true' }),
          t('summary.checking', { count: checkingCount })
        ));
      }
      summaryChildren.push(h('span', { key: 'total', className: 'hm-summary-total' }, t('summary.total', { count: hosts.length })));

      let banner = null;
      if (error) {
        const bannerDetail = error.detail ? serverReasonText(error.detail, t) : null;
        banner = h('div', { className: 'hm-banner', role: 'alert' },
          h('div', { className: 'hm-banner-body' },
            h('span', { className: 'hm-banner-title' }, errorTitleText(error, t)),
            h('span', { className: 'hm-banner-msg' }, errorMessageText(error, t)),
            bannerDetail ? h('span', { className: 'hm-banner-detail' }, bannerDetail) : null
          ),
          h('button', { type: 'button', className: 'hm-btn', onClick: monitor.retry, disabled: refreshing }, t('error.retry'))
        );
      }

      let content = null;
      if (initialLoading) {
        content = h('div', { className: 'hm-state', role: 'status', 'aria-live': 'polite' },
          h('div', { className: 'hm-state-title' },
            h('span', { className: 'hm-dot hm-pulse hm-state-dot', 'aria-hidden': 'true' }),
            h('span', null, t('loading.title'))
          ),
          h('span', { className: 'hm-state-hint' }, t('loading.hint'))
        );
      } else if (data && hosts.length > 0) {
        content = h('ul', { className: 'hm-grid', 'aria-label': t('host.listAria') },
          hosts.map(function (host, index) {
            return h(HostCard, {
              key: hostKey(host, index),
              cardId: hostCardId(index),
              host: host,
              t: t,
              locale: locale,
              power: powerState[host.id] || null,
              onWake: handleWake,
              onShutdown: handleShutdownClick,
            });
          })
        );
      } else if (data) {
        content = h('div', { className: 'hm-state' }, h('span', null, t('hosts.empty')));
      } else {
        content = h('div', { className: 'hm-state' },
          error ? h('span', { className: 'hm-state-hint' }, t('error.hint')) : h('span', null, t('hosts.empty'))
        );
      }

      function scheduleRefresh() {
        const timers = timersRef.current;
        const timer = setTimeout(function () {
          timers.delete(timer);
          if (!mountedRef.current) return;
          monitor.refresh();
        }, POWER_REFRESH_DELAY_MS);
        timers.add(timer);
      }

      async function runPower(host, action) {
        const hostId = host && typeof host.id === 'string' ? host.id : '';
        if (hostId === '' || pendingPowerRef.current[hostId]) return;
        pendingPowerRef.current[hostId] = true;
        const statusAt = statusOf(host);
        setPowerState(function (prev) {
          const next = Object.assign({}, prev);
          next[hostId] = { pending: action, feedback: null };
          return next;
        });
        let result;
        try {
          result = await requestPower(hostId, action);
        } catch (err) {
          result = { ok: false, error: { kind: 'network' } };
        }
        delete pendingPowerRef.current[hostId];
        if (!mountedRef.current) return;
        const at = Date.now();
        if (result && result.ok) {
          setPowerState(function (prev) {
            const next = Object.assign({}, prev);
            next[hostId] = {
              pending: null,
              feedback: { kind: 'success', action: action, at: at, statusAt: statusAt },
            };
            return next;
          });
          scheduleRefresh();
        } else {
          const errorInfo = result && result.error ? result.error : { kind: 'generic' };
          setPowerState(function (prev) {
            const next = Object.assign({}, prev);
            next[hostId] = {
              pending: null,
              feedback: { kind: 'error', action: action, at: at, statusAt: statusAt, error: errorInfo },
            };
            return next;
          });
        }
      }

      function handleWake(host) {
        void runPower(host, 'wake');
      }

      function handleShutdownClick(host) {
        const hostId = host && typeof host.id === 'string' ? host.id : '';
        if (hostId === '' || pendingPowerRef.current[hostId]) return;
        if (statusOf(host) !== 'online') return;
        setDialogHost({
          id: hostId,
          name: host.name,
          host: host.host,
          address: host.address,
          online: host.online,
        });
      }

      function handleDialogCancel() {
        if (!dialogHost) return;
        if (pendingPowerRef.current[dialogHost.id]) return;
        setDialogHost(null);
      }

      async function handleDialogConfirm() {
        const host = dialogHost;
        if (!host || confirmingRef.current) return;
        if (pendingPowerRef.current[host.id]) return;
        const current = hosts.find(function (h) { return h && h.id === host.id; }) || null;
        if (!current || statusOf(current) !== 'online') return;
        confirmingRef.current = true;
        try {
          await runPower(host, 'shutdown');
        } finally {
          confirmingRef.current = false;
          if (mountedRef.current) setDialogHost(null);
        }
      }

      function scrollToHostCard(index) {
        if (typeof document === 'undefined') return;
        const target = document.getElementById(hostCardId(index));
        if (!target || typeof target.scrollIntoView !== 'function') return;
        let smooth = true;
        try {
          if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
            smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          }
        } catch (err) {
          smooth = true;
        }
        target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
      }

      function overviewItem(host, index) {
        const status = statusOf(host);
        const idText = nonEmptyString(host.id) || t('value.na');
        const nameText = nonEmptyString(host.name) || idText;
        const showId = idText !== nameText;
        let detail = null;
        if (status === 'online') {
          const cpu = host.cpu && typeof host.cpu === 'object' ? host.cpu : null;
          const memory = host.memory && typeof host.memory === 'object' ? host.memory : null;
          const cpuPercent = cpu && isFiniteNumber(cpu.usagePercent) ? cpu.usagePercent : null;
          const memPercent = memory ? resolvePercent(memory.usagePercent, memory.usedBytes, memory.totalBytes) : null;
          const maxTemp = maxTemperatureCelsius(host.temperatures);
          detail = h('span', { className: 'hm-overview-metrics' },
            h('span', null, t('overview.cpu', { value: formatPercent(cpuPercent, t) })),
            h('span', null, t('overview.memory', { value: formatPercent(memPercent, t) })),
            h('span', null, t('overview.maxTemp', { value: maxTemp === null ? t('value.na') : formatTemperature(maxTemp, t) }))
          );
        } else {
          detail = h('span', { className: 'hm-overview-hint' }, status === 'offline' ? t('overview.offlineHint') : t('overview.checkingHint'));
        }
        return h('button', {
          key: hostKey(host, index),
          type: 'button',
          className: 'hm-overview-item',
          'data-status': status,
          onClick: function () { scrollToHostCard(index); },
        },
          h('span', { className: 'hm-overview-head' },
            h('span', { className: 'hm-dot', 'aria-hidden': 'true' }),
            showId ? h('span', { className: 'hm-overview-id' }, idText) : null,
            h('span', { className: 'hm-overview-name' }, nameText),
            h('span', { className: 'hm-overview-status' }, t('status.' + status))
          ),
          detail
        );
      }

      const dialogCurrentHost = dialogHost ? hosts.find(function (h) { return h && h.id === dialogHost.id; }) || null : null;
      const dialogOffline = Boolean(dialogHost && (!dialogCurrentHost || statusOf(dialogCurrentHost) !== 'online'));
      const dialogPending = Boolean(dialogHost && powerState[dialogHost.id] && powerState[dialogHost.id].pending);
      const dialogOpen = Boolean(dialogHost);
      const bgHiddenProps = dialogOpen ? { inert: true, 'aria-hidden': 'true' } : null;
      const overview = data && hosts.length > 0
        ? h('div', Object.assign({ className: 'hm-overview', role: 'group', 'aria-label': t('overview.aria') }, bgHiddenProps), hosts.map(overviewItem))
        : null;

      return h('section', { className: 'hm-panel', 'aria-label': t('title') },
        h('style', null, PANEL_CSS),
        h('header', Object.assign({ className: 'hm-header' }, bgHiddenProps),
          h('div', { className: 'hm-header-top' },
            h('h1', { className: 'hm-title' }, t('title')),
            data ? h('div', { className: 'hm-summary', role: 'status' }, summaryChildren) : null,
            h('button', {
              type: 'button',
              className: 'hm-btn hm-refresh-btn',
              onClick: monitor.refresh,
              disabled: refreshing || !loaded,
              'aria-busy': refreshing ? 'true' : undefined,
            }, refreshLabel)
          ),
          data ? h('div', { className: 'hm-header-sub' },
            h('span', { className: 'hm-refresh-time', title: refreshTimeTitle },
              refreshTimeText ? t('refresh.last', { time: refreshTimeText }) : t('refresh.never')
            )
          ) : null
        ),
        overview,
        h('div', Object.assign({ className: 'hm-scroll' }, bgHiddenProps), banner, content),
        dialogHost ? h(ShutdownDialog, {
          host: dialogHost,
          pending: dialogPending,
          offline: dialogOffline,
          onCancel: handleDialogCancel,
          onConfirm: handleDialogConfirm,
          t: t,
        }) : null
      );
    }

    const PANEL_CSS = [
      '.hm-panel,',
      '.hm-panel * { box-sizing: border-box; }',
      '.hm-panel {',
      '  display: flex;',
      '  flex-direction: column;',
      '  position: relative;',
      '  width: 100%;',
      '  height: 100%;',
      '  min-height: 0;',
      '  max-height: 100%;',
      '  overflow: hidden;',
      '  background: var(--dsw-alias-bg-base);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-family: inherit;',
      '  font-size: 14px;',
      '  line-height: 1.45;',
      '}',
      '.hm-header {',
      '  flex: none;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  padding: 16px 20px 12px;',
      '  border-bottom: .5px solid var(--dsw-alias-border-l2);',
      '}',
      '.hm-header-top {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 8px 12px;',
      '  min-width: 0;',
      '}',
      '.hm-title {',
      '  margin: 0;',
      '  font-size: 16px;',
      '  font-weight: 600;',
      '  line-height: 1.3;',
      '}',
      '.hm-summary {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 4px 12px;',
      '  min-width: 0;',
      '  font-size: 13px;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-summary-item {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  gap: 5px;',
      '  white-space: nowrap;',
      '}',
      '.hm-summary-total { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '.hm-dot {',
      '  display: inline-block;',
      '  flex: none;',
      '  width: 7px;',
      '  height: 7px;',
      '  border-radius: 50%;',
      '  background: var(--dsw-alias-state-idle-primary);',
      '}',
      '.hm-summary-item[data-status="online"] .hm-dot { background: var(--dsw-alias-state-success-primary); }',
      '.hm-summary-item[data-status="offline"] .hm-dot { background: var(--dsw-alias-state-error-primary); }',
      '.hm-summary-item[data-status="checking"] .hm-dot { background: var(--dsw-alias-state-idle-primary); }',
      '.hm-refresh-btn { margin-left: auto; }',
      '.hm-header-sub {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 4px 12px;',
      '  min-width: 0;',
      '}',
      '.hm-refresh-time {',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '}',
      '.hm-overview {',
      '  flex: none;',
      '  display: flex;',
      '  gap: 8px;',
      '  padding: 10px 20px;',
      '  overflow-x: auto;',
      '  border-bottom: .5px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-base);',
      '}',
      '.hm-overview-item {',
      '  appearance: none;',
      '  flex: 1 0 172px;',
      '  min-width: 172px;',
      '  display: flex;',
      '  flex-direction: column;',
      '  align-items: flex-start;',
      '  gap: 3px;',
      '  padding: 7px 10px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  border-radius: 8px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  color: var(--dsw-alias-label-primary);',
      '  font: inherit;',
      '  text-align: left;',
      '  cursor: pointer;',
      '  transition: background-color .15s ease, border-color .15s ease;',
      '}',
      '.hm-overview-item:hover {',
      '  border-color: var(--dsw-alias-brand-primary);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '}',
      '.hm-overview-item:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-brand-primary);',
      '  outline-offset: 2px;',
      '}',
      '.hm-overview-head {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 2px 6px;',
      '  width: 100%;',
      '  min-width: 0;',
      '}',
      '.hm-overview-id {',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
      '  font-size: 11px;',
      '}',
      '.hm-overview-name {',
      '  min-width: 0;',
      '  font-size: 12px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-overview-status {',
      '  margin-left: auto;',
      '  font-size: 11px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '  white-space: nowrap;',
      '}',
      '.hm-overview-item[data-status="online"] .hm-dot { background: var(--dsw-alias-state-success-primary); }',
      '.hm-overview-item[data-status="offline"] .hm-dot { background: var(--dsw-alias-state-error-primary); }',
      '.hm-overview-item[data-status="checking"] .hm-dot { background: var(--dsw-alias-state-idle-primary); }',
      '.hm-overview-metrics {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  gap: 1px 8px;',
      '  font-size: 11px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-overview-hint {',
      '  font-size: 11px;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-btn {',
      '  appearance: none;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  gap: 6px;',
      '  min-height: 32px;',
      '  padding: 0 14px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  border-radius: 8px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  color: var(--dsw-alias-label-primary);',
      '  font: inherit;',
      '  font-size: 13px;',
      '  font-weight: 500;',
      '  line-height: 1;',
      '  white-space: nowrap;',
      '  cursor: pointer;',
      '  transition: background-color .15s ease, border-color .15s ease;',
      '}',
      '.hm-btn:hover:not(:disabled) {',
      '  border-color: var(--dsw-alias-brand-primary);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '}',
      '.hm-btn:active:not(:disabled) { background: var(--dsw-alias-bg-overlay); }',
      '.hm-btn:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-brand-primary);',
      '  outline-offset: 2px;',
      '}',
      '.hm-btn:disabled {',
      '  cursor: default;',
      '  opacity: .55;',
      '}',
      '.hm-btn-wake {',
      '  color: var(--dsw-alias-label-primary);',
      '  border-color: var(--dsw-alias-brand-primary);',
      '}',
      '.hm-btn-danger {',
      '  color: var(--dsw-alias-label-primary);',
      '  border-color: var(--dsw-alias-state-error-primary);',
      '}',
      '.hm-btn-danger:hover:not(:disabled) {',
      '  border-color: var(--dsw-alias-state-error-primary);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));',
      '}',
      '.hm-btn-danger:focus-visible {',
      '  outline-color: var(--dsw-alias-state-error-primary);',
      '}',
      '.hm-power-btn {',
      '  padding: 0 12px;',
      '}',
      '.hm-scroll {',
      '  flex: 1 1 auto;',
      '  min-height: 0;',
      '  overflow-x: hidden;',
      '  overflow-y: auto;',
      '  padding: 16px 20px 24px;',
      '}',
      '.hm-banner {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 10px 12px;',
      '  margin: 0 0 14px;',
      '  padding: 12px 14px;',
      '  border: 1px solid var(--dsw-alias-state-error-primary);',
      '  border-radius: 8px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '}',
      '.hm-banner-body {',
      '  display: flex;',
      '  flex: 1 1 220px;',
      '  flex-direction: column;',
      '  gap: 2px;',
      '  min-width: 0;',
      '}',
      '.hm-banner-title {',
      '  font-size: 13px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.hm-banner-msg {',
      '  font-size: 13px;',
      '  color: var(--dsw-alias-label-primary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-banner-detail {',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-state {',
      '  display: flex;',
      '  flex-direction: column;',
      '  align-items: center;',
      '  justify-content: center;',
      '  gap: 8px;',
      '  min-height: 200px;',
      '  padding: 32px 16px;',
      '  text-align: center;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-size: 13px;',
      '}',
      '.hm-state-title {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  color: var(--dsw-alias-label-primary);',
      '  font-weight: 500;',
      '}',
      '.hm-state-hint {',
      '  max-width: 460px;',
      '  font-size: 12px;',
      '  line-height: 1.6;',
      '  color: var(--dsw-alias-label-secondary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-state-dot { background: var(--dsw-alias-brand-primary); }',
      '.hm-grid {',
      '  display: grid;',
      '  grid-template-columns: minmax(0, 1fr);',
      '  gap: 14px;',
      '  align-items: start;',
      '  margin: 0;',
      '  padding: 0;',
      '  list-style: none;',
      '}',
      '@media (min-width: 1000px) {',
      '  .hm-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
      '}',
      '@media (min-width: 1560px) {',
      '  .hm-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }',
      '}',
      '.hm-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 12px;',
      '  min-width: 0;',
      '  margin: 0;',
      '  scroll-margin-top: 12px;',
      '  padding: 16px;',
      '  border: .5px solid var(--dsw-alias-border-l1);',
      '  border-radius: 10px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '}',
      '.hm-card-head {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: flex-start;',
      '  justify-content: space-between;',
      '  gap: 10px;',
      '  min-width: 0;',
      '}',
      '.hm-node {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 6px 8px;',
      '  min-width: 0;',
      '}',
      '.hm-node-id {',
      '  flex: none;',
      '  padding: 1px 6px;',
      '  border-radius: 4px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '}',
      '.hm-node-name {',
      '  margin: 0;',
      '  min-width: 0;',
      '  font-size: 15px;',
      '  font-weight: 600;',
      '  line-height: 1.35;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-card-actions {',
      '  display: flex;',
      '  flex: none;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  justify-content: flex-end;',
      '  gap: 6px;',
      '  margin-left: auto;',
      '}',
      '.hm-badge {',
      '  display: inline-flex;',
      '  flex: none;',
      '  align-items: center;',
      '  gap: 6px;',
      '  padding: 3px 9px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  border-radius: 999px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 12px;',
      '  font-weight: 500;',
      '  line-height: 1.3;',
      '  white-space: nowrap;',
      '}',
      '.hm-badge[data-status="online"] .hm-dot { background: var(--dsw-alias-state-success-primary); }',
      '.hm-badge[data-status="offline"] .hm-dot { background: var(--dsw-alias-state-error-primary); }',
      '.hm-badge[data-status="checking"] .hm-dot { background: var(--dsw-alias-state-idle-primary); }',
      '.hm-host-meta {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  align-items: center;',
      '  gap: 4px 8px;',
      '  min-width: 0;',
      '  font-size: 13px;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-hostname {',
      '  min-width: 0;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-ip {',
      '  padding: 1px 6px;',
      '  border-radius: 4px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
      '  font-size: 12px;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-times {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  gap: 2px 12px;',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '}',
      '.hm-power-feedback {',
      '  margin: 0;',
      '  padding: 8px 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  border-radius: 8px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-power-feedback[data-kind="success"] { border-color: var(--dsw-alias-state-success-primary); }',
      '.hm-power-feedback[data-kind="error"] { border-color: var(--dsw-alias-state-error-primary); }',
      '.hm-power-feedback-detail {',
      '  display: block;',
      '  margin-top: 2px;',
      '  font-weight: 400;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-host-error {',
      '  margin: 0;',
      '  padding: 10px 12px;',
      '  border: 1px solid var(--dsw-alias-state-error-primary);',
      '  border-radius: 8px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 13px;',
      '  overflow-wrap: anywhere;',
      '  white-space: pre-wrap;',
      '}',
      '.hm-error-label {',
      '  display: block;',
      '  margin-bottom: 2px;',
      '  font-size: 12px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.hm-checking {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  padding: 10px 0 2px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-size: 13px;',
      '}',
      '.hm-metrics {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 12px;',
      '  min-width: 0;',
      '  padding-top: 12px;',
      '  border-top: .5px solid var(--dsw-alias-border-l1);',
      '}',
      '.hm-metric {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  min-width: 0;',
      '}',
      '.hm-metric-head {',
      '  display: flex;',
      '  align-items: baseline;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.hm-metric-title {',
      '  margin: 0;',
      '  font-size: 13px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-metric-state {',
      '  display: inline-flex;',
      '  flex: none;',
      '  align-items: center;',
      '  gap: 6px;',
      '}',
      '.hm-metric-value {',
      '  flex: none;',
      '  font-size: 14px;',
      '  font-weight: 600;',
      '  font-variant-numeric: tabular-nums;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.hm-level-tag {',
      '  display: inline-flex;',
      '  flex: none;',
      '  align-items: center;',
      '  gap: 4px;',
      '  padding: 1px 6px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  border-radius: 999px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 11px;',
      '  font-weight: 600;',
      '  line-height: 1.4;',
      '  white-space: nowrap;',
      '}',
      '.hm-level-tag::before {',
      '  content: "";',
      '  flex: none;',
      '  width: 6px;',
      '  height: 6px;',
      '  border-radius: 50%;',
      '  background: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-level-tag[data-level="warn"] { border-color: var(--dsw-alias-state-warn-primary); }',
      '.hm-level-tag[data-level="warn"]::before { background: var(--dsw-alias-state-warn-primary); }',
      '.hm-level-tag[data-level="error"] { border-color: var(--dsw-alias-state-error-primary); }',
      '.hm-level-tag[data-level="error"]::before { background: var(--dsw-alias-state-error-primary); }',
      '.hm-metric-sub {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  justify-content: space-between;',
      '  gap: 2px 10px;',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-submetric {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  min-width: 0;',
      '  margin-top: 2px;',
      '  padding-top: 10px;',
      '  border-top: .5px solid var(--dsw-alias-border-l1);',
      '}',
      '.hm-bar {',
      '  width: 100%;',
      '  height: 6px;',
      '  overflow: hidden;',
      '  border-radius: 999px;',
      '  background: var(--dsw-alias-border-l1);',
      '}',
      '.hm-bar-fill {',
      '  display: block;',
      '  height: 100%;',
      '  border-radius: inherit;',
      '  background: var(--dsw-alias-label-primary);',
      '  transition: width .3s ease;',
      '}',
      '.hm-disks {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  min-width: 0;',
      '  margin: 0;',
      '  padding: 0;',
      '  list-style: none;',
      '}',
      '.hm-disk {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 4px;',
      '  min-width: 0;',
      '}',
      '.hm-disk-head {',
      '  display: flex;',
      '  align-items: baseline;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  min-width: 0;',
      '  font-size: 13px;',
      '}',
      '.hm-mount {',
      '  min-width: 0;',
      '  color: var(--dsw-alias-label-primary);',
      '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
      '  font-size: 12px;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-disk-pct { font-size: 13px; }',
      '.hm-disk-sub {',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-temps {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  min-width: 0;',
      '}',
      '.hm-temp {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 10px;',
      '  min-width: 0;',
      '  padding: 5px 9px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  border-radius: 6px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  font-size: 12px;',
      '}',
      '.hm-temp-label {',
      '  min-width: 0;',
      '  color: var(--dsw-alias-label-primary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-temp-state {',
      '  display: inline-flex;',
      '  flex: none;',
      '  align-items: center;',
      '  gap: 6px;',
      '}',
      '.hm-temp-value {',
      '  flex: none;',
      '  font-weight: 600;',
      '  font-variant-numeric: tabular-nums;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.hm-temp[data-level="warn"] { border-color: var(--dsw-alias-state-warn-primary); }',
      '.hm-temp[data-level="error"] { border-color: var(--dsw-alias-state-error-primary); }',
      '.hm-empty {',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.hm-card-footer {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 3px;',
      '  min-width: 0;',
      '  padding-top: 10px;',
      '  border-top: .5px solid var(--dsw-alias-border-l1);',
      '  font-size: 12px;',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-foot-uptime { color: var(--dsw-alias-label-primary); }',
      '.hm-foot-row {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  gap: 2px 12px;',
      '  min-width: 0;',
      '}',
      '.hm-overlay {',
      '  position: fixed;',
      '  inset: 0;',
      '  z-index: 1000;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  padding: 16px;',
      '  background: var(--dsw-alias-bg-overlay);',
      '  background: color-mix(in srgb, var(--dsw-alias-label-primary) 38%, transparent);',
      '}',
      '.hm-dialog {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 12px;',
      '  width: 100%;',
      '  max-width: 420px;',
      '  max-height: 100%;',
      '  overflow-y: auto;',
      '  padding: 18px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent);',
      '  border-radius: 12px;',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  color: var(--dsw-alias-label-primary);',
      '  box-shadow: 0 18px 48px color-mix(in srgb, var(--dsw-alias-label-primary) 28%, transparent);',
      '}',
      '.hm-dialog:focus { outline: none; }',
      '.hm-dialog-title {',
      '  margin: 0;',
      '  font-size: 16px;',
      '  font-weight: 600;',
      '  line-height: 1.35;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-dialog-body {',
      '  margin: 0;',
      '  font-size: 13px;',
      '  line-height: 1.6;',
      '  color: var(--dsw-alias-label-secondary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-dialog-warning {',
      '  margin: 0;',
      '  padding: 6px 9px;',
      '  border: 1px solid var(--dsw-alias-state-error-primary);',
      '  border-left-width: 3px;',
      '  border-radius: 6px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '  overflow-wrap: anywhere;',
      '}',
      '.hm-dialog-actions {',
      '  display: flex;',
      '  flex-wrap: wrap;',
      '  justify-content: flex-end;',
      '  gap: 8px;',
      '  margin-top: 2px;',
      '}',
      '.hm-dialog-actions .hm-btn { min-width: 84px; }',
      '@media (max-width: 600px) {',
      '  .hm-header { padding: 12px 14px 10px; }',
      '  .hm-overview { padding: 8px 14px; }',
      '  .hm-scroll { padding: 12px 14px 20px; }',
      '  .hm-card { padding: 14px; }',
      '  .hm-overlay { padding: 12px; }',
      '  .hm-dialog { padding: 16px; }',
      '}',
      '@keyframes hm-pulse {',
      '  0%, 100% { opacity: .35; }',
      '  50% { opacity: 1; }',
      '}',
      '.hm-pulse { animation: hm-pulse 1.2s ease-in-out infinite; }',
      '@media (prefers-reduced-motion: reduce) {',
      '  .hm-pulse { animation: none; }',
      '  .hm-bar-fill,',
      '  .hm-overview-item,',
      '  .hm-btn { transition: none; }',
      '}',
    ].join('\n');

    function createLocaleFace(ctx) {
      const translate = ctx.locale.bind(LOCALE_NS);
      return {
        t: function (key, params) { return translate(key, params); },
        subscribe: function (onChange) { return ctx.locale.subscribe(onChange); },
        getSnapshot: function () { return ctx.locale.getSnapshot(); },
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply: function apply(ctx) {
        const face = createLocaleFace(ctx);
        ctx.effect(function () {
          return ctx.locale.register(LOCALE_NS, 'zh', ZH);
        }, 'dsh-host-monitor: zh locale');
        ctx.effect(function () {
          return ctx.locale.register(LOCALE_NS, 'en', EN);
        }, 'dsh-host-monitor: en locale');
        ctx.effect(function () {
          return ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: PANEL_ORDER,
              label: function () { return face.t('sidebar.label'); },
            }, SidebarIcon);
          });
        }, 'dsh-host-monitor: sidebar entry');
        ctx.effect(function () {
          return ctx.slots.inject('main', function () {
            return ctx.slots.register({
              name: 'main',
              key: PANEL_ID,
            }, function HostMonitorPanelSlot() {
              return h(HostMonitorPanel, { face: face });
            });
          });
        }, 'dsh-host-monitor: main panel');
      },
    };
  },
});
